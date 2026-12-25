import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import {
  DiscordGatewayClient,
  loadDiscordConfig,
  type ExpireHandoffCardOutcome,
  type FetchLike,
  type HitlNotifier,
} from '../src/discord/index.ts';
import {
  TheAssistantOrchestrator,
  DEFAULT_HITL_SWEEP_INTERVAL_SEC,
  DEFAULT_HITL_TIMEOUT_SEC,
  HitlSchedulerConfigError,
  HitlTimeoutScheduler,
  parseHitlSchedulerConfig,
} from '../src/orchestrator/index.ts';
import { PolicyGate } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

const VALID_ENV = {
  DISCORD_BOT_TOKEN: 'TEST_FAKE_BOT_TOKEN_1234567890_SAFE',
  DISCORD_CHANNEL_ID: '123456789012345678',
  DISCORD_ALLOWED_USER_IDS: '987654321098765432',
};

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHeaderMap(entries: Record<string, string> = {}): { get(name: string): string | null } {
  const lower = new Map(Object.entries(entries).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    get(name: string): string | null {
      return lower.get(name.toLowerCase()) ?? null;
    },
  };
}

function makeGateway(
  fetchImpl: FetchLike,
  logs: Array<{ level: string; eventType: string; message: string }> = [],
): DiscordGatewayClient {
  return new DiscordGatewayClient({
    config: loadDiscordConfig(VALID_ENV),
    fetchImpl,
    onHitlDecision: () => ({ accepted: false, reason: 'unused' }),
    onLog: (level, eventType, message) => {
      logs.push({ level, eventType, message });
    },
  });
}

