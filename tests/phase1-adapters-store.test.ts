import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  AdapterError,
  AdapterRegistry,
  AgyCliAdapter,
  ClaudeCodeCliAdapter,
  CodexCliAdapter,
  CoreCliAdapter,
  NativeCommandRunner,
  classifyQuotaOrRateLimitError,
  evaluateAgyUsageJson,
  normalizeAgyEffort,
  parseResetsInMs,
  type CommandRunOptions,
  type CommandRunResult,
  type CommandRunner,
} from '../src/adapters/index.ts';
import { AssistantStore } from '../src/store/index.ts';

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

function healthyUsageStdout(): string {
  return JSON.stringify({
    buckets: {
      'gemini-5h': { remainingPercent: 80, usedPercent: 20 },
      'gemini-weekly': { remainingPercent: 70, usedPercent: 30 },
      '3p-5h': { remainingPercent: 65, usedPercent: 35 },
      '3p-weekly': { remainingPercent: 50, usedPercent: 50 },
    },
  });
}

function okStreamJsonStdout(summary = 'Completed'): string {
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

test('AgyCliAdapter sends prompt strictly via stream-json NDJSON stdin (never argv) and defaults to --mode plan', async () => {
  const secretPrompt = 'Super long prompt with newlines\nand instructions';
  const { runner, calls } = mockRunner((_bin, args) => {
    if (args[0] === 'usage') {
      return { exitCode: 0, stdout: healthyUsageStdout(), stderr: '' };
    }
    if (args[0] === 'models') {
      return {
        exitCode: 0,
        stdout: 'Fetching available models...\nalpha-model\tAlpha Model\n',
        stderr: '',
      };
    }
    return { exitCode: 0, stdout: okStreamJsonStdout('Stdin ok'), stderr: '' };
  });

  const adapter = new AgyCliAdapter({ bin: 'agy', runner });
  const res = await adapter.execute({
    runId: 'r_stdin',
    prompt: secretPrompt,
    model: 'alpha-model',
    effort: 'HIGH',
  });

  assert.equal(res.handoff.summary, 'Stdin ok');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].args, ['usage', '--json']);
  assert.deepEqual(calls[1].args, ['models']);

  const runArgs = calls[2].args;
  assert.ok(runArgs.includes('--input-format'));
  assert.ok(runArgs.includes('--output-format'));
  assert.ok(runArgs.includes('stream-json'));
  assert.ok(runArgs.includes('-p='));
  assert.equal(runArgs[runArgs.indexOf('--mode') + 1], 'plan');
  assert.equal(runArgs[runArgs.indexOf('--model') + 1], 'Alpha Model');
  assert.equal(runArgs[runArgs.indexOf('--effort') + 1], 'high');
  assert.ok(!runArgs.some((a) => a.includes('Super long prompt')));

  const parsedStdin = JSON.parse(calls[2].opts?.stdin?.trim() ?? '{}') as {
    event: string;
    message: { content: string };
  };
  assert.equal(parsedStdin.event, 'user');
  assert.equal(parsedStdin.message.content, secretPrompt);
});

