import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import type { CommandRunner, WorkerAdapter } from '../src/adapters/types.ts';
import {
  TheAssistantOrchestrator,
  TaskExecutionEngine,
} from '../src/orchestrator/index.ts';
import {
  PolicyGate,
  RadarSandboxError,
  RadarSandboxManager,
  assertNoSymlinksInside,
  buildHardenedGitCloneArgs,
  loadWorkdirPolicy,
  validateGithubRadarRepoUrl,
} from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

test('RadarSandbox: validateGithubRadarRepoUrl enforces strict HTTPS GitHub allowlist', () => {
  const valid = validateGithubRadarRepoUrl('https://github.com/RuvNet/Ruflo.git');
  assert.equal(valid.owner, 'RuvNet');
  assert.equal(valid.repo, 'Ruflo');
  assert.equal(valid.normalizedUrl, 'https://github.com/RuvNet/Ruflo');
  assert.equal(valid.slug, 'ruvnet__ruflo');

  const validPlain = validateGithubRadarRepoUrl('https://github.com/acme/my-repo/');
  assert.equal(validPlain.normalizedUrl, 'https://github.com/acme/my-repo');
  assert.equal(validPlain.slug, 'acme__my-repo');

  const badUrls = [
    'file:///etc/passwd',
    'ssh://git@github.com/acme/repo.git',
    'git://github.com/acme/repo.git',
    'http://github.com/acme/repo',
    'https://gitlab.com/acme/repo',
    'https://user:pass@github.com/acme/repo',
    'https://github.com/../etc/passwd',
    'https://github.com/acme/..',
    'https://github.com/-bad/repo',
    'https://github.com/acme/repo?foo=1',
    'https://github.com/acme/repo#hash',
    'https://github.com/acme/repo\0evil',
    'https://github.com/acme/repo extra',
  ];
  for (const url of badUrls) {
    assert.throws(
      () => validateGithubRadarRepoUrl(url),
      (err: unknown) => err instanceof RadarSandboxError && err.code === 'INVALID_REPO_URL',
      `Expected INVALID_REPO_URL for "${url}"`,
    );
  }
});

test('RadarSandbox: buildHardenedGitCloneArgs disables hooks, symlinks, fsmonitor, submodules, LFS, and non-HTTPS', () => {
  const args = buildHardenedGitCloneArgs('https://github.com/acme/repo', '/tmp/sb/acme__repo');
  const joined = args.join(' ');
  assert.match(joined, /core\.hooksPath=\/dev\/null/);
  assert.match(joined, /core\.symlinks=false/);
  assert.match(joined, /core\.fsmonitor=false/);
  assert.match(joined, /submodule\.recurse=false/);
  assert.match(joined, /filter\.lfs\.smudge=/);
  assert.match(joined, /protocol\.allow=never/);
  assert.match(joined, /protocol\.https\.allow=always/);
  assert.ok(args.includes('--depth=1'));
  assert.ok(args.includes('--single-branch'));
  assert.ok(args.includes('--no-tags'));
  assert.ok(args.includes('--no-recurse-submodules'));
  assert.ok(args.includes('--filter=blob:limit=1m'));
  assert.ok(args.includes('--'));

  const noFilterArgs = buildHardenedGitCloneArgs('https://github.com/acme/repo', '/tmp/sb/acme__repo', { useBlobFilter: false });
  assert.equal(noFilterArgs.includes('--filter=blob:limit=1m'), false);
});

