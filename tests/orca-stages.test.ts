import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { GenericCliAdapter, loadGenericCliSpecs } from '../src/adapters/generic-cli-adapter.ts';
import { defaultWorktreeRoot, loadFeatureConfig } from '../src/orchestrator/features.ts';
import { buildTaskLock, locksConflict } from '../src/orchestrator/task-locks.ts';
import { PreExecGate, inspectPreExec, type PreExecRequest } from '../src/policy/preexec-gate.ts';
import { ReviewServer, renderDiffRows } from '../src/review/review-server.ts';
import { AssistantStore, type WorktreeRecord } from '../src/store/sqlite-store.ts';

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), name));
const CLIENT = fileURLToPath(new URL('../src/policy/preexec-client.ts', import.meta.url));

test('locks: separate checkouts run together; same dir, nested dir, thread and radar do not', () => {
  const lock = (workdir: string, threadId: string | null, isolation: 'none' | 'worktree' = 'none', source = 'discord') =>
    buildTaskLock({ workdir, threadId, isolation, source });
  assert.equal(locksConflict(lock('/a/x', '1'), lock('/a/y', '2')), false);
  assert.equal(locksConflict(lock('/a', '1'), lock('/a/y', '2')), true);
  assert.equal(locksConflict(lock('/a/x', '1'), lock('/a/x', '2')), true);
  assert.equal(locksConflict(lock('/a/x', '1', 'worktree'), lock('/a/x', '2', 'worktree')), false);
  assert.equal(locksConflict(lock('/a/x', '1', 'worktree'), lock('/a/y', '1', 'worktree')), true);
  // Fan-out and decomposed subtasks in isolated worktrees run in parallel even in the same thread.
  assert.equal(locksConflict(lock('/a/x', '1', 'worktree', 'discord:fanout'), lock('/a/x', '1', 'worktree', 'discord:fanout')), false);
  assert.equal(locksConflict(lock('/a/x', '1', 'worktree', 'discord:subtask'), lock('/a/x', '1', 'worktree', 'discord:subtask')), false);
  assert.equal(locksConflict(lock('/a/x', '1', 'none', 'discord:subtask'), lock('/a/x', '1', 'none', 'discord:subtask')), true);
  assert.equal(locksConflict(lock('/a/x', null, 'worktree', 'hot_repo_chat'), lock('/b', null)), true);
});

test('claimNextQueuedTask honours the slot limit and the claim filter', () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const add = (workdir: string) => store.enqueueTask({
      prompt: 'p', workdir, mode: 'plan', source: 'discord', requestedBy: 'u',
    });
    const [a, b, c] = [add('/a'), add('/b'), add('/c')];
    assert.equal(store.claimNextQueuedTask()!.id, a.id);
    assert.equal(store.claimNextQueuedTask(), null, 'default stays single-flight');
    assert.equal(store.claimNextQueuedTask(undefined, { maxRunning: 2, canClaim: (t) => t.id !== b.id })!.id, c.id);
    assert.equal(store.claimNextQueuedTask(undefined, { maxRunning: 2 }), null);
  } finally {
    store.close();
  }
});

test('pre-exec policy flags dangerous commands only (including absolute paths and script deletions)', () => {
  for (const command of [
    'rm -rf build',
    '/bin/rm -rf build',
    '/usr/bin/git push origin x',
    '/usr/bin/sudo ls',
    'cat .env',
    'python3 -c "import os; os.remove(\'x\')"',
    'python3 -c "import shutil; shutil.rmtree(\'build\')"',
    'node -e "require(\'fs\').rmSync(\'x\', { recursive: true })"',
    'node -e "fs.unlinkSync(\'x\')"',
    'find . -name "*.tmp" -delete',
    'shred -u secret.txt',
  ]) {
    assert.ok(inspectPreExec({ command }).length > 0, command);
  }
  for (const command of ['npm test', 'git status', 'systemctl is-active nginx', 'python3 app.py', 'node server.js']) {
    assert.deepEqual(inspectPreExec({ command }), [], command);
  }
  assert.ok(inspectPreExec({ path: '/x/.env' }).length > 0);
});

