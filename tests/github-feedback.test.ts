import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { CoreCliAdapter } from '../src/adapters/core-cli-adapter.ts';
import { parsePanelCustomId } from '../src/discord/cards.ts';
import { loadFeatureConfig } from '../src/orchestrator/features.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { loadWorkdirPolicy } from '../src/policy/workdir.ts';
import type { CiClient } from '../src/review/ci-triage.ts';
import { GithubFeedbackRouter, parseGithubFeedback } from '../src/review/github-feedback.ts';
import { ReviewServer } from '../src/review/review-server.ts';
import { createPullRequest } from '../src/review/worktree-diff.ts';
import { EditRequests } from '../src/review/edit-requests.ts';
import { enqueueWorktreeEdit, submitReviewComments } from '../src/review/worktree-followup.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

const repository = { full_name: 'O/R' };
const pull_request = { number: 12, head: { ref: 'cloud/x', repo: { full_name: 'O/R' } } };
const comment = (id: number, extra: Record<string, unknown> = {}) => ({
  id, body: `please fix ${id}`, author_association: 'OWNER', user: { login: 'ann', type: 'User' },
  html_url: `https://github.com/O/R/pull/12#c${id}`, ...extra,
});
const lineComment = (id: number, extra: Record<string, unknown> = {}) => ({
  action: 'created', repository, pull_request, comment: comment(id, { path: 'src/a.ts', line: 4, ...extra }),
});
const ci = (id: number, extra: Record<string, unknown> = {}) => ({
  action: 'completed', repository,
  workflow_run: {
    id, run_attempt: 1, name: 'test', conclusion: 'failure', head_branch: 'cloud/x', head_sha: 'abcdef1234',
    head_repository: repository, html_url: `https://github.com/O/R/actions/runs/${id}`, ...extra,
  },
});

function setup(autorun = false, ciClient: Partial<CiClient> = {}, log = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-gh-'));
  const store = new AssistantStore({ dbPath: ':memory:' });
  const queue = new SingleFlightTaskQueue({
    store, engine: {} as never, workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: root }),
    worktreeManager: { policy: { worktreeRoot: path.join(root, '.worktrees') } } as never,
  });
  const project = store.upsertProject({ name: 'Proj', workdir: root, discordChannelId: 'c1' });
  store.upsertThread({ threadId: 't1', projectId: project.id });
  const origin = store.enqueueTask({
    prompt: 'first', workdir: root, mode: 'plan', source: 'discord:thread', requestedBy: 'u', channelId: 'c1', threadId: 't1',
  });
  const wt = store.createWorktree({
    projectId: project.id, threadId: 't1', taskQueueId: origin.id, repoWorkdir: root,
    worktreePath: path.join(root, 'wt'), branchName: 'cloud/x', baseSha: 'abc',
  });
  const sent: Array<[string, any]> = [];
  const notes: string[] = [];
  const requests = new EditRequests({
    store, autorun, mentionUserIds: ['123456789012345678'],
    enqueue: (w, prompt, by) => enqueueWorktreeEdit(store, queue, w, prompt, by),
    send: async (channel, card) => void sent.push([channel, card]),
  });
  /** Presses a button of the n-th card the way the gateway reports it. */
  const press = (action: string, n = 0) => {
    const id = sent[n][1].components[0].components.find((b: any) => b.custom_id.includes(`:${action}:`)).custom_id;
    return requests.decide({ ...parsePanelCustomId(id)!, userId: 'u9', username: 'ann' });
  };
  const router = new GithubFeedbackRouter({
    store, windowMs: 30, submit: (w, request) => requests.submit(w, request),
    onLog: (level, _type, message) => assert.notEqual(level, 'warn', message),
    fetchLog: async (repo, id) => log || `log of ${repo} ${id}`,
    ci: { latestConclusion: async () => 'success', rerunFailed: async () => false, ...ciClient },
    notify: async (_wt, text) => void notes.push(text),
  });
  const edits = () => store.listTasks(50).filter((t) => ['github-webhook', 'review-web', 'u9'].includes(t.requestedBy));
  const close = async () => {
    await router.stop();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  };
  const waitFor = async (done: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(done(), 'timed out');
  };
  return { store, wt, router, requests, press, sent, notes, edits, waitFor, close };
}

