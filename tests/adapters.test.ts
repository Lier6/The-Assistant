import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AGY_FORCED_HEADLESS_ENV,
  AGY_PLAN_HEADLESS_SETTINGS,
  AdapterError,
  AdapterRegistry,
  AgyCliAdapter,
  ClaudeCodeCliAdapter,
  CodexCliAdapter,
  CoreCliAdapter,
  buildAgyPlanHeadlessSettingsJson,
  buildSanitizedAgyEnv,
  evaluateAgyUsageJson,
  type CommandRunOptions,
  type CommandRunResult,
  type CommandRunner,
} from '../src/adapters/index.ts';
import { TheAssistantOrchestrator, TaskExecutionEngine } from '../src/orchestrator/index.ts';
import { PolicyGate, loadWorkdirPolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

function mockRunner(
  handler: (bin: string, args: readonly string[], opts?: CommandRunOptions) => CommandRunResult,
): { runner: CommandRunner; calls: Array<{ bin: string; args: readonly string[]; opts?: CommandRunOptions }> } {
  const calls: Array<{ bin: string; args: readonly string[]; opts?: CommandRunOptions }> = [];
  const runner: CommandRunner = {
    async run(bin, args, opts) {
      calls.push({ bin, args, opts });
      return handler(bin, args, opts);
    },
  };
  return { runner, calls };
}

test('CoreCliAdapter calls the-core via CLI --json and normalizes handoff', async () => {
  const { runner, calls } = mockRunner(() => ({
    exitCode: 0,
    stderr: '',
    stdout: JSON.stringify({
      ok: true,
      generatedAt: '2026-12-20T00:00:00.000Z',
      projectRoot: '/opt/the-assistant',
      git: { branch: 'feat/the-assistant-v1', headShort: 'abc1234', dirtyCount: 0, clean: true },
      routing: {
        configPath: '/opt/the-core/config/routing.example.json',
        schemaVersion: 1,
        configVersion: 1,
        decision: {
          effectiveTier: 'medium',
          groupId: 'neon',
          modelId: 'gemini-neon',
          provider: 'google',
        },
      },
      memory: { totalCount: 3, query: 'handoff', strategy: 'fts5', hits: [] },
      skills: { loadedCount: 2, blockedCount: 0, loaded: [] },
      compactText: 'core handoff ready (branch=feat/the-assistant-v1)',
    }),
  }));

  const adapter = new CoreCliAdapter({
    coreEntryPath: '/opt/the-core/bin/the-core.ts',
    coreRootDir: '/opt/the-core',
    runner,
  });

  const res = await adapter.execute({ runId: 'run_1', prompt: 'handoff', tier: 'medium' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, 'node');
  assert.ok(calls[0].args.includes('handoff'));
  assert.ok(calls[0].args.includes('--json'));
  assert.equal(res.handoff.status, 'ok');
  assert.equal(res.handoff.verifyStatus, 'PASS');
  assert.equal(res.handoff.targetBranch, 'feat/the-assistant-v1');
});

test('CoreCliAdapter fails closed on invalid JSON, ok=false, and non-zero exit', async () => {
  const badJsonAdapter = new CoreCliAdapter({
    coreEntryPath: '/opt/the-core/bin/the-core.ts',
    runner: mockRunner(() => ({ exitCode: 0, stdout: 'not-json{', stderr: '' })).runner,
  });
  await assert.rejects(
    () => badJsonAdapter.fetchHandoff(),
    (err: unknown) => err instanceof AdapterError && err.code === 'INVALID_JSON',
  );

  const failedExitAdapter = new CoreCliAdapter({
    coreEntryPath: '/opt/the-core/bin/the-core.ts',
    runner: mockRunner(() => ({ exitCode: 2, stdout: '', stderr: 'bad config' })).runner,
  });
  await assert.rejects(
    () => failedExitAdapter.fetchHandoff(),
    (err: unknown) => err instanceof AdapterError && err.code === 'CLI_FAILED',
  );

  const okFalseAdapter = new CoreCliAdapter({
    coreEntryPath: '/opt/the-core/bin/the-core.ts',
    runner: mockRunner(() => ({
      exitCode: 0,
      stdout: JSON.stringify({ ok: false, error: { code: 'CONFIG_INVALID', message: 'boom' } }),
      stderr: '',
    })).runner,
  });
  await assert.rejects(
    () => okFalseAdapter.fetchHandoff(),
    (err: unknown) => err instanceof AdapterError && err.code === 'CLI_FAILED',
  );
});

test('AgyCliAdapter supports stream-json NDJSON and fails closed on corrupt JSON', async () => {
  const ndjson = [
    JSON.stringify({ type: 'progress', message: 'working' }),
    JSON.stringify({
      type: 'result',
      handoff: {
        status: 'ok',
        summary: 'Implemented feature',
        touchedFiles: ['src/feat.ts'],
        commands: ['npm test'],
        verifyStatus: 'PASS',
        done: true,
      },
    }),
  ].join('\n');

  const { runner, calls } = mockRunner((_bin, args) => {
    if (args[0] === 'usage') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          buckets: {
            'gemini-5h': { remainingPercent: 80 },
            'gemini-weekly': { remainingPercent: 75 },
            '3p-5h': { remainingPercent: 90 },
            '3p-weekly': { remainingPercent: 85 },
          },
        }),
      };
    }
    return { exitCode: 0, stdout: ndjson, stderr: '' };
  });
  const adapter = new AgyCliAdapter({ bin: 'agy', protocol: 'stream-json', mode: 'plan', runner });
  const res = await adapter.execute({ runId: 'run_2', prompt: 'build feature' });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, ['usage', '--json']);
  assert.equal(calls[1].bin, 'agy');
  assert.ok(calls[1].args.includes('stream-json'));
  assert.ok(!calls[1].args.includes('build feature'));
  assert.ok(calls[1].opts?.stdin?.includes('"event":"user"'));
  assert.equal(res.handoff.summary, 'Implemented feature');
  assert.equal(res.handoff.done, true);

  const corruptAdapter = new AgyCliAdapter({
    protocol: 'stream-json',
    preflightUsage: false,
    runner: mockRunner(() => ({ exitCode: 0, stdout: '{"type":"progress"}\nbroken-json', stderr: '' })).runner,
  });
  await assert.rejects(
    () => corruptAdapter.execute({ runId: 'run_3', prompt: 'x' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'INVALID_JSON',
  );
});

