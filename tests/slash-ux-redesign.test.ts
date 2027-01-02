import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import type { CoreCliAdapter, CoreLearningRecordInput } from '../src/adapters/core-cli-adapter.ts';
import type { WorkerAdapter, WorkerExecutionResult, WorkerTaskInput } from '../src/adapters/types.ts';
import {
  DiscordGatewayClient,
  SLASH_COMMAND_NAMES,
  buildModelSetupPanelPayload,
  loadDiscordConfig,
  parsePanelCustomId,
  type DiscordMessagePayload,
  type FetchLike,
  type PanelActionEvent,
  type SlashCommandEvent,
  type WebSocketLike,
} from '../src/discord/index.ts';
import { TheAssistantOrchestrator } from '../src/orchestrator/orchestrator.ts';
import { TaskExecutionEngine } from '../src/orchestrator/execution-engine.ts';
import { resolveProjectMemoryPath } from '../src/context/index.ts';
import { projectMemoryScope } from '../src/orchestrator/project-origin.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { buildThreadHistory } from '../src/orchestrator/thread-history.ts';
import { PolicyGate } from '../src/policy/policy-gate.ts';
import { loadWorkdirPolicy } from '../src/policy/workdir.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

class MockWebSocket implements WebSocketLike {
  readyState = 1;
  sent: string[] = [];
  private listeners = new Map<string, Array<(event: unknown) => void>>();
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    this.listeners.set(type, arr.filter((l) => l !== listener));
  }
  emit(type: string, event: unknown): void {
    for (const l of this.listeners.get(type) ?? []) l(event);
  }
}

