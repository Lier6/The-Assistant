import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parsePanelCustomId } from '../src/discord/cards.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { TaskExecutionEngine } from '../src/orchestrator/execution-engine.ts';
import { TheAssistantOrchestrator } from '../src/orchestrator/orchestrator.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { PolicyGate } from '../src/policy/policy-gate.ts';
import { loadWorkdirPolicy } from '../src/policy/workdir.ts';
import { Checkpoints } from '../src/review/checkpoints.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ca-undo-')));
  const dir = path.join(root, 'work');
  fs.mkdirSync(dir);
  const store = new AssistantStore({ dbPath: ':memory:' });
  let busy = false;
  const checkpoints = new Checkpoints({
    store, root: path.join(root, 'state'),
    withLock: async (_dir, fn) => {
      if (busy) throw new Error('A task is still using this folder.');
      return fn();
    },
  });
  const write = (files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
  };
  /** One agent turn; returns the button of its card, or null without a card. */
  const turn = async (edit: () => void) => {
    const before = (await checkpoints.snapshot(dir))!;
    edit();
    const card = await checkpoints.finish(before, 'task_1') as any;
    return card && (parsePanelCustomId(card.components[0].components[0].custom_id)!);
  };
  return {
    root, dir, store, checkpoints, write, turn,
    setBusy: (value: boolean) => { busy = value; },
    read: (file: string) => (fs.existsSync(path.join(dir, file)) ? fs.readFileSync(path.join(dir, file), 'utf8') : null),
    close: () => {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('undo takes back the turn, keeps later edits, and redo brings it back', async () => {
  const t = setup();
  try {
    t.write({ 'edit.txt': 'old\r\n', 'mine.txt': 'old', 'gone.txt': 'old', 'same.txt': 'same', '.env': 'A=1' });
    const button = await t.turn(() => {
      t.write({ 'edit.txt': 'new', 'mine.txt': 'new', 'sub/deep/added.txt': 'new', 'có dấu [x].txt': 'new', '.env': 'A=2', 'node_modules/x.js': '1' });
      fs.rmSync(path.join(t.dir, 'gone.txt'));
    });
    assert.equal(button.action, 'undo');
    t.write({ 'mine.txt': 'my own edit', 'later.txt': 'mine too' });

    t.setBusy(true);
    assert.equal((await t.checkpoints.decide(button)).accepted, false);
    assert.equal(t.read('edit.txt'), 'new');
    t.setBusy(false);

    const undone = await t.checkpoints.decide(button) as any;
    assert.equal(undone.accepted, true);
    assert.deepEqual(
      ['edit.txt', 'gone.txt', 'mine.txt', 'later.txt', 'sub/deep/added.txt', 'có dấu [x].txt', '.env', 'node_modules/x.js'].map(t.read),
      ['old\r\n', 'old', 'my own edit', 'mine too', null, null, 'A=2', '1'],
    );
    assert.ok(!fs.existsSync(path.join(t.dir, 'sub')), 'empty folders the turn made are gone');
    assert.match(undone.updatedCard.embeds[0].description, /mine\.txt/);
    await t.checkpoints.decide(button); // a second click changes nothing
    assert.equal(t.read('edit.txt'), 'old\r\n');

    const redo = parsePanelCustomId(undone.updatedCard.components[0].components[0].custom_id)!;
    await t.checkpoints.decide(redo);
    assert.deepEqual(['edit.txt', 'gone.txt', 'mine.txt', 'sub/deep/added.txt'].map(t.read), ['new', null, 'my own edit', 'new']);
  } finally {
    t.close();
  }
});

test('a git checkout is covered without touching its own git data; an unchanged turn has no card', async () => {
  const t = setup();
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', t.dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
    git('init', '-q');
    t.write({ 'a.txt': 'a', '.gitignore': 'build/\n', 'inner/x.txt': 'x' });
    git('add', '.');
    git('commit', '-qm', 'c');
    git('init', '-q', path.join(t.dir, 'nested'));
    fs.writeFileSync(path.join(t.dir, 'nested', 'n.txt'), 'n');
    assert.equal(await t.turn(() => t.write({ 'build/out.js': '1', 'nested/n.txt': 'changed' })), null);
    const before = git('status', '--porcelain');
    const button = await t.turn(() => t.write({ 'a.txt': 'b' }));
    await t.checkpoints.decide(button);
    assert.equal(git('status', '--porcelain'), before);
    assert.equal(t.read('a.txt'), 'a');
    assert.equal(git('for-each-ref').trim().split('\n').length, 1);
  } finally {
    t.close();
  }
});

test('only the latest turns are kept', async () => {
  const t = setup();
  try {
    const first = await t.turn(() => t.write({ 'a.txt': '0' }));
    let last = first;
    for (let i = 1; i <= 20; i += 1) last = await t.turn(() => t.write({ 'a.txt': String(i) }));
    assert.match((await t.checkpoints.decide(first)).message!, /đã bị dọn/);
    assert.equal((await t.checkpoints.decide(last)).accepted, true);
    assert.equal(t.read('a.txt'), '19');
  } finally {
    t.close();
  }
});

test('a task that edits a plain folder gets an undo card, also when it fails; a read-only one gets none', async () => {
  const t = setup();
  const policy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: t.dir });
  const cards: any[] = [];
  const agy = {
    name: 'agy-cli',
    async execute(task: { prompt: string }) {
      t.write({ 'a.txt': task.prompt.includes('crash-please') ? 'half done' : 'edited' });
      if (task.prompt.includes('crash-please')) throw new Error('worker crashed');
      return {
        adapter: 'agy-cli', exitCode: 0, durationMs: 1,
        handoff: {
          schemaVersion: 1 as const, source: 'agy-cli', status: 'ok' as const, summary: 'ok', reply: 'ok',
          touchedFiles: [], commands: [], actions: [], verifyStatus: 'SKIPPED' as const,
        },
      };
    },
  };
  const queue = new SingleFlightTaskQueue({
    store: t.store,
    engine: new TaskExecutionEngine({
      store: t.store,
      orchestrator: new TheAssistantOrchestrator({
        store: t.store, policyGate: new PolicyGate({ maxConsecutiveErrors: 9 }),
        hitlNotifier: { sendHandoffCard: async () => ({ channelId: 'c', messageId: 'h' }) },
      }),
      adapterRegistry: new AdapterRegistry({ adapters: { agy } }),
      workdirPolicy: policy, agyCliBin: 'agy', skipBinaryExistsCheck: true,
    }),
    workdirPolicy: policy,
    notifier: {
      sendMessageToChannel: async (_channel: string, payload: any) => {
        if (JSON.stringify(payload).includes(':checkpoint:')) cards.push(payload);
        return { messageId: 'm' };
      },
    } as never,
    checkpoints: t.checkpoints,
  });
  const run = async (prompt: string, mode: 'turbo' | 'plan') => {
    t.write({ 'a.txt': 'old' });
    const { id } = queue.enqueueFromCommand({ prompt, workdir: t.dir, mode, source: 'discord', requestedBy: 'u', channelId: 'c' });
    for (let i = 0; i < 400 && !['completed', 'failed'].includes(t.store.getTask(id)!.status); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const done = t.store.getTask(id)!;
    return done.status === 'failed' && !/worker crashed/.test(done.lastError ?? '') ? done.lastError : done.status;
  };
  try {
    queue.start();
    assert.equal(await run('Edit', 'turbo'), 'completed');
    assert.equal(cards.length, 1);
    assert.equal(await run('crash-please', 'turbo'), 'failed');
    assert.equal(cards.length, 2);
    await t.checkpoints.decide(parsePanelCustomId(cards[1].components[0].components[0].custom_id)!);
    assert.equal(t.read('a.txt'), 'old');
    await run('Edit', 'plan');
    assert.equal(cards.length, 2);
  } finally {
    await queue.stop();
    t.close();
  }
});