test('AgyCliAdapter supports acp JSON-RPC mode and fails closed on JSON-RPC error', async () => {
  const acpOut = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: {
      handoff: {
        status: 'ok',
        summary: 'ACP completed cleanly',
        verifyStatus: 'PASS',
      },
    },
  });

  const { runner, calls } = mockRunner(() => ({ exitCode: 0, stdout: acpOut, stderr: '' }));
  const adapter = new AgyCliAdapter({ protocol: 'acp', preflightUsage: false, runner });
  const res = await adapter.execute({ runId: 'run_acp', prompt: 'hello acp' });

  assert.deepEqual(calls[0].args, ['acp']);
  assert.ok(calls[0].opts?.stdin?.includes('"method":"session/prompt"'));
  assert.equal(res.handoff.summary, 'ACP completed cleanly');

  const errorAdapter = new AgyCliAdapter({
    protocol: 'acp',
    preflightUsage: false,
    runner: mockRunner(() => ({
      exitCode: 0,
      stdout: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'denied' } }),
      stderr: '',
    })).runner,
  });
  await assert.rejects(
    () => errorAdapter.execute({ runId: 'run_acp_err', prompt: 'x' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'CLI_FAILED',
  );
});

test('Future CLI stubs fail closed with NOT_IMPLEMENTED', async () => {
  const claude = new ClaudeCodeCliAdapter();
  const codex = new CodexCliAdapter();
  assert.equal(claude.status, 'stub');
  assert.equal(codex.status, 'stub');

  await assert.rejects(
    () => claude.execute({ runId: 'r1', prompt: 'p' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'NOT_IMPLEMENTED',
  );
  await assert.rejects(
    () => codex.execute({ runId: 'r2', prompt: 'p' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'NOT_IMPLEMENTED',
  );
});

test('buildSanitizedAgyEnv enforces headless flags, preserves core vars, strips conflicts/secrets, and forwards env across agy calls', async () => {
  const dirtyEnv: NodeJS.ProcessEnv = {
    HOME: '/var/lib/the-assistant',
    USER: 'the-assistant',
    PATH: '/usr/local/bin:/usr/bin:/bin',
    XDG_CONFIG_HOME: '/var/lib/the-assistant/.config',
    XDG_CACHE_HOME: '/var/lib/the-assistant/.cache',
    LANG: 'C.UTF-8',
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'false',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
    DISCORD_BOT_TOKEN: 'secret-discord-token',
    THE_ASSISTANT_DB_PATH: '/var/lib/the-assistant/data/the-assistant.sqlite',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    DISPLAY: ':0',
    WAYLAND_DISPLAY: 'wayland-0',
    XDG_RUNTIME_DIR: '/run/user/1000',
    XDG_CURRENT_DESKTOP: 'GNOME',
    GNOME_KEYRING_CONTROL: '/run/user/1000/keyring',
    SSH_AUTH_SOCK: '/run/user/1000/ssh-agent',
    JUNK_VAR: 'should-be-dropped',
  };

  const sanitized = buildSanitizedAgyEnv(dirtyEnv);
  assert.equal(sanitized.HOME, '/var/lib/the-assistant');
  assert.equal(sanitized.USER, 'the-assistant');
  assert.equal(sanitized.PATH, '/usr/local/bin:/usr/bin:/bin');
  assert.equal(sanitized.XDG_CONFIG_HOME, '/var/lib/the-assistant/.config');
  assert.equal(sanitized.XDG_CACHE_HOME, '/var/lib/the-assistant/.cache');
  assert.equal(sanitized.LANG, 'C.UTF-8');
  assert.equal(sanitized.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, AGY_FORCED_HEADLESS_ENV.AGY_CLI_FORCE_FILE_TOKEN_STORAGE);
  assert.equal(sanitized.AGY_CLI_DISABLE_AUTO_UPDATE, AGY_FORCED_HEADLESS_ENV.AGY_CLI_DISABLE_AUTO_UPDATE);
  assert.equal(sanitized.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
  assert.equal(sanitized.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');

  for (const dropped of [
    'DISCORD_BOT_TOKEN',
    'THE_ASSISTANT_DB_PATH',
    'DBUS_SESSION_BUS_ADDRESS',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
    'XDG_CURRENT_DESKTOP',
    'GNOME_KEYRING_CONTROL',
    'SSH_AUTH_SOCK',
    'JUNK_VAR',
  ]) {
    assert.equal(dropped in sanitized, false, `Expected ${dropped} to be stripped`);
  }

  const streamRunner = mockRunner((_bin, args) => {
    if (args[0] === 'usage') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          buckets: {
            'gemini-5h': { remainingPercent: 80 },
            'gemini-weekly': { remainingPercent: 80 },
          },
        }),
      };
    }
    return {
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({
        type: 'result',
        handoff: { status: 'ok', summary: 'ok', verifyStatus: 'PASS', done: true },
      }),
    };
  });
  const streamAdapter = new AgyCliAdapter({
    protocol: 'stream-json',
    env: dirtyEnv,
    runner: streamRunner.runner,
  });
  await streamAdapter.execute({ runId: 'r_env_stream', prompt: 'check env' });
  assert.equal(streamRunner.calls.length, 2);
  for (const call of streamRunner.calls) {
    assert.equal(call.opts?.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
    assert.equal(call.opts?.env?.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.equal(call.opts?.env?.HOME, '/var/lib/the-assistant');
    assert.equal(call.opts?.env?.DISCORD_BOT_TOKEN, undefined);
    assert.equal(call.opts?.env?.DBUS_SESSION_BUS_ADDRESS, undefined);
  }

  const acpRunner = mockRunner(() => ({
    exitCode: 0,
    stderr: '',
    stdout: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { handoff: { status: 'ok', summary: 'acp ok', verifyStatus: 'PASS' } },
    }),
  }));
  const acpAdapter = new AgyCliAdapter({
    protocol: 'acp',
    preflightUsage: false,
    env: dirtyEnv,
    runner: acpRunner.runner,
  });
  await acpAdapter.execute({ runId: 'r_env_acp', prompt: 'check acp env' });
  assert.equal(acpRunner.calls.length, 1);
  assert.equal(acpRunner.calls[0].opts?.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
  assert.equal(acpRunner.calls[0].opts?.env?.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(acpRunner.calls[0].opts?.env?.JUNK_VAR, undefined);
});

test('AgyCliAdapter fails fast with AUTH_REQUIRED without cooldown or retry on sign-in errors', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-agy-auth-'));
  try {
    // 1) usage --json non-zero exit with "Please sign in to view account usage"
    const usageFailMock = mockRunner(() => ({
      exitCode: 1,
      stdout: '',
      stderr: 'Please sign in to view account usage',
    }));
    const usageFailAdapter = new AgyCliAdapter({
      cooldownStore: store,
      runner: usageFailMock.runner,
    });
    await assert.rejects(
      () => usageFailAdapter.execute({ runId: 'r_auth_1', prompt: 'hello' }),
      (err: unknown) =>
        err instanceof AdapterError &&
        err.code === 'AUTH_REQUIRED' &&
        err.cooldown === undefined &&
        /fail-fast/i.test(err.message),
    );
    assert.equal(usageFailMock.calls.length, 1);
    assert.equal(store.getActiveCooldownGroups().length, 0);

    // 2) usage --json exit 0 with plain-text sign-in prompt
    const usageExit0Plain = new AgyCliAdapter({
      cooldownStore: store,
      runner: mockRunner(() => ({
        exitCode: 0,
        stdout: 'Please sign in to view account usage',
        stderr: '',
      })).runner,
    });
    await assert.rejects(
      () => usageExit0Plain.execute({ runId: 'r_auth_2', prompt: 'hello' }),
      (err: unknown) => err instanceof AdapterError && err.code === 'AUTH_REQUIRED',
    );

    // 3) usage --json exit 0 with nested command.error JSON
    const usageExit0Json = new AgyCliAdapter({
      cooldownStore: store,
      runner: mockRunner(() => ({
        exitCode: 0,
        stdout: JSON.stringify({
          command: { name: 'usage', error: 'Please sign in to view account usage' },
        }),
        stderr: '',
      })).runner,
    });
    await assert.rejects(
      () => usageExit0Json.execute({ runId: 'r_auth_3', prompt: 'hello' }),
      (err: unknown) => err instanceof AdapterError && err.code === 'AUTH_REQUIRED',
    );

    // 4) stream-json failure with "Not authenticated. Run 'agy login'"
    const streamAuthFail = new AgyCliAdapter({
      preflightUsage: false,
      cooldownStore: store,
      runner: mockRunner(() => ({
        exitCode: 1,
        stdout: '',
        stderr: "Not authenticated. Run 'agy login'",
      })).runner,
    });
    await assert.rejects(
      () => streamAuthFail.execute({ runId: 'r_auth_4', prompt: 'hello' }),
      (err: unknown) =>
        err instanceof AdapterError &&
        err.code === 'AUTH_REQUIRED' &&
        err.cooldown === undefined,
    );
    assert.equal(store.getActiveCooldownGroups().length, 0);

    // 5) TaskExecutionEngine does not retry or record cooldown on AUTH_REQUIRED
    let coreRouteCalls = 0;
    let agyCalls = 0;
    const coreAdapter = new CoreCliAdapter({
      coreEntryPath: '/opt/the-core/bin/the-core.ts',
      cooldownStore: store,
      runner: {
        async run() {
          coreRouteCalls++;
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              effectiveTier: 'medium',
              groupId: 'heavy-gemini',
              modelId: 'gemini-neon-medium',
              provider: 'google',
            }),
          };
        },
      },
    });
    const registry = new AdapterRegistry({
      agyOptions: {
        bin: 'agy',
        mode: 'plan',
        preflightUsage: true,
        cooldownStore: store,
        runner: {
          async run() {
            agyCalls++;
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'Please sign in to view account usage',
            };
          },
        },
      },
    });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate(),
      hitlNotifier: {
        async sendHandoffCard() {
          return { channelId: '123456789012345678', messageId: 'm_auth' };
        },
      },
      coreAdapter,
    });
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: registry,
      workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workdir }, { requireDefaultWorkdir: true }),
      agyCliBin: 'agy',
      coreAdapter,
      skipBinaryExistsCheck: true,
    });

    const res = await engine.executeTask({ prompt: 'should fail fast', mode: 'plan' });
    assert.equal(res.stepOutcome?.outcome, 'step_failed');
    assert.equal(res.fallbackUsed, false);
    assert.equal(coreRouteCalls, 1);
    assert.equal(agyCalls, 1);
    assert.equal(store.getActiveCooldownGroups().length, 0);
  } finally {
    store.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test('evaluateAgyUsageJson safely skips buckets with reset_time <= 0 while keeping omitted and valid buckets', () => {
  const fixedNow = Date.parse('2026-12-22T00:00:00.000Z');
  const futureUnixSec = Math.floor((fixedNow + 3600_000) / 1000);

  // All bogus reset_time <= 0 buckets with remaining_fraction=0 must be ignored safely.
  const skippedRaw = JSON.stringify({
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            id: 'gemini',
            buckets: [
              { id: 'gemini-5h', remaining_fraction: 0, reset_time: 0 },
              { id: 'gemini-weekly', remaining_fraction: 0, reset_time: -1 },
            ],
          },
          {
            id: '3p',
            buckets: [
              { id: '3p-5h', remaining_fraction: 0, reset_time: '0' },
              { id: '3p-weekly', remaining_fraction: 0, reset_time: '1970-01-01T00:00:00Z' },
            ],
          },
        ],
      },
    },
  });
  const skippedEval = evaluateAgyUsageJson(skippedRaw, {
    groupId: 'heavy-gemini',
    provider: 'agy-cli',
    nowMs: fixedNow,
  });
  assert.equal(skippedEval.ok, true);
  assert.equal(skippedEval.buckets.length, 0);

  // Zero/epoch string and protobuf { seconds: 0 } also skipped; omitted reset_time stays valid.
  const mixedZeroAndOmitted = JSON.stringify({
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            id: 'gemini',
            buckets: [
              { id: 'gemini-5h', remaining_fraction: 0, reset_time: '0001-01-01T00:00:00Z' },
              { id: 'gemini-weekly', remaining_fraction: 0, reset_time: { seconds: 0 } },
            ],
          },
          {
            id: '3p',
            buckets: [
              { id: '3p-weekly', remaining_fraction: 1 },
              { id: '3p-5h', remaining_fraction: 0.05, reset_time: futureUnixSec },
            ],
          },
        ],
      },
    },
  });
  const mixedEval = evaluateAgyUsageJson(mixedZeroAndOmitted, {
    groupId: 'all-buckets',
    provider: 'agy-cli',
    nowMs: fixedNow,
  });
  assert.equal(mixedEval.ok, false);
  assert.deepEqual(
    mixedEval.buckets.map((b) => b.bucket),
    ['3p-5h', '3p-weekly'],
  );
  assert.equal(mixedEval.blockedBucket?.bucket, '3p-5h');
  assert.equal(mixedEval.cooldown?.cooldownUntilMs, futureUnixSec * 1000);
  const tpWeekly = mixedEval.buckets.find((b) => b.bucket === '3p-weekly')!;
  assert.equal(tpWeekly.remainingPercent, 100);
  assert.equal(tpWeekly.resetAtMs, null);
});