test('gate holds a dangerous hook call until decided; agy hook, shell/interpreter shims and suppression work', async () => {
  const shimDir = tmp('gate-');
  const agyPluginDir = tmp('gate-agy-plugin-');
  const requests: PreExecRequest[] = [];
  let approve = true;
  const gate: PreExecGate = new PreExecGate({
    targets: ['claude', 'agy', 'codex'],
    shimDir,
    agyPluginDir,
    timeoutMs: 5000,
    onRequest: async (request) => {
      requests.push(request);
      setImmediate(() => gate.decide(request.id, approve, 'tester'));
    },
  });
  await gate.start();
  const env = gate.workerEnv('run_1', process.env, 'agy');
  const hook = (toolInput: Record<string, unknown>, hookEnv = env) => new Promise<number>((resolve) => {
    const child = execFile(process.execPath, [CLIENT, '--hook'], { env: hookEnv }, (err) => {
      resolve(err ? Number(err.code) : 0);
    });
    child.stdin!.end(JSON.stringify({ tool_name: 'Bash', tool_input: toolInput }));
  });
  const agyHook = (toolCall: Record<string, unknown>, hookEnv = env) => new Promise<{ code: number; json: { decision: string; reason?: string } }>((resolve, reject) => {
    const child = execFile(process.execPath, [CLIENT, '--agy-hook'], { env: hookEnv }, (err, stdout) => {
      try {
        resolve({ code: err ? Number(err.code) : 0, json: JSON.parse(stdout.trim()) });
      } catch (e) {
        reject(e);
      }
    });
    child.stdin!.end(JSON.stringify({ toolCall }));
  });
  try {
    // agy plugin files written on start
    assert.ok(fs.existsSync(path.join(agyPluginDir, 'plugin.json')));
    assert.ok(fs.existsSync(path.join(agyPluginDir, 'hooks.json')));

    // Claude hook
    assert.equal(await hook({ command: 'ls' }), 0);
    assert.equal(requests.length, 0);
    assert.equal(await hook({ command: 'rm -rf build' }), 0);
    approve = false;
    assert.equal(await hook({ command: 'chmod 777 /tmp/foo' }), 2);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].runId, 'run_1');
    assert.equal(await hook({ command: 'ls' }, { ...env, THE_ASSISTANT_GATE_TOKEN: 'wrong' }), 2);
    assert.equal(await hook({ command: 'ls' }, { ...env, THE_ASSISTANT_GATE_URL: '' }), 2);

    // Native agy hook: always exits 0 with valid JSON decision
    const agySafe = await agyHook({ name: 'run_command', args: { CommandLine: 'git status' } });
    assert.equal(agySafe.code, 0);
    assert.equal(agySafe.json.decision, 'allow');

    const agyDenyCmd = await agyHook({ name: 'run_command', args: { CommandLine: '/bin/rm -rf /tmp/non-agy-dir' } });
    assert.equal(agyDenyCmd.code, 0);
    assert.equal(agyDenyCmd.json.decision, 'deny');

    const agyDenyEnv = await agyHook({ name: 'read_file', args: { Path: '/repo/.env' } });
    assert.equal(agyDenyEnv.code, 0);
    assert.equal(agyDenyEnv.json.decision, 'deny');

    // Interactive agy outside daemon (no GATE_URL) stays inert allow
    const agyNoGate = await agyHook({ name: 'run_command', args: { CommandLine: 'rm -rf build' } }, { ...env, THE_ASSISTANT_GATE_URL: '' });
    assert.equal(agyNoGate.code, 0);
    assert.equal(agyNoGate.json.decision, 'allow');

    if (process.platform !== 'win32') {
      assert.ok(env.PATH!.startsWith(shimDir));
      assert.ok(env.SHELL && env.SHELL.startsWith(shimDir), 'SHELL should point to shim');
      const victim = path.join(shimDir, 'victim.txt');
      fs.writeFileSync(victim, 'keep');
      const code = await new Promise<number>((resolve) => {
        execFile(path.join(shimDir, 'rm'), [victim], { env }, (err) => resolve(err ? Number(err.code) : 0));
      });
      assert.equal(code, 126);
      assert.ok(fs.existsSync(victim));

      // Shell shim intercepts absolute-path /bin/rm
      const bashCode = await new Promise<number>((resolve) => {
        execFile(path.join(shimDir, 'bash'), ['-lc', `/bin/rm ${victim}`], { env }, (err) => resolve(err ? Number(err.code) : 0));
      });
      assert.equal(bashCode, 126);
      assert.ok(fs.existsSync(victim));

      // Interpreter shims block inline deletions while allowing safe scripts
      const pyShim = path.join(shimDir, 'python3');
      if (fs.existsSync(pyShim)) {
        const pyDenied = await new Promise<number>((resolve) => {
          execFile(pyShim, ['-c', `import os; os.remove(${JSON.stringify(victim)})`], { env }, (err) => resolve(err ? Number(err.code) : 0));
        });
        assert.equal(pyDenied, 126);
        assert.ok(fs.existsSync(victim));
      }

      const nodeShim = path.join(shimDir, 'node');
      if (fs.existsSync(nodeShim)) {
        const nodeDenied = await new Promise<number>((resolve) => {
          execFile(nodeShim, ['-e', `require('fs').rmSync(${JSON.stringify(victim)})`], { env }, (err) => resolve(err ? Number(err.code) : 0));
        });
        assert.equal(nodeDenied, 126);
        assert.ok(fs.existsSync(victim));

        const nodeSafe = await new Promise<number>((resolve) => {
          execFile(nodeShim, ['-e', 'process.exit(0)'], { env }, (err) => resolve(err ? Number(err.code) : 0));
        });
        assert.equal(nodeSafe, 0);
      }

      // Duplicate suppression: approving outer bash -lc suppresses inner rm prompt
      approve = true;
      const beforeSuppress = requests.length;
      const target2 = path.join(shimDir, 'victim2.txt');
      fs.writeFileSync(target2, 'temp');
      const suppressCode = await new Promise<number>((resolve) => {
        execFile(path.join(shimDir, 'bash'), ['-lc', `rm ${target2}`], { env }, (err) => resolve(err ? Number(err.code) : 0));
      });
      assert.equal(suppressCode, 0);
      assert.equal(requests.length, beforeSuppress + 1, 'inner rm should not trigger a second Discord prompt');
    }
    assert.match(gate.claudeSettingsJson(), /PreToolUse/);
  } finally {
    await gate.stop();
    assert.equal(fs.existsSync(path.join(agyPluginDir, 'hooks.json')), false, 'agy plugin hooks cleaned up on stop');
    fs.rmSync(shimDir, { recursive: true, force: true });
    fs.rmSync(agyPluginDir, { recursive: true, force: true });
  }
});

