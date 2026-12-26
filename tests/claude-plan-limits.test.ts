import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ClaudeCodeCliAdapter, parseClaudePlanLimits } from '../src/adapters/claude-code-cli-adapter.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

const SAMPLE = [
  'You are currently using your subscription to power your Claude Code usage',
  '',
  'Current session: 13% used · 3h 42m of 5h · resets Dec 27, 3:40am (Asia/Ho_Chi_Minh)',
  'Current week (all models): 9% used · day 4 of 7 · resets Dec 30, 8pm (Asia/Ho_Chi_Minh)',
  '  26%  Start fresh when you switch tasks',
].join('\n');

test('parseClaudePlanLimits reads session and weekly limits only', () => {
  const buckets = parseClaudePlanLimits(SAMPLE);
  assert.deepEqual(buckets.map((b) => [b.bucket, b.usedPercent, b.remainingPercent]), [
    ['Claude 5h', 13, 87],
    ['Claude tuần (all models)', 9, 91],
  ]);
  assert.equal(buckets[0]!.resetHint, 'Dec 27, 3:40am (Asia/Ho_Chi_Minh)');
});

test('inspectPlanLimits parses CLI JSON, stays empty when disabled, throws without limit data', async () => {
  const adapter = (stdout: string, enabled = true) => new ClaudeCodeCliAdapter({
    enabled,
    runner: { run: async () => ({ exitCode: 0, stdout, stderr: '' }) },
  });
  assert.equal((await adapter(JSON.stringify({ result: SAMPLE })).inspectPlanLimits()).length, 2);
  assert.deepEqual(await adapter('', false).inspectPlanLimits(), []);
  await assert.rejects(adapter(JSON.stringify({ result: 'Not logged in' })).inspectPlanLimits(), /no limit data/);
});

test('/usage limit shows agy and Claude buckets, and keeps one side when the other fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-limit-'));
  const store = new AssistantStore({ dbPath: path.join(dir, 'test.db') });
  const run = async (claudeFails: boolean) => {
    const queue = new SingleFlightTaskQueue({
      store,
      workdirPolicy: { defaultRoot: dir, allowedRoots: [dir] },
      engine: { async executeTask() { throw new Error('not used'); } },
      checkUsage: async () => ({
        ok: true,
        checkedBuckets: ['Gemini Models'],
        buckets: [{ bucket: 'Gemini Models', remainingPercent: 80, usedPercent: 20, resetHint: null, resetAtMs: null }],
      }),
      checkClaudeLimits: async () => {
        if (claudeFails) throw new Error('Not logged in');
        return parseClaudePlanLimits(SAMPLE);
      },
    });
    return queue.handleSlashCommand({
      interactionId: '1',
      interactionToken: 'tok',
      applicationId: 'app',
      userId: 'u1',
      channelId: '100000000000000001',
      commandName: 'usage',
      options: {},
    });
  };
  const names = (res: Awaited<ReturnType<typeof run>>) =>
    (res.embeds![0] as { fields: Array<{ name: string }> }).fields.map((f) => f.name);

  assert.deepEqual(names(await run(false)), ['Gemini Models', 'Claude 5h', 'Claude tuần (all models)']);
  const partial = await run(true);
  assert.deepEqual(names(partial), ['Gemini Models']);
  assert.match(String(partial.content), /Claude: Not logged in/);
});
