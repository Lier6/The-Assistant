import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgyCliAdapter } from '../src/adapters/agy-cli-adapter.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import type { WorkerTaskInput } from '../src/adapters/types.ts';
import { TaskExecutionEngine } from '../src/orchestrator/execution-engine.ts';
import { TheAssistantOrchestrator } from '../src/orchestrator/orchestrator.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { PolicyGate } from '../src/policy/policy-gate.ts';
import { loadWorkdirPolicy } from '../src/policy/workdir.ts';
import { findRepos, readRepoChange, snapshotRepos } from '../src/review/repo-changes.ts';
import { ReviewServer } from '../src/review/review-server.ts';
import { createRepoFollowup, reviewCharLimit } from '../src/review/worktree-followup.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

const gitIn = (dir: string) => (...args: string[]) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' }).toString().trim();

/** A plain folder holding two repositories, like a workspace channel. */
function makeWorkspace() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ca-repo-review-')));
  const repo = (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    const git = gitIn(dir);
    git('init', '-q', '-b', 'main');
    const write = (file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
    write('a.txt', 'one\n');
    write('busy.txt', 'clean\n');
    git('add', '.');
    git('commit', '-qm', 'base', '--date=2020-01-01T00:00:00Z');
    return { dir, git, write };
  };
  return { root, one: repo('one'), two: repo('two'), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const reply = (text: string) => ({
  adapter: 'claude-code-cli', exitCode: 0, durationMs: 1,
  handoff: {
    schemaVersion: 1 as const, source: 'claude-code-cli', status: 'ok' as const, summary: 'ok', reply: text,
    touchedFiles: [], commands: [], actions: [], verifyStatus: 'SKIPPED' as const,
  },
});

function registryWith(execute: (task: WorkerTaskInput) => Promise<ReturnType<typeof reply>>) {
  return new AdapterRegistry({ adapters: { agy: { name: 'agy-cli', execute }, 'claude-cli': { name: 'claude-code-cli', execute } } });
}

test('changes are found on new branches and in uncommitted files, without what was there before', async () => {
  const ws = makeWorkspace();
  try {
    const dirs = (repos: Array<{ repo: string }>) => repos.map((r) => r.repo).sort();
    assert.deepEqual(dirs(findRepos(ws.root, [])), [ws.one.dir, ws.two.dir]);
    assert.deepEqual(dirs(findRepos(ws.one.dir, [ws.root])), [ws.one.dir, ws.two.dir]);
    ws.one.write('busy.txt', 'edited before the task\n');
    ws.one.write('old-untracked.txt', 'x\n');
    const [one, two] = await snapshotRepos([{ repo: ws.one.dir }, { repo: ws.two.dir }]);
    assert.equal(await readRepoChange(one!, new Set()), null);

    // Commit on a side branch, go back to main, and leave one more edit uncommitted.
    ws.one.git('checkout', '-qb', 'fix/x');
    ws.one.write('a.txt', 'two\n');
    ws.one.write('.env', 'TOKEN=SECRET_VALUE\n');
    ws.one.git('add', 'a.txt', '.env');
    ws.one.git('commit', '-qm', 'fix');
    ws.one.git('checkout', '-q', 'main');
    ws.one.write('new.txt', 'fresh\n');
    const change = (await readRepoChange(one!, new Set()))!;
    assert.match(change.diff, /\+two/);
    if (process.getuid) {
      // The same commit made by another account is not the task's work; uncommitted files still are.
      const foreign = (await readRepoChange(one!, new Set(), process.getuid() + 1))!;
      assert.doesNotMatch(foreign.diff, /\+two/);
    }
    assert.match(change.diff, /\+fresh/);
    assert.ok(!/before the task|old-untracked|SECRET_VALUE/.test(change.diff));
    assert.deepEqual(change.hidden, ['.env']);

    // A worktree branch has its own review; an old commit that only now arrived was fetched, not written.
    ws.two.git('checkout', '-qb', 'cloud/t-1');
    ws.two.write('a.txt', 'worktree\n');
    ws.two.git('commit', '-qam', 'w');
    ws.two.git('checkout', '-q', 'main');
    assert.equal(await readRepoChange(two!, new Set(['cloud/t-1'])), null);
    ws.two.git('checkout', '-qb', 'fetched');
    ws.two.write('a.txt', 'fetched\n');
    execFileSync('git', ['-C', ws.two.dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'f'], {
      env: { ...process.env, GIT_COMMITTER_DATE: '2021-01-01T00:00:00Z' },
    });
    assert.equal(await readRepoChange(two!, new Set(['cloud/t-1'])), null);
  } finally {
    ws.cleanup();
  }
});

test('git data kept beside the folder is found from the parent, the folder and a subfolder', async () => {
  const ws = makeWorkspace();
  try {
    const gitDir = path.join(ws.root, '.git-one');
    fs.renameSync(path.join(ws.one.dir, '.git'), gitDir);
    fs.mkdirSync(path.join(ws.one.dir, 'sub'));
    const expected = { repo: ws.one.dir, gitDir };
    for (const start of [ws.root, ws.one.dir, path.join(ws.one.dir, 'sub')]) {
      assert.deepEqual(findRepos(start, []).find((r) => r.repo === ws.one.dir), expected, start);
    }
    const [before] = await snapshotRepos([expected]);
    ws.one.write('a.txt', 'tracked edit\n');
    ws.one.write('sub/new.mjs', 'fresh\n');
    const change = (await readRepoChange(before!, new Set()))!;
    assert.equal(change.name, 'one');
    assert.match(change.diff, /\+tracked edit/);
    assert.match(change.diff, /\+fresh/);
    assert.ok(!fs.existsSync(path.join(ws.one.dir, '.git')));
  } finally {
    ws.cleanup();
  }
});

test('a task in a plain parent folder gets one link per repo and one full review', async () => {
  const ws = makeWorkspace();
  const store = new AssistantStore({ dbPath: ':memory:' });
  const messages: string[] = [];
  const reviewed: WorkerTaskInput[] = [];
  const server = new ReviewServer({
    host: '127.0.0.1', port: 0, getWorktree: () => null, listSiblings: () => [], onComments: () => '',
  });
  const policy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: ws.root });
  let mode = 'edit';
  const queue = new SingleFlightTaskQueue({
    store,
    engine: {
      async executeTask() {
        if (mode === 'edit') {
          for (const repo of [ws.one, ws.two]) {
            repo.git('checkout', '-qb', 'fix/failover');
            repo.write('a.txt', 'changed\n');
            repo.git('commit', '-qam', 'fix');
          }
        }
        return {
          runId: 'r1', workerName: 'agy-cli', routeDecision: { groupId: 'g', effectiveTier: 'medium' },
          mode: 'turbo', isolation: 'none', stepOutcome: { outcome: 'auto_approved', runId: 'r1', summary: 'ok' },
        };
      },
    } as never,
    workdirPolicy: policy,
    notifier: { sendMessageToChannel: async () => ({ messageId: 'm' }) } as never,
    repoFollowup: createRepoFollowup({
      store,
      adapterRegistry: registryWith(async (task) => {
        reviewed.push(task);
        return reply(`VERDICT: PASS\n${'- một nhận xét dài\n'.repeat(150)}- dòng cuối`);
      }),
      autoReview: true,
      roots: policy.allowedRoots,
      linkFor: (change) => server.linkForChange(change),
      send: async (_channel, content) => void messages.push(content),
    }),
  });
  const run = async (taskMode: 'turbo' | 'plan') => {
    const { id } = queue.enqueueFromCommand({ prompt: 'p', workdir: ws.root, mode: taskMode, source: 'discord', requestedBy: 'u', channelId: 'c' });
    for (let i = 0; i < 200 && !['completed', 'failed'].includes(store.getTask(id)!.status); i += 1) await new Promise((r) => setTimeout(r, 25));
    await queue.stop();
    assert.equal(store.getTask(id)!.status, 'completed', store.getTask(id)!.lastError ?? '');
  };
  try {
    await server.start();
    queue.start();
    await run('turbo');
    assert.match(messages[0]!, /`one`: <http.*\n.*`two`: <http/);
    assert.equal(reviewed.length, 1);
    assert.deepEqual(reviewed[0]!.untrustedInputs!.map((u) => u.source), ['one', 'two']);
    assert.ok(messages.length > 2 && messages.every((m) => m.length <= 2000), 'a long review is split, not cut');
    assert.match(messages.at(-1)!, /dòng cuối/);

    const link = /<(http[^>]+)>/.exec(messages[0]!)![1]!;
    const page = await (await fetch(link)).text();
    assert.match(page, /changed/);
    assert.ok(!page.includes('id="send"'), 'the page is read-only');
    assert.equal((await fetch(`${link}/merge`, { method: 'POST', headers: { 'x-review': '1' }, body: '{}' })).status, 405);

    // Nothing changed, or a read-only task: no message.
    messages.length = 0;
    mode = 'idle';
    queue.start();
    await run('turbo');
    queue.start();
    await run('plan');
    assert.deepEqual(messages, []);
  } finally {
    await queue.stop();
    await server.stop();
    store.close();
    ws.cleanup();
  }
});

