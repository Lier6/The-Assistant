import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { CoreCliAdapter } from '../src/adapters/core-cli-adapter.ts';
import { classifyQuotaOrRateLimitError } from '../src/adapters/quota-classifier.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { AdapterError, type WorkerAdapter } from '../src/adapters/types.ts';
import { TaskExecutionEngine } from '../src/orchestrator/execution-engine.ts';
import type { TheAssistantOrchestrator } from '../src/orchestrator/orchestrator.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'bin', 'the-assistant.ts');

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRouterExhaustedError(tier: string, excluded: string[]): Error {
  return new AdapterError(
    'CLI_FAILED',
    `the-core exited with code 1: ${JSON.stringify({
      ok: false,
      error: {
        code: 'ROUTER_EXHAUSTED',
        message: `No eligible model group available for tier "${tier}" (attempted: none, excluded: ${excluded.join(', ')}, retryAfterMs=0).`,
        tier,
        retryAfterMs: 0,
        attemptedGroups: [],
        excludedGroups: excluded,
      },
    })}`,
    1,
  );
}

test('classifyQuotaOrRateLimitError caps 429_rate_limit at 15m while preserving quota_exhausted reset', () => {
  const now = 1_700_000_000_000;
  const fiveDaysMs = 5 * 24 * 60 * 60_000;
  const fifteenMinMs = 15 * 60_000;

  const rateLimited = classifyQuotaOrRateLimitError({
    stderr: 'HTTP 429 Too Many Requests. Resets in 5 days.',
    groupId: 'fast-low',
    provider: 'agy-cli',
    nowMs: now,
  });
  assert.ok(rateLimited);
  assert.equal(rateLimited.reason, '429_rate_limit');
  assert.equal(rateLimited.cooldown.cooldownUntilMs, now + fifteenMinMs);

  const quotaExhausted = classifyQuotaOrRateLimitError({
    stderr: 'RESOURCE_EXHAUSTED: quota exceeded. Resets in 5 days.',
    groupId: 'heavy-medium',
    provider: 'agy-cli',
    nowMs: now,
  });
  assert.ok(quotaExhausted);
  assert.equal(quotaExhausted.reason, 'quota_exhausted');
  assert.equal(quotaExhausted.cooldown.cooldownUntilMs, now + fiveDaysMs);
});