test('config templates declare AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true and AGY_CLI_DISABLE_AUTO_UPDATE=true', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const envExample = fs.readFileSync(path.join(repoRoot, '.env.example'), 'utf8');
  const systemdUnit = fs.readFileSync(
    path.join(repoRoot, 'deploy', 'systemd', 'the-assistant.service'),
    'utf8',
  );

  assert.match(envExample, /^AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true\r?$/m);
  assert.match(envExample, /^AGY_CLI_DISABLE_AUTO_UPDATE=true\r?$/m);
  assert.match(systemdUnit, /^Environment=AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true\r?$/m);
  assert.match(systemdUnit, /^Environment=AGY_CLI_DISABLE_AUTO_UPDATE=true\r?$/m);
});

test('AgyCliAdapter parses agy v1.6.1 result.response valid WorkerHandoff JSON', async () => {
  const handoffJson = JSON.stringify({
    status: 'ok',
    summary: 'Platform check complete (read-only)',
    touchedFiles: [],
    commands: [],
    actions: [],
    verifyStatus: 'PASS',
    done: true,
  });
  const ndjson = [
    JSON.stringify({ event: 'init', conversation_id: 'conv_1' }),
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'conv_1',
        status: 'SUCCESS',
        response: handoffJson,
        duration_seconds: 2.1,
        num_turns: 1,
        usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
      },
    }),
  ].join('\n');

  const adapter = new AgyCliAdapter({
    protocol: 'stream-json',
    preflightUsage: false,
    runner: mockRunner(() => ({ exitCode: 0, stdout: ndjson, stderr: '' })).runner,
  });
  const res = await adapter.execute({ runId: 'run_v161_ok', prompt: 'onlyread check platform' });

  assert.equal(res.handoff.status, 'ok');
  assert.equal(res.handoff.summary, 'Platform check complete (read-only)');
  assert.equal(res.handoff.verifyStatus, 'PASS');
  assert.equal(res.handoff.done, true);
});

