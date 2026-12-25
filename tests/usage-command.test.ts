import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgyCliAdapter } from '../src/adapters/agy-cli-adapter.ts';
import { SLASH_COMMAND_DEFINITIONS, SLASH_COMMAND_NAMES } from '../src/discord/commands.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function embedText(embed: Record<string, unknown>): string {
  const fields = Array.isArray(embed.fields)
    ? (embed.fields as Array<{ name?: string; value?: string }>)
        .map((f) => `${f.name ?? ''}\n${f.value ?? ''}`)
        .join('\n')
    : '';
  const footer =
    embed.footer && typeof embed.footer === 'object'
      ? String((embed.footer as { text?: string }).text ?? '')
      : '';
  return `${String(embed.title ?? '')}\n${String(embed.description ?? '')}\n${fields}\n${footer}`;
}

test('/usage command is registered with scope, period, and target choices', () => {
  assert.ok(SLASH_COMMAND_NAMES.includes('usage'));
  const def = SLASH_COMMAND_DEFINITIONS.find((c) => c.name === 'usage');
  assert.ok(def);
  const scopeOpt = def.options?.find((o) => o.name === 'scope');
  assert.ok(scopeOpt);
  assert.deepEqual(
    scopeOpt.choices?.map((c) => c.value),
    ['limit', 'project'],
  );
  const periodOpt = def.options?.find((o) => o.name === 'period');
  assert.ok(periodOpt);
  assert.deepEqual(
    periodOpt.choices?.map((c) => c.value),
    ['all', '7d', '24h'],
  );
  const targetOpt = def.options?.find((o) => o.name === 'target');
  assert.ok(targetOpt);
  assert.deepEqual(
    targetOpt.choices?.map((c) => c.value),
    ['current', 'all'],
  );
});