test('(a) sweepOnce expires overdue items at cutoff, respects ORDER BY + batchLimit, syncs runs.status -> paused, and disables buttons via PATCH', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const baseMs = Date.parse('2026-12-21T03:00:00.000Z');
    const timeoutMs = 1_800_000; // 30 min

    const r1 = store.createRun({ taskTitle: 'Oldest overdue', workerName: 'agy-cli' });
    const r2 = store.createRun({ taskTitle: 'Second overdue', workerName: 'agy-cli' });
    const r3 = store.createRun({ taskTitle: 'Exact cutoff overdue', workerName: 'agy-cli' });
    const rFresh = store.createRun({ taskTitle: 'Still fresh', workerName: 'agy-cli' });

    for (const r of [r1, r2, r3, rFresh]) {
      store.updateRunStatus(r.id, 'waiting_hitl');
    }

    const h1 = store.enqueueHitl({
      id: 'hitl_old_1',
      runId: r1.id,
      reason: 'High risk 1',
      createdAt: new Date(baseMs - timeoutMs - 60_000).toISOString(),
    });
    store.attachDiscordMessage(h1.id, VALID_ENV.DISCORD_CHANNEL_ID, 'msg_1');

    const h2 = store.enqueueHitl({
      id: 'hitl_old_2',
      runId: r2.id,
      reason: 'High risk 2',
      createdAt: new Date(baseMs - timeoutMs - 30_000).toISOString(),
    });
    store.attachDiscordMessage(h2.id, VALID_ENV.DISCORD_CHANNEL_ID, 'msg_2');

    const h3 = store.enqueueHitl({
      id: 'hitl_old_3',
      runId: r3.id,
      reason: 'High risk 3',
      createdAt: new Date(baseMs - timeoutMs).toISOString(),
    });
    store.attachDiscordMessage(h3.id, VALID_ENV.DISCORD_CHANNEL_ID, 'msg_3');

    const hFresh = store.enqueueHitl({
      id: 'hitl_fresh',
      runId: rFresh.id,
      reason: 'Fresh item',
      createdAt: new Date(baseMs - timeoutMs + 1_000).toISOString(),
    });

    const patchCalls: Array<{ url: string; method?: string; body: Record<string, unknown> }> = [];
    const gateway = makeGateway(async (input, init) => {
      patchCalls.push({
        url: String(input),
        method: init?.method,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return { ok: true, status: 200, async json() { return {}; }, async text() { return ''; } };
    });

    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate(),
      hitlNotifier: gateway,
    });

    const scheduler = new HitlTimeoutScheduler({
      store,
      orchestrator,
      notifier: gateway,
      timeoutMs,
      intervalMs: 30_000,
      batchLimit: 2,
      now: () => baseMs,
    });

    // First batch expires only oldest 2 items (ORDER BY created_at ASC LIMIT 2)
    const sweep1 = await scheduler.sweepOnce();
    assert.deepEqual(sweep1, { skipped: false, scanned: 2, expired: 2, patched: 2, patchFailed: 0 });
    assert.equal(store.getHitlItem(h1.id)?.status, 'expired');
    assert.equal(store.getHitlItem(h2.id)?.status, 'expired');
    assert.equal(store.getHitlItem(h3.id)?.status, 'pending');
    assert.equal(store.getHitlItem(hFresh.id)?.status, 'pending');

    // runs.status transitioned waiting_hitl -> paused with HITL_EXPIRED
    assert.equal(store.getRun(r1.id)?.status, 'paused');
    assert.equal(store.getRun(r1.id)?.lastError, 'HITL_EXPIRED');
    assert.equal(store.getRun(r2.id)?.status, 'paused');
    assert.equal(store.getRun(r2.id)?.lastError, 'HITL_EXPIRED');
    assert.equal(store.getRun(r3.id)?.status, 'waiting_hitl');
    assert.equal(store.getRun(rFresh.id)?.status, 'waiting_hitl');

    // PATCH disabled all buttons
    assert.equal(patchCalls.length, 2);
    assert.equal(patchCalls[0].method, 'PATCH');
    assert.match(patchCalls[0].url, /\/messages\/msg_1$/);
    assert.match(patchCalls[1].url, /\/messages\/msg_2$/);
    const comps = (patchCalls[0].body.components as Array<{ components: Array<{ disabled?: boolean }> }>)[0].components;
    assert.ok(comps.every((b) => b.disabled === true));

    // Second batch expires exact-cutoff item, leaves fresh item pending
    const sweep2 = await scheduler.sweepOnce();
    assert.deepEqual(sweep2, { skipped: false, scanned: 1, expired: 1, patched: 1, patchFailed: 0 });
    assert.equal(store.getHitlItem(h3.id)?.status, 'expired');
    assert.equal(store.getRun(r3.id)?.status, 'paused');
    assert.equal(store.getHitlItem(hFresh.id)?.status, 'pending');
    assert.equal(store.getRun(rFresh.id)?.status, 'waiting_hitl');

    // transitionRunStatusIf guard: does not overwrite non-waiting_hitl runs
    const rDone = store.createRun({ taskTitle: 'Already approved', workerName: 'agy-cli' });
    store.updateRunStatus(rDone.id, 'approved');
    const hDone = store.enqueueHitl({
      id: 'hitl_done_run',
      runId: rDone.id,
      reason: 'Race test',
      createdAt: new Date(baseMs - timeoutMs - 1_000).toISOString(),
    });
    assert.ok(orchestrator.expireHitlItem(hDone.id));
    assert.equal(store.getRun(rDone.id)?.status, 'approved');
  } finally {
    store.close();
  }
});