test('AgyCliAdapter normalizes effort, omits --effort on suffixed model IDs, and fails closed on invalid effort or unauthorized edit mode', async () => {
  assert.deepEqual(normalizeAgyEffort('MED', 'gemini-pro'), {
    effort: 'medium',
    modelHasEffortSuffix: false,
    omittedDueToModelSuffix: false,
  });
  assert.deepEqual(normalizeAgyEffort('x-high', 'gemini-pro'), {
    effort: 'xhigh',
    modelHasEffortSuffix: false,
    omittedDueToModelSuffix: false,
  });
  assert.deepEqual(normalizeAgyEffort('high', 'gemini-pro-high'), {
    effort: 'high',
    modelHasEffortSuffix: true,
    omittedDueToModelSuffix: true,
  });
  assert.throws(
    () => normalizeAgyEffort('ultra', 'gemini-pro'),
    (err: unknown) => err instanceof AdapterError && err.code === 'INVALID_INPUT',
  );

  const { runner, calls } = mockRunner((_bin, args) => {
    if (args[0] === 'models') {
      return {
        exitCode: 0,
        stdout: 'Fetching available models...\nalpha-high\tAlpha Model (High)\n',
        stderr: '',
      };
    }
    return {
      exitCode: 0,
      stdout: okStreamJsonStdout('Edit mode ok'),
      stderr: '',
    };
  });
  const adapter = new AgyCliAdapter({ preflightUsage: false, runner });

  // Suffixed model omits --effort
  await adapter.execute({
    runId: 'r_suffix',
    prompt: 'plan only',
    model: 'alpha-high',
    effort: 'high',
  });
  assert.deepEqual(calls[0].args, ['models']);
  assert.equal(calls[1].args[calls[1].args.indexOf('--model') + 1], 'Alpha Model (High)');
  assert.ok(!calls[1].args.includes('--effort'));
  assert.equal(calls[1].args[calls[1].args.indexOf('--mode') + 1], 'plan');

  // Modifying mode without allowEdits=true fails closed
  await assert.rejects(
    () =>
      adapter.execute({
        runId: 'r_no_edits',
        prompt: 'modify files',
        mode: 'accept-edits',
      }),
    (err: unknown) => err instanceof AdapterError && err.code === 'INVALID_INPUT',
  );

  // Modifying mode WITH allowEdits=true succeeds
  await adapter.execute({
    runId: 'r_allow_edits',
    prompt: 'modify files',
    mode: 'accept-edits',
    allowEdits: true,
  });
  assert.equal(calls[2].args[calls[2].args.indexOf('--mode') + 1], 'accept-edits');
});

test('AgyCliAdapter pre-flight checks all 4 usage buckets at <=10% remaining and persists cooldown in SQLite', async () => {
  const fixedNow = 1_760_000_000_000;
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const cases: Array<{
      bucket: 'gemini-5h' | 'gemini-weekly' | '3p-5h' | '3p-weekly';
      model: string;
      groupId: string;
      entry: Record<string, unknown>;
      expectedMinDurationMs: number;
    }> = [
      {
        bucket: 'gemini-5h',
        model: 'gemini-pro',
        groupId: 'heavy-high',
        entry: { remainingPercent: 5, resetsIn: 'Resets in 25m' },
        expectedMinDurationMs: 25 * 60_000,
      },
      {
        bucket: 'gemini-weekly',
        model: 'gemini-pro',
        groupId: 'heavy-medium',
        entry: { usedPercent: 96, resetsIn: 'Resets in 2h 10m' },
        expectedMinDurationMs: (2 * 60 + 10) * 60_000,
      },
      {
        bucket: '3p-5h',
        model: 'claude-sonnet',
        groupId: 'claude',
        entry: { remainingPercent: 5, resetsIn: 'Resets in 45s' },
        expectedMinDurationMs: 45_000,
      },
      {
        bucket: '3p-weekly',
        model: 'codex-medium',
        groupId: 'codex',
        entry: { usedPercent: 95 },
        expectedMinDurationMs: 60 * 60_000,
      },
    ];

    for (const tc of cases) {
      const buckets: Record<string, unknown> = {
        'gemini-5h': { remainingPercent: 80 },
        'gemini-weekly': { remainingPercent: 80 },
        '3p-5h': { remainingPercent: 80 },
        '3p-weekly': { remainingPercent: 80 },
      };
      buckets[tc.bucket] = tc.entry;

      const { runner, calls } = mockRunner(() => ({
        exitCode: 0,
        stdout: JSON.stringify({ buckets }),
        stderr: '',
      }));

      const adapter = new AgyCliAdapter({
        runner,
        cooldownStore: store,
        nowFn: () => fixedNow,
      });

      await assert.rejects(
        () =>
          adapter.execute({
            runId: `run_${tc.bucket}`,
            prompt: 'should be blocked preflight',
            model: tc.model,
            groupId: tc.groupId,
          }),
        (err: unknown) => {
          assert.ok(err instanceof AdapterError);
          assert.equal(err.code, 'USAGE_THRESHOLD');
          assert.equal(err.cooldown?.reason, 'usage_threshold');
          assert.equal(err.cooldown?.bucket, tc.bucket);
          assert.equal(err.cooldown?.cooldownUntilMs, fixedNow + tc.expectedMinDurationMs);
          return true;
        },
      );
      // Only usage preflight ran — worker prompt was never invoked (0 tokens!)
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].args, ['usage', '--json']);
    }

    const active = store.getActiveCooldownGroups(fixedNow);
    assert.equal(active.length, 4);
    assert.ok(active.every((row) => row.reason === 'usage_threshold'));
  } finally {
    store.close();
  }
});