test('a repository another task is writing to is left to that task', async () => {
  const ws = makeWorkspace();
  const store = new AssistantStore({ dbPath: ':memory:' });
  const sent: string[] = [];
  try {
    const followup = createRepoFollowup({
      store, adapterRegistry: registryWith(async () => reply('VERDICT: PASS')), autoReview: true, roots: [ws.root],
      send: async (_channel, content) => void sent.push(content),
    });
    const before = await followup.before(ws.one.dir);
    ws.two.write('a.txt', 'someone else\n');
    const input = { channelId: 'c', runId: 'r', workerName: 'agy-cli' };
    await followup.after(before, { ...input, isBusy: (repo) => repo === ws.two.dir });
    assert.deepEqual(sent, []);
    await followup.after(before, input);
    assert.equal(sent.length, 1);
  } finally {
    store.close();
    ws.cleanup();
  }
});

test('agy receives the diff of a review, once and only as untrusted data', async () => {
  const frames: string[] = [];
  const adapter = new AgyCliAdapter({
    protocol: 'stream-json',
    preflightUsage: false,
    runner: {
      async run(_bin, _args, opts) {
        frames.push(opts?.stdin ?? '');
        return { exitCode: 0, stdout: 'broken', stderr: '' };
      },
    },
  });
  const untrustedInputs = [{ label: 'worktree_diff', source: 'one', content: '+changed line' }];
  await adapter.execute({ runId: 'r', prompt: 'Review it', mode: 'plan', untrustedInputs }).catch(() => {});
  await adapter.execute({ runId: 'r', prompt: 'already wrapped', mode: 'plan', skipPromptEnvelope: true }).catch(() => {});
  const contents = frames.filter(Boolean).map((f) => JSON.parse(f).message.content as string);
  assert.match(contents[0]!, /\[TRUSTED_TASK\]\nReview it[\s\S]*\n<UNTRUSTED_DATA_\w+> label="worktree_diff" source="one"\n\+changed line\n/);
  assert.equal(contents.at(-1), 'already wrapped');
});

