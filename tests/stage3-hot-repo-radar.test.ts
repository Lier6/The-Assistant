import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pickRadarSession } from '../src/orchestrator/task-queue.ts';
import {
  AdapterError,
  CoreCliAdapter,
  type CommandRunner,
  type CoreRadarItem,
  type WorkerAdapter,
} from '../src/adapters/index.ts';
import {
  buildHotRepoFollowupCardPayload,
  buildHotRepoPlanReadyCardPayload,
  buildHotRepoProposalCardPayload,
  buildHotRepoResolvedCardUpdate,
  buildHotRepoWorktreeReviewCardPayload,
  buildProposalCustomId,
  loadDiscordConfig,
  parseProposalCustomId,
  SLASH_COMMAND_NAMES,
  type FetchLike,
  type WebSocketLike,
} from '../src/discord/index.ts';
import {
  createDaemonRuntime,
  HotRepoRadarScheduler,
  parseHitlSchedulerConfig,
  parseRadarSchedulerConfig,
  RadarConfigError,
} from '../src/orchestrator/index.ts';
import { loadWorkdirPolicy, loadWorktreePolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const CORE_ROOT = process.env.THE_CORE_ROOT?.trim()
  || [
    path.resolve(PROJECT_ROOT, '..', 'the-core'),
    path.resolve(PROJECT_ROOT, '..', '..', '..', 'the-core'),
  ].find((candidate) => fs.existsSync(path.join(candidate, 'bin', 'the-core.ts')))
  || path.resolve(PROJECT_ROOT, '..', 'the-core');
const CORE_ENTRY = path.join(CORE_ROOT, 'bin', 'the-core.ts');

const BASE_DISCORD_ENV = {
  DISCORD_BOT_TOKEN: 'test-token-not-real-123456',
  DISCORD_APPLICATION_ID: '100000000000000001',
  DISCORD_GUILD_ID: '100000000000000002',
  DISCORD_CHANNEL_ID: '100000000000000003',
  DISCORD_ALLOWED_USER_IDS: '200000000000000001',
  DISCORD_SLASH_COMMANDS_ENABLED: 'true',
};

class MockWebSocket implements WebSocketLike {
  readyState = 1;
  sent: string[] = [];
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    this.listeners.set(type, arr.filter((l) => l !== listener));
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
}

function makeSampleRadarItem(overrides: Partial<CoreRadarItem> = {}): CoreRadarItem {
  return {
    repoFullName: 'acme/mcp-sqlite-patterns',
    htmlUrl: 'https://github.com/acme/mcp-sqlite-patterns',
    description: 'Zero-dependency MCP toolkit with SQLite FTS5 indexing',
    stars: 920,
    forks: 64,
    language: 'TypeScript',
    license: 'MIT',
    topics: ['mcp', 'sqlite', 'zero-dependency'],
    pushedAt: '2026-12-22T00:00:00Z',
    matchedProfiles: ['ai-agents-mcp', 'ts-node-sqlite'],
    score: 84.5,
    signals: ['typescript', 'permissive-license', 'zero-dependency', 'mcp', 'sqlite'],
    whyItMatters: 'Khớp chủ đề [ai-agents-mcp, ts-node-sqlite] với 920★ (TypeScript, MIT).',
    learnings: [
      'Mô tả cốt lõi: Zero-dependency MCP toolkit with SQLite FTS5 indexing',
      'Fail-closed JSON validation cho MCP tool boundary.',
    ],
    suggestedSkillSlug: 'radar-acme-mcp-sqlite-patterns',
    fingerprint: 'abcd1234efgh5678',
    safety: {
      passed: true,
      injectionFlags: [],
      secretFlags: [],
      warnings: [],
    },
    ...overrides,
  };
}

function makeMockCoreRunner(handlers: {
  scanItems?: CoreRadarItem[];
  recordedId?: string;
  skillSlug?: string;
}): CommandRunner {
  return {
    async run(_cmd, args) {
      if (args.includes('radar') && args.includes('scan')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            readOnly: true,
            source: 'github',
            scannedAt: '2026-12-23T00:00:00Z',
            configPath: 'config/radar.example.json',
            windowDays: 7,
            minStars: 100,
            limit: 5,
            lang: 'vi',
            profilesScanned: ['ai-agents-mcp'],
            dryRun: args.includes('--dry-run'),
            stateUpdated: !args.includes('--dry-run'),
            candidatesEvaluated: (handlers.scanItems ?? []).length,
            skippedSeenCount: 0,
            skippedExcludedCount: 0,
            items: handlers.scanItems ?? [],
            warnings: [],
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args.includes('learning') && args.includes('record')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            saved: true,
            status: 'created',
            entry: { id: handlers.recordedId ?? 'radar-lesson-1', title: 'Radar lesson', verified: true },
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args.includes('skills') && args.includes('propose')) {
        const slug = handlers.skillSlug ?? 'radar-acme-mcp-sqlite-patterns';
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            dryRun: false,
            evaluatedLessons: 1,
            created: [],
            updated: [],
            unchanged: [],
            skipped: [],
            candidates: [
              {
                slug,
                title: 'Radar MCP SQLite Patterns',
                topicTag: 'radar',
                tags: ['radar', 'mcp'],
                description: 'Patterns from acme/mcp-sqlite-patterns',
                lang: 'vi',
                status: 'pending',
                fingerprint: 'fp_radar_01',
                sourceLessonIds: [handlers.recordedId ?? 'radar-lesson-1'],
                lessonCount: 1,
                checklist: { passed: true, issues: [] },
                skillMarkdown: '---\nname: radar-acme-mcp-sqlite-patterns\ndescription: Patterns\n---\n# Radar\n',
              },
            ],
          }),
          stderr: '',
          timedOut: false,
        };
      }
      return { exitCode: 1, stdout: '', stderr: `Unexpected core args: ${args.join(' ')}`, timedOut: false };
    },
  };
}

test('Stage 3 Radar: parseRadarSchedulerConfig defaults to on every 72h, can be turned off, and validates bounds fail-closed', () => {
  const def = parseRadarSchedulerConfig({});
  assert.equal(def.enabled, true);
  assert.equal(def.intervalHours, 72);
  assert.equal(parseRadarSchedulerConfig({ THE_ASSISTANT_RADAR_ENABLED: 'false' }).enabled, false);
  assert.equal(def.checkIntervalSec, 3600);
  assert.equal(def.forumName, 'radar');
  assert.equal(def.maxItems, 5);

  const custom = parseRadarSchedulerConfig({
    THE_ASSISTANT_RADAR_ENABLED: 'true',
    THE_ASSISTANT_RADAR_INTERVAL_HOURS: '24',
    THE_ASSISTANT_RADAR_CHECK_INTERVAL_SEC: '120',
    THE_ASSISTANT_RADAR_FORUM_NAME: 'hot-repos',
    THE_ASSISTANT_RADAR_FORUM_ID: '123456789012345678',
    THE_ASSISTANT_RADAR_MAX_ITEMS: '3',
  });
  assert.equal(custom.enabled, true);
  assert.equal(custom.intervalHours, 24);
  assert.equal(custom.intervalMs, 24 * 3_600_000);
  assert.equal(custom.forumName, 'hot-repos');
  assert.equal(custom.forumChannelId, '123456789012345678');
  assert.equal(custom.maxItems, 3);

  assert.throws(() => parseRadarSchedulerConfig({ THE_ASSISTANT_RADAR_ENABLED: 'maybe' }), RadarConfigError);
  assert.throws(() => parseRadarSchedulerConfig({ THE_ASSISTANT_RADAR_INTERVAL_HOURS: '0' }), RadarConfigError);
  assert.throws(() => parseRadarSchedulerConfig({ THE_ASSISTANT_RADAR_FORUM_ID: 'not-a-snowflake' }), RadarConfigError);
  assert.throws(() => parseRadarSchedulerConfig({ THE_ASSISTANT_RADAR_MAX_ITEMS: '99' }), RadarConfigError);

  assert.ok(SLASH_COMMAND_NAMES.includes('radar'));
});

test('Stage 3 Radar: CoreCliAdapter.scanHotRepos validates JSON contract and fails closed', async () => {
  const okAdapter = new CoreCliAdapter({
    coreEntryPath: 'fake.ts',
    runner: makeMockCoreRunner({ scanItems: [makeSampleRadarItem()] }),
  });
  const res = await okAdapter.scanHotRepos({ topicIds: ['ai-agents-mcp'], limit: 3, dryRun: true });
  assert.equal(res.ok, true);
  assert.equal(res.readOnly, true);
  assert.equal(res.items.length, 1);

  const badAdapter = new CoreCliAdapter({
    coreEntryPath: 'fake.ts',
    runner: {
      async run() {
        return { exitCode: 0, stdout: JSON.stringify({ ok: false }), stderr: '', timedOut: false };
      },
    },
  });
  await assert.rejects(() => badAdapter.scanHotRepos(), (err: unknown) => {
    assert.ok(err instanceof AdapterError);
    assert.equal(err.code, 'INVALID_JSON');
    return true;
  });
});