test('(b) late click after scheduled expiry returns HITL_EXPIRED fail-closed and race skips PATCH', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const baseMs = Date.parse('2026-12-21T03:00:00.000Z');
    const run = store.createRun({ taskTitle: 'Late click test', workerName: 'agy-cli' });
    store.updateRunStatus(run.id, 'waiting_hitl');
    const hitl = store.enqueueHitl({
      id: 'hitl_late_1',
      runId: run.id,
      reason: 'Sensitive',
      createdAt: new Date(baseMs - 120_000).toISOString(),
    });
    store.attachDiscordMessage(hitl.id, VALID_ENV.DISCORD_CHANNEL_ID, 'msg_late');

    let patchCount = 0;
    const gateway = makeGateway(async () => {
      patchCount++;
      return { ok: true, status: 200, async json() { return {}; }, async text() { return ''; } };
    });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate(),
      hitlNotifier: gateway,
    });
    const scheduler = new HitlTimeoutScheduler({
      store,
      orchestrator,
      notifier: gateway,
      timeoutMs: 60_000,
      intervalMs: 30_000,
      now: () => baseMs,
    });

    await scheduler.sweepOnce();
    assert.equal(patchCount, 1);

    const lateOutcome = await orchestrator.handleHitlDecision({
      hitlId: hitl.id,
      action: 'approve',
      userId: VALID_ENV.DISCORD_ALLOWED_USER_IDS,
      username: 'owner',
      interactionId: 'int_1',
      interactionToken: 'tok_1',
    });
    assert.deepEqual(lateOutcome, { accepted: false, reason: 'HITL_EXPIRED' });
    assert.equal(store.getHitlItem(hitl.id)?.status, 'expired');
    assert.equal(store.getRun(run.id)?.status, 'paused');

    // Race check: if user resolved between query and expireHitlItem, PATCH must be skipped
    const rRace = store.createRun({ taskTitle: 'Race win', workerName: 'agy-cli' });
    store.updateRunStatus(rRace.id, 'waiting_hitl');
    const hRace = store.enqueueHitl({
      id: 'hitl_race_1',
      runId: rRace.id,
      reason: 'Race',
      createdAt: new Date(baseMs - 120_000).toISOString(),
    });
    store.attachDiscordMessage(hRace.id, VALID_ENV.DISCORD_CHANNEL_ID, 'msg_race');
    const origExpire = orchestrator.expireHitlItem.bind(orchestrator);
    orchestrator.expireHitlItem = (id, reason) => {
      store.resolveHitl(id, 'approved', VALID_ENV.DISCORD_ALLOWED_USER_IDS);
      return origExpire(id, reason);
    };
    const raceSweep = await scheduler.sweepOnce();
    assert.equal(raceSweep.scanned, 1);
    assert.equal(raceSweep.expired, 0);
    assert.equal(raceSweep.patched, 0);
    assert.equal(patchCount, 1);
    assert.equal(store.getHitlItem(hRace.id)?.status, 'approved');
  } finally {
    store.close();
  }
});

test('(c) scheduler.start() immediately sweeps overdue items accumulated before restart', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const baseMs = Date.parse('2026-12-21T04:00:00.000Z');
    const run = store.createRun({ taskTitle: 'Downtime overdue', workerName: 'agy-cli' });
    store.updateRunStatus(run.id, 'waiting_hitl');
    const hitl = store.enqueueHitl({
      id: 'hitl_restart_1',
      runId: run.id,
      reason: 'Overdue while stopped',
      createdAt: new Date(baseMs - 3_600_000).toISOString(),
    });
    store.attachDiscordMessage(hitl.id, VALID_ENV.DISCORD_CHANNEL_ID, 'msg_restart');

    const patchedDeferred = createDeferred<void>();
    const gateway = makeGateway(async () => {
      patchedDeferred.resolve();
      return { ok: true, status: 200, async json() { return {}; }, async text() { return ''; } };
    });

    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate(),
      hitlNotifier: gateway,
    });

    const scheduler = new HitlTimeoutScheduler({
      store,
      orchestrator,
      notifier: gateway,
      timeoutMs: 1_800_000,
      // Very long interval proves the sweep ran immediately on start() rather than waiting a tick.
      intervalMs: 600_000,
      now: () => baseMs,
    });

    scheduler.start();
    await patchedDeferred.promise;
    await scheduler.stop();

    assert.equal(store.getHitlItem(hitl.id)?.status, 'expired');
    assert.equal(store.getRun(run.id)?.status, 'paused');
    assert.equal(store.getRun(run.id)?.lastError, 'HITL_EXPIRED');
  } finally {
    store.close();
  }
});

