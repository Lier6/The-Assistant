import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadFeatureConfig } from '../src/orchestrator/features.ts';
import { commandsFromWorkflow, suggestChecks } from '../src/review/ci-commands.ts';
import { PublishGate, findLoosenedChecks, findSecrets, inspectBranch } from '../src/review/quality-gate.ts';
import { ReviewServer } from '../src/review/review-server.ts';
import { createWorktreeFollowup, reportPublishChecks } from '../src/review/worktree-followup.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

const fakeKey = `ghp_${'a1B2'.repeat(9)}`;

function setup(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-gate-'));
  const repo = path.join(root, 'repo');
  const dir = path.join(root, 'wt');
  fs.mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();
  const write = (cwd: string, tree: Record<string, string>) => {
    for (const [file, text] of Object.entries(tree)) {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), text);
    }
  };
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@example.com');
  write(repo, files);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', 'cloud/x', dir);
  const store = new AssistantStore({ dbPath: ':memory:' });
  const wt = store.createWorktree({ repoWorkdir: repo, worktreePath: dir, branchName: 'cloud/x', baseSha: git(repo, 'rev-parse', 'HEAD') });
  const close = () => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { root, repo, dir, store, wt, git, write: (tree: Record<string, string>) => write(dir, tree), close };
}

const pkg = (testScript: string) => JSON.stringify({ scripts: { test: testScript } });

test('workflow steps that fit a local checkout are kept, the rest stays with CI', () => {
  const commands = commandsFromWorkflow(`
name: CI   # comment
"on":
  push:
    branches: [main]
defaults:
  run:
    working-directory: web
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
    - uses: actions/checkout@v4
      with:
        persist-credentials: false
    - run: npm ci
    - name: Unit tests
      run: |
        npm run lint
        npm test
      working-directory: .
    - run: "npm run build"
    - name: needs a secret
      run: node e2e.js
      env:
        KEY: \${{ secrets.KEY }}
    - run: npm publish
    - run: rm -rf /srv/data
    - run: echo main only
      if: github.ref == 'refs/heads/main'
  mac:
    runs-on: macos-latest
    steps:
      - run: swift test
  db:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres
    steps:
      - run: npm run test:db
`, 'linux');
  assert.deepEqual(commands, [
    { name: 'Unit tests', run: 'npm run lint\nnpm test' },
    { name: 'npm run build', run: 'cd "web"\nnpm run build' },
  ]);
  assert.deepEqual(commandsFromWorkflow('on: [schedule]\njobs:\n  a:\n    steps:\n      - run: npm test\n', 'linux'), []);
  assert.deepEqual(commandsFromWorkflow('on: push\njobs: {{{\n  ???', 'linux'), []);
});

test('without CI the manifest scripts are used, and CI is not run twice', () => {
  const t = setup({ 'package.json': JSON.stringify({ scripts: { test: 'node t.js', lint: 'eslint .', start: 'node s.js' } }) });
  try {
    assert.deepEqual(suggestChecks(t.dir).map((c) => c.run), ['npm run lint', 'npm run test']);
    t.write({ '.github/workflows/ci.yml': 'on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n' });
    assert.deepEqual(suggestChecks(t.dir).map((c) => c.run), process.platform === 'linux' ? ['npm test', 'npm run lint'] : ['npm run lint', 'npm run test']);
    t.write({ 'package.json': pkg('echo "Error: no test specified" && exit 1') });
    fs.rmSync(path.join(t.dir, '.github'), { recursive: true });
    assert.deepEqual(suggestChecks(t.dir), []);
  } finally {
    t.close();
  }
});

test('credentials are found in added lines only, and marked fixtures pass', () => {
  const diff = (sign: string, text: string) => `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -${sign === '-' ? 1 : 0},${sign === '-' ? 1 : 0} +1,${sign === '+' ? 1 : 0} @@\n${sign}${text}\n`;
  const found = findSecrets(diff('+', `const k = '${fakeKey}';`));
  assert.deepEqual(found, [{ file: 'a.ts', line: 1, what: 'GitHub token' }]);
  assert.ok(!JSON.stringify(found).includes(fakeKey));
  assert.deepEqual(findSecrets(diff('-', fakeKey)), []);
  assert.deepEqual(findSecrets(diff('+', `'${fakeKey}' // gitleaks:allow`)), []);
  assert.deepEqual(findSecrets(diff('+', 'const token = process.env.API_TOKEN;')), []);
});