test('RadarSandboxManager: clones cleanly, blocks symlinks, enforces LRU cap & TTL, and blocks outside removals', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-sb-unit-'));
  const sandboxRoot = path.join(tmpDir, 'sandboxes');
  const outsideDir = path.join(tmpDir, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'keep.txt'), 'safe', 'utf8');

  let clockMs = 1_700_000_000_000;
  let injectSymlink = false;
  const cloneCalls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];

  const mockRunner: CommandRunner = {
    async run(_bin, args, opts) {
      cloneCalls.push({ args, env: opts?.env });
      const targetDir = args[args.length - 1];
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'README.md'), '# Fake Repo\n', 'utf8');
      if (injectSymlink) {
        fs.symlinkSync(outsideDir, path.join(targetDir, 'escape-link'));
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };

  const mgr = new RadarSandboxManager({
    sandboxRoot,
    maxSandboxes: 2,
    ttlHours: 24,
    runner: mockRunner,
    nowFn: () => clockMs,
  });

  try {
    // 1) Normal clone uses sanitized env (no secret tokens)
    const prevToken = process.env.DISCORD_BOT_TOKEN;
    process.env.DISCORD_BOT_TOKEN = 'SECRET_SHOULD_NOT_LEAK_TO_GIT';
    let sb1;
    try {
      sb1 = await mgr.prepareSandbox({ repoFullName: 'acme/one' });
    } finally {
      if (prevToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
      else process.env.DISCORD_BOT_TOKEN = prevToken;
    }
    assert.equal(sb1.reused, false);
    assert.equal(sb1.slug, 'acme__one');
    assert.ok(fs.existsSync(path.join(sb1.sandboxPath, 'README.md')));
    assert.equal(cloneCalls[0].env?.GIT_TERMINAL_PROMPT, '0');
    assert.equal(cloneCalls[0].env?.DISCORD_BOT_TOKEN, undefined);

    // 2) Reuses existing valid sandbox
    clockMs += 1_000;
    const sb1Reuse = await mgr.prepareSandbox({ repoFullName: 'acme/one' });
    assert.equal(sb1Reuse.reused, true);
    assert.equal(cloneCalls.length, 1);

    // 3) Second repo fits within cap=2; third repo evicts oldest (acme__one)
    clockMs += 1_000;
    const sb2 = await mgr.prepareSandbox({ repoFullName: 'acme/two' });
    assert.equal(fs.existsSync(sb1.sandboxPath), true);
    assert.equal(fs.existsSync(sb2.sandboxPath), true);

    clockMs += 1_000;
    const sb3 = await mgr.prepareSandbox({ repoFullName: 'acme/three' });
    assert.equal(fs.existsSync(sb1.sandboxPath), false);
    assert.equal(fs.existsSync(sb2.sandboxPath), true);
    assert.equal(fs.existsSync(sb3.sandboxPath), true);

    // 4) Symlink inside cloned untrusted repo fails closed & cleans up tmp dir
    injectSymlink = true;
    await assert.rejects(
      () => mgr.prepareSandbox({ repoFullName: 'acme/evil-sym' }),
      (err: unknown) => err instanceof RadarSandboxError && err.code === 'SANDBOX_SYMLINK_BLOCKED',
    );
    injectSymlink = false;
    assert.doesNotThrow(() => assertNoSymlinksInside(tmpDir));

    // 5) Refuse removeSandbox outside sandboxRoot
    assert.throws(
      () => mgr.removeSandbox(outsideDir),
      (err: unknown) => err instanceof RadarSandboxError && err.code === 'SANDBOX_OUTSIDE_ROOT',
    );
    assert.equal(fs.existsSync(path.join(outsideDir, 'keep.txt')), true);

    // 6) TTL expiration cleanup removes expired sandboxes
    clockMs += 25 * 3_600_000;
    const cleaned = mgr.cleanupSandboxes({ removeAll: false });
    assert.equal(cleaned.remaining, 0);
    assert.ok(cleaned.removed.includes('acme__two'));
    assert.ok(cleaned.removed.includes('acme__three'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TaskExecutionEngine: allows radarSandboxRoot ONLY for mode=plan AND taskSource=hot-repo-radar', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-engine-guard-'));
  const workspace = path.join(tmpDir, 'ws');
  const sandboxRoot = path.join(tmpDir, 'radar-sandbox');
  const repoSandbox = path.join(sandboxRoot, 'acme__demo');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(repoSandbox, { recursive: true });

  const store = new AssistantStore({ dbPath: ':memory:' });
  const orchestrator = new TheAssistantOrchestrator({
    store,
    policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
  });

  const observedCwds: string[] = [];
  const fakeWorker: WorkerAdapter = {
    name: 'agy-cli',
    async execute(task) {
      observedCwds.push(task.cwd ?? '');
      return {
        adapter: 'agy-cli',
        exitCode: 0,
        durationMs: 5,
        handoff: {
          schemaVersion: 1,
          source: 'agy-cli',
          status: 'ok',
          summary: 'Read-only inspection ok',
          touchedFiles: [],
          commands: [],
          actions: [{ kind: 'read', target: 'README.md' }],
          verifyStatus: 'SKIPPED',
          done: true,
        },
      };
    },
  };

  const engine = new TaskExecutionEngine({
    store,
    orchestrator,
    adapterRegistry: new AdapterRegistry({ adapters: { agy: fakeWorker } }),
    workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspace }),
    radarSandboxRoot: sandboxRoot,
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
  });

  try {
    // Allowed: plan + allowEdits=false + taskSource='hot-repo-radar'
    const okRes = await engine.executeTask({
      prompt: 'Inspect repo',
      workdir: repoSandbox,
      mode: 'plan',
      allowEdits: false,
      taskSource: 'hot-repo-radar',
    });
    assert.equal(okRes.isolation, 'none');
    assert.equal(observedCwds[0], fs.realpathSync(repoSandbox));

    // Blocked: turbo mode inside radarSandboxRoot
    await assert.rejects(
      () => engine.executeTask({
        prompt: 'Mutate repo',
        workdir: repoSandbox,
        mode: 'turbo',
        allowEdits: true,
        taskSource: 'hot-repo-radar',
      }),
      /outside/i,
    );

    // Blocked: accept-edits mode inside radarSandboxRoot
    await assert.rejects(
      () => engine.executeTask({
        prompt: 'Edit repo',
        workdir: repoSandbox,
        mode: 'accept-edits',
        allowEdits: true,
        taskSource: 'hot-repo-radar',
      }),
      /outside/i,
    );

    // Blocked: wrong taskSource even in plan mode
    await assert.rejects(
      () => engine.executeTask({
        prompt: 'Inspect repo via discord',
        workdir: repoSandbox,
        mode: 'plan',
        allowEdits: false,
        taskSource: 'discord',
      }),
      /outside/i,
    );
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