test('(d) in-flight guard skips overlapping sweepOnce calls while previous PATCH is pending', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const baseMs = Date.parse('2026-12-21T05:00:00.000Z');
    const run = store.createRun({ taskTitle: 'Slow PATCH', workerName: 'agy-cli' });
    store.updateRunStatus(run.id, 'waiting_hitl');
    const hitl = store.enqueueHitl({
      id: 'hitl_inflight_1',
      runId: run.id,
      reason: 'High risk',
      createdAt: new Date(baseMs - 120_000).toISOString(),
    });
    store.attachDiscordMessage(hitl.id, VALID_ENV.DISCORD_CHANNEL_ID, 'msg_slow');

    const patchStarted = createDeferred<void>();
    const releasePatch = createDeferred<ExpireHandoffCardOutcome>();
    let patchCalls = 0;

    const notifier: HitlNotifier = {
      async sendHandoffCard() {
        return { channelId: VALID_ENV.DISCORD_CHANNEL_ID, messageId: 'msg_slow' };
      },
      async expireHandoffCard() {
        patchCalls++;
        patchStarted.resolve();
        return releasePatch.promise;
      },
    };

    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate(),
      hitlNotifier: notifier,
    });

    const scheduler = new HitlTimeoutScheduler({
      store,
      orchestrator,
      notifier,
      timeoutMs: 60_000,
      intervalMs: 30_000,
      now: () => baseMs,
    });

    const firstSweep = scheduler.sweepOnce();
    await patchStarted.promise;

    const overlappingSweep = await scheduler.sweepOnce();
    assert.deepEqual(overlappingSweep, {
      skipped: true,
      scanned: 0,
      expired: 0,
      patched: 0,
      patchFailed: 0,
    });
    assert.equal(patchCalls, 1);

    releasePatch.resolve({ ok: true, status: 200, attempts: 1 });
    const firstResult = await firstSweep;
    assert.deepEqual(firstResult, {
      skipped: false,
      scanned: 1,
      expired: 1,
      patched: 1,
      patchFailed: 0,
    });
  } finally {
    store.close();
  }
});