test('review server: signed link, CSRF header, comments, merge gate and GitHub webhook', async () => {
  const repo = tmp('review-repo-');
  const wtDir = path.join(tmp('review-wt-'), 'wt');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-qm', 'init');
  const baseSha = git(repo, 'rev-parse', 'HEAD').trim();
  git(repo, 'worktree', 'add', '-q', '-b', 'cloud/x', wtDir);
  fs.writeFileSync(path.join(wtDir, 'a.txt'), 'one\n<two>\n');
  fs.writeFileSync(path.join(wtDir, '.env'), 'SECRET_VALUE=1\n');

  const wt = {
    id: 'wt1', status: 'active', worktreePath: wtDir, repoWorkdir: repo, branchName: 'cloud/x', baseSha, harness: null,
  } as WorktreeRecord;
  const seen: string[] = [];
  const tasks: number[] = [];
  const options = {
    host: '127.0.0.1',
    port: 0,
    getWorktree: (id: string) => (id === 'wt1' ? wt : null),
    listSiblings: () => [],
    onComments: (_wt: WorktreeRecord, comments: Array<{ text: string }>) => {
      seen.push(...comments.map((c) => c.text));
      return 'queued';
    },
    github: {
      secret: 's3',
      repos: new Map([['o/r', 'proj']]),
      label: 'assistant',
      onTask: (req: { number: number }) => {
        tasks.push(req.number);
        return 'task_1';
      },
    },
  };
  const server = new ReviewServer(options);
  const publishing = new ReviewServer({ ...options, allowPublish: true, github: undefined });
  await server.start();
  await publishing.start();
  try {
    const link = server.linkFor('wt1');
    const page = await (await fetch(link)).text();
    assert.match(page, /&lt;two&gt;/);
    assert.ok(!page.includes('SECRET_VALUE'));
    assert.equal((await fetch(link.slice(0, -1) + (link.endsWith('0') ? '1' : '0'))).status, 404);

    const post = (url: string, body: unknown, headers: Record<string, string> = { 'x-review': '1' }) =>
      fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    const comments = { comments: [{ file: 'a.txt', line: '2', text: 'fix this' }] };
    assert.equal((await post(`${link}/comment`, comments, {})).status, 405);
    assert.equal((await post(`${link}/comment`, comments)).status, 200);
    assert.deepEqual(seen, ['fix this']);
    assert.equal((await post(`${link}/merge`, {})).status, 403);

    const busy = new ReviewServer({
      ...options,
      allowPublish: true,
      github: undefined,
      withPublishLock: async () => {
        throw new Error('A task is still using this thread or repository.');
      },
    });
    await busy.start();
    const refused = await post(`${busy.linkFor('wt1')}/merge`, {});
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /still using/);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'one\n');
    await busy.stop();

    const merged = await post(`${publishing.linkFor('wt1')}/merge`, {});
    assert.equal(merged.status, 200, await merged.clone().text());
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'one\n<two>\n');
    assert.equal(fs.existsSync(path.join(repo, '.env')), false);

    const hookUrl = new URL('/github', link).href;
    const payload = JSON.stringify({
      action: 'labeled', label: { name: 'assistant' }, repository: { full_name: 'O/R' }, issue: { number: 7 },
    });
    const sign = `sha256=${crypto.createHmac('sha256', 's3').update(payload).digest('hex')}`;
    const send = (signature: string) => fetch(hookUrl, {
      method: 'POST', headers: { 'x-github-event': 'issues', 'x-hub-signature-256': signature }, body: payload,
    });
    assert.equal((await send('sha256=00')).status, 401);
    assert.equal((await send(sign)).status, 200);
    assert.deepEqual(tasks, [7]);
  } finally {
    await server.stop();
    await publishing.stop();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(wtDir), { recursive: true, force: true });
  }
});