test('loosened tests are found; moved tests and ordinary code are not', () => {
  const t = setup({ 'tests/a.test.js': "test('one', () => {});\ntest('two', () => {});\n", 'src/a.js': 'let a;\n' });
  const kinds = () => {
    t.git(t.dir, 'add', '-A');
    return findLoosenedChecks(`${t.git(t.dir, 'diff', '--cached', '--no-renames', '-U0', 'main')}\n`).map((f) => `${f.file}: ${f.what}`);
  };
  try {
    t.write({ 'src/a.js': "const re = /it.skip(/;\n// test.skip('x') in prose\n", 'tests/b.test.js': "test('two', () => {});\n", 'tests/a.test.js': "test('one', () => {});\n" });
    assert.deepEqual(kinds(), []);
    t.write({ 'tests/a.test.js': "test.skip('one', () => {});\n", '.github/workflows/ci.yml': 'on: push\n' });
    fs.rmSync(path.join(t.dir, 'tests/b.test.js'));
    assert.deepEqual(kinds().sort(), [
      '.github/workflows/ci.yml: sửa workflow CI', 'tests/a.test.js: bỏ qua hoặc chỉ chạy một phần test', 'tests/a.test.js: bớt 1 test',
    ]);
  } finally {
    t.close();
  }
});

test('a failing test stops the merge, a click can override it, and build output is not committed', async () => {
  const t = setup({ 'package.json': pkg('node t.js'), 't.js': "require('fs').writeFileSync('out.txt', 'x');\nrequire('fs').writeFileSync('kept.txt', 'changed');\n", 'kept.txt': 'kept' });
  try {
    const gate = new PublishGate(60_000);
    t.write({ 'fail.js': '1', 't.js': "require('fs').writeFileSync('out.txt', 'x');\nrequire('fs').writeFileSync('kept.txt', 'changed');\nconsole.log('boom');\nprocess.exit(1);\n" });
    assert.equal((await gate.publish(t.wt, 'merge', true)).done, false, 'force without a report the person has seen changes nothing');
    const held = await gate.publish(t.wt, 'merge');
    assert.deepEqual([held.done, held.canForce], [false, true]);
    assert.match(held.message, /npm run test[\s\S]*boom/);
    assert.equal(t.git(t.dir, 'status', '--porcelain'), '', 'files written by the test are gone');
    assert.equal(fs.readFileSync(path.join(t.dir, 'kept.txt'), 'utf8'), 'kept');
    assert.ok(!fs.existsSync(path.join(t.repo, 'fail.js')));

    t.write({ 'more.js': '2' });
    assert.equal((await gate.publish(t.wt, 'merge', true)).done, false, 'a new commit needs a new check');
    const forced = await gate.publish(t.wt, 'merge', true);
    assert.equal(forced.done, true);
    assert.equal(forced.report, undefined, 'the checks did not run again');
    assert.ok(fs.existsSync(path.join(t.repo, 'more.js')));
  } finally {
    t.close();
  }
});

test('a credential blocks even when it was removed again and even with force', async () => {
  const t = setup({ 'a.txt': 'a' });
  try {
    t.write({ 'k.txt': fakeKey });
    t.git(t.dir, 'add', '.');
    t.git(t.dir, 'commit', '-qm', 'k');
    fs.rmSync(path.join(t.dir, 'k.txt'));
    const gate = new PublishGate(60_000);
    for (const force of [false, true]) {
      const held = await gate.publish(t.wt, 'merge', force);
      assert.deepEqual([held.done, held.canForce], [false, undefined]);
      assert.match(held.message, /k\.txt:1 \(GitHub token\)/);
      assert.ok(!held.message.includes(fakeKey));
    }
  } finally {
    t.close();
  }
});