test('(e) expireHandoffCard stops immediately on 404/10008 and 403, retries 429 and network errors with bounded backoff, and redacts secrets', async () => {
  const sleepCalls: number[] = [];
  const noOpSleep = async (ms: number): Promise<void> => {
    sleepCalls.push(ms);
  };

  // 1) HTTP 404 + Discord code 10008 Unknown Message -> permanent, 1 attempt, no sleep
  const logs404: Array<{ level: string; eventType: string; message: string }> = [];
  let calls404 = 0;
  const gw404 = makeGateway(async () => {
    calls404++;
    return {
      ok: false,
      status: 404,
      async json() { return {}; },
      async text() {
        return JSON.stringify({
          code: 10008,
          message: 'Unknown Message DISCORD_BOT_TOKEN=SECRET_404_VALUE',
        });
      },
    };
  }, logs404);
  const out404 = await gw404.expireHandoffCard({
    channelId: VALID_ENV.DISCORD_CHANNEL_ID,
    messageId: 'msg_missing',
    hitlId: 'hitl_404',
    maxAttempts: 3,
    baseBackoffMs: 100,
    sleepImpl: noOpSleep,
  });
  assert.equal(out404.ok, false);
  if (!out404.ok) {
    assert.equal(out404.kind, 'permanent');
    assert.equal(out404.status, 404);
    assert.equal(out404.discordCode, 10008);
    assert.equal(out404.attempts, 1);
    assert.ok(!out404.error.includes('SECRET_404_VALUE'));
  }
  assert.equal(calls404, 1);
  assert.equal(sleepCalls.length, 0);
  assert.equal(logs404[0].eventType, 'discord_expire_card_permanent_error');
  assert.ok(!logs404[0].message.includes('SECRET_404_VALUE'));

  // 2) HTTP 403 -> permanent, 1 attempt
  let calls403 = 0;
  const gw403 = makeGateway(async () => {
    calls403++;
    return { ok: false, status: 403, async json() { return {}; }, async text() { return 'Missing Permissions'; } };
  });
  const out403 = await gw403.expireHandoffCard({
    channelId: VALID_ENV.DISCORD_CHANNEL_ID,
    messageId: 'msg_403',
    hitlId: 'hitl_403',
    maxAttempts: 3,
    sleepImpl: noOpSleep,
  });
  assert.equal(out403.ok, false);
  if (!out403.ok) {
    assert.equal(out403.kind, 'permanent');
    assert.equal(out403.status, 403);
    assert.equal(out403.attempts, 1);
  }
  assert.equal(calls403, 1);

  // 3) HTTP 429 with Retry-After clamped to maxRetryAfterMs -> bounded retry (3 attempts)
  const retrySleeps: number[] = [];
  let calls429 = 0;
  const gw429 = makeGateway(async () => {
    calls429++;
    return {
      ok: false,
      status: 429,
      headers: createHeaderMap({ 'retry-after': '120' }),
      async json() { return {}; },
      async text() { return JSON.stringify({ message: 'rate limited', retry_after: 120 }); },
    };
  });
  const out429 = await gw429.expireHandoffCard({
    channelId: VALID_ENV.DISCORD_CHANNEL_ID,
    messageId: 'msg_429',
    hitlId: 'hitl_429',
    maxAttempts: 3,
    baseBackoffMs: 100,
    maxRetryAfterMs: 500,
    sleepImpl: async (ms) => { retrySleeps.push(ms); },
  });
  assert.equal(out429.ok, false);
  if (!out429.ok) {
    assert.equal(out429.kind, 'transient');
    assert.equal(out429.status, 429);
    assert.equal(out429.attempts, 3);
  }
  assert.equal(calls429, 3);
  assert.deepEqual(retrySleeps, [500, 500]); // Clamped to maxRetryAfterMs

  // 4) Transient network error twice then 200 OK -> succeeds on attempt 3
  const netSleeps: number[] = [];
  let callsNet = 0;
  const gwNet = makeGateway(async () => {
    callsNet++;
    if (callsNet < 3) {
      throw new Error('fetch failed ECONNRESET');
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return ''; } };
  });
  const outNet = await gwNet.expireHandoffCard({
    channelId: VALID_ENV.DISCORD_CHANNEL_ID,
    messageId: 'msg_net',
    hitlId: 'hitl_net',
    maxAttempts: 3,
    baseBackoffMs: 50,
    maxRetryAfterMs: 500,
    sleepImpl: async (ms) => { netSleeps.push(ms); },
  });
  assert.deepEqual(outNet, { ok: true, status: 200, attempts: 3 });
  assert.deepEqual(netSleeps, [50, 100]);

  // 5) Persistent network error exhausts retry safely without throwing or crashing scheduler
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const baseMs = Date.parse('2026-12-21T06:00:00.000Z');
    const run = store.createRun({ taskTitle: 'Network down', workerName: 'agy-cli' });
    store.updateRunStatus(run.id, 'waiting_hitl');
    const hitl = store.enqueueHitl({
      id: 'hitl_net_fail',
      runId: run.id,
      reason: 'High risk',
      createdAt: new Date(baseMs - 120_000).toISOString(),
    });
    store.attachDiscordMessage(hitl.id, VALID_ENV.DISCORD_CHANNEL_ID, 'msg_net_fail');

    const gwDown = makeGateway(async () => {
      throw new Error('ENOTFOUND discord.com');
    });
    const orch = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate(),
      hitlNotifier: gwDown,
    });
    const scheduler = new HitlTimeoutScheduler({
      store,
      orchestrator: orch,
      notifier: gwDown,
      timeoutMs: 60_000,
      intervalMs: 30_000,
      now: () => baseMs,
      patchRetryOptions: { maxAttempts: 2, baseBackoffMs: 10, maxRetryAfterMs: 50, sleepImpl: noOpSleep },
    });

    const result = await scheduler.sweepOnce();
    assert.deepEqual(result, {
      skipped: false,
      scanned: 1,
      expired: 1,
      patched: 0,
      patchFailed: 1,
    });
    assert.equal(store.getHitlItem(hitl.id)?.status, 'expired');
    assert.equal(store.getRun(run.id)?.status, 'paused');
  } finally {
    store.close();
  }
});

