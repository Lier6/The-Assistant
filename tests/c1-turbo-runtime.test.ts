import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AGY_PLAN_HEADLESS_SETTINGS,
  AdapterError,
  AdapterRegistry,
  AgyCliAdapter,
  buildAgyPlanHeadlessSettingsJson,
  detectUnsupportedCliFlag,
  stripCliFlag,
  type CommandRunOptions,
  type CommandRunResult,
  type CommandRunner,
} from '../src/adapters/index.ts';
import {
  TheAssistantOrchestrator,
  TaskExecutionEngine,
  wrapWorkerPrompt,
} from '../src/orchestrator/index.ts';
import { PolicyGate, loadWorkdirPolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

function mockRunner(
  handler: (
    bin: string,
    args: readonly string[],
    opts?: CommandRunOptions,
  ) => CommandRunResult | Promise<CommandRunResult>,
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

function v161OkNdjson(opts: { summary?: string; conversationId?: string; initConversationId?: string } = {}): string {
  const handoff = JSON.stringify({
    status: 'ok',
    summary: opts.summary ?? 'Completed cleanly',
    touchedFiles: [],
    commands: [],
    actions: [],
    verifyStatus: 'PASS',
    done: true,
  });
  const lines: string[] = [];
  if (opts.initConversationId) {
    lines.push(JSON.stringify({ event: 'init', conversation_id: opts.initConversationId }));
  }
  lines.push(
    JSON.stringify({
      event: 'result',
      result: {
        ...(opts.conversationId ? { conversation_id: opts.conversationId } : {}),
        status: 'SUCCESS',
        response: handoff,
      },
    }),
  );
  return lines.join('\n');
}

test('C1: turbo mode passes --mode auto --dangerously-skip-permissions, keeps getSanitizedEnv(), and enforces allowEdits=true', async () => {
  const dirtyEnv: NodeJS.ProcessEnv = {
    HOME: '/var/lib/the-assistant',
    USER: 'the-assistant',
    PATH: '/usr/local/bin:/usr/bin:/bin',
    XDG_CONFIG_HOME: '/var/lib/the-assistant/.config',
    DISCORD_BOT_TOKEN: 'secret-discord-token',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'false',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
  };

  const { runner, calls } = mockRunner(() => ({
    exitCode: 0,
    stdout: v161OkNdjson({ summary: 'Turbo task ok', conversationId: 'conv_turbo_1' }),
    stderr: '',
  }));

  const adapter = new AgyCliAdapter({
    protocol: 'stream-json',
    mode: 'plan',
    preflightUsage: false,
    env: dirtyEnv,
    runner,
  });

  // Fail closed when allowEdits is omitted or false
  await assert.rejects(
    () => adapter.execute({ runId: 'r_turbo_denied', prompt: 'edit code', mode: 'turbo' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    () => adapter.execute({ runId: 'r_turbo_false', prompt: 'edit code', mode: 'turbo', allowEdits: false }),
    (err: unknown) => err instanceof AdapterError && err.code === 'INVALID_INPUT',
  );
  assert.equal(calls.length, 0, 'Blocked turbo run must never spawn agy');

  // Allowed turbo execution
  const res = await adapter.execute({
    runId: 'r_turbo_ok',
    prompt: 'implement feature',
    cwd: '/opt/workspaces/demo',
    mode: 'turbo',
    allowEdits: true,
  });

  assert.equal(calls.length, 1);
  const args = calls[0].args;
  assert.equal(args[args.indexOf('--mode') + 1], 'auto');
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.ok(!args.includes('--settings'), 'turbo mode must not attach plan read-only --settings');
  assert.equal(calls[0].opts?.cwd, '/opt/workspaces/demo');
  assert.equal(calls[0].opts?.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
  assert.equal(calls[0].opts?.env?.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(calls[0].opts?.env?.DISCORD_BOT_TOKEN, undefined);
  assert.equal(calls[0].opts?.env?.DBUS_SESSION_BUS_ADDRESS, undefined);
  assert.equal(res.handoff.summary, 'Turbo task ok');
  assert.equal(res.conversationId, 'conv_turbo_1');

  // Adapter configured with default mode='turbo' still defaults to plan unless allowEdits=true
  const turboDefaultAdapter = new AgyCliAdapter({
    protocol: 'stream-json',
    mode: 'turbo',
    preflightUsage: false,
    env: dirtyEnv,
    runner,
  });
  await turboDefaultAdapter.execute({ runId: 'r_default_safe', prompt: 'inspect only' });
  assert.equal(calls[1].args[calls[1].args.indexOf('--mode') + 1], 'plan');
  assert.ok(!calls[1].args.includes('--dangerously-skip-permissions'));
  assert.ok(calls[1].args.includes('--settings'));

  await turboDefaultAdapter.execute({ runId: 'r_default_turbo', prompt: 'apply patch', allowEdits: true });
  assert.equal(calls[2].args[calls[2].args.indexOf('--mode') + 1], 'auto');
  assert.ok(calls[2].args.includes('--dangerously-skip-permissions'));

  // Prompt envelope supports turbo mode without read-only plan rules while keeping security boundaries
  const wrappedTurbo = wrapWorkerPrompt({
    runId: 'r_wrap_turbo',
    taskInstruction: 'Update module',
    allowedMode: 'turbo',
  });
  assert.match(wrappedTurbo, /Execution Mode: turbo/);
  assert.match(wrappedTurbo, /NEVER read or modify real \.env files/);
  assert.ok(!wrappedTurbo.includes('Plan mode (strictly read-only headless)'));
});

test('C1 regression: plan mode retains ephemeral --settings blocking write_file(*) and read_file(.env)', async () => {
  const { runner, calls } = mockRunner(() => ({
    exitCode: 0,
    stdout: v161OkNdjson({ summary: 'Plan ok' }),
    stderr: '',
  }));

  const adapter = new AgyCliAdapter({
    protocol: 'stream-json',
    mode: 'plan',
    preflightUsage: false,
    runner,
  });

  await adapter.execute({
    runId: 'r_plan_reg',
    prompt: 'inspect repo',
    mode: 'plan',
    allowEdits: false,
  });

  assert.equal(calls.length, 1);
  const args = calls[0].args;
  assert.equal(args[args.indexOf('--mode') + 1], 'plan');
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  const settingsIdx = args.indexOf('--settings');
  assert.ok(settingsIdx !== -1);
  assert.equal(args[settingsIdx + 1], buildAgyPlanHeadlessSettingsJson());

  const parsed = JSON.parse(args[settingsIdx + 1]) as typeof AGY_PLAN_HEADLESS_SETTINGS;
  assert.equal(parsed.toolPermission, 'request-review');
  assert.equal(parsed.allowNonWorkspaceAccess, false);
  assert.ok(parsed.permissions.deny.includes('write_file(*)'));
  assert.ok(parsed.permissions.deny.includes('read_file(.env)'));
});

test('C1: supports --conversation, --disable-slash-commands, and extracts conversation_id across stream-json and acp', async () => {
  const { runner, calls } = mockRunner((_bin, args) => {
    if (args[0] === 'acp') {
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            conversation_id: 'conv_acp_99',
            handoff: {
              status: 'ok',
              summary: 'ACP session resumed',
              verifyStatus: 'PASS',
            },
          },
        }),
      };
    }
    if (calls.length === 1) {
      return {
        exitCode: 0,
        stderr: '',
        stdout: v161OkNdjson({ summary: 'Slash prompt safe', conversationId: 'conv_res_42' }),
      };
    }
    return {
      exitCode: 0,
      stderr: '',
      stdout: v161OkNdjson({ summary: 'Init fallback id', initConversationId: 'conv_init_77' }),
    };
  });

  const adapter = new AgyCliAdapter({
    protocol: 'stream-json',
    preflightUsage: false,
    runner,
  });

  // 1) Default includes --disable-slash-commands and passes --conversation <id>
  const first = await adapter.execute({
    runId: 'r_conv_1',
    prompt: '/status check this message starting with slash',
    conversationId: 'conv_existing_1',
  });
  assert.ok(calls[0].args.includes('--disable-slash-commands'));
  assert.equal(calls[0].args[calls[0].args.indexOf('--conversation') + 1], 'conv_existing_1');
  assert.equal(first.conversationId, 'conv_res_42');

  // 2) Can opt out of --disable-slash-commands explicitly, and falls back to init event conversation_id
  const second = await adapter.execute({
    runId: 'r_conv_2',
    prompt: 'follow up',
    disableSlashCommands: false,
  });
  assert.ok(!calls[1].args.includes('--disable-slash-commands'));
  assert.ok(!calls[1].args.includes('--conversation'));
  assert.equal(second.conversationId, 'conv_init_77');

  // 3) Invalid conversationId with whitespace fails closed
  await assert.rejects(
    () => adapter.execute({ runId: 'r_conv_bad', prompt: 'hi', conversationId: 'conv bad id' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'INVALID_INPUT',
  );

  // 4) ACP protocol forwards conversationId and extracts conversation_id
  const acpAdapter = new AgyCliAdapter({
    protocol: 'acp',
    preflightUsage: false,
    runner,
  });
  const acpRes = await acpAdapter.execute({
    runId: 'r_conv_acp',
    prompt: 'resume acp',
    conversationId: 'conv_acp_prev',
  });
  assert.equal(acpRes.conversationId, 'conv_acp_99');
  assert.ok(calls[2].opts?.stdin?.includes('"conversationId":"conv_acp_prev"'));
});

test('C1: direct model/effort passes through verbatim when non-empty, omits --model only when empty, and fails closed on real agy errors', async () => {
  const logs: Array<{ level: string; eventType: string; message: string }> = [];
  const { runner, calls } = mockRunner((_bin, args) => {
    if (args[0] === 'models') {
      return { exitCode: 1, stdout: '', stderr: 'catalog temporarily unavailable' };
    }
    return { exitCode: 0, stdout: v161OkNdjson({ summary: 'Model check ok' }), stderr: '' };
  });

  const adapter = new AgyCliAdapter({
    preflightUsage: false,
    onLog: (level, eventType, message) => logs.push({ level, eventType, message }),
    runner,
  });

  // 1) Empty model + direct effort -> skips `agy models`, omits --model, passes --effort, zero logs
  const emptyModelRes = await adapter.execute({
    runId: 'r_empty_model',
    prompt: 'use default model with high effort',
    effort: 'high',
  });
  assert.equal(emptyModelRes.resolvedModel, undefined);
  assert.equal(emptyModelRes.modelResolutionSource, 'none');
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].args.includes('--model'));
  assert.equal(calls[0].args[calls[0].args.indexOf('--effort') + 1], 'high');
  assert.equal(logs.length, 0);

  // 2) Suffixed direct model slug (e.g. from the-core) passes straight through to --model and omits redundant --effort
  const suffixedRes = await adapter.execute({
    runId: 'r_direct_suffixed',
    prompt: 'core model check',
    model: 'custom-runtime-model-medium',
    effort: 'medium',
  });
  assert.equal(suffixedRes.resolvedModel, 'custom-runtime-model-medium');
  assert.equal(suffixedRes.modelResolutionSource, 'direct_explicit');
  const suffixedArgs = calls[calls.length - 1].args;
  assert.equal(suffixedArgs[suffixedArgs.indexOf('--model') + 1], 'custom-runtime-model-medium');
  assert.ok(!suffixedArgs.includes('--effort'), 'Suffixed model must omit --effort');

  // 3) Direct unsuffixed concrete model + effort (e.g. /model override) passes both --model and --effort with zero warnings
  const directRes = await adapter.execute({
    runId: 'r_direct_override',
    prompt: 'direct model check',
    model: 'custom-runtime-model',
    effort: 'low',
  });
  assert.equal(directRes.resolvedModel, 'custom-runtime-model');
  assert.equal(directRes.modelResolutionSource, 'direct_explicit');
  const directArgs = calls[calls.length - 1].args;
  assert.equal(directArgs[directArgs.indexOf('--model') + 1], 'custom-runtime-model');
  assert.equal(directArgs[directArgs.indexOf('--effort') + 1], 'low');
  assert.equal(logs.filter((l) => l.level === 'warn').length, 0);

  // 4) TaskExecutionEngine forwards direct model/effort/conversationId overrides
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-c1-engine-'));
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const engineMock = mockRunner((_bin, args) => {
      if (args[0] === 'models') {
        return { exitCode: 0, stdout: 'alpha-model\tAlpha Model\n', stderr: '' };
      }
      return {
        exitCode: 0,
        stdout: v161OkNdjson({ summary: 'Engine override ok', conversationId: 'conv_eng_1' }),
        stderr: '',
      };
    });
    const engine = new TaskExecutionEngine({
      store,
      orchestrator: new TheAssistantOrchestrator({
        store,
        policyGate: new PolicyGate(),
        hitlNotifier: { async sendHandoffCard() { return { channelId: '123456789012345678', messageId: 'm1' }; } },
      }),
      adapterRegistry: new AdapterRegistry({
        agyOptions: { bin: 'agy', mode: 'plan', preflightUsage: false, runner: engineMock.runner },
      }),
      workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workdir }, { requireDefaultWorkdir: true }),
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    const engRes = await engine.executeTask({
      prompt: 'override test',
      mode: 'plan',
      model: 'alpha-model',
      effort: 'high',
      conversationId: 'conv_prev_eng',
    });
    assert.equal(engRes.stepOutcome?.outcome, 'auto_approved');
    if (engRes.stepOutcome?.outcome === 'auto_approved') {
      assert.equal(engRes.stepOutcome.conversationId, 'conv_eng_1');
    }
    const execArgs = engineMock.calls[engineMock.calls.length - 1].args;
    assert.equal(execArgs[execArgs.indexOf('--model') + 1], 'Alpha Model');
    assert.equal(execArgs[execArgs.indexOf('--effort') + 1], 'high');
    assert.equal(execArgs[execArgs.indexOf('--conversation') + 1], 'conv_prev_eng');
  } finally {
    store.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test('C1: retries at most once on unsupported optional CLI flag, and NEVER retries on AUTH_REQUIRED, permission denied, network, timeout, logic, or security flags', async () => {
  // Pure helper checks
  assert.equal(
    detectUnsupportedCliFlag("error: unexpected argument '--disable-slash-commands' found", '', [
      '--mode',
      'plan',
      '--disable-slash-commands',
    ]),
    '--disable-slash-commands',
  );
  assert.equal(
    detectUnsupportedCliFlag('unknown flag: --settings', '', ['--mode', 'plan', '--settings', '{}']),
    null,
    'Security flag --settings must never be retryable',
  );
  assert.deepEqual(
    stripCliFlag(['--mode', 'plan', '--conversation', 'conv_1', '--disable-slash-commands'], '--conversation'),
    ['--mode', 'plan', '--disable-slash-commands'],
  );

  // 1) Retry once on unsupported --disable-slash-commands -> succeeds on 2nd call
  const logs: Array<{ level: string; eventType: string; message: string }> = [];
  const retrySlashMock = mockRunner((_bin, args) => {
    if (args.includes('--disable-slash-commands')) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: "error: unknown option '--disable-slash-commands'",
      };
    }
    return {
      exitCode: 0,
      stdout: v161OkNdjson({ summary: 'Retried cleanly' }),
      stderr: '',
    };
  });
  const retrySlashAdapter = new AgyCliAdapter({
    preflightUsage: false,
    onLog: (level, eventType, message) => logs.push({ level, eventType, message }),
    runner: retrySlashMock.runner,
  });
  const retryRes = await retrySlashAdapter.execute({
    runId: 'r_retry_slash',
    prompt: 'check retry',
    mode: 'plan',
  });
  assert.equal(retryRes.handoff.summary, 'Retried cleanly');
  assert.equal(retrySlashMock.calls.length, 2);
  assert.ok(retrySlashMock.calls[0].args.includes('--disable-slash-commands'));
  assert.ok(!retrySlashMock.calls[1].args.includes('--disable-slash-commands'));
  assert.ok(retrySlashMock.calls[1].args.includes('--settings'), 'Retry must preserve plan --settings');
  assert.ok(logs.some((l) => l.eventType === 'agy_cli_flag_retry' && l.message.includes('--disable-slash-commands')));

  // 2) Retry once on unsupported --conversation -> strips both flag and value
  const retryConvMock = mockRunner((_bin, args) => {
    if (args.includes('--conversation')) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: 'flag provided but not defined: -conversation',
      };
    }
    return { exitCode: 0, stdout: v161OkNdjson({ summary: 'Conversation flag stripped' }), stderr: '' };
  });
  const retryConvAdapter = new AgyCliAdapter({ preflightUsage: false, runner: retryConvMock.runner });
  const convRes = await retryConvAdapter.execute({
    runId: 'r_retry_conv',
    prompt: 'resume',
    conversationId: 'conv_abc',
  });
  assert.equal(convRes.handoff.summary, 'Conversation flag stripped');
  assert.equal(retryConvMock.calls.length, 2);
  assert.ok(!retryConvMock.calls[1].args.includes('--conversation'));
  assert.ok(!retryConvMock.calls[1].args.includes('conv_abc'));

  // 3) Strictly max 1 retry even if the retry ALSO fails with another unknown flag
  const doubleFlagFailMock = mockRunner((_bin, args) => {
    if (args.includes('--disable-slash-commands')) {
      return { exitCode: 2, stdout: '', stderr: 'unknown flag: --disable-slash-commands' };
    }
    return { exitCode: 2, stdout: '', stderr: 'unknown flag: --conversation' };
  });
  const doubleFailAdapter = new AgyCliAdapter({ preflightUsage: false, runner: doubleFlagFailMock.runner });
  await assert.rejects(
    () =>
      doubleFailAdapter.execute({
        runId: 'r_max_1_retry',
        prompt: 'two bad flags',
        conversationId: 'conv_123',
      }),
    (err: unknown) => err instanceof AdapterError && err.code === 'CLI_FAILED',
  );
  assert.equal(doubleFlagFailMock.calls.length, 2, 'Must never retry more than once');

  // 4) NEVER retry on AUTH_REQUIRED (even if stderr mentions a flag)
  const authNoRetryMock = mockRunner(() => ({
    exitCode: 1,
    stdout: '',
    stderr: "Not authenticated. Run 'agy login' (unknown flag: --disable-slash-commands)",
  }));
  const authAdapter = new AgyCliAdapter({ preflightUsage: false, runner: authNoRetryMock.runner });
  await assert.rejects(
    () => authAdapter.execute({ runId: 'r_no_retry_auth', prompt: 'hi' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'AUTH_REQUIRED',
  );
  assert.equal(authNoRetryMock.calls.length, 1);

  // 5) NEVER retry on permission denied
  const permNoRetryMock = mockRunner(() => ({
    exitCode: 1,
    stdout: '',
    stderr: 'Error: EACCES permission denied while reading workspace',
  }));
  const permAdapter = new AgyCliAdapter({ preflightUsage: false, runner: permNoRetryMock.runner });
  await assert.rejects(
    () => permAdapter.execute({ runId: 'r_no_retry_perm', prompt: 'hi' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'CLI_FAILED',
  );
  assert.equal(permNoRetryMock.calls.length, 1);

  // 6) NEVER retry on network error or logic error
  const netNoRetryMock = mockRunner(() => ({
    exitCode: 1,
    stdout: '',
    stderr: 'fetch failed: ECONNRESET socket hang up',
  }));
  const netAdapter = new AgyCliAdapter({ preflightUsage: false, runner: netNoRetryMock.runner });
  await assert.rejects(
    () => netAdapter.execute({ runId: 'r_no_retry_net', prompt: 'hi' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'CLI_FAILED',
  );
  assert.equal(netNoRetryMock.calls.length, 1);

  // 7) NEVER retry on TIMEOUT
  const timeoutNoRetryMock = mockRunner(() => {
    throw new AdapterError('TIMEOUT', 'Command timed out after 1000ms: agy');
  });
  const timeoutAdapter = new AgyCliAdapter({ preflightUsage: false, runner: timeoutNoRetryMock.runner });
  await assert.rejects(
    () => timeoutAdapter.execute({ runId: 'r_no_retry_timeout', prompt: 'hi' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'TIMEOUT',
  );
  assert.equal(timeoutNoRetryMock.calls.length, 1);

  // 8) NEVER retry on rejected security flag (--settings)
  const settingsNoRetryMock = mockRunner(() => ({
    exitCode: 2,
    stdout: '',
    stderr: 'unknown flag: --settings',
  }));
  const settingsAdapter = new AgyCliAdapter({ preflightUsage: false, runner: settingsNoRetryMock.runner });
  await assert.rejects(
    () => settingsAdapter.execute({ runId: 'r_no_retry_settings', prompt: 'hi', mode: 'plan' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'CLI_FAILED',
  );
  assert.equal(settingsNoRetryMock.calls.length, 1);
});