test('only failed CI and comments from people with push rights on this repo count', () => {
  const fork = { ...pull_request, head: { ref: 'cloud/x', repo: { full_name: 'evil/R' } } };
  assert.equal(parseGithubFeedback('workflow_run', ci(1))!.ciRunId, 1);
  assert.equal(parseGithubFeedback('workflow_run', ci(1, { conclusion: 'success' })), null);
  assert.equal(parseGithubFeedback('workflow_run', ci(1, { head_repository: { full_name: 'evil/R' } })), null);
  assert.equal(parseGithubFeedback('pull_request_review_comment', lineComment(1))!.headline, '@ann src/a.ts:4');
  assert.equal(parseGithubFeedback('pull_request_review_comment', { ...lineComment(1), pull_request: fork }), null);
  for (const bad of [{ author_association: 'CONTRIBUTOR' }, { user: { login: 'b', type: 'Bot' } }, { body: ' ' }]) {
    assert.equal(parseGithubFeedback('pull_request_review_comment', lineComment(1, bad)), null);
  }
  assert.equal(parseGithubFeedback('issue_comment', { action: 'created', repository, issue: { number: 3 }, comment: comment(1) }), null);
});

test('a burst of feedback becomes one card, and Run queues one edit in the original thread', async () => {
  const t = setup();
  try {
    const { router } = t;
    assert.equal(router.handle('proj', 'issues', { action: 'opened', repository }), null);
    assert.match(router.handle('proj', 'workflow_run', ci(9))!, /Queued/);
    assert.match(router.handle('proj', 'pull_request_review_comment', lineComment(1))!, /Queued/);
    assert.match(router.handle('proj', 'pull_request_review_comment', lineComment(1))!, /Already/);
    assert.equal(t.store.getWorktree(t.wt.id)!.prNumber, 12, 'the PR number is learned from the event');
    const conversation = { action: 'created', repository, issue: { number: 12, pull_request: {} }, comment: comment(2) };
    assert.match(router.handle('proj', 'issue_comment', conversation)!, /Queued/);
    assert.match(router.handle('proj', 'workflow_run', ci(10, { head_branch: 'other' }))!, /No active/);
    assert.match(router.handle('nope', 'workflow_run', ci(11))!, /No active/);

    const deadline = Date.now() + 5000;
    while (t.sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.equal(t.edits().length, 0, 'nothing runs before the click');
    assert.match(JSON.stringify(t.sent[0][1]), /3 phản hồi[\s\S]*please fix 2/);
    assert.match((t.press('run').updatedCard as any).embeds[0].title, /đã xếp hàng/);
    t.press('run'); // a second click changes nothing
    const [task, ...rest] = t.edits();
    assert.equal(rest.length, 0);
    assert.deepEqual([task.threadId, task.mode, task.isolationMode], ['t1', 'accept-edits', 'worktree']);
    assert.match(task.prompt, /log of O\/R 9[\s\S]*src\/a\.ts:4[\s\S]*please fix 1[\s\S]*please fix 2/);
    assert.equal(t.sent[0][0], 't1');
  } finally {
    await t.close();
  }
});

test('feedback still waiting at shutdown is saved; a removed worktree gets nothing', async () => {
  const t = setup();
  try {
    t.router.handle('proj', 'workflow_run', ci(1));
    await t.router.stop();
    assert.equal(t.sent.length, 1);
    t.router.handle('proj', 'workflow_run', ci(2));
    t.store.updateWorktree(t.wt.id, { status: 'cleaned' });
    await t.router.stop();
    assert.equal(t.sent.length, 1);
    assert.match(t.press('run').message!, /đã bị dọn/);
    assert.equal(t.edits().length, 0);
  } finally {
    await t.close();
  }
});

test('review page comments wait for a click; Skip drops them and autorun skips the question', async () => {
  const comments = Array.from({ length: 8 }, (_, i) => ({ file: 'a.ts', line: String(i), text: `note ${i}` }));
  const t = setup();
  const auto = setup(true);
  try {
    assert.match(await submitReviewComments(t.requests, t.wt, comments), /Bấm "Chạy sửa"/);
    const card = t.sent[0][1];
    assert.equal(t.sent[0][0], 't1');
    assert.match(card.content, /<@123456789012345678>/);
    assert.match(card.embeds[0].description, /`a\.ts:5` — note 5\n• … và 2/);
    const skipped = t.press('skip').updatedCard as any;
    assert.deepEqual([skipped.components, skipped.content], [[], '']);
    assert.match((t.press('run').updatedCard as any).embeds[0].title, /đã bỏ qua/);
    assert.equal(t.edits().length, 0);

    assert.match(await submitReviewComments(auto.requests, auto.wt, comments), /Đã xếp hàng task_/);
    assert.equal(auto.edits().length, 1);
    assert.deepEqual(auto.sent[0][1].components, []);
    const orphan = { ...t.wt, threadId: null };
    assert.match(await submitReviewComments(t.requests, orphan, comments), /Only worktrees/);
    assert.equal(t.requests.decide({ action: 'run', target: 'er_none', userId: 'u9' }).accepted, false);
  } finally {
    await t.close();
    await auto.close();
  }
});

test('the webhook checks the signature and repo before feedback, and keeps label intake working', async () => {
  const seen: string[] = [];
  const server = new ReviewServer({
    host: '127.0.0.1', port: 0, getWorktree: () => null, listSiblings: () => [], onComments: () => '',
    github: {
      secret: 's3', repos: new Map([['o/r', 'proj']]), label: 'assistant', onTask: () => 'task_1',
      onFeedback: (project, event) => (event === 'workflow_run' ? (seen.push(project), 'queued') : null),
    },
  });
  await server.start();
  try {
    const post = async (event: string, body: unknown, secret = 's3') => {
      const payload = JSON.stringify(body);
      const res = await fetch(new URL('/github', server.linkFor('x')), {
        method: 'POST', body: payload,
        headers: {
          'x-github-event': event,
          'x-hub-signature-256': `sha256=${crypto.createHmac('sha256', secret).update(payload).digest('hex')}`,
        },
      });
      return [res.status, ((await res.json()) as { message: string }).message];
    };
    assert.equal((await post('workflow_run', ci(1), 'wrong'))[0], 401);
    assert.deepEqual(await post('workflow_run', { ...ci(1), repository: { full_name: 'x/y' } }), [202, 'Ignored.']);
    assert.deepEqual(seen, []);
    assert.deepEqual(await post('workflow_run', ci(1)), [200, 'queued']);
    assert.deepEqual(seen, ['proj']);
    const labeled = { action: 'labeled', label: { name: 'assistant' }, repository, issue: { number: 7 } };
    assert.deepEqual(await post('issues', labeled), [200, 'task_1']);
  } finally {
    await server.stop();
  }
});

test('Create PR on a branch that already has one updates it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-pr-'));
  const oldPath = process.env.PATH;
  try {
    const script = (name: string, text: string) =>
      fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
    script('git', 'exit 0');
    script('gh', 'echo "a pull request for branch \\"cloud/x\\" into branch \\"main\\" already exists:" >&2; echo "https://github.com/O/R/pull/12" >&2; exit 1');
    process.env.PATH = `${dir}:${oldPath}`;
    const wt = { worktreePath: dir, branchName: 'cloud/x', baseSha: 'abc' } as never;
    assert.match(await createPullRequest(wt), /pull\/12$/);
    script('gh', 'echo "no access" >&2; exit 1');
    await assert.rejects(createPullRequest(wt), /no access/);
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('follow-up is opt-in and old databases gain the PR column', () => {
  const env = {
    THE_ASSISTANT_REVIEW_PORT: '8790', THE_ASSISTANT_GITHUB_SECRET: 's', THE_ASSISTANT_GITHUB_REPOS: 'o/r=Proj',
  };
  assert.equal(loadFeatureConfig(env).github!.followup, false);
  assert.equal(loadFeatureConfig(env).feedbackAutorun, false);
  assert.equal(loadFeatureConfig({ ...env, THE_ASSISTANT_GITHUB_FOLLOWUP: 'true' }).github!.followup, true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-mig-'));
  const dbPath = path.join(dir, 'a.db');
  try {
    new AssistantStore({ dbPath }).close();
    const db = new DatabaseSync(dbPath);
    db.exec('ALTER TABLE worktrees DROP COLUMN pr_number;');
    db.close();
    const store = new AssistantStore({ dbPath });
    const wt = store.createWorktree({ repoWorkdir: '/r', worktreePath: '/w', branchName: 'b', baseSha: 'a' });
    assert.equal(wt.prNumber, null);
    assert.equal(store.updateWorktree(wt.id, { prNumber: 5 })!.prNumber, 5);
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('memory undo reports what came back and refuses a core that is too old', async () => {
  const adapter = (stdout: unknown) => new CoreCliAdapter({
    coreEntryPath: 'core.ts',
    runner: {
      async run(_bin, args) {
        assert.deepEqual(args.slice(1), ['memory', 'maintain', '--undo', '--json']);
        return { exitCode: 0, stdout: JSON.stringify(stdout), stderr: '' };
      },
    },
  });
  const restored = [{ id: 'a', title: 'A' }];
  const core = adapter({ ok: true, undone: true, restored, skipped: [] });
  assert.deepEqual((await core.undoMemoryMaintenance()).restored, restored);
  await assert.rejects(adapter({ ok: true, applied: false, actions: [] }).undoMemoryMaintenance(), /update it first/);

  const store = new AssistantStore({ dbPath: ':memory:' });
  const undo = (coreAdapter: CoreCliAdapter) => new SingleFlightTaskQueue({
    store, engine: {} as never, workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: os.tmpdir() }), coreAdapter,
  }).handleSlashCommand({
    commandName: 'memory', subcommand: 'maintain', options: { action: 'undo' }, userId: 'u', channelId: 'c',
  } as never);
  try {
    assert.match((await undo(core)).content!, /\*\*1\*\* bài học[\s\S]*`a`: A/);
    assert.match((await undo(adapter({ ok: true, undone: false }))).content!, /Chưa có/);
  } finally {
    store.close();
  }
});

test('a broken runner is rerun once and only then becomes a card', async () => {
  const rerun: number[] = [];
  const t = setup(true, { rerunFailed: async (run) => (rerun.push(run.runId), true) }, 'Error: read ECONNRESET');
  try {
    t.router.handle('proj', 'workflow_run', ci(1));
    await t.waitFor(() => t.notes.length === 1);
    assert.deepEqual([rerun, t.sent.length], [[1], 0]);
    t.router.handle('proj', 'workflow_run', ci(1, { run_attempt: 2 }));
    await t.waitFor(() => t.sent.length === 1);
    assert.deepEqual([rerun, t.edits().length], [[1], 1]);
  } finally {
    await t.close();
  }
});

test('a base branch that is red too waits for a click and is not held against the model', async () => {
  const t = setup(true, { latestConclusion: async (run) => (run.baseBranch === 'dev' ? 'failure' : null) });
  try {
    t.router.handle('proj', 'workflow_run', ci(1, { pull_requests: [{ base: { ref: 'dev' } }] }));
    await t.waitFor(() => t.sent.length === 1);
    assert.match(JSON.stringify(t.sent[0]![1]), /`dev` cũng đang đỏ/);
    assert.equal(t.edits().length, 0);
    assert.deepEqual(t.store.getCheckStats(), []);
  } finally {
    await t.close();
  }
});

test('after three fixes that stay red the next one waits; a green run starts the count again', async () => {
  const t = setup(true);
  const fail = async (n: number) => {
    const before = t.sent.length;
    t.router.handle('proj', 'workflow_run', ci(n, { head_sha: `sha${n}`, workflow_id: 7 }));
    await t.waitFor(() => t.sent.length > before);
    return JSON.stringify(t.sent.at(-1)![1]);
  };
  try {
    for (const n of [1, 2, 3]) assert.doesNotMatch(await fail(n), /CI vẫn đỏ/);
    assert.match(await fail(4), /Đã sửa 3 lần mà CI vẫn đỏ/);
    assert.equal(t.edits().length, 3);
    assert.equal(t.router.handle('proj', 'workflow_run', ci(5, { head_sha: 'sha5', workflow_id: 7, conclusion: 'success' })), 'Recorded.');
    assert.doesNotMatch(await fail(6), /CI vẫn đỏ/);
    assert.deepEqual(t.store.getCheckStats({ threadId: 't1' }), [{ model: 'unknown', source: 'ci', branches: 1, firstPass: 0, failedCommits: 5 }]);
    assert.deepEqual(t.store.getCheckStats({ threadId: 'other' }), []);
    assert.deepEqual(t.store.getCheckStats({ period: '24h', nowMs: Date.now() + 3 * 86_400_000 }), []);
  } finally {
    await t.close();
  }
});
