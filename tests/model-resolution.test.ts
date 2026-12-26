import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AdapterError,
  AdapterRegistry,
  AgyCliAdapter,
  CoreCliAdapter,
  normalizeAgyEffort,
  parseAgyModelsOutput,
  resolveAgyModelSelection,
  type CommandRunOptions,
  type CommandRunResult,
  type CommandRunner,
} from '../src/adapters/index.ts';
import { TheAssistantOrchestrator, TaskExecutionEngine } from '../src/orchestrator/index.ts';
import { PolicyGate, loadWorkdirPolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

const SYNTHETIC_MODELS_STDOUT = [
  '\x1b[2K\r⠋ Fetching available models...',
  'alpha-model-high\tAlpha Model (High)',
  'alpha-model-xhigh\tAlpha Model (XHigh)',
  'alpha-model-medium\tAlpha Model (Medium)',
  'alpha-model-low\tAlpha Model (Low)',
  'beta-model-medium\tBeta Model (Medium)',
  'beta-model-medium\tBeta Model Duplicate (Medium)',
  'gamma-orchestrator\tGamma Orchestrator',
  'line-without-tab-should-be-skipped',
  '',
].join('\n');

function okResultJson(summary = 'ok'): string {
  return JSON.stringify({
    type: 'result',
    handoff: {
      status: 'ok',
      summary,
      touchedFiles: [],
      commands: [],
      verifyStatus: 'PASS',
      done: true,
    },
  });
}

function mockRunner(
  handler: (bin: string, args: readonly string[], opts?: CommandRunOptions) => CommandRunResult,
): {
  runner: CommandRunner;
  calls: Array<{ bin: string; args: readonly string[]; opts?: CommandRunOptions }>;
} {
  const calls: Array<{ bin: string; args: readonly string[]; opts?: CommandRunOptions }> = [];
  const runner: CommandRunner = {
    async run(bin, args, opts) {
      calls.push({ bin, args, opts });
      return handler(bin, args, opts);
    },
  };
  return { runner, calls };
}

test('parseAgyModelsOutput strips ANSI/spinner/header, parses <slug><TAB><display name>, and deduplicates slugs', () => {
  const entries = parseAgyModelsOutput(SYNTHETIC_MODELS_STDOUT);
  assert.deepEqual(entries, [
    { slug: 'alpha-model-high', displayName: 'Alpha Model (High)' },
    { slug: 'alpha-model-xhigh', displayName: 'Alpha Model (XHigh)' },
    { slug: 'alpha-model-medium', displayName: 'Alpha Model (Medium)' },
    { slug: 'alpha-model-low', displayName: 'Alpha Model (Low)' },
    { slug: 'beta-model-medium', displayName: 'Beta Model (Medium)' },
    { slug: 'gamma-orchestrator', displayName: 'Gamma Orchestrator' },
  ]);
});

test('AgyCliAdapter resolves direct core model slugs via cached catalog, passes sanitized env, and omits --model only when empty', async () => {
  let now = 1_000_000;
  const { runner, calls } = mockRunner((_bin, args) => {
    if (args[0] === 'models') {
      return { exitCode: 0, stdout: SYNTHETIC_MODELS_STDOUT, stderr: '' };
    }
    return { exitCode: 0, stdout: okResultJson('direct model ok'), stderr: '' };
  });

  const adapter = new AgyCliAdapter({
    preflightUsage: false,
    modelsCacheTtlMs: 60_000,
    nowFn: () => now,
    env: {
      HOME: '/var/lib/the-assistant',
      PATH: '/usr/bin',
      DISCORD_BOT_TOKEN: 'should-be-stripped',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    },
    runner,
  });

  // 1) Empty / whitespace model skips `agy models` and omits --model
  const emptyRes = await adapter.execute({
    runId: 'r_empty_model',
    prompt: 'default check',
    model: '   ',
    effort: 'medium',
  });
  assert.equal(emptyRes.resolvedModel, undefined);
  assert.equal(emptyRes.modelResolutionSource, 'none');
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].args.includes('--model'));
  assert.equal(calls[0].args[calls[0].args.indexOf('--effort') + 1], 'medium');

  // 2) Concrete slug matches catalog -> resolves display name, omits --effort on suffixed display name
  const first = await adapter.execute({
    runId: 'r_direct_1',
    prompt: 'plan check',
    model: 'alpha-model-medium',
    effort: 'medium',
  });
  assert.equal(first.resolvedModel, 'Alpha Model (Medium)');
  assert.equal(first.modelResolutionSource, 'catalog_direct');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1].args, ['models']);
  assert.equal(calls[1].opts?.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
  assert.equal(calls[1].opts?.env?.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(calls[1].opts?.env?.DISCORD_BOT_TOKEN, undefined);
  assert.equal(calls[1].opts?.env?.DBUS_SESSION_BUS_ADDRESS, undefined);
  assert.equal(calls[2].args[calls[2].args.indexOf('--model') + 1], 'Alpha Model (Medium)');
  assert.ok(!calls[2].args.includes('--effort'), 'Parenthesized suffix must omit --effort');

  // 3) Second call within cache TTL reuses cached catalog (does NOT re-run `agy models`)
  now += 5_000;
  const second = await adapter.execute({
    runId: 'r_direct_2',
    prompt: 'second check',
    model: 'alpha-model-low',
  });
  assert.equal(second.resolvedModel, 'Alpha Model (Low)');
  assert.equal(second.modelResolutionSource, 'catalog_direct');
  assert.equal(calls.length, 4);
  assert.equal(calls[3].args[calls[3].args.indexOf('--model') + 1], 'Alpha Model (Low)');

  // 4) After TTL expires, refreshes `agy models`
  now += 61_000;
  const third = await adapter.execute({
    runId: 'r_direct_3',
    prompt: 'third check',
    model: 'gamma-orchestrator',
    effort: 'high',
  });
  assert.equal(third.resolvedModel, 'Gamma Orchestrator');
  assert.equal(third.modelResolutionSource, 'catalog_direct');
  assert.equal(calls.length, 6);
  assert.deepEqual(calls[4].args, ['models']);
  assert.equal(calls[5].args[calls[5].args.indexOf('--model') + 1], 'Gamma Orchestrator');
  assert.ok(!calls[5].args.includes('--effort'), 'Orchestrator model must omit --effort');
});