test('short diffs leave their unused share to the long ones', () => {
  assert.equal(reviewCharLimit([29_000, 60_000], 100_000), 100_000);
  assert.equal(reviewCharLimit([10, 500], 100), 90);
  assert.equal(reviewCharLimit([500, 500], 100), 50);
});

test('commits of a task running alongside are left to that task', async () => {
  const ws = makeWorkspace();
  const store = new AssistantStore({ dbPath: ':memory:' });
  const sent: string[] = [];
  const reviewed: string[] = [];
  try {
    const task = () => store.enqueueTask({ prompt: 'p', workdir: ws.root, source: 'test', requestedBy: 'u' }).id;
    const [mine, parallel, earlier] = [task(), task(), task()];
    store.updateTaskStatus(earlier, 'completed');
    await new Promise((r) => setTimeout(r, 5));
    const followup = createRepoFollowup({
      store, autoReview: true, roots: [ws.root],
      adapterRegistry: registryWith(async (input) => {
        reviewed.push(input.untrustedInputs!.map((u) => u.content).join(''));
        return reply('VERDICT: PASS');
      }),
      send: async (_channel, content) => void sent.push(content),
    });
    const commitOn = (branch: string, text: string) => {
      ws.one.git('checkout', '-qb', branch, 'main');
      ws.one.write('a.txt', `${text}\n`);
      ws.one.git('commit', '-qam', text);
      ws.one.git('checkout', '-q', 'main');
    };
    const input = { channelId: 'c', runId: 'r', workerName: 'agy-cli', taskId: mine };

    const before = await followup.before(ws.root);
    commitOn(`ca/one-${parallel}`, 'from parallel');
    await followup.after(before, input);
    assert.deepEqual(sent, [], 'still running');
    store.updateTaskStatus(parallel, 'completed');
    await followup.after(before, input);
    assert.deepEqual(sent, [], 'finished while this task ran');

    // Its own branch, and one it continues from a task that had already finished.
    commitOn(`ca/one-${mine}`, 'from mine');
    commitOn(`ca/one-${earlier}`, 'continued');
    await followup.after(before, input);
    assert.equal(reviewed.length, 1);
    assert.match(reviewed[0]!, /\+from mine/);
    assert.match(reviewed[0]!, /\+continued/);
    assert.doesNotMatch(reviewed[0]!, /from parallel/);
  } finally {
    store.close();
    ws.cleanup();
  }
});