const TEST_ENV = {
  DISCORD_BOT_TOKEN: 'test_token_value_for_unit_tests_only_1234567890',
  DISCORD_CHANNEL_ID: '100000000000000001',
  DISCORD_ALLOWED_USER_IDS: '200000000000000002',
  DISCORD_APPLICATION_ID: '300000000000000003',
  DISCORD_GUILD_ID: '400000000000000004',
  DISCORD_SLASH_COMMANDS_ENABLED: 'true',
};

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Gateway parses native Discord subcommands, sets ephemeral defer, sends components, and validates panel:* fail-closed', async () => {
  const ws = new MockWebSocket();
  const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const slashEvents: SlashCommandEvent[] = [];
  const panelEvents: PanelActionEvent[] = [];

  const fetchImpl: FetchLike = async (input, init) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    fetchCalls.push({ url: String(input), body });
    return {
      ok: true,
      status: 200,
      async json() { return { id: 'm1', channel_id: TEST_ENV.DISCORD_CHANNEL_ID }; },
      async text() { return ''; },
    };
  };

  const client = new DiscordGatewayClient({
    config: loadDiscordConfig(TEST_ENV),
    webSocketFactory: () => ws,
    fetchImpl,
    onHitlDecision: () => ({ accepted: true, decision: 'approved' }),
    onSlashCommand: async (event) => {
      slashEvents.push(event);
      return {
        content: 'ok',
        ephemeral: true,
        components: [{ type: 1, components: [{ type: 2, style: 2, label: 'Btn', custom_id: 'panel:status:toggle_pause' }] }],
      };
    },
    onPanelAction: async (event) => {
      panelEvents.push(event);
      return {
        accepted: true,
        updatedCard: { content: 'updated', components: [] },
      };
    },
  });

  client.connect();

  // Subcommand /project bind in an unbound channel is allowed.
  ws.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 1,
      t: 'INTERACTION_CREATE',
      d: {
        type: 2,
        id: 'i1',
        token: 't1',
        application_id: TEST_ENV.DISCORD_APPLICATION_ID,
        guild_id: TEST_ENV.DISCORD_GUILD_ID,
        channel_id: '999999999999999999',
        data: {
          name: 'project',
          options: [
            {
              type: 1,
              name: 'bind',
              options: [
                { type: 3, name: 'name', value: 'demo' },
                { type: 3, name: 'workdir', value: '/tmp/demo' },
              ],
            },
          ],
        },
        member: { user: { id: TEST_ENV.DISCORD_ALLOWED_USER_IDS, username: 'owner', bot: false } },
      },
    }),
  });
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(slashEvents.length, 1);
  assert.equal(slashEvents[0].commandName, 'project');
  assert.equal(slashEvents[0].subcommand, 'bind');
  assert.deepEqual(slashEvents[0].options, { name: 'demo', workdir: '/tmp/demo' });
  assert.equal(fetchCalls[0].body.type, 5);
  assert.ok(Array.isArray(fetchCalls[1].body.components));

  // /model defers ephemerally (flags: 64)
  ws.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 2,
      t: 'INTERACTION_CREATE',
      d: {
        type: 2,
        id: 'i2',
        token: 't2',
        application_id: TEST_ENV.DISCORD_APPLICATION_ID,
        guild_id: TEST_ENV.DISCORD_GUILD_ID,
        channel_id: TEST_ENV.DISCORD_CHANNEL_ID,
        data: { name: 'model' },
        member: { user: { id: TEST_ENV.DISCORD_ALLOWED_USER_IDS, username: 'owner', bot: false } },
      },
    }),
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(fetchCalls[2].body.type, 5);
  assert.equal((fetchCalls[2].body.data as { flags?: number }).flags, 64);

  // Unauthorized panel:* click fails closed.
  ws.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 3,
      t: 'INTERACTION_CREATE',
      d: {
        type: 3,
        id: 'i3',
        token: 't3',
        guild_id: TEST_ENV.DISCORD_GUILD_ID,
        channel_id: TEST_ENV.DISCORD_CHANNEL_ID,
        data: { custom_id: 'panel:model:pick_tier', values: ['high'] },
        member: { user: { id: '777777777777777777', username: 'intruder', bot: false } },
      },
    }),
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(panelEvents.length, 0);
  assert.equal(fetchCalls[4].body.type, 4);

  // Authorized panel:* select menu passes values and returns type 7 UPDATE_MESSAGE.
  ws.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 4,
      t: 'INTERACTION_CREATE',
      d: {
        type: 3,
        id: 'i4',
        token: 't4',
        guild_id: TEST_ENV.DISCORD_GUILD_ID,
        channel_id: TEST_ENV.DISCORD_CHANNEL_ID,
        data: { custom_id: 'panel:model:pick_tier', values: ['high'] },
        member: { user: { id: TEST_ENV.DISCORD_ALLOWED_USER_IDS, username: 'owner', bot: false } },
      },
    }),
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(panelEvents.length, 1);
  assert.equal(panelEvents[0].scope, 'model');
  assert.equal(panelEvents[0].action, 'pick_tier');
  assert.deepEqual(panelEvents[0].values, ['high']);
  assert.equal(fetchCalls[5].body.type, 7);

  // Authorized panel:worktree:pick select menu and panel:worktree:force:<id>@<hex> button flow through gateway.
  ws.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 5,
      t: 'INTERACTION_CREATE',
      d: {
        type: 3,
        id: 'i5',
        token: 't5',
        guild_id: TEST_ENV.DISCORD_GUILD_ID,
        channel_id: TEST_ENV.DISCORD_CHANNEL_ID,
        data: { custom_id: 'panel:worktree:pick', values: ['wt_abc123def456'] },
        member: { user: { id: TEST_ENV.DISCORD_ALLOWED_USER_IDS, username: 'owner', bot: false } },
      },
    }),
  });
  ws.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 6,
      t: 'INTERACTION_CREATE',
      d: {
        type: 3,
        id: 'i6',
        token: 't6',
        guild_id: TEST_ENV.DISCORD_GUILD_ID,
        channel_id: TEST_ENV.DISCORD_CHANNEL_ID,
        data: { custom_id: 'panel:worktree:force:wt_abc123def456@0123456789abcdef' },
        member: { user: { id: TEST_ENV.DISCORD_ALLOWED_USER_IDS, username: 'owner', bot: false } },
      },
    }),
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(panelEvents.length, 3);
  assert.equal(panelEvents[1].scope, 'worktree');
  assert.equal(panelEvents[1].action, 'pick');
  assert.deepEqual(panelEvents[1].values, ['wt_abc123def456']);
  assert.equal(panelEvents[2].scope, 'worktree');
  assert.equal(panelEvents[2].action, 'force');
  assert.equal(panelEvents[2].target, 'wt_abc123def456@0123456789abcdef');
  assert.equal(fetchCalls[6].body.type, 7);
  assert.equal(fetchCalls[7].body.type, 7);

  assert.equal(parsePanelCustomId('panel:learn:approve_all:learn_abc123')?.target, 'learn_abc123');
  assert.equal(parsePanelCustomId('panel:bad:action'), null);
  client.disconnect();
});