test('/usage limit and detailed /usage project return embed-only analytics with share %, periods, target, and metadata', async () => {
  const tmpDir = createTempDir('the-assistant-usage-');
  const dbPath = path.join(tmpDir, 'test.db');
  const store = new AssistantStore({ dbPath });
  const policy = { defaultRoot: tmpDir, allowedRoots: [tmpDir] };
  const fixedNowMs = Date.parse('2026-12-26T04:00:00.000Z');

  const projA = store.upsertProject({
    name: 'the-assistant',
    workdir: tmpDir,
    discordChannelId: '100000000000000001',
    busyInputMode: 'queue',
    defaultMode: 'turbo',
    defaultTier: 'auto',
    isolationMode: 'none',
  });
  const projB = store.upsertProject({
    name: 'other-project',
    workdir: tmpDir,
    discordChannelId: '100000000000000002',
    busyInputMode: 'queue',
    defaultMode: 'turbo',
    defaultTier: 'auto',
    isolationMode: 'none',
  });

  // Project A: 4.25% (12h ago, high, phasedSplit) + 1.75% (3d ago, medium) = 6.00% (60.0%)
  store.recordProjectUsageDelta(projA.id, 'Gemini Models', 4.25, {
    taskId: 'task-a-1',
    tier: 'high',
    model: 'gemini-neon-high',
    harness: 'agy',
    phasedSplit: true,
    recordedAt: new Date(fixedNowMs - 12 * 60 * 60_000).toISOString(),
  });
  store.recordProjectUsageDelta(projA.id, 'Gemini Models', 1.75, {
    taskId: 'task-a-2',
    tier: 'medium',
    model: 'gemini-carbon-medium',
    harness: 'agy',
    phasedSplit: false,
    recordedAt: new Date(fixedNowMs - 3 * 24 * 60 * 60_000).toISOString(),
  });
  // Project B: 4.00% (10d ago, low) = 4.00% (40.0%)
  store.recordProjectUsageDelta(projB.id, 'Gemini Models', 4.0, {
    taskId: 'task-b-1',
    tier: 'low',
    model: 'gemini-hydrogen-low',
    harness: 'agy',
    recordedAt: new Date(fixedNowMs - 10 * 24 * 60 * 60_000).toISOString(),
  });

  const queue = new SingleFlightTaskQueue({
    store,
    workdirPolicy: policy,
    nowFn: () => fixedNowMs,
    engine: {
      async executeTask() {
        throw new Error('not used');
      },
    },
    checkUsage: async () => ({
      ok: true,
      checkedBuckets: ['Gemini Models', 'Claude and GPT models'],
      buckets: [
        {
          bucket: 'Gemini Models',
          remainingPercent: 82.5,
          usedPercent: 17.5,
          resetHint: 'in 2h',
          resetAtMs: null,
        },
        {
          bucket: 'Claude and GPT models',
          remainingPercent: 100,
          usedPercent: 0,
          resetHint: null,
          resetAtMs: null,
        },
      ],
    }),
  });

  const limitRes = await queue.handleSlashCommand({
    interactionId: '1',
    interactionToken: 'tok',
    applicationId: 'app',
    userId: 'u1',
    channelId: '100000000000000001',
    commandName: 'usage',
    options: { scope: 'limit' },
  });
  assert.equal(limitRes.ephemeral, true);
  assert.equal(limitRes.content, '');
  assert.equal(limitRes.embeds?.length, 1);
  const limitText = embedText(limitRes.embeds![0]);
  assert.match(limitText, /Gemini Models[\s\S]*82\.5%[\s\S]*17\.5%[\s\S]*in 2h/);
  assert.match(limitText, /Claude and GPT models[\s\S]*100\.0%/);

  const projectRes = await queue.handleSlashCommand({
    interactionId: '2',
    interactionToken: 'tok',
    applicationId: 'app',
    userId: 'u1',
    channelId: '100000000000000001',
    commandName: 'usage',
    options: { scope: 'project' },
  });
  assert.equal(projectRes.ephemeral, true);
  assert.equal(projectRes.content, '');
  assert.equal(projectRes.embeds?.length, 1);
  const projText = embedText(projectRes.embeds![0]);
  assert.match(projText, /the-assistant.*60\.0%.*#1\/2/);
  assert.match(projText, /6\.00%.*limit.*2 lượt/);
  assert.match(projText, /3\.00%/); // avg per run
  assert.match(projText, /4\.25%/); // max run
  assert.match(projText, /82\.5%/); // live remaining reference
  assert.match(projText, /high/);
  assert.match(projText, /medium/);
  assert.match(projText, /gemini-neon-high/);
  assert.match(projText, /Chia pha tự động.*1.*\/.*2/);

  // period: 24h should only include task-a-1 (4.25% = 100.0%)
  const res24h = await queue.handleSlashCommand({
    interactionId: '3',
    interactionToken: 'tok',
    applicationId: 'app',
    userId: 'u1',
    channelId: '100000000000000001',
    commandName: 'usage',
    options: { scope: 'project', period: '24h' },
  });
  assert.equal(res24h.content, '');
  const text24h = embedText(res24h.embeds![0]);
  assert.match(text24h, /100\.0%/);
  assert.match(text24h, /4\.25%/);
  assert.doesNotMatch(text24h, /other-project/);

  // period: 7d should include both projA runs (6.00%) and exclude projB (10d ago)
  const res7d = await queue.handleSlashCommand({
    interactionId: '4',
    interactionToken: 'tok',
    applicationId: 'app',
    userId: 'u1',
    channelId: '100000000000000001',
    commandName: 'usage',
    options: { scope: 'project', period: '7d', target: 'all' },
  });
  assert.equal(res7d.content, '');
  const text7d = embedText(res7d.embeds![0]);
  assert.match(text7d, /All Projects • 7d/);
  assert.match(text7d, /6\.00%/);
  assert.doesNotMatch(text7d, /other-project/);

  // target: all inside projA channel should show both projects
  const resAll = await queue.handleSlashCommand({
    interactionId: '5',
    interactionToken: 'tok',
    applicationId: 'app',
    userId: 'u1',
    channelId: '100000000000000001',
    commandName: 'usage',
    options: { scope: 'project', target: 'all' },
  });
  assert.equal(resAll.content, '');
  const textAll = embedText(resAll.embeds![0]);
  assert.match(textAll, /All Projects/);
  assert.match(textAll, /the-assistant.*60\.0%/);
  assert.match(textAll, /other-project.*40\.0%/);

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('getProjectUsageAnalytics deduplicates 5h+weekly buckets in rollups and preserves legacy project_usage rows', () => {
  const tmpDir = createTempDir('the-assistant-usage-dedup-');
  const dbPath = path.join(tmpDir, 'test.db');
  const store = new AssistantStore({ dbPath });
  const nowMs = Date.parse('2026-12-26T04:00:00.000Z');

  const projA = store.upsertProject({
    name: 'alpha',
    workdir: tmpDir,
    discordChannelId: '200000000000000001',
    busyInputMode: 'queue',
    defaultMode: 'turbo',
    defaultTier: 'auto',
    isolationMode: 'none',
  });
  const projB = store.upsertProject({
    name: 'beta',
    workdir: tmpDir,
    discordChannelId: '200000000000000002',
    busyInputMode: 'queue',
    defaultMode: 'turbo',
    defaultTier: 'auto',
    isolationMode: 'none',
  });

  // Alpha has both gemini-5h and gemini-weekly for the same run.
  store.recordProjectUsageDelta(projA.id, 'gemini-5h', 6.0, {
    taskId: 't1',
    tier: 'high',
    model: 'gemini-neon-high',
    recordedAt: new Date(nowMs - 3600_000).toISOString(),
  });
  store.recordProjectUsageDelta(projA.id, 'gemini-weekly', 1.5, {
    taskId: 't1',
    tier: 'high',
    model: 'gemini-neon-high',
    recordedAt: new Date(nowMs - 3600_000).toISOString(),
  });
  // Beta has only a legacy project_usage row (no event row).
  const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
  db.prepare(
    'INSERT INTO project_usage (project_id, bucket, used_percent_total, run_count, last_updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run(projB.id, 'gemini-5h', 4.0, 2, new Date(nowMs - 5 * 24 * 3600_000).toISOString());

  const analytics = store.getProjectUsageAnalytics({ period: 'all', nowMs });
  assert.equal(analytics.primaryBucketBasis, '5h_primary');
  assert.equal(analytics.totalUsedPercent, 10.0); // 6.0 + 4.0, NOT 6.0 + 1.5 + 4.0
  assert.equal(analytics.totalRuns, 3); // alpha distinct 1 + beta legacy 2
  const alphaRank = analytics.rankings.find((r) => r.projectId === projA.id);
  const betaRank = analytics.rankings.find((r) => r.projectId === projB.id);
  assert.equal(alphaRank?.sharePercent, 60);
  assert.equal(betaRank?.sharePercent, 40);
  assert.equal(betaRank?.last24hPercent, null);
  assert.ok(analytics.bucketDetails.some((b) => b.bucket === 'gemini-weekly' && b.usedPercentTotal === 1.5));
  assert.ok(analytics.bucketDetails.some((b) => b.projectId === projB.id && b.maxRunPercent === null));
  assert.equal(analytics.tierBreakdown.length, 1);
  assert.equal(analytics.tierBreakdown[0]?.usedPercentTotal, 6.0);

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('AgyCliAdapter.inspectUsage returns low/exhausted buckets without throwing or setting cooldown', async () => {
  const tmpDir = createTempDir('the-assistant-usage-inspect-');
  const dbPath = path.join(tmpDir, 'test.db');
  const store = new AssistantStore({ dbPath });

  const adapter = new AgyCliAdapter({
    bin: 'agy',
    cooldownStore: store,
    minRemainingPercent: 10,
    runner: {
      async run() {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            command: {
              data: {
                groups: [
                  {
                    id: 'gemini',
                    buckets: [
                      {
                        id: 'gemini-5h',
                        remaining_fraction: 0.02,
                        reset_time: Math.floor(Date.now() / 1000) + 3600,
                      },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: '',
        };
      },
    },
  });

  const evaluation = await adapter.inspectUsage({ groupId: 'heavy-gemini' });
  assert.equal(evaluation.ok, false);
  assert.equal(evaluation.buckets.length, 1);
  assert.equal(evaluation.buckets[0]?.bucket, 'gemini-5h');
  assert.equal(Math.round(evaluation.buckets[0]?.remainingPercent ?? -1), 2);
  assert.equal(store.getActiveCooldownGroups().length, 0);

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