test('Quota classifier handles JSON and plain-text 429/RESOURCE_EXHAUSTED errors and parses "Resets in ..." accurately', async () => {
  assert.deepEqual(parseResetsInMs('Resets in 2h 15m 30s'), {
    durationMs: (2 * 3600 + 15 * 60 + 30) * 1000,
    hint: 'Resets in 2h 15m 30s',
  });
  assert.deepEqual(parseResetsInMs('Try again in 45 minutes'), {
    durationMs: 45 * 60 * 1000,
    hint: 'Try again in 45 minutes',
  });
  assert.equal(parseResetsInMs('no duration here'), null);

  const now = 1_760_000_000_000;
  const jsonQuota = classifyQuotaOrRateLimitError({
    groupId: 'heavy-high',
    provider: 'agy-cli',
    nowMs: now,
    stdout: JSON.stringify({
      error: {
        status: 'RESOURCE_EXHAUSTED',
        message: 'Quota exceeded. Resets in 1h 30m',
      },
    }),
  });
  assert.equal(jsonQuota?.reason, 'quota_exhausted');
  assert.equal(jsonQuota?.cooldown.cooldownUntilMs, now + 90 * 60_000);

  const plain429 = classifyQuotaOrRateLimitError({
    groupId: 'heavy-medium',
    provider: 'agy-cli',
    nowMs: now,
    stderr: 'HTTP 429 Too Many Requests: rate limit hit. Resets in 90s',
  });
  assert.equal(plain429?.reason, '429_rate_limit');
  assert.equal(plain429?.cooldown.cooldownUntilMs, now + 90_000);

  // Fallback cooldown when no "Resets in ..." present
  const plainFallback = classifyQuotaOrRateLimitError({
    groupId: 'light-low',
    provider: 'agy-cli',
    nowMs: now,
    stderr: 'RESOURCE_EXHAUSTED: quota exceeded',
  });
  assert.equal(plainFallback?.reason, 'quota_exhausted');
  assert.equal(plainFallback?.cooldown.cooldownUntilMs, now + 60 * 60_000);

  // End-to-end inside AgyCliAdapter recording cooldown to SQLite
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const adapter = new AgyCliAdapter({
      preflightUsage: false,
      cooldownStore: store,
      nowFn: () => now,
      runner: mockRunner(() => ({
        exitCode: 1,
        stdout: '',
        stderr: 'HTTP 429 rate limit exceeded. Resets in 2m',
      })).runner,
    });
    await assert.rejects(
      () => adapter.execute({ runId: 'r_429', prompt: 'hi', groupId: 'heavy-high' }),
      (err: unknown) => err instanceof AdapterError && err.code === 'RATE_LIMITED',
    );
    const active = store.getActiveCooldownGroups(now);
    assert.equal(active.length, 1);
    assert.equal(active[0].groupId, 'heavy-high');
    assert.equal(active[0].reason, '429_rate_limit');
    assert.equal(active[0].cooldownUntilMs, now + 120_000);
  } finally {
    store.close();
  }
});

