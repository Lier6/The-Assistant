import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AdapterRegistry } from '../src/adapters/registry.ts';
import type { WorkerExecutionResult, WorkerTaskInput } from '../src/adapters/types.ts';
import { createRepoFollowup, createWorktreeFollowup } from '../src/review/worktree-followup.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-review-rounds-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString().trim();
  const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
  git('init', '-q');
  write('a.txt', 'one\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const store = new AssistantStore({ dbPath: ':memory:' });
  const project = store.upsertProject({ name: 'P', workdir: root, discordChannelId: 'c1' });
  const wt = store.createWorktree({
    projectId: project.id, threadId: null, repoWorkdir: root, worktreePath: root,
    branchName: 'cloud/rounds', baseSha: git('rev-parse', 'HEAD'),
  });
  const asked: WorkerTaskInput[] = [];
  const sent: string[] = [];
  let next: string | Error = 'VERDICT: PASS';
  const reviewer = {
    name: 'claude-code-cli',
    async execute(task: WorkerTaskInput): Promise<WorkerExecutionResult> {
      asked.push(task);
      if (next instanceof Error) throw next;
      return {
        adapter: 'claude-code-cli', exitCode: 0, durationMs: 1,
        handoff: {
          schemaVersion: 1, source: 'claude-code-cli', status: 'ok', summary: 'ok', reply: next,
          touchedFiles: [], commands: [], actions: [], verifyStatus: 'SKIPPED',
        },
      };
    },
  };
  const deps = {
    store,
    adapterRegistry: new AdapterRegistry({ adapters: { 'claude-cli': reviewer } }),
    autoReview: true,
    send: async (_channel: string, content: string) => void sent.push(content),
  };
  const followup = createWorktreeFollowup(deps);
  let runs = 0;
  return {
    root, git, write, store, deps, asked, sent,
    review: async (reply: string | Error) => {
      next = reply;
      await followup({ worktreeId: wt.id, channelId: 'c1', runId: `r${(runs += 1)}`, workerName: 'claude-cli' });
    },
    answer: (reply: string) => void (next = reply),
    input: (label: string) => asked.at(-1)!.untrustedInputs!.filter((u) => u.label === label).map((u) => u.content).join(''),
    cleanup() {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('the second review gets the last findings and only what changed since, committed or not', async () => {
  const fx = fixture();
  try {
    fx.write('a.txt', 'two\n');
    fx.write('new.txt', 'untracked\n');
    fx.write('.env', 'X=hidden-value\n');
    await fx.review('VERDICT: FAIL\n- [Chặn] a.txt sai');
    assert.match(fx.input('worktree_diff'), /\+two/);
    assert.equal(fx.input('previous_review'), '');
    assert.doesNotMatch(fx.asked[0]!.prompt, /previous_review/);
    assert.match(fx.asked[0]!.prompt, /blocking only if/);
    assert.match(fx.asked[0]!.prompt, /"\[Hiếm\]" for a real problem that only rare input/);
    assert.match(fx.asked[0]!.prompt, /Đáng sửa: có[\s\S]*Đáng sửa: không/);
    assert.match(fx.git('status', '--porcelain'), /\?\? new\.txt/, 'the real index is untouched');

    // Committing what was already reviewed is no change; b.txt is.
    fx.write('b.txt', 'fix\n');
    fx.git('add', 'a.txt', 'new.txt', 'b.txt');
    fx.git('commit', '-qm', 'fix');
    await fx.review('VERDICT: PASS\n- [Góp ý] thêm test');
    assert.match(fx.input('worktree_diff'), /\+fix/);
    assert.doesNotMatch(fx.input('worktree_diff'), /two|untracked|hidden-value/);
    assert.match(fx.input('previous_review'), /a\.txt sai/);
    assert.match(fx.asked[1]!.prompt, /only what changed since/);

    await fx.review('VERDICT: FAIL');
    assert.equal(fx.asked.length, 2, 'nothing new, nothing to review');
  } finally {
    fx.cleanup();
  }
});

test('two FAILs in a row ask the owner what to do; a PASS starts the count again', async () => {
  const fx = fixture();
  try {
    const verdicts = ['FAIL', 'FAIL', 'PASS', 'FAIL', 'FAIL', 'FAIL'];
    for (const [i, verdict] of verdicts.entries()) {
      fx.write('a.txt', `change ${i}\n`);
      await fx.review(`**VERDICT: ${verdict}**\n- x`);
    }
    assert.deepEqual(fx.sent.map((m) => /FAIL (\d) lần liên tiếp/.exec(m)?.[1] ?? null), [null, '2', null, null, '2', '3']);
  } finally {
    fx.cleanup();
  }
});

test('changes a review did not cover are sent again', async () => {
  const fx = fixture();
  try {
    fx.write('a.txt', 'first\n');
    await assert.rejects(fx.review(new Error('down')));
    fx.write('b.txt', 'second\n');
    await fx.review('VERDICT: PASS');
    assert.match(fx.input('worktree_diff'), /\+first[\s\S]*\+second/, 'the failed review covered nothing');

    fx.write('long.txt', 'long line\n'.repeat(12_000));
    await fx.review('VERDICT: PASS');
    assert.match(fx.sent.at(-1)!, /mới soát phần đầu/);
    fx.write('long.txt', 'short\n');
    await fx.review('VERDICT: PASS');
    assert.match(fx.input('worktree_diff'), /\+first/, 'whole diff again after a cut one');
    assert.doesNotMatch(fx.asked.at(-1)!.prompt, /only what changed since/);
  } finally {
    fx.cleanup();
  }
});

test('repositories edited outside a worktree keep their rounds per thread', async () => {
  const fx = fixture();
  try {
    const followup = createRepoFollowup({ ...fx.deps, roots: [fx.root] });
    const turn = async (threadId: string, text: string) => {
      const task = fx.store.enqueueTask({ prompt: 'p', workdir: fx.root, source: 'test', requestedBy: 'u', threadId });
      const before = await followup.before(fx.root);
      fx.write('a.txt', `${text}\n`);
      await followup.after(before, { channelId: 'c1', runId: `run-${text}`, workerName: 'claude-cli', taskId: task.id });
    };
    fx.answer('VERDICT: FAIL\n- [Chặn] lỗi cũ');
    await turn('t1', 'v1');
    await turn('t1', 'v2');
    assert.match(fx.input('previous_review'), /lỗi cũ/);
    assert.match(fx.sent.at(-1)!, /FAIL 2 lần liên tiếp/);
    await turn('t2', 'v3');
    assert.equal(fx.input('previous_review'), '');
    assert.doesNotMatch(fx.sent.at(-1)!, /liên tiếp/);
  } finally {
    fx.cleanup();
  }
});