test('(f) stop() aborts pending retry and waits for in-flight sweep before store.close(); env parser & CLI check-env validate defaults and invalid values', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  const baseMs = Date.parse('2026-12-21T07:00:00.000Z');
  const run = store.createRun({ taskTitle: 'Graceful shutdown', workerName: 'agy-cli' });
  store.updateRunStatus(run.id, 'waiting_hitl');
  const hitl = store.enqueueHitl({
    id: 'hitl_stop_1',
    runId: run.id,
    reason: 'Shutdown test',
    createdAt: new Date(baseMs - 120_000).toISOString(),
  });
  store.attachDiscordMessage(hitl.id, VALID_ENV.DISCORD_CHANNEL_ID, 'msg_stop');

  const retrySleepStarted = createDeferred<void>();
  let retryAborted = false;
  let stopResolved = false;

  const gateway = makeGateway(async () => {
    return {
      ok: false,
      status: 503,
      async json() { return {}; },
      async text() { return 'Service Unavailable'; },
    };
  });

  const orchestrator = new TheAssistantOrchestrator({
    store,
    policyGate: new PolicyGate(),
    hitlNotifier: gateway,
  });

  const scheduler = new HitlTimeoutScheduler({
    store,
    orchestrator,
    notifier: gateway,
    timeoutMs: 60_000,
    intervalMs: 600_000,
    now: () => baseMs,
    patchRetryOptions: {
      maxAttempts: 3,
      baseBackoffMs: 10_000,
      maxRetryAfterMs: 10_000,
      sleepImpl: (_ms, signal) => new Promise<void>((_resolve, reject) => {
        retrySleepStarted.resolve();
        if (signal?.aborted) {
          retryAborted = true;
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          return;
        }
        signal?.addEventListener('abort', () => {
          retryAborted = true;
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        }, { once: true });
      }),
    },
  });

  scheduler.start();
  await retrySleepStarted.promise;

  const stopPromise = scheduler.stop().then(() => {
    stopResolved = true;
  });
  await stopPromise;

  assert.equal(retryAborted, true);
  assert.equal(stopResolved, true);
  // Confirm store is still open and readable until caller closes it after stop()
  assert.equal(store.getHitlItem(hitl.id)?.status, 'expired');
  assert.equal(store.getRun(run.id)?.status, 'paused');
  store.close();

  // Env parser defaults & custom valid values
  const defaults = parseHitlSchedulerConfig({});
  assert.equal(defaults.timeoutSec, DEFAULT_HITL_TIMEOUT_SEC);
  assert.equal(defaults.timeoutMs, 1_800_000);
  assert.equal(defaults.sweepIntervalSec, DEFAULT_HITL_SWEEP_INTERVAL_SEC);
  assert.equal(defaults.sweepIntervalMs, 30_000);

  const custom = parseHitlSchedulerConfig({
    THE_ASSISTANT_HITL_TIMEOUT_SEC: '120',
    THE_ASSISTANT_HITL_SWEEP_INTERVAL_SEC: '15',
  });
  assert.equal(custom.timeoutSec, 120);
  assert.equal(custom.sweepIntervalSec, 15);

  for (const bad of ['0', '-5', '1.5', 'abc']) {
    assert.throws(
      () => parseHitlSchedulerConfig({ THE_ASSISTANT_HITL_TIMEOUT_SEC: bad }),
      (err: unknown) => err instanceof HitlSchedulerConfigError && err.code === 'INVALID_ENV',
    );
    assert.throws(
      () => parseHitlSchedulerConfig({ THE_ASSISTANT_HITL_SWEEP_INTERVAL_SEC: bad }),
      (err: unknown) => err instanceof HitlSchedulerConfigError && err.code === 'INVALID_ENV',
    );
  }

  // CLI check-env --json: omitted env uses defaults (exit 0)
  const cliPath = path.resolve('bin/the-assistant.ts');
  const okRun = spawnSync(process.execPath, [cliPath, 'check-env', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, ...VALID_ENV, THE_ASSISTANT_HITL_TIMEOUT_SEC: '', THE_ASSISTANT_HITL_SWEEP_INTERVAL_SEC: '' },
  });
  assert.equal(okRun.status, 0);
  const okJson = JSON.parse(okRun.stdout) as { ok: boolean; hitlScheduler?: { timeoutSec: number; sweepIntervalSec: number } };
  assert.equal(okJson.ok, true);
  assert.deepEqual(okJson.hitlScheduler, { timeoutSec: 1800, sweepIntervalSec: 30 });

  // CLI check-env --json: invalid timeout fails closed (exit 2)
  const badRun = spawnSync(process.execPath, [cliPath, 'check-env', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, ...VALID_ENV, THE_ASSISTANT_HITL_TIMEOUT_SEC: '0' },
  });
  assert.equal(badRun.status, 2);
  const badJson = JSON.parse(badRun.stdout) as { ok: boolean; error?: { code: string } };
  assert.equal(badJson.ok, false);
  assert.equal(badJson.error?.code, 'INVALID_ENV');
});