test('"Fix" in the same thread reaches the resumed session with the review of the turn before', async () => {
  const ws = makeWorkspace();
  const store = new AssistantStore({ dbPath: ':memory:' });
  const policy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: ws.root });
  const worked: WorkerTaskInput[] = [];
  const agy = {
    name: 'agy-cli',
    async execute(task: WorkerTaskInput) {
      worked.push(task);
      if (worked.length === 1) ws.one.write('a.txt', 'changed\n');
      return { ...reply('done'), adapter: 'agy-cli', conversationId: 'conv-1' };
    },
  };
  const reviewer = { name: 'claude-code-cli', execute: async () => reply('VERDICT: PASS\n- a.txt loses its first line') };
  const queue = new SingleFlightTaskQueue({
    store,
    engine: new TaskExecutionEngine({
      store,
      orchestrator: new TheAssistantOrchestrator({
        store,
        policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
        hitlNotifier: { sendHandoffCard: async () => ({ channelId: 'c', messageId: 'h' }) },
      }),
      adapterRegistry: new AdapterRegistry({ adapters: { agy } }),
      workdirPolicy: policy,
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    }),
    workdirPolicy: policy,
    notifier: { sendMessageToChannel: async () => ({ messageId: 'm' }) } as never,
    repoFollowup: createRepoFollowup({
      store,
      adapterRegistry: new AdapterRegistry({ adapters: { agy, 'claude-cli': reviewer } }),
      autoReview: true,
      roots: policy.allowedRoots,
      send: async () => { throw new Error('Discord is down'); },
    }),
  });
  try {
    const project = store.upsertProject({ name: 'P', workdir: ws.root, discordChannelId: 'c' });
    store.upsertThread({ threadId: 't', projectId: project.id });
    const enqueue = (prompt: string) => queue.enqueueFromCommand({
      prompt, workdir: ws.root, mode: 'turbo', source: 'discord:thread', requestedBy: 'u', channelId: 'c', threadId: 't',
    });
    // Queued together: the second turn must still wait for the review of the first.
    const ids = [enqueue('Edit a.txt').id, enqueue('Fix').id];
    queue.start();
    for (let i = 0; i < 400 && !ids.every((id) => ['completed', 'failed'].includes(store.getTask(id)!.status)); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await queue.stop();
    assert.equal(worked.length, 2, store.getTask(ids[1]!)!.lastError ?? '');
    const fix = worked[1]!;
    assert.equal(fix.conversationId, 'conv-1');
    const history = fix.untrustedInputs!.find((u) => u.label === 'thread_history')!.content;
    assert.match(history, /a\.txt loses its first line/);
    assert.ok(history.includes(ws.one.dir), 'says where the diff is');
    assert.doesNotMatch(history, /User: Edit/, 'the session already has its own turn');
    assert.match(fix.prompt, /newest review/);
  } finally {
    store.close();
    ws.cleanup();
  }
});
