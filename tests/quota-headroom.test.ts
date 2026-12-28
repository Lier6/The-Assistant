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
