import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AdapterError,
  AdapterRegistry,
  CoreCliAdapter,
  type CommandRunOptions,
  type CommandRunResult,
  type CommandRunner,
} from '../src/adapters/index.ts';
import {
  TheAssistantOrchestrator,
  TaskExecutionEngine,
} from '../src/orchestrator/index.ts';
import { PolicyGate, loadWorkdirPolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

function realUsageV161Json(overrides?: { gemini5h?: number; geminiWeekly?: number; tp5h?: number; tpWeekly?: number }): string {
  return JSON.stringify({
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            id: 'gemini',
            buckets: [
              {
                id: 'gemini-5h',
                remaining_fraction: overrides?.gemini5h ?? 0.85,
                reset_time: '2026-12-22T12:00:00.000Z',
                description: 'Resets in 2 hours',
              },
              {
                id: 'gemini-weekly',
                remaining_fraction: overrides?.geminiWeekly ?? 0.91,
                reset_time: '2026-12-27T03:00:00.000Z',
                description: 'Resets in 5 days',
              },
            ],
          },
          {
            id: '3p',
            buckets: [
              {
                id: '3p-5h',
                remaining_fraction: overrides?.tp5h ?? 0.8,
                reset_time: '2026-12-22T14:00:00.000Z',
              },
              {
                id: '3p-weekly',
                remaining_fraction: overrides?.tpWeekly ?? 1,
              },
            ],
          },
        ],
      },
    },
  });
}