test('AgyCliAdapter strips a single outermost markdown fence from agy v1.6.1 result.response', async () => {
  const fenced = [
    '```json',
    JSON.stringify({
      status: 'ok',
      summary: 'Fenced handoff parsed cleanly',
      touchedFiles: [],
      commands: [],
      actions: [],
      verifyStatus: 'PASS',
      done: true,
    }),
    '```',
  ].join('\n');
  const ndjson = JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv_2',
      status: 'SUCCESS',
      response: fenced,
      duration_seconds: 1.5,
      num_turns: 1,
    },
  });

  const adapter = new AgyCliAdapter({
    protocol: 'stream-json',
    preflightUsage: false,
    runner: mockRunner(() => ({ exitCode: 0, stdout: ndjson, stderr: '' })).runner,
  });
  const res = await adapter.execute({ runId: 'run_v161_fenced', prompt: 'onlyread check platform' });

  assert.equal(res.handoff.status, 'ok');
  assert.equal(res.handoff.summary, 'Fenced handoff parsed cleanly');
  assert.equal(res.handoff.verifyStatus, 'PASS');
});

test('AgyCliAdapter fails closed when agy v1.6.1 result.response is plain text', async () => {
  const ndjson = JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv_3',
      status: 'SUCCESS',
      response: 'This platform runs Linux x64 with Node.js.',
      duration_seconds: 1.2,
      num_turns: 1,
    },
  });

  const adapter = new AgyCliAdapter({
    protocol: 'stream-json',
    preflightUsage: false,
    runner: mockRunner(() => ({ exitCode: 0, stdout: ndjson, stderr: '' })).runner,
  });

  await assert.rejects(
    () => adapter.execute({ runId: 'run_v161_plain', prompt: 'onlyread check platform' }),
    (err: unknown) =>
      err instanceof AdapterError &&
      err.code === 'INVALID_JSON' &&
      /result\.response is not a valid WorkerHandoff JSON object/i.test(err.message),
  );
});