test('Stage 3 Radar: HotRepoRadarScheduler persists last scan across restart and enforces single-flight', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-radar-sched-'));
  const dbPath = path.join(tmpDir, 'radar.sqlite');
  try {
    const store1 = new AssistantStore({ dbPath });
    let scanCalls = 0;
    const t0 = Date.parse('2026-12-23T00:00:00Z');
    const cfg = parseRadarSchedulerConfig({
      THE_ASSISTANT_RADAR_ENABLED: 'true',
      THE_ASSISTANT_RADAR_INTERVAL_HOURS: '168',
    });

    const sched1 = new HotRepoRadarScheduler({
      store: store1,
      config: cfg,
      onTriggerScan: async () => {
        scanCalls += 1;
        await new Promise((r) => setTimeout(r, 40));
        store1.setRadarLastScanMs(t0);
      },
    });

    const [r1, r2] = await Promise.all([sched1.tickOnce(t0), sched1.tickOnce(t0)]);
    assert.equal(r1.triggered, true);
    assert.equal(r2.skipped, true);
    assert.equal(r2.reason, 'in_flight');
    assert.equal(scanCalls, 1);
    store1.close();

    // Restart with fresh store instance: not due yet (+1 day), due after +7 days.
    const store2 = new AssistantStore({ dbPath });
    const sched2 = new HotRepoRadarScheduler({
      store: store2,
      config: cfg,
      onTriggerScan: async () => {
        scanCalls += 1;
        store2.setRadarLastScanMs(t0 + 168 * 3_600_000);
      },
    });
    const notDue = await sched2.tickOnce(t0 + 24 * 3_600_000);
    assert.equal(notDue.skipped, true);
    assert.equal(notDue.reason, 'not_due');
    assert.equal(scanCalls, 1);

    const due = await sched2.tickOnce(t0 + 168 * 3_600_000 + 1000);
    assert.equal(due.triggered, true);
    assert.equal(due.reason, 'triggered');
    assert.equal(scanCalls, 2);
    store2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 3 Radar: /radar scan/list/status, Forum creation + 403 fallback, HITL buttons (task/skill/reject), and cross-kind fail-closed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-radar-hitl-'));
  const workdir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(workdir, { recursive: true });
  const dbPath = path.join(tmpDir, 'daemon.sqlite');
  const logDir = path.join(tmpDir, 'logs');
  const forumPosts: Array<{ forumId: string; name: string; body: Record<string, unknown> }> = [];
  const channelMessages: Array<{ channelId: string; body: Record<string, unknown> }> = [];
  let createdForumCount = 0;

  const mockFetch: FetchLike = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    if (method === 'GET' && url.includes('/guilds/') && url.endsWith('/channels')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return [];
        },
        async text() {
          return '[]';
        },
      };
    }
    if (method === 'POST' && url.includes('/guilds/') && url.endsWith('/channels')) {
      createdForumCount += 1;
      const isSkill = String(body.name) === 'skill';
      return {
        ok: true,
        status: 200,
        async json() {
          return { id: isSkill ? '800000000000000002' : '800000000000000001', name: body.name, type: 15 };
        },
        async text() {
          return '';
        },
      };
    }
    if (method === 'POST' && url.includes('/threads')) {
      const m = url.match(/\/channels\/(\d+)\/threads/);
      const fid = m?.[1] ?? 'unknown';
      forumPosts.push({ forumId: fid, name: String(body.name ?? ''), body });
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: `90000000000000000${forumPosts.length}`,
            parent_id: fid,
            name: body.name,
            message: { id: `91000000000000000${forumPosts.length}` },
          };
        },
        async text() {
          return '';
        },
      };
    }
    if (method === 'POST' && url.includes('/messages')) {
      const m = url.match(/\/channels\/(\d+)\/messages/);
      channelMessages.push({ channelId: m?.[1] ?? 'unknown', body });
      return {
        ok: true,
        status: 200,
        async json() {
          return { id: 'msg_fallback_1', channel_id: m?.[1] ?? 'unknown' };
        },
        async text() {
          return '';
        },
      };
    }
    return { ok: true, status: 200, async json() { return { id: 'ok' }; }, async text() { return ''; } };
  };

  const items = [
    makeSampleRadarItem({
      repoFullName: 'acme/repo-task',
      suggestedSkillSlug: 'radar-acme-repo-task',
      createdAt: '2026-12-01T00:00:00Z',
      ownerType: 'Organization',
      fastStars: true,
    }),
    makeSampleRadarItem({ repoFullName: 'acme/repo-skill', suggestedSkillSlug: 'radar-acme-repo-skill' }),
    makeSampleRadarItem({ repoFullName: 'acme/repo-reject', suggestedSkillSlug: 'radar-acme-repo-reject' }),
  ];

  const runtime = createDaemonRuntime({
    discordConfig: loadDiscordConfig(BASE_DISCORD_ENV),
    dbPath,
    logDir,
    maxConsecutiveErrors: 2,
    hitlSchedulerConfig: parseHitlSchedulerConfig({}),
    workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workdir }),
    coreAdapter: new CoreCliAdapter({
      coreEntryPath: 'fake.ts',
      runner: makeMockCoreRunner({ scanItems: items, skillSlug: 'radar-acme-repo-skill' }),
    }),
    radarOptions: parseRadarSchedulerConfig({
      THE_ASSISTANT_RADAR_ENABLED: 'true',
      THE_ASSISTANT_RADAR_FORUM_NAME: 'radar',
      THE_ASSISTANT_RADAR_SANDBOX_ENABLED: 'false',
    }),
    contextOptions: {
      autoLearning: { enabled: false, skillForumName: 'skill' },
    },
    webSocketFactory: () => new MockWebSocket(),
    fetchImpl: mockFetch,
    onLogLine: () => {},
  });

  try {
    // Dry-run does not create Forum or SQLite proposals.
    const dryReply = await runtime.taskQueue.handleSlashCommand({
      commandName: 'radar',
      options: { action: 'scan', dry_run: 'true' },
      channelId: BASE_DISCORD_ENV.DISCORD_CHANNEL_ID,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_radar_dry',
      interactionToken: 'tok_radar_dry',
    });
    assert.match(dryReply.content, /dry-run/i);
    assert.equal(runtime.store.listProposals({ kind: 'hot_repo' }).length, 0);
    assert.equal(createdForumCount, 0);

    // Live scan creates `radar` Forum + posts 3 cards.
    const scanReply = await runtime.taskQueue.handleSlashCommand({
      commandName: 'radar',
      options: { action: 'scan' },
      channelId: BASE_DISCORD_ENV.DISCORD_CHANNEL_ID,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_radar_scan',
      interactionToken: 'tok_radar_scan',
    });
    assert.match(scanReply.content, /đăng mới \*\*3\*\*/i);
    assert.equal(runtime.store.getRadarForumChannelId(), '800000000000000001');
    assert.equal(runtime.store.isTrackedChannelOrThread('800000000000000001'), true);
    assert.equal(forumPosts.length, 3);
    assert.match(JSON.stringify(forumPosts[0].body), /Chủ repo: \*\*Tổ chức\*\*.*Tạo ngày: \*\*2026-12-01\*\*.*sao tăng rất nhanh/);

    // Second scan dedupes all 3 repos.
    const dupReply = await runtime.taskQueue.handleSlashCommand({
      commandName: 'radar',
      options: { action: 'scan' },
      channelId: BASE_DISCORD_ENV.DISCORD_CHANNEL_ID,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_radar_dup',
      interactionToken: 'tok_radar_dup',
    });
    assert.match(dupReply.content, /đăng mới \*\*0\*\*/i);
    assert.match(dupReply.content, /trùng\/bỏ qua 3/i);

    // List & status commands work.
    const listReply = await runtime.taskQueue.handleSlashCommand({
      commandName: 'radar',
      options: { action: 'list' },
      channelId: BASE_DISCORD_ENV.DISCORD_CHANNEL_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_radar_list',
      interactionToken: 'tok_radar_list',
    });
    assert.match(listReply.content, /acme\/repo-task/);

    const statusReply = await runtime.taskQueue.handleSlashCommand({
      commandName: 'radar',
      options: { action: 'status' },
      channelId: BASE_DISCORD_ENV.DISCORD_CHANNEL_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_radar_status',
      interactionToken: 'tok_radar_status',
    });
    assert.match(statusReply.content, /BẬT/);
    assert.match(statusReply.content, /800000000000000001/);

    const props = runtime.store.listProposals({ status: 'pending', kind: 'hot_repo' });
    assert.equal(props.length, 3);
    const propTask = props.find((p) => p.title === 'acme/repo-task')!;
    const propSkill = props.find((p) => p.title === 'acme/repo-skill')!;
    const propReject = props.find((p) => p.title === 'acme/repo-reject')!;

    // Verify custom_id roundtrip for Radar v2 actions.
    assert.deepEqual(parseProposalCustomId(buildProposalCustomId('task', propTask.id)), { action: 'task', proposalId: propTask.id });
    assert.deepEqual(parseProposalCustomId(buildProposalCustomId('idea', propTask.id)), { action: 'idea', proposalId: propTask.id });
    assert.deepEqual(parseProposalCustomId(buildProposalCustomId('benchmark', propTask.id)), { action: 'benchmark', proposalId: propTask.id });
    assert.deepEqual(parseProposalCustomId(buildProposalCustomId('select_project', propTask.id)), { action: 'select_project', proposalId: propTask.id });
    assert.deepEqual(parseProposalCustomId(buildProposalCustomId('implement', propTask.id)), { action: 'implement', proposalId: propTask.id });
    assert.deepEqual(parseProposalCustomId(buildProposalCustomId('skill', propSkill.id)), { action: 'skill', proposalId: propSkill.id });
    const card = buildHotRepoProposalCardPayload({
      proposalId: propTask.id,
      ...makeSampleRadarItem(),
      safetyPassed: true,
    });
    assert.equal(card.components[0].components.length, 3);
    assert.equal((card.components[0].components[0] as { label: string }).label, '🔍 Khảo sát code (Sandbox)');

    // Cross-kind mismatch must fail closed.
    const wrongHotAction = await runtime.taskQueue.handleProposalDecision({
      proposalId: propTask.id,
      action: 'approve',
      channelId: BASE_DISCORD_ENV.DISCORD_CHANNEL_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_wrong_1',
      interactionToken: 'tok_wrong_1',
    });
    assert.equal(wrongHotAction.accepted, false);

    // 1) Click `task` -> enqueues strictly read-only plan-mode task.
    const taskOutcome = await runtime.taskQueue.handleProposalDecision({
      proposalId: propTask.id,
      action: 'task',
      channelId: BASE_DISCORD_ENV.DISCORD_CHANNEL_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_task',
      interactionToken: 'tok_task',
    });
    assert.equal(taskOutcome.accepted, true);
    assert.equal(taskOutcome.decision, 'task_created');
    const queued = runtime.store.listQueuedTasks(5);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].mode, 'plan');
    assert.equal(queued[0].source, 'hot-repo-radar');
    assert.equal(queued[0].prompt.includes('<untrusted_radar_summary>'), true);

    // 2) Click `skill` -> records lesson + stages pending skill_candidate in `skill` Forum (NO auto-install!).
    const skillOutcome = await runtime.taskQueue.handleProposalDecision({
      proposalId: propSkill.id,
      action: 'skill',
      channelId: BASE_DISCORD_ENV.DISCORD_CHANNEL_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_skill',
      interactionToken: 'tok_skill',
    });
    assert.equal(skillOutcome.accepted, true);
    assert.equal(skillOutcome.decision, 'skill_staged');
    const stagedSkills = runtime.store.listProposals({ kind: 'skill_candidate' });
    assert.equal(stagedSkills.length, 1);
    assert.equal(stagedSkills[0].status, 'pending');
    assert.equal(stagedSkills[0].title, 'radar-acme-repo-skill');
    assert.ok(forumPosts.some((p) => p.forumId === '800000000000000002'));

    // Cross-kind mismatch on skill_candidate must also fail closed.
    const wrongSkillAction = await runtime.taskQueue.handleProposalDecision({
      proposalId: stagedSkills[0].id,
      action: 'task',
      channelId: BASE_DISCORD_ENV.DISCORD_CHANNEL_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_wrong_2',
      interactionToken: 'tok_wrong_2',
    });
    assert.equal(wrongSkillAction.accepted, false);

    const wrongSkillIdea = await runtime.taskQueue.handleProposalDecision({
      proposalId: stagedSkills[0].id,
      action: 'idea',
      channelId: BASE_DISCORD_ENV.DISCORD_CHANNEL_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_wrong_idea',
      interactionToken: 'tok_wrong_idea',
    });
    assert.equal(wrongSkillIdea.accepted, false);

    // 3) Click `reject` -> marks rejected so repo won't re-surface.
    const rejOutcome = await runtime.taskQueue.handleProposalDecision({
      proposalId: propReject.id,
      action: 'reject',
      channelId: BASE_DISCORD_ENV.DISCORD_CHANNEL_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_rej',
      interactionToken: 'tok_rej',
    });
    assert.equal(rejOutcome.accepted, true);
    assert.equal(rejOutcome.decision, 'rejected');
    assert.equal(runtime.store.getProposal(propReject.id)?.status, 'rejected');
    assert.equal(channelMessages.length, 0);
  } finally {
    await runtime.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 3 Radar: Real cross-repo CLI smoke test (radar scan --fixture -> stage skill candidate -> inSync)', async (t) => {
  const radarExamplePath = path.join(CORE_ROOT, 'config', 'radar.example.json');
  if (!fs.existsSync(CORE_ENTRY) || !fs.existsSync(radarExamplePath)) {
    t.skip(`the-core CLI not found at ${CORE_ENTRY}`);
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-radar-xrepo-'));
  const fakeCoreRoot = path.join(tmpDir, 'core-root');
  fs.mkdirSync(path.join(fakeCoreRoot, 'config'), { recursive: true });
  fs.mkdirSync(path.join(fakeCoreRoot, 'data', 'memory'), { recursive: true });
  fs.mkdirSync(path.join(fakeCoreRoot, 'data', 'skill-candidates'), { recursive: true });
  // Not copyFileSync: hardened hosts' seccomp filter kills it with SIGSYS.
  fs.writeFileSync(
    path.join(fakeCoreRoot, 'config', 'radar.example.json'),
    fs.readFileSync(radarExamplePath),
  );
  fs.writeFileSync(
    path.join(fakeCoreRoot, 'fixture.json'),
    JSON.stringify({
      repos: [
        {
          full_name: 'xrepo-org/sqlite-radar-demo',
          html_url: 'https://github.com/xrepo-org/sqlite-radar-demo',
          description: 'Offline zero-dependency SQLite FTS5 indexing patterns for Node.js',
          stargazers_count: 720,
          forks_count: 35,
          language: 'TypeScript',
          topics: ['nodejs', 'sqlite', 'typescript'],
          license: { spdx_id: 'MIT' },
          pushed_at: new Date().toISOString(),
        },
      ],
      readmes: {
        'xrepo-org/sqlite-radar-demo':
          '# Architecture\n- Uses rebuildable SQLite FTS5 tables backed by canonical Markdown files.\n',
      },
    }),
    'utf8',
  );

  const workdir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(workdir, { recursive: true });
  const dbPath = path.join(tmpDir, 'xrepo.sqlite');
  const logDir = path.join(tmpDir, 'logs');
  const forumPosts: Array<{ forumId: string; name: string }> = [];

  const mockFetch: FetchLike = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (method === 'GET' && url.endsWith('/channels')) {
      return { ok: true, status: 200, async json() { return []; }, async text() { return '[]'; } };
    }
    if (method === 'POST' && url.endsWith('/channels')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: String(body.name) === 'skill' ? '700000000000000002' : '700000000000000001',
            name: body.name,
            type: 15,
          };
        },
        async text() { return ''; },
      };
    }
    if (method === 'POST' && url.includes('/threads')) {
      const fid = url.match(/\/channels\/(\d+)\/threads/)?.[1] ?? 'unknown';
      forumPosts.push({ forumId: fid, name: String(body.name ?? '') });
      return {
        ok: true,
        status: 200,
        async json() {
          return { id: `71000000000000000${forumPosts.length}`, parent_id: fid, message: { id: `72000000000000000${forumPosts.length}` } };
        },
        async text() { return ''; },
      };
    }
    return { ok: true, status: 200, async json() { return { id: 'ok' }; }, async text() { return ''; } };
  };

  const runtime = createDaemonRuntime({
    discordConfig: loadDiscordConfig(BASE_DISCORD_ENV),
    dbPath,
    logDir,
    maxConsecutiveErrors: 2,
    hitlSchedulerConfig: parseHitlSchedulerConfig({}),
    workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workdir }),
    coreAdapter: new CoreCliAdapter({
      bin: process.execPath,
      coreEntryPath: CORE_ENTRY,
      coreRootDir: fakeCoreRoot,
    }),
    radarOptions: parseRadarSchedulerConfig({
      THE_ASSISTANT_RADAR_ENABLED: 'true',
      THE_ASSISTANT_RADAR_SANDBOX_ENABLED: 'false',
    }),
    contextOptions: {
      autoLearning: { enabled: false, skillForumName: 'skill' },
    },
    webSocketFactory: () => new MockWebSocket(),
    fetchImpl: mockFetch,
    onLogLine: () => {},
  });

  try {
    const scanRes = await runtime.taskQueue.runHotRepoRadarScan({
      fixturePath: 'fixture.json',
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      source: 'test:xrepo',
      useRadarForum: true,
    });
    assert.equal(scanRes.stagedCount, 1);
    assert.deepEqual(scanRes.repoNames, ['xrepo-org/sqlite-radar-demo']);

    const hotProp = runtime.store.listProposals({ kind: 'hot_repo' })[0]!;
    assert.ok(hotProp);

    const skillOutcome = await runtime.taskQueue.handleProposalDecision({
      proposalId: hotProp.id,
      action: 'skill',
      channelId: BASE_DISCORD_ENV.DISCORD_CHANNEL_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_xrepo_skill',
      interactionToken: 'tok_xrepo_skill',
    });
    assert.equal(skillOutcome.accepted, true);
    assert.equal(skillOutcome.decision, 'skill_staged');

    const skillProps = runtime.store.listProposals({ kind: 'skill_candidate' });
    assert.equal(skillProps.length, 1);
    assert.equal(skillProps[0].status, 'pending');

    const syncCheck = spawnSync(process.execPath, [CORE_ENTRY, 'learning', 'sync', '--check', '--root', fakeCoreRoot, '--json'], {
      encoding: 'utf8',
    });
    assert.equal(syncCheck.status, 0, syncCheck.stderr);
    const syncJson = JSON.parse(syncCheck.stdout) as { ok: boolean; inSync: boolean };
    assert.equal(syncJson.ok, true);
    assert.equal(syncJson.inSync, true);
  } finally {
    await runtime.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 3 Radar: CLI check-env parses radar defaults and rejects invalid values fail-closed', () => {
  const baseEnv = {
    PATH: process.env.PATH ?? '',
    DISCORD_BOT_TOKEN: 'TEST_FAKE_BOT_TOKEN_1234567890_SAFE',
    DISCORD_APPLICATION_ID: '100000000000000001',
    DISCORD_GUILD_ID: '100000000000000002',
    DISCORD_CHANNEL_ID: '100000000000000003',
    DISCORD_ALLOWED_USER_IDS: '200000000000000001',
    DISCORD_SLASH_COMMANDS_ENABLED: 'true',
  };
  const okRes = spawnSync(process.execPath, [path.join(PROJECT_ROOT, 'bin', 'the-assistant.ts'), 'check-env', '--json'], {
    cwd: PROJECT_ROOT,
    env: baseEnv,
    encoding: 'utf8',
  });
  assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
  const parsed = JSON.parse(okRes.stdout) as { ok: boolean; radar: { enabled: boolean; intervalHours: number; forumName: string } };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.radar.enabled, true);
  assert.equal(parsed.radar.intervalHours, 72);
  assert.equal(parsed.radar.forumName, 'radar');

  const badRes = spawnSync(process.execPath, [path.join(PROJECT_ROOT, 'bin', 'the-assistant.ts'), 'check-env', '--json'], {
    cwd: PROJECT_ROOT,
    env: { ...baseEnv, THE_ASSISTANT_RADAR_INTERVAL_HOURS: 'bad' },
    encoding: 'utf8',
  });
  assert.equal(badRes.status, 2);
});

