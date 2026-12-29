import { evaluateAgyUsageJson, resolveRelevantUsageBuckets } from '../src/adapters/quota-classifier.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { CoreCliAdapter } from '../src/adapters/index.ts';
import { QuotaHeadroom, isAgyNativeBucket, isClaudeSharedBucket } from '../src/orchestrator/quota-headroom.ts';

test('QuotaHeadroom serves the tightest window, refreshes in the background and drops old data', async () => {
  let now = 1_000_000;
  let calls = 0;
  let fail = false;
  const quota = new QuotaHeadroom(
    {
      'agy-cli': async () => {
        calls++;
        if (fail) throw new Error('offline');
        return [{ bucket: 'gemini-5h', remainingPercent: 30 }, { bucket: 'gemini-weekly', remainingPercent: 70 }];
      },
      'claude-cli': async () => {
        if (fail) throw new Error('offline');
        return [{ bucket: 'Claude 5h', remainingPercent: 90 }];
      },
    },
    () => now,
  );
  assert.equal(quota.snapshot(), undefined);
  await quota.refresh();
  assert.equal(calls, 1);
  assert.deepEqual(quota.snapshot(), { 'agy-cli': 30, 'claude-cli': 90 });
  fail = true;
  now += 6 * 60_000;
  assert.deepEqual(quota.snapshot(), { 'agy-cli': 30, 'claude-cli': 90 });
  await quota.refresh();
  assert.equal(calls, 2);
  now += 30 * 60_000;
  assert.equal(quota.snapshot(), undefined);
  await quota.refresh();
});

test('one readable provider is not enough to compare, and per-model limits are ignored', async () => {
  const quota = new QuotaHeadroom({ 'agy-cli': async () => [{ bucket: 'gemini-5h', remainingPercent: 5 }], 'claude-cli': async () => [] });
  await quota.refresh();
  assert.equal(quota.snapshot(), undefined);
  assert.deepEqual(['gemini-5h', '3p-5h'].map(isAgyNativeBucket), [true, false]);
  assert.deepEqual(['Claude 5h', 'Claude tuần (all models)', 'Claude tuần (Opus)'].map(isClaudeSharedBucket), [true, true, false]);
});

test('the core receives the readings on both route commands', async () => {
  const seen: string[][] = [];
  const core = new CoreCliAdapter({
    coreEntryPath: '/fake/the-core.ts',
    runner: {
      async run(_bin, args) {
        seen.push([...args]);
        return { exitCode: 0, stdout: '{"ok":true}', stderr: '' };
      },
    },
  });
  const providerHeadroom = { 'agy-cli': 12.4, 'claude-cli': 80 };
  await core.route('low', { providerHeadroom });
  await core.routeAuto('hi', { providerHeadroom });
  await core.route('low');
  assert.deepEqual(seen.map((a) => a[a.indexOf('--provider-headroom') + 1]).slice(0, 2), Array(2).fill('agy-cli=12,claude-cli=80'));
  assert.ok(!seen[2]!.includes('--provider-headroom'));
});

test('weekly quota about to expire is spent first, unless a window really is low', async () => {
  const now = 1_700_000_000_000;
  const day = 24 * 3_600_000;
  const read = async (gemini: [number, number], claude: [number, number], claude5h = 85) => {
    const quota = new QuotaHeadroom({
      'agy-cli': async () => [
        { bucket: 'gemini-5h', remainingPercent: 95, resetAtMs: now + day / 5 },
        { bucket: 'gemini-weekly', remainingPercent: gemini[0], resetAtMs: now + gemini[1] * day },
      ],
      'claude-cli': async () => [
        { bucket: 'Claude 5h', remainingPercent: claude5h, resetAtMs: now + day / 6 },
        { bucket: 'Claude tuần (all models)', remainingPercent: claude[0], resetAtMs: now + claude[1] * day },
      ],
    }, () => now);
    await quota.refresh();
    return quota.snapshot()!;
  };
  // 63% left with a day to go beats 98% left with five days to go.
  let s = await read([98, 5], [63, 1]);
  assert.equal(s['claude-cli'], 85);
  assert.ok(s['agy-cli']! >= 25 && s['agy-cli']! < 50);
  // Right after the Claude reset the balance moves back.
  s = await read([95, 4], [100, 7]);
  assert.ok(s['agy-cli']! > s['claude-cli']!);
  // Low quota stays low however soon it resets, and the 5h window still counts.
  assert.equal((await read([98, 5], [10, 0.1]))['claude-cli'], 10);
  assert.equal((await read([98, 5], [63, 1], 8))['claude-cli'], 8);
});

test('agy without a named model is not blocked by an empty third-party quota', () => {
  const usage = JSON.stringify({ command: { data: { groups: [
    { id: 'gemini', buckets: [{ id: 'gemini-5h', remaining_fraction: 0.79 }, { id: 'gemini-weekly', remaining_fraction: 0.9 }] },
    { id: '3p', buckets: [{ id: '3p-5h', remaining_fraction: 1 }, { id: '3p-weekly', remaining_fraction: 0 }] },
  ] } } });
  const ok = (groupId: string, modelId?: string) =>
    evaluateAgyUsageJson(usage, { groupId, provider: 'agy-cli', nowMs: 1_760_000_000_000, ...(modelId ? { modelId } : {}) }).ok;
  assert.equal(ok('agy-cli'), true);
  assert.equal(ok('agy-cli', 'claude-opus'), false);
  assert.equal(ok('agy-cli', 'some-new-model'), false);
  assert.deepEqual(resolveRelevantUsageBuckets(undefined, 'agy-cli'), ['gemini-5h', 'gemini-weekly']);
  assert.equal(resolveRelevantUsageBuckets(undefined, 'custom').length, 4);
});