test('AgyCliAdapter fails closed with redacted denied_actions names when headless permission is denied', async () => {
  const ndjson = JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv_4',
      status: 'SUCCESS',
      response: '',
      duration_seconds: 14.2,
      num_turns: 1,
      denied_actions: [
        { action: 'command', display_name: 'Bash' },
        { action: 'read_env', display_name: 'token=ghp_1234567890abcdefghijklmnopqrstuvwxyz' },
      ],
    },
  });

  const adapter = new AgyCliAdapter({
    protocol: 'stream-json',
    preflightUsage: false,
    runner: mockRunner(() => ({ exitCode: 0, stdout: ndjson, stderr: '' })).runner,
  });

  await assert.rejects(
    () => adapter.execute({ runId: 'run_v161_denied', prompt: 'onlyread check platform' }),
    (err: unknown) =>
      err instanceof AdapterError &&
      err.code === 'CLI_FAILED' &&
      /denied permission/i.test(err.message) &&
      /command \(Bash\)/i.test(err.message) &&
      !err.message.includes('ghp_1234567890abcdefghijklmnopqrstuvwxyz') &&
      !/missing non-empty string "summary"/i.test(err.message),
  );
});

test('AgyCliAdapter passes ephemeral read-only --settings for mode=plan, never skips permissions, keeps allowEdits=false fail-closed, and still fails closed on denied_actions', async () => {
  const okResult = JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv_plan_settings',
      status: 'SUCCESS',
      response: JSON.stringify({
        status: 'ok',
        summary: 'Read-only check succeeded',
        touchedFiles: [],
        commands: ['pwd'],
        actions: [],
        verifyStatus: 'PASS',
        done: true,
      }),
    },
  });

  const { runner, calls } = mockRunner(() => ({ exitCode: 0, stdout: okResult, stderr: '' }));
  const adapter = new AgyCliAdapter({
    protocol: 'stream-json',
    mode: 'plan',
    preflightUsage: false,
    runner,
  });

  // 1) mode=plan attaches --settings read-only policy and NEVER --dangerously-skip-permissions
  await adapter.execute({ runId: 'run_plan_args', prompt: 'onlyread check', mode: 'plan', allowEdits: false });
  assert.equal(calls.length, 1);
  const planArgs = calls[0].args;
  assert.ok(!planArgs.includes('--dangerously-skip-permissions'));
  assert.equal(planArgs[planArgs.indexOf('--mode') + 1], 'plan');
  const settingsIdx = planArgs.indexOf('--settings');
  assert.ok(settingsIdx !== -1, 'mode=plan must pass --settings');
  const rawSettings = planArgs[settingsIdx + 1];
  assert.equal(rawSettings, buildAgyPlanHeadlessSettingsJson());

  const parsedSettings = JSON.parse(rawSettings) as typeof AGY_PLAN_HEADLESS_SETTINGS;
  assert.equal(parsedSettings.toolPermission, 'request-review');
  assert.equal(parsedSettings.allowNonWorkspaceAccess, false);
  assert.ok(parsedSettings.permissions.deny.includes('write_file(*)'));
  assert.ok(parsedSettings.permissions.deny.includes('read_file(.env)'));
  assert.ok(parsedSettings.permissions.deny.includes('command(rm)'));
  assert.ok(parsedSettings.permissions.deny.includes('command(sudo)'));
  assert.ok(parsedSettings.permissions.deny.includes('command(git push)'));
  assert.ok(parsedSettings.permissions.allow.includes('command(pwd)'));
  assert.ok(parsedSettings.permissions.allow.includes('command(ls)'));
  assert.ok(parsedSettings.permissions.allow.includes('command(git status)'));
  for (const unsafeAllow of ['command(*)', 'command(cat)', 'command(find)', 'command(rm)', 'write_file(*)']) {
    assert.equal(
      parsedSettings.permissions.allow.includes(unsafeAllow),
      false,
      `Unsafe rule must never be in plan allowlist: ${unsafeAllow}`,
    );
  }

  // 2) allowEdits=false continues to block mutating modes fail-closed before spawning CLI
  await assert.rejects(
    () => adapter.execute({ runId: 'run_plan_block_auto', prompt: 'mutate', mode: 'auto', allowEdits: false }),
    (err: unknown) => err instanceof AdapterError && err.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    () =>
      adapter.execute({
        runId: 'run_plan_block_accept',
        prompt: 'mutate',
        mode: 'accept-edits',
        allowEdits: false,
      }),
    (err: unknown) => err instanceof AdapterError && err.code === 'INVALID_INPUT',
  );
  assert.equal(calls.length, 1, 'Blocked mutating mode must not spawn agy');

  // 3) Explicit allowEdits=true with accept-edits omits plan read-only --settings and still never skips permissions
  await adapter.execute({
    runId: 'run_edit_ok',
    prompt: 'apply patch',
    mode: 'accept-edits',
    allowEdits: true,
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args[calls[1].args.indexOf('--mode') + 1], 'accept-edits');
  assert.ok(!calls[1].args.includes('--settings'));
  assert.ok(!calls[1].args.includes('--dangerously-skip-permissions'));

  // 4) Even with mode=plan --settings attached, any returned denied_actions still fails closed
  const deniedMock = mockRunner(() => ({
    exitCode: 0,
    stderr: '',
    stdout: JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'conv_plan_still_denied',
        status: 'SUCCESS',
        response: '',
        denied_actions: [{ action: 'command', display_name: 'Bash' }],
      },
    }),
  }));
  const deniedAdapter = new AgyCliAdapter({
    protocol: 'stream-json',
    mode: 'plan',
    preflightUsage: false,
    runner: deniedMock.runner,
  });
  await assert.rejects(
    () => deniedAdapter.execute({ runId: 'run_plan_denied', prompt: 'run blocked command', mode: 'plan' }),
    (err: unknown) =>
      err instanceof AdapterError &&
      err.code === 'CLI_FAILED' &&
      /denied permission for action\(s\): command \(Bash\)/i.test(err.message),
  );
  assert.ok(deniedMock.calls[0].args.includes('--settings'));
});