test('resolveAgyModelSelection and AgyCliAdapter pass through non-catalog models verbatim and fail closed on real agy errors', async () => {
  const catalog = parseAgyModelsOutput(SYNTHETIC_MODELS_STDOUT);

  assert.deepEqual(resolveAgyModelSelection({ requestedModel: undefined, catalog }), {
    source: 'none',
  });
  assert.deepEqual(resolveAgyModelSelection({ requestedModel: '   ', catalog }), {
    source: 'none',
  });
  assert.deepEqual(resolveAgyModelSelection({ requestedModel: 'alpha-model-high', catalog }), {
    requestedModel: 'alpha-model-high',
    resolvedModel: 'Alpha Model (High)',
    source: 'catalog_direct',
  });
  assert.deepEqual(resolveAgyModelSelection({ requestedModel: 'custom-direct-slug', catalog }), {
    requestedModel: 'custom-direct-slug',
    resolvedModel: 'custom-direct-slug',
    source: 'direct_explicit',
  });
  assert.deepEqual(resolveAgyModelSelection({ requestedModel: 'custom-direct-slug', catalog: null }), {
    requestedModel: 'custom-direct-slug',
    resolvedModel: 'custom-direct-slug',
    source: 'direct_explicit',
  });

  // Real agy CLI rejection for an invalid model must fail closed (never drop --model and retry).
  const invalidModelMock = mockRunner((_bin, args) => {
    if (args[0] === 'models') {
      return { exitCode: 0, stdout: SYNTHETIC_MODELS_STDOUT, stderr: '' };
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: 'Error: model "nonexistent-model" is not available for this account',
    };
  });
  const adapter = new AgyCliAdapter({
    preflightUsage: false,
    runner: invalidModelMock.runner,
  });
  await assert.rejects(
    () =>
      adapter.execute({
        runId: 'r_bad_model',
        prompt: 'check invalid model',
        model: 'nonexistent-model',
      }),
    (err: unknown) => err instanceof AdapterError && err.code === 'CLI_FAILED',
  );
  assert.equal(invalidModelMock.calls.length, 2);
  assert.equal(
    invalidModelMock.calls[1].args[invalidModelMock.calls[1].args.indexOf('--model') + 1],
    'nonexistent-model',
  );

  // CLI check-env --json no longer validates or reports AGY_MODEL_MAP_*
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-check-env-'));
  try {
    const cliPath = path.resolve('bin/the-assistant.ts');
    const check = spawnSync(process.execPath, [cliPath, 'check-env', '--json'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        DISCORD_BOT_TOKEN: '123456789012345678901234567890',
        DISCORD_CHANNEL_ID: '123456789012345678',
        DISCORD_ALLOWED_USER_IDS: '123456789012345678',
        THE_ASSISTANT_WORKDIR: tmpDir,
        AGY_CLI_BIN: process.execPath,
      },
    });
    assert.equal(check.status, 0, check.stdout + check.stderr);
    const parsed = JSON.parse(check.stdout) as { ok: boolean; execution: Record<string, unknown> };
    assert.equal(parsed.ok, true);
    assert.equal('modelMapSource' in parsed.execution, false);
    assert.equal('modelMapCount' in parsed.execution, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AgyCliAdapter fails fast with AUTH_REQUIRED on agy models auth error, and passes model directly on transient catalog failure', async () => {
  const authMock = mockRunner(() => ({
    exitCode: 1,
    stdout: '',
    stderr: "Please sign in. Run 'agy login'.",
  }));
  const authAdapter = new AgyCliAdapter({ preflightUsage: false, runner: authMock.runner });
  await assert.rejects(
    () => authAdapter.execute({ runId: 'r_models_auth', prompt: 'hi', model: 'alpha-model-medium' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'AUTH_REQUIRED',
  );
  assert.equal(authMock.calls.length, 1);

  // Transient `agy models` failure -> passes the requested model directly to --model (and honors effort suffix).
  const transientMock = mockRunner((_bin, args) => {
    if (args[0] === 'models') {
      return { exitCode: 1, stdout: '', stderr: 'temporary network error' };
    }
    return { exitCode: 0, stdout: okResultJson('ok with direct model'), stderr: '' };
  });
  const transientAdapter = new AgyCliAdapter({
    preflightUsage: false,
    runner: transientMock.runner,
  });
  const resDirect = await transientAdapter.execute({
    runId: 'r_transient_direct',
    prompt: 'hi',
    model: 'alpha-model-medium',
    effort: 'medium',
  });
  assert.equal(resDirect.resolvedModel, 'alpha-model-medium');
  assert.equal(resDirect.modelResolutionSource, 'direct_explicit');
  assert.equal(
    transientMock.calls[1].args[transientMock.calls[1].args.indexOf('--model') + 1],
    'alpha-model-medium',
  );
  assert.ok(!transientMock.calls[1].args.includes('--effort'));
});

test('normalizeAgyEffort handles parenthesized suffixes, hyphenated suffixes, and whitespace-only effort', async () => {
  for (const label of [
    'Alpha Model (Low)',
    'Alpha Model (Medium)',
    'Alpha Model (High)',
    'Alpha Model (XHigh)',
    'alpha-model-medium',
    'alpha-model-xhigh',
  ]) {
    const out = normalizeAgyEffort('medium', label);
    assert.equal(out.modelHasEffortSuffix, true, label);
    assert.equal(out.omittedDueToModelSuffix, true, label);
  }

  for (const blank of [undefined, '', '   ', '\t\n']) {
    const out = normalizeAgyEffort(blank, 'Gamma Orchestrator');
    assert.equal(out.effort, undefined);
    assert.equal(out.omittedDueToModelSuffix, false);
  }

  const kept = normalizeAgyEffort('  HIGH ', 'Gamma Model');
  assert.deepEqual(kept, {
    effort: 'high',
    modelHasEffortSuffix: false,
    omittedDueToModelSuffix: false,
  });

  const orchOmitted = normalizeAgyEffort('  HIGH ', 'Gamma Orchestrator');
  assert.deepEqual(orchOmitted, {
    effort: 'high',
    modelHasEffortSuffix: false,
    omittedDueToModelSuffix: false,
    isOrchestratorModel: true,
    omittedDueToOrchestrator: true,
  });

  // Ensure whitespace-only effort is never forwarded to stream-json CLI args.
  const { runner, calls } = mockRunner((_bin, args) => {
    if (args[0] === 'models') {
      return { exitCode: 0, stdout: SYNTHETIC_MODELS_STDOUT, stderr: '' };
    }
    return { exitCode: 0, stdout: okResultJson('blank effort ok'), stderr: '' };
  });
  const adapter = new AgyCliAdapter({
    preflightUsage: false,
    defaultEffort: '   ',
    runner,
  });
  await adapter.execute({
    runId: 'r_blank_effort',
    prompt: 'hi',
    model: 'gamma-orchestrator',
  });
  assert.equal(calls[1].args[calls[1].args.indexOf('--model') + 1], 'Gamma Orchestrator');
  assert.ok(!calls[1].args.includes('--effort'));
});

test('TaskExecutionEngine forwards direct modelId from the-core and omits --model only when empty', async () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-engine-model-'));
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const coreAdapter = new CoreCliAdapter({
      coreEntryPath: '/opt/the-core/bin/the-core.ts',
      cooldownStore: store,
      runner: {
        async run() {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              effectiveTier: 'medium',
              groupId: 'heavy-medium',
              modelId: 'alpha-model-medium',
              provider: 'agy-cli',
            }),
          };
        },
      },
    });

    const agyMock = mockRunner((_bin, args) => {
      if (args[0] === 'models') {
        return { exitCode: 0, stdout: SYNTHETIC_MODELS_STDOUT, stderr: '' };
      }
      return { exitCode: 0, stdout: okResultJson('engine direct ok'), stderr: '' };
    });

    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate(),
      hitlNotifier: {
        async sendHandoffCard() {
          return { channelId: '123456789012345678', messageId: 'm1' };
        },
      },
      coreAdapter,
    });

    // 1) Core returns concrete model slug -> forwarded straight to --model (matched via catalog) and omits --effort
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: new AdapterRegistry({
        agyOptions: {
          bin: 'agy',
          mode: 'plan',
          preflightUsage: false,
          defaultEffort: 'medium',
          runner: agyMock.runner,
        },
      }),
      workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workdir }, { requireDefaultWorkdir: true }),
      agyCliBin: 'agy',
      coreAdapter,
      skipBinaryExistsCheck: true,
    });
    const directRes = await engine.executeTask({ prompt: 'direct core route', mode: 'plan' });
    assert.equal(directRes.routeDecision.modelId, 'alpha-model-medium');
    assert.equal(directRes.routeDecision.resolvedModel, 'Alpha Model (Medium)');
    assert.equal(directRes.routeDecision.modelResolutionSource, 'catalog_direct');
    assert.equal(
      agyMock.calls[1].args[agyMock.calls[1].args.indexOf('--model') + 1],
      'Alpha Model (Medium)',
    );
    assert.ok(!agyMock.calls[1].args.includes('--effort'));

    // 2) No coreAdapter and empty model -> omits --model cleanly
    const noCoreMock = mockRunner(() => ({
      exitCode: 0,
      stdout: okResultJson('engine default model ok'),
      stderr: '',
    }));
    const noCoreEngine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: new AdapterRegistry({
        agyOptions: {
          bin: 'agy',
          mode: 'plan',
          preflightUsage: false,
          runner: noCoreMock.runner,
        },
      }),
      workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workdir }, { requireDefaultWorkdir: true }),
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    const defaultRes = await noCoreEngine.executeTask({ prompt: 'empty model route', mode: 'plan' });
    assert.equal(defaultRes.routeDecision.resolvedModel, undefined);
    assert.equal(defaultRes.routeDecision.modelResolutionSource, 'none');
    assert.equal(noCoreMock.calls.length, 1);
    assert.ok(!noCoreMock.calls[0].args.includes('--model'));
  } finally {
    store.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test('touched source files contain zero hardcoded model generation names or removed model-map/neutral-label symbols', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const forbiddenModelRe = /\b(?:Neon|Carbon|Helium|Hydrogen|Claude\s+Opus|Claude\s+Sonnet)\b/i;
  const forbiddenRemovedRe =
    /\b(?:NEUTRAL_MODEL_LABELS|isNeutralModelLabel|loadAgyModelMap|AGY_MODEL_MAP_JSON|AGY_MODEL_MAP_PATH|previewModelMapping)\b/;
  const filesToCheck = [
    'src/adapters/agy-model-resolver.ts',
    'src/adapters/agy-cli-adapter.ts',
    'src/adapters/types.ts',
    'src/adapters/index.ts',
    'src/orchestrator/orchestrator.ts',
    'src/orchestrator/execution-engine.ts',
    'src/orchestrator/daemon.ts',
    'bin/the-assistant.ts',
    '.env.example',
  ];

  for (const rel of filesToCheck) {
    const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.equal(
      forbiddenModelRe.test(content),
      false,
      `Found hardcoded model generation name in ${rel}`,
    );
    assert.equal(
      forbiddenRemovedRe.test(content),
      false,
      `Found removed neutral-label/model-map symbol in ${rel}`,
    );
  }
});