test('AssistantStore.clearCooldown clears single group or all groups and CLI cooldown clear works', () => {
  const tmpDir = createTempDir('the-assistant-cd-clear-');
  const dbPath = path.join(tmpDir, 'test.db');
  const store = new AssistantStore({ dbPath });
  const now = Date.now();
  try {
    store.setCooldown({
      groupId: 'fast-low',
      provider: 'agy-cli',
      reason: '429_rate_limit',
      cooldownUntilMs: now + 600_000,
      nowMs: now,
    });
    store.setCooldown({
      groupId: 'light-low',
      provider: 'agy-cli',
      reason: 'quota_exhausted',
      cooldownUntilMs: now + 600_000,
      nowMs: now,
    });
    store.setCooldown({
      groupId: 'heavy-medium',
      provider: 'agy-cli',
      reason: 'usage_threshold',
      cooldownUntilMs: now + 600_000,
      nowMs: now,
    });

    assert.equal(store.clearCooldown('fast-low'), 1);
    assert.deepEqual(
      store.getActiveCooldownGroups(now).map((c) => c.groupId),
      ['heavy-medium', 'light-low'],
    );
    assert.equal(store.clearCooldown('nonexistent'), 0);
  } finally {
    store.close();
  }

  try {
    const res = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'cooldown', 'clear', '--db', dbPath, '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      action: string;
      cleared: number;
      remainingCooldowns: number;
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.action, 'clear');
    assert.equal(parsed.cleared, 2);
    assert.equal(parsed.remainingCooldowns, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TaskExecutionEngine.resolveRoute auto-heals stale cooldowns when live agy usage is healthy', async () => {
  const tmpDir = createTempDir('the-assistant-auto-heal-');
  const store = new AssistantStore({ dbPath: path.join(tmpDir, 'test.db') });
  const logs: Array<{ level: string; eventType: string; message: string }> = [];
  const now = 1_700_000_000_000;
  try {
    store.setCooldown({
      groupId: 'fast-low',
      provider: 'agy-cli',
      reason: 'usage_threshold',
      cooldownUntilMs: now + 3_600_000,
      nowMs: now - 600_000,
    });
    store.setCooldown({
      groupId: 'light-low',
      provider: 'agy-cli',
      reason: 'quota_exhausted',
      cooldownUntilMs: now + 3_600_000,
      nowMs: now - 600_000,
    });

    const registry = new AdapterRegistry();
    let inspectCalls = 0;
    const mockAgy = {
      name: 'agy',
      async execute() {
        throw new Error('unused');
      },
      async inspectUsage() {
        inspectCalls++;
        return {
          ok: true,
          checkedBuckets: ['gemini-5h', 'gemini-weekly'],
          buckets: [
            { bucket: 'gemini-5h', remainingPercent: 77.2, usedPercent: 22.8, resetHint: null, resetAtMs: null },
            { bucket: 'gemini-weekly', remainingPercent: 92.1, usedPercent: 7.9, resetHint: null, resetAtMs: null },
          ],
        };
      },
    } as unknown as WorkerAdapter;
    registry.register('agy', mockAgy);

    const mockCore = {
      async route(tier: string) {
        const cooled = store.getActiveCooldownGroups(now).map((c) => c.groupId);
        if (cooled.includes('fast-low') && cooled.includes('light-low')) {
          throw makeRouterExhaustedError(tier, cooled);
        }
        return {
          ok: true,
          groupId: 'fast-low',
          provider: 'agy-cli',
          modelId: 'gemini-4-hydrogen-low',
          effectiveTier: tier,
        };
      },
    } as unknown as CoreCliAdapter;

    const engine = new TaskExecutionEngine({
      store,
      orchestrator: {} as TheAssistantOrchestrator,
      adapterRegistry: registry,
      workdirPolicy: { defaultRoot: tmpDir, allowedRoots: [tmpDir] },
      coreAdapter: mockCore,
      onLog: (level, eventType, message) => logs.push({ level, eventType, message }),
    });

    const decision = await engine.resolveRoute('fast', now);
    assert.equal(inspectCalls, 1);
    assert.equal(decision.groupId, 'fast-low');
    assert.equal(store.getActiveCooldownGroups(now).length, 0);
    assert.ok(logs.some((l) => l.eventType === 'cooldown_auto_healed'));
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TaskExecutionEngine.resolveRoute escalates fast -> high when lower tiers have fresh 429 cooldowns', async () => {
  const tmpDir = createTempDir('the-assistant-escalate-');
  const store = new AssistantStore({ dbPath: path.join(tmpDir, 'test.db') });
  const logs: Array<{ level: string; eventType: string; message: string }> = [];
  const now = 1_700_000_000_000;
  try {
    // Fresh (< 5m) short (<= 15m) 429 cooldowns must NOT be auto-healed.
    for (const gid of ['fast-low', 'light-low', 'heavy-medium']) {
      store.setCooldown({
        groupId: gid,
        provider: 'agy-cli',
        reason: '429_rate_limit',
        cooldownUntilMs: now + 5 * 60_000,
        nowMs: now - 30_000,
      });
    }

    const registry = new AdapterRegistry();
    registry.register('agy', {
      name: 'agy',
      async execute() {
        throw new Error('unused');
      },
      async inspectUsage() {
        return {
          ok: true,
          checkedBuckets: ['gemini-5h', 'gemini-weekly'],
          buckets: [
            { bucket: 'gemini-5h', remainingPercent: 80, usedPercent: 20, resetHint: null, resetAtMs: null },
            { bucket: 'gemini-weekly', remainingPercent: 90, usedPercent: 10, resetHint: null, resetAtMs: null },
          ],
        };
      },
    } as unknown as WorkerAdapter);

    const mockCore = {
      async route(tier: string) {
        const cooled = store.getActiveCooldownGroups(now).map((c) => c.groupId);
        if (tier === 'high') {
          return {
            ok: true,
            groupId: 'heavy-high',
            provider: 'agy-cli',
            modelId: 'gemini-4-neon-high',
            effectiveTier: 'high',
            excludedGroups: cooled,
          };
        }
        throw makeRouterExhaustedError(tier, cooled);
      },
    } as unknown as CoreCliAdapter;

    const engine = new TaskExecutionEngine({
      store,
      orchestrator: {} as TheAssistantOrchestrator,
      adapterRegistry: registry,
      workdirPolicy: { defaultRoot: tmpDir, allowedRoots: [tmpDir] },
      coreAdapter: mockCore,
      onLog: (level, eventType, message) => logs.push({ level, eventType, message }),
    });

    const decision = await engine.resolveRoute('fast', now);
    assert.equal(decision.groupId, 'heavy-high');
    assert.equal(decision.effectiveTier, 'high');
    assert.equal(store.getActiveCooldownGroups(now).length, 3);
    assert.ok(logs.some((l) => l.eventType === 'core_route_tier_escalated' && l.message.includes('high')));
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TaskExecutionEngine.resolveRoute throws QUOTA_EXHAUSTED with cooldown summary when all tiers are blocked', async () => {
  const tmpDir = createTempDir('the-assistant-exhausted-');
  const store = new AssistantStore({ dbPath: path.join(tmpDir, 'test.db') });
  const now = 1_700_000_000_000;
  try {
    store.setCooldown({
      groupId: 'fast-low',
      provider: 'agy-cli',
      reason: '429_rate_limit',
      cooldownUntilMs: now + 10 * 60_000,
      resetHint: '10m',
      nowMs: now - 10_000,
    });
    store.setCooldown({
      groupId: 'heavy-high',
      provider: 'agy-cli',
      reason: 'quota_exhausted',
      cooldownUntilMs: now + 2 * 60 * 60_000,
      resetHint: '2h',
      nowMs: now - 10_000,
    });

    const registry = new AdapterRegistry();
    // Override default AgyCliAdapter so this unit test stays offline and skips auto-heal cleanly.
    registry.register('agy', {
      name: 'agy',
      async execute() {
        throw new Error('unused');
      },
    } as unknown as WorkerAdapter);
    const mockCore = {
      async route(tier: string) {
        throw makeRouterExhaustedError(tier, ['fast-low', 'heavy-high']);
      },
    } as unknown as CoreCliAdapter;

    const engine = new TaskExecutionEngine({
      store,
      orchestrator: {} as TheAssistantOrchestrator,
      adapterRegistry: registry,
      workdirPolicy: { defaultRoot: tmpDir, allowedRoots: [tmpDir] },
      coreAdapter: mockCore,
    });

    await assert.rejects(
      () => engine.resolveRoute('fast', now),
      (err: unknown) => {
        assert.ok(err instanceof AdapterError);
        assert.equal(err.code, 'QUOTA_EXHAUSTED');
        assert.match(err.message, /fast-low/);
        assert.match(err.message, /429_rate_limit/);
        assert.match(err.message, /heavy-high/);
        assert.match(err.message, /quota_exhausted/);
        return true;
      },
    );
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