test('renderDiffRows numbers old and new lines', () => {
  const html = renderDiffRows('diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -3,2 +3,2 @@\n x\n-y\n+z\n');
  assert.match(html, /data-n="3"/);
  assert.match(html, /data-n="-4"/);
  assert.match(html, /data-n="4"/);
});

test('generic CLI adapter: validated spec, read-only refused without planArgs', async () => {
  const dir = tmp('cli-');
  const file = path.join(dir, 'cli.json');
  fs.writeFileSync(file, JSON.stringify([{ name: 'echoer', bin: 'echoer', editArgs: ['run'], modelFlag: '-m' }]));
  const [spec] = loadGenericCliSpecs(file);
  const calls: string[][] = [];
  const adapter = new GenericCliAdapter(spec, {
    runner: {
      async run(_bin, args) {
        calls.push([...args]);
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            status: 'ok', summary: 'done', verifyStatus: 'PASS', touchedFiles: [], commands: [], actions: [],
          }),
        };
      },
    },
  });
  await assert.rejects(adapter.execute({ runId: 'r', prompt: 'p' }), /planArgs/);
  const res = await adapter.execute({ runId: 'r', prompt: 'p', mode: 'turbo', allowEdits: true, model: 'm1' });
  assert.equal(res.handoff.summary, 'done');
  assert.deepEqual(calls, [['run', '-m', 'm1']]);
  fs.writeFileSync(file, JSON.stringify([{ name: 'claude', bin: 'x' }]));
  assert.throws(() => loadGenericCliSpecs(file), /reserved/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('feature config has safe defaults and the default worktree root avoids git checkouts', () => {
  const off = loadFeatureConfig({});
  assert.equal(off.maxConcurrentTasks, 2);
  assert.deepEqual(off.preExecTargets, ['claude', 'agy', 'codex']);
  assert.equal(off.turboRequiresWorktree, 'auto');
  assert.deepEqual(loadFeatureConfig({ THE_ASSISTANT_PREEXEC_GATE: 'off' }).preExecTargets, []);
  assert.equal(loadFeatureConfig({ THE_ASSISTANT_TURBO_REQUIRE_WORKTREE: 'false' }).turboRequiresWorktree, false);
  assert.equal(off.review, undefined);
  assert.equal(off.autoReview, false);
  assert.throws(() => loadFeatureConfig({ THE_ASSISTANT_GITHUB_SECRET: 'x' }), /REVIEW_PORT/);
  assert.deepEqual(loadFeatureConfig({ THE_ASSISTANT_WORKTREE_LINK: 'node_modules,../x,.git' }).worktreeLinkPaths, ['node_modules']);

  const dir = tmp('root-');
  assert.equal(defaultWorktreeRoot(dir), path.join(dir, '.worktrees'));
  fs.mkdirSync(path.join(dir, '.git'));
  assert.equal(defaultWorktreeRoot(dir), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});