test('Model setup panel excludes Haiku, caps options <= 25, handles unbound state, and updates live settings', async () => {
  const dir = makeTmpDir('slash-model-panel-');
  try {
    const store = new AssistantStore({ dbPath: path.join(dir, 'db.sqlite') });
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: dir }, { requireDefaultWorkdir: true });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
      hitlNotifier: { async sendHandoffCard() { return { channelId: 'c1', messageId: 'm1' }; } },
    });
    const fakeAgy: WorkerAdapter = {
      name: 'agy',
      async execute(): Promise<WorkerExecutionResult> {
        throw new Error('not called');
      },
    };
    const fakeClaude: WorkerAdapter = {
      name: 'claude',
      async execute(): Promise<WorkerExecutionResult> {
        throw new Error('not called');
      },
    };
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: new AdapterRegistry({ adapters: { agy: fakeAgy, 'claude-cli': fakeClaude } }),
      workdirPolicy,
      skipBinaryExistsCheck: true,
    });
    engine.inspectAvailableModels = async () => [
      { slug: 'gemini-4-alpha-high', displayName: 'Gemini Alpha (High)' },
      { slug: 'orchestrator-alpha', displayName: 'Orchestrator (Alpha)' },
      { slug: 'gemini-4-beta-medium', displayName: 'Gemini Beta (Medium)' },
    ];
    engine.resolveChatRoute = async (tier) => ({
      source: 'core',
      driver: 'agy',
      groupId: `grp-${tier}`,
      modelId: 'gemini-4-alpha-high',
      effectiveTier: tier === 'auto' ? 'medium' : tier,
      loadLevel: tier === 'high' ? 'NANG' : tier === 'medium' ? 'VUA' : 'NHE',
    });

    const queue = new SingleFlightTaskQueue({ store, engine, workdirPolicy, onLog() {} });

    // 1. Direct card builder never includes Haiku and stays <= 25 options.
    const card = buildModelSetupPanelPayload({
      projectName: 'Demo',
      hasProject: true,
      defaultHarness: 'auto',
      defaultTier: 'auto',
      splitStrategy: 'auto',
      preferredModel: null,
      pinnedModelPolicy: 'flexible',
      capabilityMode: 'tier_first',
      enabledHarnesses: ['agy', 'claude'],
      availableModels: Array.from({ length: 30 }, (_, i) => ({ slug: `m-${i}`, displayName: `Model ${i}` })),
    });
    const modelSelect = card.components[0].components[0] as { type: number; options: Array<{ label: string; value: string }> };
    assert.equal(modelSelect.type, 3);
    assert.ok(modelSelect.options.length <= 25);
    assert.ok(!modelSelect.options.some((o) => /haiku/i.test(o.label) || /haiku/i.test(o.value)));

    // 2. Unbound channel /model disables project-scoped controls.
    const unbound = await queue.handleSlashCommand({
      commandName: 'model',
      options: {},
      guildId: 'g1',
      channelId: 'ch-unbound',
      userId: 'u1',
      interactionId: 'i0',
      interactionToken: 't0',
      applicationId: 'a1',
    });
    assert.equal(unbound.ephemeral, true);
    const unboundSelect = (unbound.components![0] as { components: Array<{ disabled?: boolean }> }).components[0];
    assert.equal(unboundSelect.disabled, true);

    // 3. Bind via /project bind, then interact with /model dropdowns & buttons.
    await queue.handleSlashCommand({
      commandName: 'project',
      subcommand: 'bind',
      options: { name: 'Demo', workdir: dir },
      guildId: 'g1',
      channelId: 'ch-1',
      userId: 'u1',
      interactionId: 'i1',
      interactionToken: 't1',
      applicationId: 'a1',
    });
    const pickClaude = await queue.handlePanelAction({
      scope: 'model',
      action: 'pick_model',
      values: ['claude:sonnet'],
      channelId: 'ch-1',
      userId: 'u1',
      interactionId: 'i2',
      interactionToken: 't2',
    });
    assert.equal(pickClaude.accepted, true);
    assert.equal(store.getProjectByChannelId('ch-1')?.preferredModel, 'sonnet');
    assert.equal(store.getProjectByChannelId('ch-1')?.defaultHarness, 'claude');

    // Haiku rejected fail-closed even if crafted directly.
    const pickHaiku = await queue.handlePanelAction({
      scope: 'model',
      action: 'pick_model',
      values: ['claude:haiku'],
      channelId: 'ch-1',
      userId: 'u1',
      interactionId: 'i3',
      interactionToken: 't3',
    });
    assert.equal(pickHaiku.accepted, false);

    // Toggle global policies & matrix button
    await queue.handlePanelAction({
      scope: 'model',
      action: 'toggle_pin_policy',
      channelId: 'ch-1',
      userId: 'u1',
      interactionId: 'i4',
      interactionToken: 't4',
    });
    assert.equal(store.getPinnedModelPolicyOverride(), 'strict');

    const matrixRes = await queue.handlePanelAction({
      scope: 'model',
      action: 'show_matrix',
      channelId: 'ch-1',
      userId: 'u1',
      interactionId: 'i5',
      interactionToken: 't5',
    });
    const matrixEmbed = (matrixRes.updatedCard as DiscordMessagePayload).embeds[0];
    assert.ok(matrixEmbed.fields.some((f) => /Ma trận Bậc tải/.test(f.name)));

    // Reset auto
    await queue.handlePanelAction({
      scope: 'model',
      action: 'reset_auto',
      channelId: 'ch-1',
      userId: 'u1',
      interactionId: 'i6',
      interactionToken: 't6',
    });
    const projAfterReset = store.getProjectByChannelId('ch-1')!;
    assert.equal(projAfterReset.preferredModel, null);
    assert.equal(projAfterReset.defaultHarness, 'auto');
    assert.equal(projAfterReset.defaultTier, 'auto');
    assert.equal(projAfterReset.splitStrategy, 'auto');

    // /status pause/resume toggle button
    const statusRes = await queue.handleSlashCommand({
      commandName: 'status',
      options: {},
      guildId: 'g1',
      channelId: 'ch-1',
      userId: 'u1',
      interactionId: 'i7',
      interactionToken: 't7',
      applicationId: 'a1',
    });
    assert.ok(statusRes.components && statusRes.components.length === 1);
    await queue.handlePanelAction({
      scope: 'status',
      action: 'toggle_pause',
      channelId: 'ch-1',
      userId: 'u1',
      interactionId: 'i8',
      interactionToken: 't8',
    });
    assert.equal(store.getDaemonPaused(), true);
    await queue.handlePanelAction({
      scope: 'status',
      action: 'toggle_pause',
      channelId: 'ch-1',
      userId: 'u1',
      interactionId: 'i9',
      interactionToken: 't9',
    });
    assert.equal(store.getDaemonPaused(), false);

    // /project config interactive toggle busy mode
    await queue.handlePanelAction({
      scope: 'project',
      action: 'toggle_busy',
      channelId: 'ch-1',
      userId: 'u1',
      interactionId: 'i10',
      interactionToken: 't10',
    });
    assert.equal(store.getProjectByChannelId('ch-1')?.busyInputMode, 'steer');

    // /model test:<prompt> runs 0-token dry-run
    const testRes = await queue.handleSlashCommand({
      commandName: 'model',
      options: { test: 'design database schema' },
      guildId: 'g1',
      channelId: 'ch-1',
      userId: 'u1',
      interactionId: 'i11',
      interactionToken: 't11',
      applicationId: 'a1',
    });
    assert.equal(testRes.ephemeral, true);
    assert.match(String(testRes.embeds?.[0]?.title ?? ''), /0 Token/);

    assert.equal(SLASH_COMMAND_NAMES.length, 16);
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('/compact saves checkpoint & resets session, buildThreadHistory injects checkpoint, and /new clears it', async () => {
  const dir = makeTmpDir('slash-compact-learn-');
  try {
    const store = new AssistantStore({ dbPath: path.join(dir, 'db.sqlite') });
    const memoryPath = path.join(dir, 'MEMORY.md');
    const userProfilePath = path.join(dir, 'USER.md');
    const recordedLessons: CoreLearningRecordInput[] = [];
    const sentMessages: Array<{ channelId: string; payload: unknown }> = [];

    const proj = store.upsertProject({
      name: 'Demo',
      discordChannelId: 'ch-proj',
      workdir: dir,
      defaultMode: 'turbo',
    });
    store.upsertThread({
      threadId: 'thr-1',
      projectId: proj.id,
      conversationId: 'old-conv-1',
      title: 'Feature work',
    });

    // Seed one earlier turn
    const oldTask = store.enqueueTask({
      prompt: 'Thiết kế API users',
      workdir: dir,
      mode: 'plan',
      source: 'discord:thread',
      requestedBy: 'u1',
      channelId: 'ch-proj',
      threadId: 'thr-1',
    });
    const oldRun = store.createRun({ taskTitle: 'old', workerName: 'agy' });
    store.attachTaskRun(oldTask.id, oldRun.id);
    store.recordHandoff({
      runId: oldRun.id,
      summary: 'Đã chốt REST /users',
      riskLevel: 'LOW',
      decision: 'auto_approve',
      reasons: [],
      payload: { reply: 'Đã chốt REST /users và schema SQLite.' },
    });
    store.updateTaskStatus(oldTask.id, 'completed', { resultSummary: 'done' });

    const seenPrompts: string[] = [];
    const worker: WorkerAdapter = {
      name: 'agy',
      async execute(task: WorkerTaskInput): Promise<WorkerExecutionResult> {
        seenPrompts.push(task.prompt);
        if (task.prompt.includes('nén toàn bộ ngữ cảnh')) {
          return {
            adapter: 'agy',
            exitCode: 0,
            durationMs: 5,
            handoff: {
              schemaVersion: 1,
              source: 'agy',
              status: 'ok',
              summary: 'Checkpoint ready',
              reply: '1. Mục tiêu: API users\n2. Đã chốt: REST /users',
              touchedFiles: [],
              commands: [],
              actions: [],
              verifyStatus: 'SKIPPED',
              done: true,
              conversationId: 'meta-conv-ignored',
            },
          };
        }
        return {
          adapter: 'agy',
          exitCode: 0,
          durationMs: 5,
          handoff: {
            schemaVersion: 1,
            source: 'agy',
            status: 'ok',
            summary: 'Extracted learnings',
            reply: 'Tìm thấy 2 mục.',
            touchedFiles: [],
            commands: [],
            actions: [],
            verifyStatus: 'SKIPPED',
            done: true,
            memoryProposals: ['Luôn dùng table tiếng Việt khi tóm tắt slash'],
            lessonProposals: [
              {
                title: 'Use native Discord subcommands',
                content: 'Group multi-action commands under type=1 subcommands to keep mobile slash menu short.',
                tags: ['discord', 'ux'],
                verified: true,
              },
              {
                title: 'zlib needs maxOutputLength of at least 1',
                content: 'inflateRawSync throws when maxOutputLength is 0, so keep the limit at 1 for empty zip entries.',
                tags: ['nodejs'],
                verified: true,
                scope: 'global',
              },
            ],
          },
        };
      },
    };

    const fakeCore = {
      async recordLearning(input: CoreLearningRecordInput) {
        recordedLessons.push(input);
        return { ok: true, id: `l_${recordedLessons.length}` };
      },
    } as unknown as CoreCliAdapter;

    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: dir }, { requireDefaultWorkdir: true });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
      coreAdapter: fakeCore,
      hitlNotifier: { async sendHandoffCard() { return { channelId: 'ch-proj', messageId: 'm1' }; } },
    });
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: new AdapterRegistry({ adapters: { agy: worker } }),
      workdirPolicy,
      agyCliBin: process.execPath,
      skipBinaryExistsCheck: true,
    });
    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      workdirPolicy,
      coreAdapter: fakeCore,
      contextOptions: { personalMemoryPath: memoryPath, userProfilePath },
      notifier: {
        async sendHandoffCard() { return { channelId: 'ch-proj', messageId: 'm1' }; },
        async sendMessageToChannel(channelId, payload) {
          sentMessages.push({ channelId, payload });
          return { channelId, messageId: `msg_${sentMessages.length}` };
        },
        async editMessage() { return true; },
      },
      onLog(level, eventType, message) {
        if (level === 'error' || level === 'warn') {
          console.error(`[compact-test] ${level} ${eventType}: ${message}`);
        }
      },
    });
    queue.start();

    // 1. Run /compact
    const compactAck = await queue.handleSlashCommand({
      commandName: 'compact',
      options: { focus: 'REST API' },
      guildId: 'g1',
      channelId: 'thr-1',
      userId: 'u1',
      interactionId: 'ic1',
      interactionToken: 'tc1',
      applicationId: 'a1',
    });
    assert.match(compactAck.content, /Đang nén ngữ cảnh/);
    await new Promise((r) => setTimeout(r, 120));

    const thrAfterCompact = store.getThread('thr-1')!;
    assert.equal(thrAfterCompact.conversationId, null);
    assert.match(thrAfterCompact.compactSummary ?? '', /REST \/users/);

    const historyAfterCompact = buildThreadHistory(store, 'thr-1', undefined, undefined);
    assert.ok(historyAfterCompact);
    assert.match(historyAfterCompact.content, /\[Compacted Context Checkpoint\]/);
    assert.doesNotMatch(historyAfterCompact.content, /User: Thiết kế API users/);

    // 2. Run /learn -> must NOT auto-save memory or lesson until button click!
    const learnAck = await queue.handleSlashCommand({
      commandName: 'learn',
      options: {},
      guildId: 'g1',
      channelId: 'thr-1',
      userId: 'u1',
      interactionId: 'il1',
      interactionToken: 'tl1',
      applicationId: 'a1',
    });
    assert.match(learnAck.content, /Đang rút trích/);
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(fs.existsSync(memoryPath), false);
    assert.equal(recordedLessons.length, 0);
    const learnCardMsg = sentMessages.find((m) =>
      JSON.stringify(m.payload).includes('panel:learn:approve_all:'),
    );
    assert.ok(learnCardMsg, 'Expected /learn review card to be posted');
    const learnCardText = JSON.stringify(learnCardMsg.payload);
    assert.match(learnCardText, /Bài học code \(2\)/);
    assert.match(learnCardText, /subcommands\*\* \(📁 chỉ Demo\)/);
    assert.match(learnCardText, /at least 1\*\* \(🌐 mọi project\)/);
    assert.doesNotMatch(learnCardText, /Bài học Core/);
    const learnTask = store.listTasks(10).find((t) => t.source === 'discord:learn')!;
    assert.match(learnTask.prompt, /"scope": "global"/);
    const approveBtn = (learnCardMsg.payload as DiscordMessagePayload).components[0].components[0] as { custom_id: string };
    const bundleId = parsePanelCustomId(approveBtn.custom_id)!.target!;

    // Click Approve All -> saves both MEMORY.md and Core lesson!
    const approveRes = await queue.handlePanelAction({
      scope: 'learn',
      action: 'approve_all',
      target: bundleId,
      channelId: 'thr-1',
      userId: 'u1',
      interactionId: 'il2',
      interactionToken: 'tl2',
    });
    assert.equal(approveRes.accepted, true);
    assert.ok(fs.readFileSync(resolveProjectMemoryPath(store.listProjects()[0]!.id, memoryPath), 'utf8').includes('table tiếng Việt'));
    assert.deepEqual(
      recordedLessons.map((l) => l.scope),
      [projectMemoryScope(store.listProjects()[0]!), 'global'],
    );
    assert.match(JSON.stringify(approveRes.updatedCard), /bài học code \(1 cho mọi project, 1 chỉ Demo\)/);

    // 3. /run workflow:grill stays plan mode, /run workflow:goal uses bound project mode
    await queue.handleSlashCommand({
      commandName: 'run',
      options: { prompt: 'làm auth', workflow: 'grill', workdir: dir },
      guildId: 'g1',
      channelId: 'thr-1',
      userId: 'u1',
      interactionId: 'ir1',
      interactionToken: 'tr1',
      applicationId: 'a1',
    });
    const tasks = store.listTasks(10);
    const grillTask = tasks.find((t) => t.prompt.includes('WORKFLOW: GRILL-ME'))!;
    assert.equal(grillTask.mode, 'plan');

    // 4. /new clears both conversationId and compactSummary
    await queue.handleSlashCommand({
      commandName: 'new',
      options: {},
      guildId: 'g1',
      channelId: 'thr-1',
      userId: 'u1',
      interactionId: 'in1',
      interactionToken: 'tn1',
      applicationId: 'a1',
    });
    assert.equal(store.getThread('thr-1')?.compactSummary, null);

    await queue.stop();
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