test('TaskExecutionEngine wires CoreCliAdapter + AdapterRegistry + AgyCliAdapter in --mode plan with v1.6.1 usage preflight', async () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-exec-ok-'));
  const store = new AssistantStore({ dbPath: ':memory:' });
  const agyCalls: Array<{ args: readonly string[]; opts?: CommandRunOptions }> = [];
  const coreCalls: Array<readonly string[]> = [];

  try {
    const coreRunner: CommandRunner = {
      async run(_bin, args): Promise<CommandRunResult> {
        coreCalls.push(args);
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            effectiveTier: 'medium',
            groupId: 'heavy-medium',
            modelId: 'alpha-tier-medium',
            provider: 'google',
          }),
        };
      },
    };

    const agyRunner: CommandRunner = {
      async run(_bin, args, opts): Promise<CommandRunResult> {
        agyCalls.push({ args, opts });
        if (args[0] === 'usage') {
          return { exitCode: 0, stderr: '', stdout: realUsageV161Json() };
        }
        if (args[0] === 'models') {
          return {
            exitCode: 0,
            stderr: '',
            stdout: 'Fetching available models...\nalpha-tier-medium\tAlpha Tier (Medium)\n',
          };
        }
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            type: 'result',
            handoff: {
              status: 'ok',
              summary: 'Inspected repo safely with DISCORD_BOT_TOKEN=TOP_SECRET_123456',
              touchedFiles: [],
              commands: ['npm test'],
              actions: [{ kind: 'read', target: 'README.md' }],
              verifyStatus: 'PASS',
              done: true,
            },
          }),
        };
      },
    };

    const coreAdapter = new CoreCliAdapter({
      coreEntryPath: '/opt/the-core/bin/the-core.ts',
      cooldownStore: store,
      runner: coreRunner,
    });
    const registry = new AdapterRegistry({
      agyOptions: {
        bin: 'agy',
        mode: 'plan',
        preflightUsage: true,
        cooldownStore: store,
        runner: agyRunner,
      },
    });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate(),
      hitlNotifier: { async sendHandoffCard() { return { channelId: '123456789012345678', messageId: 'm1' }; } },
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

    const result = await engine.executeTask({
      prompt: 'Summarize README safely',
      mode: 'plan',
      tier: 'medium',
    });

    assert.equal(result.dryRun, false);
    assert.equal(result.mode, 'plan');
    assert.equal(result.fallbackUsed, false);
    assert.equal(result.stepOutcome?.outcome, 'auto_approved');
    assert.equal(coreCalls.length, 1);
    assert.equal(agyCalls.length, 3);
    assert.deepEqual(agyCalls[0].args, ['usage', '--json']);
    assert.deepEqual(agyCalls[1].args, ['models']);
    const modeIdx = agyCalls[2].args.indexOf('--mode');
    assert.ok(modeIdx !== -1);
    assert.equal(agyCalls[2].args[modeIdx + 1], 'plan');
    const modelIdx = agyCalls[2].args.indexOf('--model');
    assert.ok(modelIdx !== -1);
    assert.equal(agyCalls[2].args[modelIdx + 1], 'Alpha Tier (Medium)');
    assert.equal(result.routeDecision.modelResolutionSource, 'catalog_direct');
    assert.equal(agyCalls[2].opts?.cwd, fs.realpathSync(workdir));

    // Secrets must be redacted in SQLite handoffs and logs.
    const handoffs = store.listHandoffs(result.runId!);
    assert.ok(!handoffs[0].summary.includes('TOP_SECRET_123456'));

    // Non-plan modes must be rejected fail-closed.
    await assert.rejects(
      () => engine.executeTask({ prompt: 'edit', mode: 'auto' }),
      (err: unknown) => err instanceof AdapterError && err.code === 'INVALID_INPUT',
    );
    await assert.rejects(
      () => engine.executeTask({ prompt: 'edit', mode: 'accept-edits' }),
      (err: unknown) => err instanceof AdapterError && err.code === 'INVALID_INPUT',
    );
  } finally {
    store.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test('TaskExecutionEngine records cooldown from v1.6.1 usage preflight and re-routes via CoreCliAdapter --exclude-groups', async () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-exec-cd-'));
  const store = new AssistantStore({ dbPath: ':memory:' });
  const fixedNow = Date.parse('2026-12-22T08:00:00.000Z');
  const coreArgsLog: Array<readonly string[]> = [];
  let routeCallCount = 0;
  let usageCallCount = 0;

  try {
    const coreAdapter = new CoreCliAdapter({
      coreEntryPath: '/opt/the-core/bin/the-core.ts',
      cooldownStore: store,
      runner: {
        async run(_bin, args) {
          coreArgsLog.push(args);
          routeCallCount++;
          if (routeCallCount === 1) {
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
          }
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              effectiveTier: 'medium',
              groupId: 'fallback-3p',
              modelId: 'claude-sonnet-4',
              provider: 'agy',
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
        nowFn: () => fixedNow,
        runner: {
          async run(_bin, args) {
            if (args[0] === 'usage') {
              usageCallCount++;
              // First call: gemini-5h depleted (5%), second call: 3p healthy (80%).
              return {
                exitCode: 0,
                stderr: '',
                stdout: usageCallCount === 1
                  ? realUsageV161Json({ gemini5h: 0.05, geminiWeekly: 0.9, tp5h: 0.8, tpWeekly: 0.9 })
                  : realUsageV161Json({ gemini5h: 0.05, geminiWeekly: 0.9, tp5h: 0.8, tpWeekly: 0.9 }),
              };
            }
            if (args[0] === 'models') {
              return {
                exitCode: 0,
                stderr: '',
                stdout: 'Fetching available models...\nfallback-3p-slug\tFallback Third Party (Medium)\n',
              };
            }
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                type: 'result',
                handoff: {
                  status: 'ok',
                  summary: 'Fallback group succeeded',
                  verifyStatus: 'PASS',
                  done: true,
                },
              }),
            };
          },
        },
      },
    });

    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate(),
      hitlNotifier: { async sendHandoffCard() { return { channelId: '123456789012345678', messageId: 'm1' }; } },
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
      nowFn: () => fixedNow,
    });

    const res = await engine.executeTask({ prompt: 'Run with fallback', mode: 'plan' });
    assert.equal(res.fallbackUsed, true);
    assert.equal(res.routeDecision.groupId, 'fallback-3p');
    assert.equal(res.stepOutcome?.outcome, 'auto_approved');
    assert.equal(store.getActiveCooldownGroups(fixedNow)[0]?.groupId, 'heavy-gemini');

    // Second route call MUST forward --exclude-groups heavy-gemini.
    const exclIdx = coreArgsLog[1].indexOf('--exclude-groups');
    assert.ok(exclIdx !== -1);
    assert.equal(coreArgsLog[1][exclIdx + 1], 'heavy-gemini');
  } finally {
    store.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test('CLI run supports --dry-run --json and rejects missing workdir, non-plan mode, and arbitrary raw flags', () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-cli-run-'));
  const dbPath = path.join(workdir, 'test.sqlite');
  const cliPath = path.resolve('bin/the-assistant.ts');

  try {
    const okRun = spawnSync(
      process.execPath,
      [cliPath, 'run', '--prompt', 'plan check', '--mode', 'plan', '--dry-run', '--json', '--db', dbPath],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          THE_ASSISTANT_WORKDIR: workdir,
          AGY_CLI_BIN: process.execPath,
          THE_CORE_ENTRY: '',
        },
      },
    );
    assert.equal(okRun.status, 0, okRun.stdout + okRun.stderr);
    const okJson = JSON.parse(okRun.stdout) as { ok: boolean; dryRun: boolean; mode: string; workerName: string };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.dryRun, true);
    assert.equal(okJson.mode, 'plan');
    assert.equal(okJson.workerName, 'agy-cli');

    // Missing workdir fails closed with exit code 2.
    const noWorkdir = spawnSync(
      process.execPath,
      [cliPath, 'run', '--prompt', 'plan check', '--dry-run', '--json', '--db', dbPath],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          THE_ASSISTANT_WORKDIR: '',
          AGY_CLI_BIN: process.execPath,
        },
      },
    );
    assert.equal(noWorkdir.status, 2);
    assert.equal((JSON.parse(noWorkdir.stdout) as { error: { code: string } }).error.code, 'MISSING_WORKDIR_CONFIG');

    // Non-plan mode rejected fail-closed with exit code 2.
    const badMode = spawnSync(
      process.execPath,
      [cliPath, 'run', '--prompt', 'plan check', '--mode', 'auto', '--dry-run', '--json', '--db', dbPath],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          THE_ASSISTANT_WORKDIR: workdir,
          AGY_CLI_BIN: process.execPath,
        },
      },
    );
    assert.equal(badMode.status, 2);
    assert.equal((JSON.parse(badMode.stdout) as { error: { code: string } }).error.code, 'INVALID_INPUT');

    // Raw arbitrary CLI flags rejected fail-closed.
    const rawFlag = spawnSync(
      process.execPath,
      [cliPath, 'run', '--prompt', 'plan check', '--yolo', '--dry-run', '--json'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          THE_ASSISTANT_WORKDIR: workdir,
          AGY_CLI_BIN: process.execPath,
        },
      },
    );
    assert.notEqual(rawFlag.status, 0);
    assert.match(rawFlag.stdout, /Unsupported flag: --yolo/);
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});
