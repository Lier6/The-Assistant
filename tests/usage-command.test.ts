import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AgyCliAdapter } from '../src/adapters/agy-cli-adapter.ts';
import {
  buildHotRepoFollowupCardPayload,
  buildTaskProgressFinishedPayload,
  buildUsageQuotaEmbed,
} from '../src/discord/cards.ts';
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
    ['limit', 'project', 'tasks'],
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

test('/usage target:current without scope returns thread usage and excludes unbound runs from project rankings', async () => {
  const tmpDir = createTempDir('the-assistant-usage-thread-');
  const dbPath = path.join(tmpDir, 'test.db');
  const store = new AssistantStore({ dbPath });
  const policy = { defaultRoot: tmpDir, allowedRoots: [tmpDir] };
  const fixedNowMs = Date.parse('2026-12-26T04:00:00.000Z');

  const projA = store.upsertProject({
    name: 'alpha',
    workdir: tmpDir,
    discordChannelId: '300000000000000001',
    busyInputMode: 'queue',
    defaultMode: 'turbo',
    defaultTier: 'auto',
    isolationMode: 'none',
  });
  store.recordProjectUsageDelta(projA.id, 'gemini-5h', 5.0, {
    taskId: 'task-proj-a',
    tier: 'medium',
    model: 'gemini-carbon-medium',
    recordedAt: new Date(fixedNowMs - 3600_000).toISOString(),
  });

  // Unbound radar thread run (project_id = '', thread_id = 'thread-radar-1')
  const radarThreadId = 'thread-radar-1';
  store.recordRunUsageEvent('gemini-5h', 1.25, {
    taskId: 'task-radar-1',
    threadId: radarThreadId,
    tier: 'high',
    model: 'gemini-neon-high',
    harness: 'agy',
    recordedAt: new Date(fixedNowMs - 1800_000).toISOString(),
  });
  store.recordRunUsageEvent('gemini-weekly', 0.3, {
    taskId: 'task-radar-1',
    threadId: radarThreadId,
    tier: 'high',
    model: 'gemini-neon-high',
    harness: 'agy',
    recordedAt: new Date(fixedNowMs - 1800_000).toISOString(),
  });

  // Unbound thread run must NOT leak into project rankings.
  const projAnalytics = store.getProjectUsageAnalytics({ period: 'all', nowMs: fixedNowMs });
  assert.equal(projAnalytics.totalProjects, 1);
  assert.equal(projAnalytics.totalUsedPercent, 5.0);

  // Calling /usage with target:current (no scope) in a thread returns Thread Usage, NOT Account Quota Limits.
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
      checkedBuckets: ['gemini-5h', 'gemini-weekly'],
      buckets: [
        { bucket: 'gemini-5h', remainingPercent: 96.5, usedPercent: 3.5, resetHint: 'in 5h', resetAtMs: null },
        { bucket: 'gemini-weekly', remainingPercent: 22.3, usedPercent: 77.7, resetHint: 'in 1d', resetAtMs: null },
      ],
    }),
  });

  const threadRes = await queue.handleSlashCommand({
    interactionId: '10',
    interactionToken: 'tok',
    applicationId: 'app',
    userId: 'u1',
    channelId: radarThreadId,
    commandName: 'usage',
    options: { target: 'current' },
  });
  assert.equal(threadRes.ephemeral, true);
  assert.equal(threadRes.embeds?.length, 1);
  const tText = embedText(threadRes.embeds![0]);
  assert.match(tText, /Thread Usage/);
  assert.doesNotMatch(tText, /Account Quota Limits/);
  assert.match(tText, /1\.25%/);
  assert.match(tText, /0\.30%/);
  assert.match(tText, /96\.5%/);
  assert.match(tText, /gemini-neon-high/);

  // Explicit empty thread (registered in threads table, no runs yet) shows thread empty message instead of all projects.
  store.upsertThread({
    threadId: 'thread-empty-1',
    projectId: projA.id,
    title: 'Empty Thread',
  });
  const emptyThreadRes = await queue.handleSlashCommand({
    interactionId: '11',
    interactionToken: 'tok',
    applicationId: 'app',
    userId: 'u1',
    channelId: 'thread-empty-1',
    commandName: 'usage',
    options: { target: 'current' },
  });
  assert.equal(emptyThreadRes.embeds, undefined);
  assert.match(emptyThreadRes.content, /this thread/i);

  // Task finished card and Radar v2 follow-up card render per-run usage field.
  const finishedCard = buildTaskProgressFinishedPayload({
    taskId: 'task_test123',
    title: 'Sample run',
    status: 'completed',
    elapsedSec: 45,
    runUsage: [
      { bucket: 'gemini-5h', deltaPercent: 1.25, remainingPercent: 96.5 },
      { bucket: 'gemini-weekly', deltaPercent: 0, remainingPercent: 22.3 },
    ],
  });
  const finishedText = embedText(finishedCard.embeds![0]);
  assert.match(finishedText, /Usage \(lượt này\)/);
  assert.match(finishedText, /`gemini-5h`: \*\*1\.25%\*\* limit \(còn 96\.5%\)/);
  assert.match(finishedText, /`gemini-weekly`: \*\*<0\.01%\*\* limit \(còn 22\.3%\)/);

  const radarCard = buildHotRepoFollowupCardPayload({
    proposalId: 'prop_abc123',
    repoFullName: 'owner/repo',
    repoUrl: 'https://github.com/owner/repo',
    taskId: 'task_radar123',
    sandboxUsed: true,
    runUsage: [{ bucket: 'gemini-5h', deltaPercent: 0.75, remainingPercent: 97.2 }],
  });
  const radarText = embedText(radarCard.embeds![0]);
  assert.match(radarText, /Usage \(lượt này\)/);
  assert.match(radarText, /`gemini-5h`: \*\*0\.75%\*\* limit \(còn 97\.2%\)/);

  // Regression: threadAnalytics without liveBuckets uses COLOR_RUNNING (0x2563eb).
  const threadAnalytics = store.getThreadUsageAnalytics(radarThreadId, { period: 'all', nowMs: fixedNowMs });
  const threadEmbedNoLive = buildUsageQuotaEmbed({
    title: 'Thread Usage',
    threadAnalytics,
  });
  assert.equal(threadEmbedNoLive.color, 0x2563eb);

  // Regression: brand-new Discord thread discovered via notifier.getChannelInfo returns thread empty message.
  const queueWithNotifier = new SingleFlightTaskQueue({
    store,
    workdirPolicy: policy,
    nowFn: () => fixedNowMs,
    engine: {
      async executeTask() {
        throw new Error('not used');
      },
    },
    notifier: {
      async notifyHitl() {
        throw new Error('not used');
      },
      async getChannelInfo(channelId: string) {
        if (channelId === 'thread-brand-new-1') {
          return { id: channelId, name: 'Brand New Thread', parentId: projA.discordChannelId, type: 11 };
        }
        return null;
      },
    },
  });
  const brandNewThreadRes = await queueWithNotifier.handleSlashCommand({
    interactionId: '12',
    interactionToken: 'tok',
    applicationId: 'app',
    userId: 'u1',
    channelId: 'thread-brand-new-1',
    commandName: 'usage',
    options: { target: 'current' },
  });
  assert.equal(brandNewThreadRes.embeds, undefined);
  assert.match(brandNewThreadRes.content, /this thread/i);

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('AssistantStore migrates legacy project_usage_events without thread_id column', () => {
  const tmpDir = createTempDir('the-assistant-legacy-usage-');
  const dbPath = path.join(tmpDir, 'legacy.db');
  let store: AssistantStore | null = null;
  let inspectDb: DatabaseSync | null = null;
  try {
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE project_usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        task_id TEXT,
        run_id TEXT,
        bucket TEXT NOT NULL,
        used_percent_delta REAL NOT NULL DEFAULT 0,
        tier TEXT,
        model TEXT,
        harness TEXT,
        phased_split INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER,
        recorded_at TEXT NOT NULL
      );
      INSERT INTO project_usage_events (
        project_id, task_id, run_id, bucket, used_percent_delta, recorded_at
      ) VALUES (
        'proj-legacy', 'task-1', 'run-1', 'gemini-5h', 1.25, '2026-12-26T00:00:00.000Z'
      );
    `);
    legacyDb.close();

    store = new AssistantStore({ dbPath });
    store.close();
    store = null;

    inspectDb = new DatabaseSync(dbPath);
    const cols = inspectDb
      .prepare('PRAGMA table_info(project_usage_events)')
      .all() as Array<{ name: string }>;
    assert.ok(cols.some((c) => c.name === 'thread_id'), 'expected thread_id column after migration');

    const idx = inspectDb
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_project_usage_events_thread_time'",
      )
      .get() as { name: string } | undefined;
    assert.equal(idx?.name, 'idx_project_usage_events_thread_time');
  } finally {
    store?.close();
    inspectDb?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Radar thread /usage resolves retroactive channel_id fallback, write-time Radar runs, and excludes top-level project channels', async () => {
  const tmpDir = createTempDir('the-assistant-radar-usage-');
  const dbPath = path.join(tmpDir, 'test.db');
  const store = new AssistantStore({ dbPath });
  const policy = { defaultRoot: tmpDir, allowedRoots: [tmpDir] };
  const fixedNowMs = Date.parse('2026-12-26T06:40:00.000Z');
  const radarThreadId = 'thread-radar-retro-1';
  const radarLiveThreadId = 'thread-radar-live-1';

  const projA = store.upsertProject({
    name: 'alpha',
    workdir: tmpDir,
    discordChannelId: '400000000000000001',
    busyInputMode: 'queue',
    defaultMode: 'turbo',
    defaultTier: 'auto',
    isolationMode: 'none',
  });

  // 1) Retroactive read-time fallback: hot_repo_compare task recorded with threadId=null, channelId=radarThreadId.
  const retroTask = store.enqueueTask({
    prompt: 'Compare repo',
    workdir: tmpDir,
    mode: 'plan',
    isolationMode: 'none',
    source: 'hot_repo_compare',
    requestedBy: 'discord:u1',
    channelId: radarThreadId,
    threadId: null,
  });
  store.updateTaskStatus(retroTask.id, 'completed');
  store.recordProjectUsageDelta(projA.id, 'gemini-5h', 2.52, {
    taskId: retroTask.id,
    threadId: null,
    tier: 'medium',
    model: 'gemini-neon-medium',
    harness: 'agy',
    recordedAt: new Date(fixedNowMs - 5 * 60_000).toISOString(),
  });
  store.recordProjectUsageDelta(projA.id, 'gemini-weekly', 0.62, {
    taskId: retroTask.id,
    threadId: null,
    tier: 'medium',
    model: 'gemini-neon-medium',
    harness: 'agy',
    recordedAt: new Date(fixedNowMs - 5 * 60_000).toISOString(),
  });

  // 3) Negative guard: top-level project channel task (source='discord', threadId=null).
  const topLevelTask = store.enqueueTask({
    prompt: 'Normal project task',
    workdir: tmpDir,
    mode: 'plan',
    isolationMode: 'none',
    source: 'discord',
    requestedBy: 'discord:u1',
    channelId: projA.discordChannelId,
    threadId: null,
  });
  store.updateTaskStatus(topLevelTask.id, 'completed');
  store.recordProjectUsageDelta(projA.id, 'gemini-5h', 1.1, {
    taskId: topLevelTask.id,
    threadId: null,
    tier: 'low',
    model: 'gemini-hydrogen-low',
    harness: 'agy',
    recordedAt: new Date(fixedNowMs - 4 * 60_000).toISOString(),
  });

  let checkUsageCalls = 0;
  const queue = new SingleFlightTaskQueue({
    store,
    workdirPolicy: policy,
    nowFn: () => fixedNowMs,
    engine: {
      async executeTask(input) {
        return {
          dryRun: false,
          runId: 'run-radar-live-1',
          workdir: input.workdir ?? tmpDir,
          effectiveCwd: input.workdir ?? tmpDir,
          workerName: 'agy',
          mode: 'plan',
          isolation: 'none',
          routeDecision: {
            source: 'default',
            driver: 'agy',
            groupId: 'gemini',
            resolvedModel: 'gemini-neon-medium',
            effectiveTier: 'medium',
          },
          fallbackUsed: false,
          stepOutcome: {
            outcome: 'auto_approved',
            summary: 'Radar sandbox report complete',
            reply: 'Radar sandbox report complete',
          },
        };
      },
    },
    checkUsage: async () => {
      checkUsageCalls += 1;
      // Call 1 = usageBefore, Call 2 = usageAfter, subsequent calls = liveReport for /usage
      const isBefore = checkUsageCalls === 1;
      return {
        ok: true,
        checkedBuckets: ['gemini-5h', 'gemini-weekly'],
        buckets: [
          {
            bucket: 'gemini-5h',
            remainingPercent: isBefore ? 68.0 : 65.5,
            usedPercent: isBefore ? 32.0 : 34.5,
            resetHint: 'in 4h',
            resetAtMs: null,
          },
          {
            bucket: 'gemini-weekly',
            remainingPercent: isBefore ? 15.62 : 15.0,
            usedPercent: isBefore ? 84.38 : 85.0,
            resetHint: 'in 2d',
            resetAtMs: null,
          },
        ],
      };
    },
  });

  try {
    // Verify retroactive fallback via store and /usage.
    const retroAnalytics = store.getThreadUsageAnalytics(radarThreadId, { period: 'all', nowMs: fixedNowMs });
    assert.equal(retroAnalytics.bucketDetails.length, 2);
    const retroRes = await queue.handleSlashCommand({
      interactionId: '20',
      interactionToken: 'tok',
      applicationId: 'app',
      userId: 'u1',
      channelId: radarThreadId,
      commandName: 'usage',
      options: { target: 'current' },
    });
    assert.equal(retroRes.ephemeral, true);
    assert.equal(retroRes.embeds?.length, 1);
    const retroText = embedText(retroRes.embeds![0]);
    assert.match(retroText, /Thread Usage/);
    assert.match(retroText, /2\.52%/);
    assert.match(retroText, /0\.62%/);

    // Verify negative guard on top-level project channel.
    const topLevelAnalytics = store.getThreadUsageAnalytics(projA.discordChannelId, { period: 'all', nowMs: fixedNowMs });
    assert.equal(topLevelAnalytics.bucketDetails.length, 0);
    const projRes = await queue.handleSlashCommand({
      interactionId: '21',
      interactionToken: 'tok',
      applicationId: 'app',
      userId: 'u1',
      channelId: projA.discordChannelId,
      commandName: 'usage',
      options: { target: 'current' },
    });
    assert.equal(projRes.ephemeral, true);
    assert.equal(projRes.embeds?.length, 1);
    const projText = embedText(projRes.embeds![0]);
    assert.match(projText, /Project Usage/);
    assert.doesNotMatch(projText, /Thread Usage/);

    // 2) Write-time Radar execution: hot-repo-radar with unbound workdir (projectRecord=null), threadId=null.
    const unboundDir = createTempDir('the-assistant-radar-unbound-');
    try {
      checkUsageCalls = 0;
      const liveTask = store.enqueueTask({
        prompt: 'Analyze hot repo',
        workdir: unboundDir,
        mode: 'plan',
        isolationMode: 'none',
        source: 'hot-repo-radar',
        requestedBy: 'discord:u1',
        channelId: radarLiveThreadId,
        threadId: null,
      });
      queue.start();
      queue.kick();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const cur = store.getTask(liveTask.id);
        if (cur && (cur.status === 'completed' || cur.status === 'failed' || cur.status === 'cancelled')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      const doneTask = store.getTask(liveTask.id);
      assert.equal(doneTask?.status, 'completed');

      const liveAnalytics = store.getThreadUsageAnalytics(radarLiveThreadId, { period: 'all', nowMs: fixedNowMs });
      assert.equal(liveAnalytics.bucketDetails.length, 2);
      const liveRes = await queue.handleSlashCommand({
        interactionId: '22',
        interactionToken: 'tok',
        applicationId: 'app',
        userId: 'u1',
        channelId: radarLiveThreadId,
        commandName: 'usage',
        options: { target: 'current' },
      });
      assert.equal(liveRes.ephemeral, true);
      assert.equal(liveRes.embeds?.length, 1);
      const liveText = embedText(liveRes.embeds![0]);
      assert.match(liveText, /Thread Usage/);
      assert.match(liveText, /2\.50%/);
      assert.match(liveText, /0\.62%/);
    } finally {
      fs.rmSync(unboundDir, { recursive: true, force: true });
    }
  } finally {
    queue.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('/usage scope:tasks reports outcomes and follow-ups for a thread and for all projects', async () => {
  const tmpDir = createTempDir('cloud-assistant-usage-tasks-');
  const store = new AssistantStore({ dbPath: ':memory:' });
  const project = store.upsertProject({ name: 'alpha', workdir: tmpDir, discordChannelId: '300000000000000001' });
  const finish = (threadId: string, status: 'completed' | 'failed', source = 'discord:thread'): void => {
    store.upsertThread({ threadId, projectId: project.id, title: `Job ${threadId}` });
    const task = store.enqueueTask({ prompt: 'x', workdir: tmpDir, source, requestedBy: 'u1', threadId });
    store.claimNextQueuedTask();
    store.updateTaskStatus(task.id, status);
  };
  finish('t1', 'completed');
  finish('t2', 'failed');
  finish('t2', 'completed');
  finish('t2', 'completed', 'discord:compact'); // housekeeping is not counted
  try {
    const all = store.getTaskStats();
    assert.deepEqual(
      [all.finished, all.completed, all.failed, all.jobs, all.oneShotJobs],
      [3, 2, 1, 2, 1],
    );
    assert.equal(store.getTaskStats({ period: '24h', nowMs: Date.now() + 3 * 86_400_000 }).finished, 0);

    const queue = new SingleFlightTaskQueue({
      store,
      workdirPolicy: { defaultRoot: tmpDir, allowedRoots: [tmpDir] },
      engine: { async executeTask() { throw new Error('not used'); } },
    });
    const ask = (target: string) => queue.handleSlashCommand({
      interactionId: '1', interactionToken: 'tok', applicationId: 'app', userId: 'u1',
      channelId: 't2', commandName: 'usage', options: { scope: 'tasks', target },
    });
    const thread = embedText((await ask('current')).embeds![0]!);
    assert.match(thread, /Job t2/);
    assert.match(thread, /1 xong \(50%\) • ❌ 1/);
    assert.match(thread, /0\/1 việc .* 2\.0 lượt\/việc/);
    assert.match(embedText((await ask('all')).embeds![0]!), /1\/2 việc \(50%\)/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
