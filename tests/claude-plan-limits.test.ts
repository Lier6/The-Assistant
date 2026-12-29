import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ClaudeCodeCliAdapter, parseClaudeLimitReset, parseClaudePlanLimits } from '../src/adapters/claude-code-cli-adapter.ts';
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

const NOW = Date.parse('2026-12-29T16:26:33Z'); // 23:26 in Ho Chi Minh City
const RESET = Date.parse('2026-12-29T17:50:00Z');
const LIMIT_TEXT = "You've hit your 5-hour limit \u00b7 resets 12:50am (Asia/Ho_Chi_Minh)";

test('parseClaudeLimitReset reads the clock time and epoch forms, and nothing else', () => {
  assert.equal(parseClaudeLimitReset(LIMIT_TEXT, NOW)?.atMs, RESET);
  assert.equal(parseClaudeLimitReset(`Claude AI usage limit reached|${RESET / 1000}`, NOW)?.atMs, RESET);
  assert.equal(parseClaudeLimitReset('limit reached|9999999999', NOW), null);
  assert.equal(parseClaudeLimitReset('id 465515421d resets soon', NOW), null);
});

test('Claude limit errors cool down until the announced reset; text the agent read does not count', async () => {
  const run = async (result: string) => {
    const seen: number[] = [];
    const stdout = [
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'HTTP 429 quota exceeded, retry after 9d, id 465515421d' }] } },
      { type: 'result', is_error: true, result },
    ].map((e) => JSON.stringify(e)).join('\n');
    const adapter = new ClaudeCodeCliAdapter({
      enabled: true,
      nowFn: () => NOW,
      cooldownStore: { setCooldown: (c) => seen.push(c.cooldownUntilMs) },
      runner: { run: async () => ({ exitCode: 1, stdout, stderr: '' }) },
    });
    const err = await adapter.execute({ runId: 'r', prompt: 'p', cwd: os.tmpdir() }).then(() => null, (e) => e);
    return { code: err?.code, seen };
  };
  assert.deepEqual(await run(LIMIT_TEXT), { code: 'QUOTA_EXHAUSTED', seen: [RESET] });
  assert.deepEqual(await run('Tool crashed'), { code: 'CLI_FAILED', seen: [] });
});

test('Claude is not started at or below the 5h reserve, and a failed check does not block it', async () => {
  const run = async (usage: string, minRemainingPercent?: number) => {
    let started = 0;
    const seen: number[] = [];
    const adapter = new ClaudeCodeCliAdapter({
      enabled: true,
      nowFn: () => NOW,
      ...(minRemainingPercent === undefined ? {} : { minRemainingPercent }),
      cooldownStore: { setCooldown: (c) => seen.push(c.cooldownUntilMs) },
      runner: {
        run: async (_bin, args) => {
          if (args.includes('/usage')) return { exitCode: 0, stdout: JSON.stringify({ result: usage }), stderr: '' };
          started += 1;
          return { exitCode: 1, stdout: '', stderr: 'boom' };
        },
      },
    });
    const err = await adapter.execute({ runId: 'r', prompt: 'p', cwd: os.tmpdir(), model: 'opus' }).then(() => null, (e) => e);
    return [started, err?.code, seen];
  };
  const at = (session: number, week = 40, extra = '') =>
    `Current session: ${session}% used \u00b7 resets 12:50am (Asia/Ho_Chi_Minh)\nCurrent week (all models): ${week}% used \u00b7 resets Dec 30, 8pm (Asia/Ho_Chi_Minh)${extra}`;
  const weekReset = Date.parse('2026-12-30T13:00:00Z');
  assert.deepEqual(await run(at(90), 10), [0, 'USAGE_THRESHOLD', [RESET]]);
  assert.deepEqual(await run(at(100, 100), 10), [0, 'USAGE_THRESHOLD', [weekReset]]);
  assert.deepEqual(await run(at(10, 40, '\nCurrent week (Opus): 100% used \u00b7 resets Dec 30, 8pm (Asia/Ho_Chi_Minh)'), 10), [0, 'USAGE_THRESHOLD', [weekReset]]);
  assert.deepEqual(await run(at(10, 40, '\nCurrent week (Sonnet): 100% used'), 10), [1, 'CLI_FAILED', []]);
  assert.deepEqual(await run(at(89, 95), 10), [1, 'CLI_FAILED', []]);
  assert.deepEqual(await run('Not logged in', 10), [1, 'CLI_FAILED', []]);
  assert.deepEqual(await run(at(100)), [1, 'CLI_FAILED', []]);
});