test('parseResetsInMs rejects hex/UUID/huge tokens and durations > 30d; AssistantStore clamps and heals poisoned rows', () => {
  const now = 1_760_000_000_000;
  const maxHorizonMs = 30 * 24 * 60 * 60_000;

  // Standalone pure durations still parse; durations > 30d are rejected
  assert.deepEqual(parseResetsInMs('2h 15m 30s'), {
    durationMs: (2 * 3600 + 15 * 60 + 30) * 1000,
    hint: '2h 15m 30s',
  });
  assert.equal(parseResetsInMs('Resets in 2h15m')?.durationMs, (2 * 60 + 15) * 60_000);
  assert.equal(parseResetsInMs('Resets in 31d'), null);
  // A long run of duration-like tokens must not make the parser backtrack
  const parseStart = performance.now();
  assert.equal(parseResetsInMs(`${'1s '.repeat(5000)}!`), null);
  assert.ok(performance.now() - parseStart < 1000);
  assert.equal(parseResetsInMs('465515421d'), null);

  // Prose/JSON without "Resets in" containing UUID/hex/number suffixes must NOT produce bogus cooldowns
  const noisyLimitMsg = 'You hit your 5-hour limit. request_id=465515421d-a3f92c18m-7890s session=deadbeef1234h';
  assert.equal(parseResetsInMs(noisyLimitMsg), null);
  const classified = classifyQuotaOrRateLimitError({
    groupId: 'claude',
    provider: 'claude-cli',
    nowMs: now,
    stderr: noisyLimitMsg,
  });
  assert.equal(classified?.reason, 'quota_exhausted');
  assert.equal(classified?.cooldown.cooldownUntilMs, now + 60 * 60_000);
  assert.equal(classified?.cooldown.resetHint, null);

  // AssistantStore clamps oversized cooldownUntilMs and auto-deletes poisoned 64-bit rows on open
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-ts-heal-'));
  const dbPath = path.join(tmpDir, 'heal.sqlite');
  try {
    const store1 = new AssistantStore({ dbPath });
    const clamped = store1.setCooldown({
      groupId: 'claude',
      provider: 'claude-cli',
      reason: 'quota_exhausted',
      cooldownUntilMs: 40220532433543840,
      nowMs: now,
    });
    assert.equal(clamped.cooldownUntilMs, now + maxHorizonMs);
    store1.close();

    // Inject a poisoned > MAX_SAFE_INTEGER row directly via SQLite
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(
      "INSERT OR REPLACE INTO group_cooldowns (group_id, provider, reason, cooldown_until_ms, reset_hint, consecutive_hits, updated_at) VALUES ('claude', 'claude-cli', 'quota_exhausted', 40220532433543840, 'poison', 1, '2026-12-29T16:25:00.000Z');",
    );
    rawDb.close();

    // Reopening AssistantStore must auto-heal the poisoned row so getActiveCooldownGroups() does not throw RangeError
    const store2 = new AssistantStore({ dbPath });
    try {
      const active = store2.getActiveCooldownGroups(now);
      assert.deepEqual(active, []);
    } finally {
      store2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('NativeCommandRunner enforces hard timeout and rejects with TIMEOUT', async () => {
  const runner = new NativeCommandRunner();
  const start = Date.now();
  await assert.rejects(
    () =>
      runner.run(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
        timeoutMs: 150,
      }),
    (err: unknown) => err instanceof AdapterError && err.code === 'TIMEOUT',
  );
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 4000, `Expected timeout cleanup quickly, took ${elapsed}ms`);
});

test('AdapterRegistry resolves agy, stub fail-closed claude/codex, and rejects unknown drivers', async () => {
  const registry = new AdapterRegistry();
  assert.ok(registry.resolve('agy') instanceof AgyCliAdapter);
  assert.ok(registry.resolve('agy-cli') instanceof AgyCliAdapter);
  assert.ok(registry.resolve('claude-cli') instanceof ClaudeCodeCliAdapter);
  assert.ok(registry.resolve('codex-cli') instanceof CodexCliAdapter);
  assert.equal(registry.resolve('claude-cli').status, 'stub');
  assert.equal(registry.resolve('codex-cli').status, 'stub');

  await assert.rejects(
    () => registry.resolve('claude-cli').execute({ runId: 'r1', prompt: 'hi' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'NOT_IMPLEMENTED',
  );
  await assert.rejects(
    () => registry.resolve('codex-cli').execute({ runId: 'r2', prompt: 'hi' }),
    (err: unknown) => err instanceof AdapterError && err.code === 'NOT_IMPLEMENTED',
  );
  assert.throws(
    () => registry.resolve('unknown-driver'),
    (err: unknown) => err instanceof AdapterError && err.code === 'MISSING_CONFIG',
  );
});

test('AssistantStore enables busy_timeout + WAL, manages group_cooldowns, and CoreCliAdapter passes --exclude-groups', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'the-assistant-p1-store-'));
  const dbPath = path.join(tempDir, 'state.sqlite');
  try {
    const defaultStore = new AssistantStore({ dbPath });
    assert.equal(defaultStore.getBusyTimeoutMs(), 5000);
    defaultStore.close();

    const customStore = new AssistantStore({ dbPath, busyTimeoutMs: 2500 });
    try {
      assert.equal(customStore.getBusyTimeoutMs(), 2500);
      const t0 = 1_760_000_000_000;
      const first = customStore.setCooldown({
        groupId: 'heavy-high',
        provider: 'agy-cli',
        reason: '429_rate_limit',
        cooldownUntilMs: t0 + 60_000,
        resetHint: 'Resets in 1m',
        nowMs: t0,
      });
      assert.equal(first.consecutiveHits, 1);

      const second = customStore.setCooldown({
        groupId: 'heavy-high',
        provider: 'agy-cli',
        reason: 'quota_exhausted',
        cooldownUntilMs: t0 + 180_000,
        nowMs: t0 + 10_000,
      });
      assert.equal(second.consecutiveHits, 2);
      assert.equal(second.cooldownUntilMs, t0 + 180_000);

      customStore.setCooldown({
        groupId: 'heavy-medium',
        provider: 'agy-cli',
        reason: 'usage_threshold',
        cooldownUntilMs: t0 + 30_000,
        nowMs: t0,
      });

      assert.equal(customStore.getActiveCooldownGroups(t0 + 20_000).length, 2);
      assert.equal(customStore.getActiveCooldownGroups(t0 + 40_000).length, 1);

      const cleared = customStore.clearExpiredCooldowns(t0 + 40_000);
      assert.equal(cleared, 1);
      assert.equal(customStore.getActiveCooldownGroups(t0 + 40_000).length, 1);

      // Verify CoreCliAdapter forwards active cooldown groups as --exclude-groups
      const { runner, calls } = mockRunner(() => ({
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          ok: true,
          groupId: 'light-low',
          excludedGroups: ['heavy-high', 'heavy-medium'],
        }),
      }));
      const coreAdapter = new CoreCliAdapter({
        coreEntryPath: '/opt/the-core/bin/the-core.ts',
        cooldownStore: customStore,
        runner,
      });
      const routeRes = await coreAdapter.route('high', {
        excludeGroups: ['heavy-medium'],
        nowMs: t0 + 40_000,
      });
      assert.equal(routeRes.ok, true);
      const args = calls[0].args;
      const exclIdx = args.indexOf('--exclude-groups');
      assert.ok(exclIdx !== -1);
      assert.equal(args[exclIdx + 1], 'heavy-high,heavy-medium');
    } finally {
      customStore.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('CoreCliAdapter.route honours cooldown groups against the real the-core CLI', async (t) => {
  const siblingCoreEntry = path.resolve(import.meta.dirname, '..', '..', 'the-core', 'bin', 'the-core.ts');
  if (!fs.existsSync(siblingCoreEntry)) {
    t.skip('Sibling the-core repo not present.');
    return;
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-real-core-'));
  const store = new AssistantStore({ dbPath: path.join(tempDir, 'state.sqlite') });
  try {
    const t0 = 1_760_000_000_000;
    store.setCooldown({
      groupId: 'heavy-high',
      provider: 'agy-cli',
      reason: 'quota_exhausted',
      cooldownUntilMs: t0 + 180_000,
      nowMs: t0,
    });
    const realCore = new CoreCliAdapter({
      coreEntryPath: siblingCoreEntry,
      coreRootDir: path.dirname(path.dirname(siblingCoreEntry)),
      cooldownStore: store,
    });
    const realRoute = (await realCore.route('high', {
      excludeGroups: ['heavy-medium'],
      // The group names below belong to this file, not to the machine's own routing.local.json.
      configPath: path.join(path.dirname(path.dirname(siblingCoreEntry)), 'config', 'routing.example.json'),
      nowMs: t0 + 40_000,
    })) as { ok: boolean; effectiveTier: string; groupId: string; excludedGroups: string[] };
    assert.equal(realRoute.ok, true);
    assert.equal(realRoute.effectiveTier, 'medium');
    assert.equal(realRoute.groupId, 'light-low');
    assert.deepEqual(realRoute.excludedGroups, ['heavy-high', 'heavy-medium']);
  } finally {
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('evaluateAgyUsageJson supports real agy usage --json nested schema (command.data.groups[].buckets[])', () => {
  const fixedNow = Date.parse('2026-12-20T16:00:00.000Z');

  // 1) Healthy nested fixture matching real agy usage --json output (including remaining_fraction = 1 without reset_time)
  const healthyRaw = JSON.stringify({
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            id: 'gemini',
            buckets: [
              {
                id: 'gemini-weekly',
                remaining_fraction: 0.9145,
                reset_time: '2026-12-27T03:00:00.000Z',
                description: 'Will refresh in 6 days, 11 hours',
              },
              {
                id: 'gemini-5h',
                remaining_fraction: 0.8489,
                reset_time: '2026-12-20T18:18:00.000Z',
                description: '2 hours, 18 minutes',
              },
            ],
          },
          {
            id: '3p',
            buckets: [
              {
                id: '3p-weekly',
                remaining_fraction: 1,
              },
              {
                id: '3p-5h',
                remainingFraction: 0.75,
                resetTime: '2026-12-20T20:00:00.000Z',
              },
            ],
          },
        ],
      },
    },
  });

  const healthyEval = evaluateAgyUsageJson(healthyRaw, {
    groupId: 'heavy-high',
    provider: 'agy-cli',
    modelId: 'gemini-pro',
    nowMs: fixedNow,
  });
  assert.equal(healthyEval.ok, true);
  assert.equal(healthyEval.buckets.length, 4);
  const gWeekly = healthyEval.buckets.find((b) => b.bucket === 'gemini-weekly')!;
  const g5h = healthyEval.buckets.find((b) => b.bucket === 'gemini-5h')!;
  const tpWeekly = healthyEval.buckets.find((b) => b.bucket === '3p-weekly')!;
  const tp5h = healthyEval.buckets.find((b) => b.bucket === '3p-5h')!;
  assert.ok(Math.abs(gWeekly.remainingPercent - 91.45) < 1e-6);
  assert.ok(Math.abs(gWeekly.usedPercent - 8.55) < 1e-6);
  assert.ok(Math.abs(g5h.remainingPercent - 84.89) < 1e-6);
  assert.equal(tpWeekly.remainingPercent, 100);
  assert.equal(tpWeekly.usedPercent, 0);
  assert.equal(tpWeekly.resetAtMs, null);
  assert.equal(tp5h.remainingPercent, 75);
  assert.equal(tp5h.resetAtMs, Date.parse('2026-12-20T20:00:00.000Z'));

  // 2) Blocked nested fixture: remaining_fraction = 0.04 with ISO-8601 reset_time (<= 5% default threshold)
  const blockedResetIso = '2026-12-20T19:30:00.000Z';
  const blockedRaw = JSON.stringify({
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            id: 'gemini',
            buckets: [
              {
                id: 'gemini-5h',
                remaining_fraction: 0.04,
                reset_time: blockedResetIso,
              },
              {
                id: 'gemini-weekly',
                remaining_fraction: 0.9145,
                reset_time: '2026-12-27T03:00:00.000Z',
              },
            ],
          },
        ],
      },
    },
  });

  const blockedEval = evaluateAgyUsageJson(blockedRaw, {
    groupId: 'heavy-high',
    provider: 'agy-cli',
    modelId: 'gemini-pro',
    nowMs: fixedNow,
  });
  assert.equal(blockedEval.ok, false);
  assert.equal(blockedEval.blockedBucket?.bucket, 'gemini-5h');
  assert.ok(Math.abs((blockedEval.blockedBucket?.remainingPercent ?? 0) - 4) < 1e-6);
  assert.ok(Math.abs((blockedEval.blockedBucket?.usedPercent ?? 0) - 96) < 1e-6);
  assert.equal(blockedEval.cooldown?.cooldownUntilMs, Date.parse(blockedResetIso));
  assert.equal(blockedEval.cooldown?.resetHint, blockedResetIso);

  // 2b) 7% remaining is allowed under the 5% default threshold
  const allowed7Raw = blockedRaw.replace('"remaining_fraction":0.04', '"remaining_fraction":0.07');
  const allowed7Eval = evaluateAgyUsageJson(allowed7Raw, {
    groupId: 'heavy-high',
    provider: 'agy-cli',
    modelId: 'gemini-pro',
    nowMs: fixedNow,
  });
  assert.equal(allowed7Eval.ok, true);

  // 3) Fallback to description parsing when reset_time is missing
  const descFallbackRaw = JSON.stringify({
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            id: 'gemini',
            buckets: [
              {
                id: 'gemini-weekly',
                remaining_fraction: 0.05,
                description: 'refresh in 6 days, 11 hours',
              },
              {
                id: 'gemini-5h',
                remaining_fraction: 0.09,
                description: '2 hours, 18 minutes',
              },
            ],
          },
        ],
      },
    },
  });
  const descEval = evaluateAgyUsageJson(descFallbackRaw, {
    groupId: 'heavy-high',
    provider: 'agy-cli',
    modelId: 'gemini-pro',
    nowMs: fixedNow,
  });
  assert.equal(descEval.ok, false);
  assert.equal(descEval.blockedBucket?.bucket, 'gemini-weekly');
  const expectedWeeklyMs = (6 * 24 + 11) * 60 * 60_000;
  assert.equal(descEval.cooldown?.cooldownUntilMs, fixedNow + expectedWeeklyMs);
  const g5hDesc = descEval.buckets.find((b) => b.bucket === 'gemini-5h')!;
  const expected5hMs = (2 * 60 + 18) * 60_000;
  assert.equal(g5hDesc.resetAtMs, fixedNow + expected5hMs);

  // 4) Does NOT multiply remainingPercent (0..100) by 100
  const pctRaw = JSON.stringify({
    buckets: {
      'gemini-5h': { remainingPercent: 0.5 },
      'gemini-weekly': { remainingPercent: 1 },
    },
  });
  const pctEval = evaluateAgyUsageJson(pctRaw, {
    groupId: 'heavy-high',
    provider: 'agy-cli',
    modelId: 'gemini-pro',
    nowMs: fixedNow,
  });
  assert.equal(pctEval.ok, false);
  assert.equal(pctEval.blockedBucket?.bucket, 'gemini-5h');
  assert.equal(pctEval.blockedBucket?.remainingPercent, 0.5);
  assert.equal(pctEval.blockedBucket?.usedPercent, 99.5);
});