test('missing packages are reported as not run, a broken import is a failure, and time runs out', async () => {
  const broken = { 't.js': "require('nope');\n" };
  const t = setup({ 'package.json': pkg('node t.js'), ...broken, 'a.txt': 'a' });
  try {
    t.write({ 'a.txt': 'b' });
    t.git(t.dir, 'commit', '-qam', 'b');
    assert.equal((await inspectBranch(t.wt, { timeoutMs: 60_000 })).checks[0]!.status, 'fail');
    t.write({ 'package.json': JSON.stringify({ scripts: { test: 'node t.js' }, dependencies: { nope: '1' } }) });
    t.git(t.dir, 'commit', '-qam', 'c');
    assert.equal((await inspectBranch(t.wt, { timeoutMs: 60_000 })).checks[0]!.status, 'skipped');
    t.write({ 't.js': 'setInterval(() => {}, 1000);\n' });
    t.git(t.dir, 'commit', '-qam', 'd');
    const slow = (await inspectBranch(t.wt, { timeoutMs: 1500 })).checks[0]!;
    assert.equal(slow.status, 'fail');
    assert.match(slow.output, /hết thời gian/);
    assert.deepEqual((await inspectBranch(t.wt, { timeoutMs: 0 })).checks, []);
  } finally {
    t.close();
  }
});

test('the review page answers 409 with the reason, records the result and offers a fix', async () => {
  const t = setup({ 'package.json': pkg('node t.js'), 't.js': '' });
  const requests: any[] = [];
  const server = new ReviewServer({
    host: '127.0.0.1', port: 0, allowPublish: true, publishCheckMs: 60_000,
    getWorktree: (id) => t.store.getWorktree(id), listSiblings: () => [], onComments: () => '',
    onChecked: (wt, report) => reportPublishChecks(t.store, { submit: async (_wt, r) => (requests.push(r), 'ok') }, wt, report),
  });
  await server.start();
  const post = async (body: object) => {
    const res = await fetch(`${server.linkFor(t.wt.id)}/merge`, {
      method: 'POST', headers: { 'x-review': '1', 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return [res.status, await res.json() as { message: string; canForce?: boolean }] as const;
  };
  try {
    t.write({ 't.js': 'process.exit(3);\n' });
    const [status, held] = await post({});
    assert.deepEqual([status, held.canForce], [409, true]);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].hold, true);
    t.write({ 't.js': '// fixed\n' });
    assert.equal((await post({}))[0], 200);
    assert.deepEqual(t.store.getCheckStats(), [{ model: 'unknown', source: 'local', branches: 1, firstPass: 0, failedCommits: 1 }]);
  } finally {
    await server.stop();
    t.close();
  }
});

test('after a task, loosened tests are pointed out once', async () => {
  const t = setup({ 'tests/a.test.js': "test('one', () => {});\n" });
  const sent: string[] = [];
  const followup = createWorktreeFollowup({
    store: t.store, adapterRegistry: {} as never, autoReview: false, send: async (_c, text) => void sent.push(text),
  });
  const run = () => followup({ worktreeId: t.wt.id, channelId: 'c', runId: 'r', workerName: 'w' });
  try {
    await run();
    assert.deepEqual(sent, []);
    t.write({ 'tests/a.test.js': "test.skip('one', () => {});\n" });
    await run();
    await run();
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /tests\/a\.test\.js/);
  } finally {
    t.close();
  }
});

test('settings: checks run for 10 minutes by default, and undo is on', () => {
  const env = { THE_ASSISTANT_REVIEW_PORT: '8790' };
  assert.equal(loadFeatureConfig(env).review!.publishCheckMs, 600_000);
  assert.equal(loadFeatureConfig({ ...env, THE_ASSISTANT_PUBLISH_CHECK_MINUTES: '0' }).review!.publishCheckMs, 0);
  assert.equal(loadFeatureConfig({}).checkpoints, true);
  assert.equal(loadFeatureConfig({ THE_ASSISTANT_CHECKPOINTS: 'false' }).checkpoints, false);
});