test('Radar v2: Dual-Sandbox 4-stage pipeline (Sandbox clone -> Select project -> Plan -> Worktree -> Review/Cleanup), reset, and cleanup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-v2-e2e-'));
  const dbPath = path.join(tmpDir, 'assistant.sqlite');
  const logDir = path.join(tmpDir, 'logs');
  const wsRoot = path.join(tmpDir, 'ws');
  const projectRepoDir = path.join(wsRoot, 'my-core');
  const worktreeRoot = path.join(wsRoot, '.worktrees');
  const sandboxRoot = path.join(tmpDir, 'radar-sandbox');
  fs.mkdirSync(projectRepoDir, { recursive: true });
  fs.mkdirSync(worktreeRoot, { recursive: true });

  // Initialize a real git repo for WorktreeManager (Sandbox 2)
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  assert.equal(spawnSync('git', ['init', '-b', 'main'], { cwd: projectRepoDir, env: gitEnv }).status, 0);
  fs.writeFileSync(path.join(projectRepoDir, 'index.ts'), 'export const ok = true;\n', 'utf8');
  assert.equal(spawnSync('git', ['add', '.'], { cwd: projectRepoDir, env: gitEnv }).status, 0);
  assert.equal(spawnSync('git', ['commit', '-m', 'init'], { cwd: projectRepoDir, env: gitEnv }).status, 0);

  const recordedLessons: string[] = [];
  const channelMessages: Array<{ channelId: string; body: Record<string, unknown> }> = [];
  const patchedMessages: Array<{ url: string; body: Record<string, unknown> }> = [];
  const observedTasks: Array<{ cwd: string; mode: string; prompt: string }> = [];
  const sandboxClones: string[] = [];

  const mockFetch: FetchLike = async (rawUrl, init) => {
    const url = String(rawUrl);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (method === 'PATCH' && url.includes('/messages/')) {
      patchedMessages.push({ url, body });
      return { ok: true, status: 200, async json() { return { id: 'patched' }; }, async text() { return ''; } };
    }
    if (method === 'POST' && url.includes('/messages')) {
      const m = url.match(/\/channels\/(\d+)\/messages/);
      channelMessages.push({ channelId: m?.[1] ?? 'unknown', body });
      return {
        ok: true,
        status: 200,
        async json() { return { id: `msg_${channelMessages.length}`, channel_id: m?.[1] ?? 'unknown' }; },
        async text() { return ''; },
      };
    }
    return { ok: true, status: 200, async json() { return { id: 'ok' }; }, async text() { return ''; } };
  };

  const fullReport = `## Báo cáo khảo sát mã nguồn thật\n${'Phân tích chi tiết kiến trúc và module trong Sandbox 1. '.repeat(25)}`;

  const fallbackCoreRunner = makeMockCoreRunner({ scanItems: [], skillSlug: 'radar-acme-v2' });
  const coreRunner: CommandRunner = {
    async run(cmd, args, opts) {
      if (args.includes('learning') && args.includes('record')) {
        const contentIdx = args.indexOf('--content');
        recordedLessons.push(contentIdx >= 0 ? args[contentIdx + 1] ?? '' : '');
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'created',
            saved: true,
            entry: { id: `lesson_v2_${recordedLessons.length}`, title: 'Radar v2 lesson', verified: true },
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args.includes('skills') && args.includes('propose')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            dryRun: false,
            evaluatedLessons: 1,
            created: [],
            updated: [],
            unchanged: [],
            skipped: [],
            candidates: [{
              slug: 'radar-acme-v2',
              title: 'Radar v2 Skill',
              topicTag: 'radar',
              tags: ['radar'],
              description: 'Skill từ Radar v2',
              lang: 'vi',
              fingerprint: 'fp_v2_1',
              status: 'pending',
              sourceLessonIds: ['lesson_v2_1'],
              lessonCount: 1,
              checklist: { passed: true, issues: [] },
              skillMarkdown: '---\nname: radar-acme-v2\ndescription: Skill v2\n---\n# Body\n',
            }],
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args.includes('route')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            groupId: 'test-group',
            driver: 'agy',
            modelId: '',
            provider: 'agy-cli',
            effectiveTier: 'medium',
            decision: { effectiveTier: 'medium', groupId: 'test-group', modelId: '', provider: 'agy-cli' },
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args.includes('handoff')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            generatedAt: new Date().toISOString(),
            projectRoot: projectRepoDir,
            git: { branch: 'main', headShort: 'abc1234', dirtyCount: 0, clean: true },
            routing: {
              configPath: 'routing.local.json',
              schemaVersion: 3,
              configVersion: 1,
              decision: { effectiveTier: 'medium', groupId: 'test-group', modelId: '', provider: 'agy-cli' },
            },
            memory: { totalCount: 0, query: 'radar', strategy: 'fts5', hits: [] },
            skills: { loadedCount: 0, blockedCount: 0, loaded: [] },
            compactText: '',
          }),
          stderr: '',
          timedOut: false,
        };
      }
      return fallbackCoreRunner.run(cmd, args, opts);
    },
  };

  let executionCount = 0;
  const fakeWorker: WorkerAdapter = {
    name: 'agy-cli',
    async execute(task) {
      executionCount += 1;
      observedTasks.push({ cwd: task.cwd ?? '', mode: task.mode ?? '', prompt: task.prompt });
      return {
        adapter: 'agy-cli',
        exitCode: 0,
        durationMs: 10,
        conversationId: `conv_v2_${executionCount}`,
        handoff: {
          schemaVersion: 1,
          source: 'agy-cli',
          status: 'ok',
          summary: 'Hoàn tất bước Radar v2',
          reply: fullReport,
          touchedFiles: task.mode === 'turbo' ? ['index.ts'] : [],
          commands: [],
          actions: [{ kind: 'read', target: 'README.md' }],
          verifyStatus: 'PASS',
          done: true,
        },
      };
    },
  };

  const sandboxRunner: CommandRunner = {
    async run(_bin, args) {
      const targetDir = args[args.length - 1];
      sandboxClones.push(args[args.length - 2]);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'README.md'), '# External Repo Source\n', 'utf8');
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };

  const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: wsRoot });
  const worktreePolicy = loadWorktreePolicy({
    THE_ASSISTANT_WORKTREE_ROOT: worktreeRoot,
    THE_ASSISTANT_ISOLATION_DEFAULT: 'none',
  });

  const runtime = createDaemonRuntime({
    discordConfig: loadDiscordConfig(BASE_DISCORD_ENV),
    dbPath,
    logDir,
    maxConsecutiveErrors: 2,
    hitlSchedulerConfig: parseHitlSchedulerConfig({}),
    workdirPolicy,
    worktreePolicy,
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
    coreAdapter: new CoreCliAdapter({ coreEntryPath: 'fake.ts', runner: coreRunner }),
    radarOptions: parseRadarSchedulerConfig({
      THE_ASSISTANT_RADAR_ENABLED: 'true',
      THE_ASSISTANT_RADAR_FORUM_NAME: 'radar',
      THE_ASSISTANT_RADAR_SANDBOX_ENABLED: 'true',
      THE_ASSISTANT_RADAR_SANDBOX_ROOT: sandboxRoot,
    }),
    radarSandboxRunner: sandboxRunner,
    contextOptions: { autoLearning: { enabled: false, skillForumName: 'skill' } },
    adapterOverrides: { agy: fakeWorker },
    webSocketFactory: () => new MockWebSocket(),
    fetchImpl: mockFetch,
    onLogLine: () => {},
  });

  try {
    runtime.taskQueue.start();

    const myProject = runtime.store.upsertProject({
      name: 'my-core',
      workdir: projectRepoDir,
      discordChannelId: '900000000000000001',
      mode: 'turbo',
      busyInputMode: 'queue',
      isolationMode: 'none',
    });

    const stage2Card = buildHotRepoFollowupCardPayload({
      proposalId: 'prop_demo',
      repoFullName: 'acme/demo',
      repoUrl: 'https://github.com/acme/demo',
      taskId: 'task_demo',
      sandboxUsed: true,
      projects: [{ id: myProject.id, name: myProject.name, workdir: myProject.workdir }],
      selectedProjectId: myProject.id,
    });
    assert.equal(stage2Card.components.length, 2);
    assert.equal(stage2Card.components[0].components[0].type, 3);
    assert.equal(stage2Card.components[1].components.length, 4);

    const stage3Card = buildHotRepoPlanReadyCardPayload({
      proposalId: 'prop_demo',
      repoFullName: 'acme/demo',
      repoUrl: 'https://github.com/acme/demo',
      planTaskId: 'task_plan',
      planKind: 'benchmark',
      targetProjectName: 'my-core',
    });
    assert.equal(stage3Card.components[0].components.length, 4);

    const stage4Card = buildHotRepoWorktreeReviewCardPayload({
      proposalId: 'prop_demo',
      repoFullName: 'acme/demo',
      repoUrl: 'https://github.com/acme/demo',
      implTaskId: 'task_impl',
      targetProjectName: 'my-core',
    });
    assert.equal(stage4Card.components[0].components.length, 2);

    // === PROPOSAL A: Stage 1 -> 2 (select project + idea) -> 3 (replan -> implement worktree) -> 4 (confirm_done) ===
    const propA = runtime.store.createProposal({
      kind: 'hot_repo',
      title: 'acme/repo-full-flow',
      payload: makeSampleRadarItem({ repoFullName: 'acme/repo-full-flow', suggestedSkillSlug: 'radar-acme-v2' }),
      source: 'hot-repo-radar',
      reason: 'test',
    });
    runtime.store.attachProposalDiscordMessage(propA.id, '800000000000000010', 'msg_init_a');

    for (const badAction of ['merge', 'idea', 'benchmark', 'select_project', 'implement', 'replan', 'confirm_done', 'cleanup_worktree'] as const) {
      const bad = await runtime.taskQueue.handleProposalDecision({
        proposalId: propA.id,
        action: badAction,
        channelId: '800000000000000010',
        userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
        interactionId: `int_bad_${badAction}`,
        interactionToken: `tok_bad_${badAction}`,
      });
      assert.equal(bad.accepted, false, `Expected stage 1 to block "${badAction}"`);
    }

    const s1 = await runtime.taskQueue.handleProposalDecision({
      proposalId: propA.id,
      action: 'task',
      channelId: '800000000000000010',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_s1',
      interactionToken: 'tok_s1',
    });
    assert.equal(s1.accepted, true);
    await runtime.taskQueue.waitForIdle();

    assert.equal(sandboxClones.length, 1);
    assert.equal(observedTasks[0].mode, 'plan');
    assert.ok(observedTasks[0].cwd.startsWith(fs.realpathSync(sandboxRoot)), `Expected cwd in sandboxRoot, got ${observedTasks[0].cwd}`);
    assert.match(observedTasks[0].prompt, /Sandbox 1/);
    assert.match(observedTasks[0].prompt, /KHÔNG đoán stack/i);

    assert.equal(observedTasks[1].mode, 'plan');
    assert.equal(observedTasks[1].cwd, fs.realpathSync(projectRepoDir));
    assert.match(observedTasks[1].prompt, /<untrusted_external_repo_report>/);
    assert.match(observedTasks[1].prompt, /Báo cáo khảo sát mã nguồn thật/);

    const s1Posts = channelMessages.filter((m) => m.channelId === '800000000000000010');
    assert.ok(s1Posts.some((m) => typeof m.body.content === 'string' && m.body.content.includes('Bước 1A/2 — Sandbox 1')));
    assert.ok(s1Posts.some((m) => typeof m.body.content === 'string' && m.body.content.includes('Báo cáo khảo sát mã nguồn thật')));
    assert.ok(s1Posts.some((m) => {
      const embeds = m.body.embeds as Array<{ title?: string; description?: string }> | undefined;
      return Boolean(
        embeds?.[0]?.title?.includes('Bước 2/4: Chọn hướng')
        && embeds?.[0]?.description?.includes('đối chiếu mã nguồn project nội bộ'),
      );
    }));
    const propAAfterS1 = runtime.store.getProposal(propA.id)?.payload as {
      comparedLocal?: boolean;
      sandboxSummary?: string;
      researchSummary?: string;
    };
    assert.equal(propAAfterS1.comparedLocal, true);
    assert.ok(propAAfterS1.sandboxSummary?.includes('Báo cáo khảo sát mã nguồn thật'));
    assert.ok(propAAfterS1.researchSummary?.includes('Báo cáo khảo sát mã nguồn thật'));

    const selRes = await runtime.taskQueue.handleProposalDecision({
      proposalId: propA.id,
      action: 'select_project',
      values: [myProject.id],
      channelId: '800000000000000010',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_sel',
      interactionToken: 'tok_sel',
    });
    assert.equal(selRes.accepted, true);
    assert.equal(selRes.decision, 'updated');
    const selRow = selRes.updatedCard!.components[0].components[0] as { type: number; options: Array<{ value: string; default?: boolean }> };
    assert.equal(selRow.type, 3);
    assert.equal(selRow.options.find((o) => o.value === myProject.id)?.default, true);

    const ideaOut = await runtime.taskQueue.handleProposalDecision({
      proposalId: propA.id,
      action: 'idea',
      channelId: '800000000000000010',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_idea',
      interactionToken: 'tok_idea',
    });
    assert.equal(ideaOut.accepted, true);
    assert.equal(ideaOut.decision, 'idea_merged');
    await runtime.taskQueue.waitForIdle();
    assert.equal(observedTasks[2].mode, 'plan');
    assert.equal(observedTasks[2].cwd, fs.realpathSync(projectRepoDir));
    assert.match(observedTasks[2].prompt, /TUYỆT ĐỐI KHÔNG gộp cả repo\/project ngoài/);
    assert.ok(channelMessages.some((m) => {
      const embeds = m.body.embeds as Array<{ title?: string }> | undefined;
      return Boolean(embeds?.[0]?.title?.includes('Bước 3/4: Sẵn sàng triển khai'));
    }));

    const replanOut = await runtime.taskQueue.handleProposalDecision({
      proposalId: propA.id,
      action: 'replan',
      channelId: '800000000000000010',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_replan',
      interactionToken: 'tok_replan',
    });
    assert.equal(replanOut.accepted, true);
    await runtime.taskQueue.waitForIdle();

    const implOut = await runtime.taskQueue.handleProposalDecision({
      proposalId: propA.id,
      action: 'implement',
      channelId: '800000000000000010',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_impl',
      interactionToken: 'tok_impl',
    });
    assert.equal(implOut.accepted, true);
    assert.equal(implOut.decision, 'implementing');
    await runtime.taskQueue.waitForIdle();
    assert.equal(observedTasks[4].mode, 'turbo');
    assert.ok(observedTasks[4].cwd.startsWith(fs.realpathSync(worktreeRoot)), `Expected cwd in worktreeRoot, got ${observedTasks[4].cwd}`);
    assert.ok(channelMessages.some((m) => {
      const embeds = m.body.embeds as Array<{ title?: string }> | undefined;
      return Boolean(embeds?.[0]?.title?.includes('Bước 4/4: Review Worktree'));
    }));

    const propAPayload = runtime.store.getProposal(propA.id)?.payload as { worktreeId?: string; sandboxPath?: string };
    assert.ok(propAPayload.worktreeId);
    assert.ok(propAPayload.sandboxPath && fs.existsSync(propAPayload.sandboxPath));

    const confirmOut = await runtime.taskQueue.handleProposalDecision({
      proposalId: propA.id,
      action: 'confirm_done',
      channelId: '800000000000000010',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_confirm',
      interactionToken: 'tok_confirm',
    });
    assert.equal(confirmOut.accepted, true);
    assert.equal(confirmOut.decision, 'confirmed');
    assert.equal(fs.existsSync(propAPayload.sandboxPath), false);
    assert.ok(runtime.store.findWorktreeByIdentifier(propAPayload.worktreeId!));

    // === PROPOSAL B: Stage 1 -> 2 (benchmark) -> 3 (implement) -> 4 (cleanup_worktree) ===
    const propB = runtime.store.createProposal({
      kind: 'hot_repo',
      title: 'acme/repo-bench-clean',
      payload: makeSampleRadarItem({ repoFullName: 'acme/repo-bench-clean', suggestedSkillSlug: 'radar-acme-v2' }),
      source: 'hot-repo-radar',
      reason: 'test',
    });
    runtime.store.attachProposalDiscordMessage(propB.id, '800000000000000011', 'msg_init_b');
    await runtime.taskQueue.handleProposalDecision({
      proposalId: propB.id,
      action: 'task',
      channelId: '800000000000000011',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_b1',
      interactionToken: 'tok_b1',
    });
    await runtime.taskQueue.waitForIdle();
    await runtime.taskQueue.handleProposalDecision({
      proposalId: propB.id,
      action: 'select_project',
      values: [myProject.id],
      channelId: '800000000000000011',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_b_sel',
      interactionToken: 'tok_b_sel',
    });
    const benchOut = await runtime.taskQueue.handleProposalDecision({
      proposalId: propB.id,
      action: 'benchmark',
      channelId: '800000000000000011',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_b2',
      interactionToken: 'tok_b2',
    });
    assert.equal(benchOut.accepted, true);
    assert.equal(benchOut.decision, 'benchmark_planned');
    await runtime.taskQueue.waitForIdle();
    await runtime.taskQueue.handleProposalDecision({
      proposalId: propB.id,
      action: 'implement',
      channelId: '800000000000000011',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_b3',
      interactionToken: 'tok_b3',
    });
    await runtime.taskQueue.waitForIdle();
    const propBPayload = runtime.store.getProposal(propB.id)?.payload as { worktreeId?: string; sandboxPath?: string };
    assert.ok(propBPayload.worktreeId);
    const cleanOut = await runtime.taskQueue.handleProposalDecision({
      proposalId: propB.id,
      action: 'cleanup_worktree',
      channelId: '800000000000000011',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_b4',
      interactionToken: 'tok_b4',
    });
    assert.equal(cleanOut.accepted, true);
    assert.equal(cleanOut.decision, 'cleaned');
    assert.equal(fs.existsSync(propBPayload.sandboxPath!), false);
    assert.equal(runtime.store.findWorktreeByIdentifier(propBPayload.worktreeId!)?.status, 'cleaned');

    // === PROPOSAL C: Stage 1 -> 2 -> skill (includes Research Summary & cleans Sandbox 1) ===
    const propC = runtime.store.createProposal({
      kind: 'hot_repo',
      title: 'acme/repo-skill-fw',
      payload: makeSampleRadarItem({
        repoFullName: 'acme/repo-skill-fw',
        suggestedSkillSlug: 'radar-acme-v2',
        createdAt: '2026-12-10T00:00:00Z',
        ownerType: 'Organization',
        fastStars: true,
      }),
      source: 'hot-repo-radar',
      reason: 'test',
    });
    runtime.store.attachProposalDiscordMessage(propC.id, '800000000000000012', 'msg_init_c');
    await runtime.taskQueue.handleProposalDecision({
      proposalId: propC.id,
      action: 'task',
      channelId: '800000000000000012',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_c1',
      interactionToken: 'tok_c1',
    });
    await runtime.taskQueue.waitForIdle();
    const skillOut = await runtime.taskQueue.handleProposalDecision({
      proposalId: propC.id,
      action: 'skill',
      channelId: '800000000000000012',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_c2',
      interactionToken: 'tok_c2',
    });
    assert.equal(skillOut.accepted, true);
    assert.equal(skillOut.decision, 'skill_staged');
    assert.equal(recordedLessons.length, 1);
    assert.match(recordedLessons[0], /## Research Summary/);

    // /radar action:reset -> resets all 3 proposals to pending and PATCHes their Forum cards with 3 enabled Stage 1 buttons
    patchedMessages.length = 0;
    const resetReply = await runtime.taskQueue.handleSlashCommand({
      commandName: 'radar',
      options: { action: 'reset' },
      channelId: BASE_DISCORD_ENV.DISCORD_CHANNEL_ID,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_radar_reset',
      interactionToken: 'tok_radar_reset',
    });
    assert.match(resetReply.content, /Đã reset 3 đề xuất/i);
    assert.equal(patchedMessages.length, 3);
    for (const patched of patchedMessages) {
      const components = (patched.body.components as Array<{ components: Array<{ disabled?: boolean }> }>)[0].components;
      assert.equal(components.length, 3);
      assert.ok(components.every((btn) => !btn.disabled));
    }
    const patchedC = patchedMessages.find((m) => m.url.endsWith('/messages/msg_init_c'));
    assert.ok(patchedC);
    assert.match(JSON.stringify(patchedC.body), /Chủ repo: \*\*Tổ chức\*\*.*Tạo ngày: \*\*2026-12-10\*\*.*sao tăng rất nhanh/);

    // /radar action:cleanup works cleanly
    const cleanupReply = await runtime.taskQueue.handleSlashCommand({
      commandName: 'radar',
      options: { action: 'cleanup', topic: 'all' },
      channelId: BASE_DISCORD_ENV.DISCORD_CHANNEL_ID,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_radar_cleanup',
      interactionToken: 'tok_radar_cleanup',
    });
    assert.match(cleanupReply.content, /Radar sandbox/i);
  } finally {
    await runtime.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Radar v2 Batch 2: free-form chat in #radar thread with conversationId continuity, stage-aware workdir, /new, /status, and fail-closed security', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-v2-b2-'));
  const dbPath = path.join(tmpDir, 'assistant.sqlite');
  const logDir = path.join(tmpDir, 'logs');
  const wsRoot = path.join(tmpDir, 'ws');
  const projectRepoDir = path.join(wsRoot, 'my-core');
  const worktreeRoot = path.join(wsRoot, '.worktrees');
  const sandboxRoot = path.join(tmpDir, 'radar-sandbox');
  fs.mkdirSync(projectRepoDir, { recursive: true });
  fs.mkdirSync(worktreeRoot, { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  assert.equal(spawnSync('git', ['init', '-b', 'main'], { cwd: projectRepoDir, env: gitEnv }).status, 0);
  fs.writeFileSync(path.join(projectRepoDir, 'index.ts'), 'export const ok = true;\n', 'utf8');
  assert.equal(spawnSync('git', ['add', '.'], { cwd: projectRepoDir, env: gitEnv }).status, 0);
  assert.equal(spawnSync('git', ['commit', '-m', 'init'], { cwd: projectRepoDir, env: gitEnv }).status, 0);

  const radarForumId = '800000000000000099';
  const radarThreadId = '800000000000000020';
  const fallbackChannelId = BASE_DISCORD_ENV.DISCORD_CHANNEL_ID;
  const channelMessages: Array<{ channelId: string; body: Record<string, unknown> }> = [];
  const observedTasks: Array<{
    cwd: string;
    mode: string;
    allowEdits: boolean;
    prompt: string;
    conversationId?: string;
  }> = [];
  const nextConvIds: string[] = [];

  const mockFetch: FetchLike = async (rawUrl, init) => {
    const url = String(rawUrl);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (method === 'GET' && url.endsWith(`/channels/${radarThreadId}`)) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { id: radarThreadId, type: 11, parent_id: radarForumId, name: 'acme/chat-repo' };
        },
        async text() { return ''; },
      };
    }
    if (method === 'GET' && url.endsWith(`/channels/${fallbackChannelId}`)) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { id: fallbackChannelId, type: 0, parent_id: null, name: 'general' };
        },
        async text() { return ''; },
      };
    }
    if (method === 'POST' && url.includes('/messages')) {
      const m = url.match(/\/channels\/(\d+)\/messages/);
      channelMessages.push({ channelId: m?.[1] ?? 'unknown', body });
      return {
        ok: true,
        status: 200,
        async json() { return { id: `msg_${channelMessages.length}`, channel_id: m?.[1] ?? 'unknown' }; },
        async text() { return ''; },
      };
    }
    return { ok: true, status: 200, async json() { return { id: 'ok' }; }, async text() { return ''; } };
  };

  const fallbackCoreRunner = makeMockCoreRunner({ scanItems: [], skillSlug: 'radar-chat' });
  const coreRunner: CommandRunner = {
    async run(cmd, args, opts) {
      if (args.includes('route')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            groupId: 'test-group',
            driver: 'agy',
            modelId: '',
            provider: 'agy-cli',
            effectiveTier: 'medium',
            decision: { effectiveTier: 'medium', groupId: 'test-group', modelId: '', provider: 'agy-cli' },
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (args.includes('handoff')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            generatedAt: new Date().toISOString(),
            projectRoot: projectRepoDir,
            git: { branch: 'main', headShort: 'abc1234', dirtyCount: 0, clean: true },
            routing: {
              configPath: 'routing.local.json',
              schemaVersion: 3,
              configVersion: 1,
              decision: { effectiveTier: 'medium', groupId: 'test-group', modelId: '', provider: 'agy-cli' },
            },
            memory: { totalCount: 0, query: 'radar', strategy: 'fts5', hits: [] },
            skills: { loadedCount: 0, blockedCount: 0, loaded: [] },
            compactText: '',
          }),
          stderr: '',
          timedOut: false,
        };
      }
      return fallbackCoreRunner.run(cmd, args, opts);
    },
  };

  let callIdx = 0;
  const fakeWorker: WorkerAdapter = {
    name: 'agy-cli',
    async execute(task) {
      callIdx += 1;
      observedTasks.push({
        cwd: task.cwd ?? '',
        mode: task.mode ?? '',
        allowEdits: Boolean(task.allowEdits),
        prompt: task.prompt,
        conversationId: task.conversationId,
      });
      const convId = nextConvIds.shift() ?? `conv_auto_${callIdx}`;
      return {
        adapter: 'agy-cli',
        exitCode: 0,
        durationMs: 10,
        conversationId: convId,
        handoff: {
          schemaVersion: 1,
          source: 'agy-cli',
          status: 'ok',
          summary: `Reply ${callIdx}`,
          reply: `Trả lời chi tiết lượt ${callIdx}`,
          touchedFiles: task.mode === 'turbo' ? ['index.ts'] : [],
          commands: [],
          actions: [{ kind: 'read', target: 'README.md' }],
          verifyStatus: 'PASS',
          done: true,
        },
      };
    },
  };

  const claudeTasks: Array<{ cwd: string; conversationId?: string; prompt: string }> = [];
  const fakeClaudeWorker: WorkerAdapter = {
    name: 'claude-code-cli',
    async execute(task) {
      callIdx += 1;
      claudeTasks.push({
        cwd: task.cwd ?? '',
        conversationId: task.conversationId,
        prompt: task.prompt,
      });
      const convId = nextConvIds.shift() ?? `conv_claude_auto_${callIdx}`;
      return {
        adapter: 'claude-code-cli',
        exitCode: 0,
        durationMs: 10,
        conversationId: convId,
        handoff: {
          schemaVersion: 1,
          source: 'claude-code-cli',
          status: 'ok',
          summary: `Claude reply ${callIdx}`,
          reply: `Trả lời Claude lượt ${callIdx}`,
          touchedFiles: [],
          commands: [],
          actions: [{ kind: 'read', target: 'README.md' }],
          verifyStatus: 'PASS',
          done: true,
        },
      };
    },
  };

  const sandboxRunner: CommandRunner = {
    async run(_bin, args) {
      const targetDir = args[args.length - 1];
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'README.md'), '# External Chat Repo\n', 'utf8');
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
  };

  const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: wsRoot });
  const worktreePolicy = loadWorktreePolicy({
    THE_ASSISTANT_WORKTREE_ROOT: worktreeRoot,
    THE_ASSISTANT_ISOLATION_DEFAULT: 'none',
  });

  const runtime = createDaemonRuntime({
    discordConfig: loadDiscordConfig(BASE_DISCORD_ENV),
    dbPath,
    logDir,
    maxConsecutiveErrors: 2,
    hitlSchedulerConfig: parseHitlSchedulerConfig({}),
    workdirPolicy,
    worktreePolicy,
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
    coreAdapter: new CoreCliAdapter({ coreEntryPath: 'fake.ts', runner: coreRunner }),
    radarOptions: parseRadarSchedulerConfig({
      THE_ASSISTANT_RADAR_ENABLED: 'true',
      THE_ASSISTANT_RADAR_FORUM_NAME: 'radar',
      THE_ASSISTANT_RADAR_FORUM_ID: radarForumId,
      THE_ASSISTANT_RADAR_SANDBOX_ENABLED: 'true',
      THE_ASSISTANT_RADAR_SANDBOX_ROOT: sandboxRoot,
    }),
    radarSandboxRunner: sandboxRunner,
    contextOptions: { autoLearning: { enabled: false, skillForumName: 'skill' } },
    adapterOverrides: { agy: fakeWorker, 'claude-cli': fakeClaudeWorker },
    webSocketFactory: () => new MockWebSocket(),
    fetchImpl: mockFetch,
    onLogLine: () => {},
  });

  try {
    runtime.taskQueue.start();

    const myProject = runtime.store.upsertProject({
      name: 'my-core',
      workdir: projectRepoDir,
      discordChannelId: '900000000000000099',
      defaultMode: 'turbo',
      busyInputMode: 'queue',
      isolationMode: 'none',
    });

    // Footers on all 4 Radar cards mention direct thread chat + /new reset.
    const footerCards = [
      buildHotRepoProposalCardPayload({ proposalId: 'p1', ...makeSampleRadarItem(), safetyPassed: true }),
      buildHotRepoFollowupCardPayload({ proposalId: 'p1', repoFullName: 'acme/x', repoUrl: 'https://github.com/acme/x', taskId: 't1', sandboxUsed: true }),
      buildHotRepoPlanReadyCardPayload({ proposalId: 'p1', repoFullName: 'acme/x', repoUrl: 'https://github.com/acme/x', planTaskId: 't2', planKind: 'idea', targetProjectName: 'my-core' }),
      buildHotRepoWorktreeReviewCardPayload({ proposalId: 'p1', repoFullName: 'acme/x', repoUrl: 'https://github.com/acme/x', implTaskId: 't3', targetProjectName: 'my-core' }),
    ];
    for (const c of footerCards) {
      assert.match(c.embeds[0].footer?.text ?? '', /Chat trực tiếp trong thread \(\/new để reset\)/);
    }

    // 1) Pre-Stage-1 (pending) free-form chat + conversationId chaining.
    const prop = runtime.store.createProposal({
      kind: 'hot_repo',
      title: 'acme/chat-repo',
      payload: makeSampleRadarItem({ repoFullName: 'acme/chat-repo' }),
      source: 'hot-repo-radar',
      reason: 'test chat',
    });
    runtime.store.attachProposalDiscordMessage(prop.id, radarThreadId, 'msg_init');

    nextConvIds.push('conv_chat_1', 'conv_chat_1');
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm1',
      channelId: radarThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'Repo này giải quyết bài toán gì?',
    });
    await runtime.taskQueue.waitForIdle();

    assert.equal(observedTasks.length, 1);
    assert.equal(observedTasks[0].mode, 'plan');
    assert.equal(observedTasks[0].allowEdits, false);
    assert.equal(observedTasks[0].conversationId, undefined);
    assert.match(observedTasks[0].prompt, /<untrusted_radar_summary>/);
    assert.ok(channelMessages.some((m) => m.channelId === radarThreadId && String(m.body.content).includes('Trả lời chi tiết lượt 1')));
    assert.equal((runtime.store.getProposal(prop.id)?.payload as { conversationId?: string }).conversationId, 'conv_chat_1');

    // Second message picks up conv_chat_1 and uses short continuation prompt.
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm2',
      channelId: radarThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'Ưu nhược điểm so với cách hiện tại?',
    });
    await runtime.taskQueue.waitForIdle();

    assert.equal(observedTasks.length, 2);
    assert.equal(observedTasks[1].mode, 'plan');
    assert.equal(observedTasks[1].allowEdits, false);
    assert.equal(observedTasks[1].conversationId, 'conv_chat_1');
    assert.doesNotMatch(observedTasks[1].prompt, /<untrusted_radar_summary>/);

    // A session owned by another CLI, or saved before drivers were recorded, is never resumed.
    const staleSessions = [{ driver: 'claude-cli', cwd: projectRepoDir }, undefined];
    for (const [i, session] of staleSessions.entries()) {
      runtime.store.updateHotRepoConversationId(prop.id, 'conv_foreign', session);
      for (const [j, expected] of [undefined, `conv_fresh_${i}`].entries()) {
        nextConvIds.push(`conv_fresh_${i}`);
        await runtime.taskQueue.handleMessageCreate({
          messageId: `m_stale_${i}_${j}`,
          channelId: radarThreadId,
          guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
          authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
          content: 'triển khai lại',
        });
        await runtime.taskQueue.waitForIdle();
        const last = observedTasks[observedTasks.length - 1]!;
        assert.equal(last.conversationId, expected);
        assert.equal(/<untrusted_radar_summary>/.test(last.prompt), expected === undefined);
      }
    }
    observedTasks.length = 2;
    runtime.store.updateHotRepoConversationId(prop.id, 'conv_chat_1', { driver: 'agy' });

    // 2) /status & /new inside #radar thread.
    const statusRes = await runtime.taskQueue.handleSlashCommand({
      commandName: 'status',
      options: {},
      channelId: radarThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_st',
      interactionToken: 'tok_st',
      applicationId: BASE_DISCORD_ENV.DISCORD_APPLICATION_ID,
    });
    assert.match(statusRes.content, new RegExp(prop.id));
    assert.match(statusRes.content, /conv_chat_1/);

    const newRes = await runtime.taskQueue.handleSlashCommand({
      commandName: 'new',
      options: {},
      channelId: radarThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_new',
      interactionToken: 'tok_new',
      applicationId: BASE_DISCORD_ENV.DISCORD_APPLICATION_ID,
    });
    assert.match(newRes.content, /reset phiên hội thoại/i);
    assert.equal((runtime.store.getProposal(prop.id)?.payload as { conversationId?: string }).conversationId, undefined);

    nextConvIds.push('conv_after_reset');
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm3',
      channelId: radarThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'Hỏi lại từ đầu nhé',
    });
    await runtime.taskQueue.waitForIdle();
    assert.equal(observedTasks[2].conversationId, undefined);
    assert.match(observedTasks[2].prompt, /<untrusted_radar_summary>/);

    // 3) Stage 1A (Sandbox 1) -> Stage 1B (local compare) -> Chat in projectRepoDir -> Plan with recentChatNotes -> Stage 3 chat -> Stage 4 chat -> post-confirm fallback.
    nextConvIds.push('conv_stage1_sandbox', 'conv_stage1_compare');
    const s1 = await runtime.taskQueue.handleProposalDecision({
      proposalId: prop.id,
      action: 'task',
      channelId: radarThreadId,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_b2_s1',
      interactionToken: 'tok_b2_s1',
    });
    assert.equal(s1.accepted, true);
    await runtime.taskQueue.waitForIdle();
    assert.equal((runtime.store.getProposal(prop.id)?.payload as { conversationId?: string }).conversationId, 'conv_stage1_compare');

    // Verify task_queue.workdir for hot_repo_chat never stores untrusted sandboxPath.
    nextConvIds.push('conv_stage1_chat');
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm4',
      channelId: radarThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'Chỉ giữ phần parser SQLite FTS5 thôi',
    });
    await runtime.taskQueue.waitForIdle();
    const s1ChatIdx = observedTasks.length - 1;
    assert.equal(observedTasks[s1ChatIdx].mode, 'plan');
    assert.equal(observedTasks[s1ChatIdx].conversationId, 'conv_stage1_compare');
    assert.equal(observedTasks[s1ChatIdx].cwd, fs.realpathSync(projectRepoDir));
    const latestChatTask = runtime.store.listTasks(10).find((t) => t.source === 'hot_repo_chat');
    assert.ok(latestChatTask);
    assert.equal(latestChatTask!.workdir.startsWith(fs.realpathSync(sandboxRoot)), false);

    // Select project + click idea (Stage 2 Plan) -> injects recentChatNotes!
    await runtime.taskQueue.handleProposalDecision({
      proposalId: prop.id,
      action: 'select_project',
      values: [myProject.id],
      channelId: radarThreadId,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_b2_sel',
      interactionToken: 'tok_b2_sel',
    });
    nextConvIds.push('conv_stage2');
    await runtime.taskQueue.handleProposalDecision({
      proposalId: prop.id,
      action: 'idea',
      channelId: radarThreadId,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_b2_idea',
      interactionToken: 'tok_b2_idea',
    });
    await runtime.taskQueue.waitForIdle();
    const planIdx = observedTasks.length - 1;
    assert.match(observedTasks[planIdx].prompt, /Ghi chú thảo luận thêm/);
    assert.match(observedTasks[planIdx].prompt, /Chỉ giữ phần parser SQLite FTS5 thôi/);
    assert.equal((runtime.store.getProposal(prop.id)?.payload as { conversationId?: string }).conversationId, 'conv_stage2');

    // Stage 3 chat (plan_created:*) -> runs in projectRepoDir with conv_stage2.
    nextConvIds.push('conv_stage2_chat');
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm5',
      channelId: radarThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'File nào nên sửa trước?',
    });
    await runtime.taskQueue.waitForIdle();
    const s3ChatIdx = observedTasks.length - 1;
    assert.equal(observedTasks[s3ChatIdx].mode, 'plan');
    assert.equal(observedTasks[s3ChatIdx].cwd, fs.realpathSync(projectRepoDir));
    assert.equal(observedTasks[s3ChatIdx].conversationId, 'conv_stage2');

    // Stage 3 implement (worktree) -> returns conv_stage3.
    nextConvIds.push('conv_stage3');
    await runtime.taskQueue.handleProposalDecision({
      proposalId: prop.id,
      action: 'implement',
      channelId: radarThreadId,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_b2_impl',
      interactionToken: 'tok_b2_impl',
    });
    await runtime.taskQueue.waitForIdle();
    assert.equal((runtime.store.getProposal(prop.id)?.payload as { conversationId?: string }).conversationId, 'conv_stage3');

    // Stage 4 chat (worktree_created:*) -> runs inside worktreeRoot with conv_stage3 and mode=plan.
    nextConvIds.push('conv_stage3_chat');
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm6',
      channelId: radarThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'Diff trên worktree có an toàn không?',
    });
    await runtime.taskQueue.waitForIdle();
    const s4ChatIdx = observedTasks.length - 1;
    assert.equal(observedTasks[s4ChatIdx].mode, 'plan');
    assert.equal(observedTasks[s4ChatIdx].allowEdits, false);
    assert.ok(observedTasks[s4ChatIdx].cwd.startsWith(fs.realpathSync(worktreeRoot)));
    assert.equal(observedTasks[s4ChatIdx].conversationId, 'conv_stage3');

    // Confirm done (Sandbox 1 deleted) -> subsequent chat falls back safely to projectRepoDir.
    const savedSandboxPath = (runtime.store.getProposal(prop.id)?.payload as { sandboxPath?: string }).sandboxPath!;
    await runtime.taskQueue.handleProposalDecision({
      proposalId: prop.id,
      action: 'confirm_done',
      channelId: radarThreadId,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_b2_confirm',
      interactionToken: 'tok_b2_confirm',
    });
    assert.equal(fs.existsSync(savedSandboxPath), false);

    nextConvIds.push('conv_after_confirm');
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm7',
      channelId: radarThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'Cho mình lệnh merge thủ công nhé',
    });
    await runtime.taskQueue.waitForIdle();
    const afterConfirmIdx = observedTasks.length - 1;
    assert.equal(observedTasks[afterConfirmIdx].mode, 'plan');
    assert.equal(observedTasks[afterConfirmIdx].cwd, fs.realpathSync(projectRepoDir));
    assert.equal(observedTasks[afterConfirmIdx].conversationId, 'conv_stage3_chat');

    // Switching the project to Claude saves driver + cwd and resumes on the next Claude turn without reusing agy's session.
    runtime.store.updateProjectSettings(myProject.id, { defaultHarness: 'claude' });
    nextConvIds.push('conv_claude_1');
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm8',
      channelId: radarThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'Phân tích tiếp bằng Claude',
    });
    await runtime.taskQueue.waitForIdle();
    assert.equal(claudeTasks.length, 1);
    assert.equal(claudeTasks[0].conversationId, undefined);
    assert.equal(/<untrusted_radar_summary>/.test(claudeTasks[0].prompt), true);
    const savedPayload = runtime.store.getProposal(prop.id)?.payload as {
      conversationId?: string;
      conversationDriver?: string;
      conversationCwd?: string;
    };
    assert.equal(savedPayload.conversationId, 'conv_claude_1');
    assert.equal(savedPayload.conversationDriver, 'claude-cli');
    assert.equal(savedPayload.conversationCwd, fs.realpathSync(projectRepoDir));

    nextConvIds.push('conv_claude_1');
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm9',
      channelId: radarThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'Tiếp tục trên phiên Claude này',
    });
    await runtime.taskQueue.waitForIdle();
    assert.equal(claudeTasks.length, 2);
    assert.equal(claudeTasks[1].conversationId, 'conv_claude_1');
    assert.equal(/<untrusted_radar_summary>/.test(claudeTasks[1].prompt), false);
    runtime.store.updateProjectSettings(myProject.id, { defaultHarness: 'auto' });

    // 4) Fail-closed security checks:
    // (a) Regular text fallback channel (type: 0) is ignored.
    const fallbackProp = runtime.store.createProposal({
      kind: 'hot_repo',
      title: 'acme/fallback-repo',
      payload: makeSampleRadarItem({ repoFullName: 'acme/fallback-repo' }),
      source: 'hot-repo-radar',
      reason: 'fallback test',
    });
    runtime.store.attachProposalDiscordMessage(fallbackProp.id, fallbackChannelId, 'msg_fb');
    const taskCountBefore = observedTasks.length;
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm_fb',
      channelId: fallbackChannelId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'Không được trigger ở kênh text thường',
    });
    await runtime.taskQueue.waitForIdle();
    assert.equal(observedTasks.length, taskCountBefore);

    // (b) TaskExecutionEngine rejects hot_repo_chat in turbo/allowEdits=true mode targeting sandboxRoot.
    const escapeSandboxDir = path.join(sandboxRoot, 'escape-check');
    fs.mkdirSync(escapeSandboxDir, { recursive: true });
    await assert.rejects(
      () =>
        runtime.engine.executeTask({
          prompt: 'Should fail closed',
          workdir: escapeSandboxDir,
          mode: 'turbo',
          allowEdits: true,
          taskSource: 'hot_repo_chat',
        }),
      /outside|not allowed|contained|WORKDIR/i,
    );
  } finally {
    await runtime.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Radar v2 Phase 1B: multi-project sibling extraDirs without attachment bump, and graceful fallback when Phase 1B fails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-v2-p1b-'));
  const defaultRoot = path.join(tmpDir, 'default-root');
  const siblingA = path.join(tmpDir, 'proj-a');
  const siblingB = path.join(tmpDir, 'proj-b');
  const sandboxRoot = path.join(tmpDir, 'sandboxes');
  const logDir = path.join(tmpDir, 'logs');
  const dbPath = path.join(tmpDir, 'test.sqlite');
  fs.mkdirSync(defaultRoot, { recursive: true });
  fs.mkdirSync(siblingA, { recursive: true });
  fs.mkdirSync(siblingB, { recursive: true });
  fs.mkdirSync(sandboxRoot, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });

  const observedWorkerTasks: Array<{
    cwd: string;
    mode: string;
    prompt: string;
    extraDirs?: readonly string[];
    tier: string;
  }> = [];
  const postedMessages: Array<{ channelId: string; body: Record<string, unknown> }> = [];
  let failCompareOnce = false;
  let workerCall = 0;

  const mockRunner: CommandRunner = {
    async run(cmd, args) {
      if (cmd === 'git' && args.includes('clone')) {
        const targetDir = args[args.length - 1];
        fs.mkdirSync(targetDir, { recursive: true });
        fs.writeFileSync(path.join(targetDir, 'README.md'), '# external demo\n', 'utf8');
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };

  const fakeWorker: WorkerAdapter = {
    name: 'agy-cli',
    async execute(task) {
      workerCall += 1;
      observedWorkerTasks.push({
        cwd: task.cwd ?? '',
        mode: task.mode ?? '',
        prompt: task.prompt,
        extraDirs: task.extraDirs,
        tier: task.tier ?? '',
      });
      if (failCompareOnce && task.prompt.includes('<untrusted_external_repo_report>')) {
        failCompareOnce = false;
        throw new AdapterError('EXECUTION_FAILED', 'Simulated Phase 1B failure');
      }
      const text = workerCall === 1 ? 'Sandbox 1 external summary.' : 'Local compare gap report.';
      return {
        adapter: 'agy-cli',
        exitCode: 0,
        durationMs: 5,
        conversationId: `conv_p1b_${workerCall}`,
        handoff: {
          schemaVersion: 1,
          source: 'agy-cli',
          status: 'ok',
          summary: text,
          reply: text,
          touchedFiles: [],
          commands: [],
          actions: [{ kind: 'read', target: 'README.md' }],
          verifyStatus: 'PASS',
          done: true,
        },
      };
    },
  };

  const mockFetch: FetchLike = async (url, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (method === 'POST' && url.includes('/messages')) {
      const m = url.match(/\/channels\/(\d+)\/messages/);
      postedMessages.push({ channelId: m?.[1] ?? 'unknown', body });
      return {
        ok: true,
        status: 200,
        async json() { return { id: `p1b_msg_${postedMessages.length}`, channel_id: m?.[1] ?? 'unknown' }; },
        async text() { return ''; },
      };
    }
    return { ok: true, status: 200, async json() { return { id: 'ok' }; }, async text() { return ''; } };
  };

  const workdirPolicy = loadWorkdirPolicy({
    THE_ASSISTANT_WORKDIR: defaultRoot,
    THE_ASSISTANT_ALLOWED_WORKDIRS: [siblingA, siblingB].join(','),
  });

  const runtime = createDaemonRuntime({
    discordConfig: loadDiscordConfig(BASE_DISCORD_ENV),
    dbPath,
    logDir,
    maxConsecutiveErrors: 2,
    hitlSchedulerConfig: parseHitlSchedulerConfig({}),
    workdirPolicy,
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
    radarOptions: parseRadarSchedulerConfig({
      THE_ASSISTANT_RADAR_ENABLED: 'true',
      THE_ASSISTANT_RADAR_FORUM_NAME: 'radar',
      THE_ASSISTANT_RADAR_SANDBOX_ENABLED: 'true',
      THE_ASSISTANT_RADAR_SANDBOX_ROOT: sandboxRoot,
    }),
    radarSandboxRunner: mockRunner,
    contextOptions: { autoLearning: { enabled: false, skillForumName: 'skill' } },
    adapterOverrides: { agy: fakeWorker },
    webSocketFactory: () => new MockWebSocket(),
    fetchImpl: mockFetch,
    onLogLine: () => {},
  });

  try {
    runtime.taskQueue.start();
    // Register two sibling projects outside defaultRoot so Phase 1B adds siblingB via extraDirs.
    runtime.store.upsertProject({ name: 'proj-a', discordChannelId: '800000000000000201', workdir: siblingA });
    runtime.store.upsertProject({ name: 'proj-b', discordChannelId: '800000000000000202', workdir: siblingB });

    // Case 1: Phase 1B receives siblingB in extraDirs and stays at requested tier without attachment bump.
    const prop1 = runtime.store.createProposal({
      kind: 'hot_repo',
      title: 'acme/multi-proj-repo',
      payload: makeSampleRadarItem({ repoFullName: 'acme/multi-proj-repo' }),
      source: 'hot-repo-radar',
      reason: 'test',
    });
    runtime.store.attachProposalDiscordMessage(prop1.id, '800000000000000210', 'msg_p1b_1');
    await runtime.taskQueue.handleProposalDecision({
      proposalId: prop1.id,
      action: 'task',
      channelId: '800000000000000210',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_p1b_1',
      interactionToken: 'tok_p1b_1',
    });
    await runtime.taskQueue.waitForIdle();

    assert.equal(observedWorkerTasks.length, 2);
    const compareTask = observedWorkerTasks[1];
    assert.equal(compareTask.mode, 'plan');
    const siblingAReal = fs.realpathSync(siblingA);
    const siblingBReal = fs.realpathSync(siblingB);
    assert.ok(compareTask.cwd === siblingAReal || compareTask.cwd === siblingBReal);
    const expectedExtra = compareTask.cwd === siblingAReal ? siblingBReal : siblingAReal;
    assert.deepEqual(compareTask.extraDirs, [expectedExtra]);
    assert.match(compareTask.prompt, /<untrusted_external_repo_report>/);
    assert.match(compareTask.prompt, /RÀNG BUỘC CÔNG CỤ/);
    assert.match(compareTask.prompt, /read_file/);
    assert.match(compareTask.prompt, /TUYỆT ĐỐI KHÔNG chạy `find`, `grep`, `rg`, `cat`/);

    // Direct engine check: extraDirs with hasAttachments=false must NOT bump fast -> low.
    const dryRes = await runtime.engine.executeTask({
      prompt: 'Quick dry check',
      workdir: siblingA,
      extraDirs: [siblingB],
      hasAttachments: false,
      mode: 'plan',
      tier: 'fast',
      dryRun: true,
    });
    assert.equal(dryRes.routeDecision.effectiveTier, 'fast');

    // Case 2: Graceful fallback when Phase 1B fails -> Bước 2/4 card still posts with Sandbox 1 summary.
    failCompareOnce = true;
    workerCall = 0;
    postedMessages.length = 0;
    const prop2 = runtime.store.createProposal({
      kind: 'hot_repo',
      title: 'acme/compare-fail-repo',
      payload: makeSampleRadarItem({ repoFullName: 'acme/compare-fail-repo' }),
      source: 'hot-repo-radar',
      reason: 'test fallback',
    });
    runtime.store.attachProposalDiscordMessage(prop2.id, '800000000000000211', 'msg_p1b_2');
    await runtime.taskQueue.handleProposalDecision({
      proposalId: prop2.id,
      action: 'task',
      channelId: '800000000000000211',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'int_p1b_2',
      interactionToken: 'tok_p1b_2',
    });
    await runtime.taskQueue.waitForIdle();

    const p2Payload = runtime.store.getProposal(prop2.id)?.payload as {
      comparedLocal?: boolean;
      sandboxSummary?: string;
      researchSummary?: string;
      compareError?: string;
    };
    assert.equal(p2Payload.comparedLocal, false);
    assert.ok(p2Payload.sandboxSummary?.includes('Sandbox 1 external summary.'));
    assert.ok(p2Payload.researchSummary?.includes('Sandbox 1 external summary.'));
    assert.ok(p2Payload.compareError?.includes('Simulated Phase 1B failure'));
    assert.ok(postedMessages.some((m) => {
      const embeds = m.body.embeds as Array<{ title?: string; description?: string }> | undefined;
      return Boolean(
        embeds?.[0]?.title?.includes('Bước 2/4: Chọn hướng')
        && embeds?.[0]?.description?.includes('Sandbox 1 chỉ-đọc')
        && !embeds?.[0]?.description?.includes('đối chiếu mã nguồn project nội bộ'),
      );
    }));
  } finally {
    await runtime.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Radar chat session: resumed only by the CLI that owns it; Claude Code also needs the same cwd', () => {
  const dir = os.tmpdir();
  const saved = { conversationId: 'c1', conversationDriver: 'claude-cli', conversationCwd: dir };
  assert.equal(pickRadarSession(saved, 'claude-cli', dir), 'c1');
  assert.equal(pickRadarSession(saved, 'claude-cli', path.join(dir, 'other')), null);
  assert.equal(pickRadarSession(saved, 'agy', dir), null);
  assert.equal(pickRadarSession({ conversationId: 'c1' }, 'agy', dir), null);
  assert.equal(pickRadarSession({ ...saved, conversationDriver: 'agy' }, 'agy', path.join(dir, 'other')), 'c1');
});
