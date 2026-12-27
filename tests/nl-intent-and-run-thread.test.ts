import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  SingleFlightTaskQueue,
  parseNaturalLanguageIntent,
  type ExecuteTaskInput,
  type ExecuteTaskResult,
  type TaskExecutionEngine,
} from '../src/orchestrator/index.ts';
import { loadWorkdirPolicy } from '../src/policy/workdir.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';
import { DiscordGatewayClient } from '../src/discord/gateway.ts';
import { buildTaskProgressFinishedPayload } from '../src/discord/cards.ts';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeEngine(captured: ExecuteTaskInput[], replyText = 'FULL_MARKDOWN_REPLY_BODY'): TaskExecutionEngine {
  return {
    listEnabledHarnesses: () => ['agy', 'claude'],
    inspectAvailableModels: async () => [],
    executeTask: async (input: ExecuteTaskInput): Promise<ExecuteTaskResult> => {
      captured.push(input);
      const runId = `run_nl_${captured.length}`;
      return {
        runId,
        workerName: input.harness === 'claude' ? 'claude-code-cli' : 'agy-cli',
        mode: input.mode ?? 'plan',
        effectiveCwd: input.workdir ?? process.cwd(),
        routeDecision: {
          source: 'core',
          driver: input.harness === 'claude' ? 'claude-cli' : 'agy',
          groupId: input.harness === 'claude' ? 'claude-sonnet' : 'orchestrator-neon',
          effectiveTier: input.tier === 'auto' ? 'medium' : (input.tier ?? 'medium'),
          loadLevel: 'VUA',
          modelId: input.model ?? (input.harness === 'claude' ? 'sonnet' : 'Orchestrator (Neon)'),
        },
        fallbackUsed: false,
        stepOutcome: {
          outcome: 'auto_approved',
          handoffId: `hof_${captured.length}`,
          runId,
          riskLevel: 'LOW',
          reasons: [],
          summary: 'Done summary.',
          reply: replyText,
          verifyStatus: 'SKIPPED',
          verifyFailed: false,
          conversationId: `conv_${captured.length}`,
        },
      };
    },
  } as unknown as TaskExecutionEngine;
}

test('NL parser: per-turn model, harness, tier, workflow, split, worktree overrides', () => {
  // Exact user examples (including typo "promt")
  const opus = parseNaturalLanguageIntent('xài opus cho promt này, hãy review 4 repo');
  assert.equal(opus.kind, 'task');
  assert.equal(opus.taskOverrides?.harness, 'claude');
  assert.equal(opus.taskOverrides?.preferredModel, 'opus');
  assert.equal(opus.taskOverrides?.requestedTier, 'high');
  assert.equal(opus.cleanedPrompt, 'hãy review 4 repo');

  const sonnet = parseNaturalLanguageIntent('dùng sonnet: giải thích module auth');
  assert.equal(sonnet.taskOverrides?.harness, 'claude');
  assert.equal(sonnet.taskOverrides?.preferredModel, 'sonnet');
  assert.equal(sonnet.taskOverrides?.requestedTier, 'medium');
  assert.equal(sonnet.cleanedPrompt, 'giải thích module auth');

  // Haiku protection: never direct, bumped to claude low with warning note
  const haiku = parseNaturalLanguageIntent('xài haiku, tóm tắt log');
  assert.equal(haiku.taskOverrides?.harness, 'claude');
  assert.equal(haiku.taskOverrides?.preferredModel, null);
  assert.equal(haiku.taskOverrides?.requestedTier, 'low');
  assert.equal(haiku.taskOverrides?.rejectedNotes.length, 1);
  assert.match(haiku.taskOverrides!.rejectedNotes[0]!, /Haiku/);
  assert.equal(haiku.cleanedPrompt, 'tóm tắt log');

  // Harness auto-tier
  const claude = parseNaturalLanguageIntent('xài claude để refactor middleware');
  assert.equal(claude.taskOverrides?.harness, 'claude');
  assert.equal(claude.taskOverrides?.preferredModel, null);
  assert.equal(claude.taskOverrides?.requestedTier, 'auto');
  assert.equal(claude.cleanedPrompt, 'refactor middleware');

  // Orchestrator Neon / Carbon
  const orchNeon = parseNaturalLanguageIntent('xài orchestrator neon cho prompt này: sửa lỗi UI');
  assert.equal(orchNeon.taskOverrides?.harness, 'agy');
  assert.equal(orchNeon.taskOverrides?.preferredModel, 'Orchestrator (Neon)');
  assert.equal(orchNeon.taskOverrides?.requestedTier, 'medium');
  assert.equal(orchNeon.taskOverrides?.splitStrategy, 'single');
  assert.equal(orchNeon.cleanedPrompt, 'sửa lỗi UI');

  const orchCarbon = parseNaturalLanguageIntent('dùng orch carbon, thiết kế kiến trúc multi-region');
  assert.equal(orchCarbon.taskOverrides?.harness, 'agy');
  assert.equal(orchCarbon.taskOverrides?.preferredModel, 'Orchestrator (Carbon)');
  assert.equal(orchCarbon.taskOverrides?.requestedTier, 'high');
  assert.equal(orchCarbon.taskOverrides?.splitStrategy, 'single');

  // Neon / Carbon / Helium variants & no-diacritics
  const neonHigh = parseNaturalLanguageIntent('xai neon high, toi uu query');
  assert.equal(neonHigh.taskOverrides?.preferredModel, 'gemini-4-neon-high');
  assert.equal(neonHigh.taskOverrides?.requestedTier, 'high');

  const carbon = parseNaturalLanguageIntent('chay carbon, audit bao mat');
  assert.equal(carbon.taskOverrides?.preferredModel, 'gemini-4-carbon-high');
  assert.equal(carbon.taskOverrides?.requestedTier, 'high');

  const heliumLow = parseNaturalLanguageIntent('use helium low: check status');
  assert.equal(heliumLow.taskOverrides?.preferredModel, 'gemini-helium-low');
  assert.equal(heliumLow.taskOverrides?.requestedTier, 'fast');

  // Agy / Codex
  const agy = parseNaturalLanguageIntent('xài agy, kiểm tra build');
  assert.equal(agy.taskOverrides?.harness, 'agy');
  assert.equal(agy.taskOverrides?.preferredModel, null);
  assert.equal(agy.taskOverrides?.requestedTier, 'auto');

  const codex = parseNaturalLanguageIntent('run with codex, add unit test');
  assert.equal(codex.taskOverrides?.harness, 'codex');
  assert.equal(codex.taskOverrides?.preferredModel, null);
  assert.equal(codex.taskOverrides?.requestedTier, 'auto');

  // Combined modifiers + explicit tier overriding model default tier
  const combined = parseNaturalLanguageIntent('xài opus + worktree + chỉ đọc + bậc medium, kiểm tra PR #12');
  assert.equal(combined.taskOverrides?.harness, 'claude');
  assert.equal(combined.taskOverrides?.preferredModel, 'opus');
  assert.equal(combined.taskOverrides?.requestedTier, 'medium');
  assert.equal(combined.taskOverrides?.isolationMode, 'worktree');
  assert.equal(combined.taskOverrides?.mode, 'plan');
  assert.equal(combined.taskOverrides?.workflow, 'plan');
  assert.equal(combined.cleanedPrompt, 'kiểm tra PR #12');

  // Grill / Goal / Split
  const grill = parseNaturalLanguageIntent('dùng claude + grill, lên spec tính năng login');
  assert.equal(grill.taskOverrides?.harness, 'claude');
  assert.equal(grill.taskOverrides?.mode, 'plan');
  assert.equal(grill.taskOverrides?.workflow, 'grill');

  const phasedGoal = parseNaturalLanguageIntent('chạy goal + chia 2 pha, làm trang dashboard');
  assert.equal(phasedGoal.taskOverrides?.workflow, 'goal');
  assert.equal(phasedGoal.taskOverrides?.splitStrategy, 'phased');

  // Trailing directives (comma and parentheses)
  const trailing = parseNaturalLanguageIntent('review 4 repo này, xài opus cho prompt này');
  assert.equal(trailing.taskOverrides?.harness, 'claude');
  assert.equal(trailing.taskOverrides?.preferredModel, 'opus');
  assert.equal(trailing.cleanedPrompt, 'review 4 repo này');

  const paren = parseNaturalLanguageIntent('sửa bug parser (dùng orchestrator neon)');
  assert.equal(paren.taskOverrides?.preferredModel, 'Orchestrator (Neon)');
  assert.equal(paren.cleanedPrompt, 'sửa bug parser');

  // Whitespace-separated leading directives (no comma/colon needed)
  const wsClaude = parseNaturalLanguageIntent('xài claude review code này');
  assert.equal(wsClaude.taskOverrides?.harness, 'claude');
  assert.equal(wsClaude.taskOverrides?.requestedTier, 'auto');
  assert.equal(wsClaude.cleanedPrompt, 'review code này');

  const wsOrchNeon = parseNaturalLanguageIntent('xài orchestrator neon sửa lỗi auth');
  assert.equal(wsOrchNeon.taskOverrides?.harness, 'agy');
  assert.equal(wsOrchNeon.taskOverrides?.preferredModel, 'Orchestrator (Neon)');
  assert.equal(wsOrchNeon.taskOverrides?.requestedTier, 'medium');
  assert.equal(wsOrchNeon.cleanedPrompt, 'sửa lỗi auth');

  const wsOpus = parseNaturalLanguageIntent('xài opus đọc 4 repo');
  assert.equal(wsOpus.taskOverrides?.harness, 'claude');
  assert.equal(wsOpus.taskOverrides?.preferredModel, 'opus');
  assert.equal(wsOpus.cleanedPrompt, 'đọc 4 repo');

  // Regression: "với" appearing as the 6th word inside the task body must NOT abort Candidate 5
  const realOpus = parseNaturalLanguageIntent(
    'Xài opus kiểm tra thử core với assistant còn cần ưu hoá gì không, nhất là readme',
  );
  assert.equal(realOpus.taskOverrides?.harness, 'claude');
  assert.equal(realOpus.taskOverrides?.preferredModel, 'opus');
  assert.equal(realOpus.taskOverrides?.requestedTier, 'high');
  assert.equal(
    realOpus.cleanedPrompt,
    'kiểm tra thử core với assistant còn cần ưu hoá gì không, nhất là readme',
  );

  const realClaude = parseNaturalLanguageIntent(
    'Xài claude kiểm tra thử core với assistant còn cần ưu hoá gì không, và kiểm tra thử tại sao đoạn văn trước không được giao cho opus chạy',
  );
  assert.equal(realClaude.taskOverrides?.harness, 'claude');
  assert.equal(realClaude.taskOverrides?.requestedTier, 'auto');
  assert.equal(realClaude.taskOverrides?.preferredModel, null);
  assert.equal(
    realClaude.cleanedPrompt,
    'kiểm tra thử core với assistant còn cần ưu hoá gì không, và kiểm tra thử tại sao đoạn văn trước không được giao cho opus chạy',
  );
});

test('NL parser: false-positive guards, bare directive hint, slash commands, persistent settings', () => {
  // False-positive guards for questions about models
  const q1 = parseNaturalLanguageIntent('tại sao opus tốn nhiều tiền vậy?');
  assert.equal(q1.kind, 'task');
  assert.equal(q1.taskOverrides, undefined);
  assert.equal(q1.cleanedPrompt, 'tại sao opus tốn nhiều tiền vậy?');

  const q2 = parseNaturalLanguageIntent('so sánh claude với gemini neon đi');
  assert.equal(q2.kind, 'task');
  assert.equal(q2.taskOverrides, undefined);

  const q3 = parseNaturalLanguageIntent('Check tại sao chỉ hiện card không hiện thread');
  assert.equal(q3.kind, 'task');
  assert.equal(q3.taskOverrides, undefined);

  // Whitespace-prefix question/comparison guards
  const qCost = parseNaturalLanguageIntent('xài opus có tốn tiền không?');
  assert.equal(qCost.kind, 'task');
  assert.equal(qCost.taskOverrides, undefined);

  const qCompare = parseNaturalLanguageIntent('xài claude hay neon tốt hơn?');
  assert.equal(qCompare.kind, 'task');
  assert.equal(qCompare.taskOverrides, undefined);

  const qComparePair = parseNaturalLanguageIntent('Xài claude với neon cái nào tốt hơn?');
  assert.equal(qComparePair.kind, 'task');
  assert.equal(qComparePair.taskOverrides, undefined);

  // Scoped directive STILL triggers even when starting with a question lead
  const q4 = parseNaturalLanguageIntent('tại sao test fail, xài opus cho prompt này');
  assert.equal(q4.taskOverrides?.preferredModel, 'opus');
  assert.equal(q4.cleanedPrompt, 'tại sao test fail');

  // Bare directive returns helpful hint
  const bare = parseNaturalLanguageIntent('xài opus');
  assert.equal(bare.kind, 'task');
  assert.ok(bare.emptyPromptHint?.includes('ghim opus'));

  // Standalone slash commands
  assert.deepEqual(parseNaturalLanguageIntent('nén thread')?.slashCommand, {
    commandName: 'compact',
    options: {},
  });
  assert.deepEqual(parseNaturalLanguageIntent('nén ngữ cảnh tập trung vào auth')?.slashCommand, {
    commandName: 'compact',
    options: { focus: 'auth' },
  });
  assert.equal(parseNaturalLanguageIntent('lưu bài học giúp mình')?.slashCommand?.commandName, 'learn');
  assert.equal(parseNaturalLanguageIntent('phiên mới đi')?.slashCommand?.commandName, 'new');
  assert.equal(parseNaturalLanguageIntent('dừng lại')?.slashCommand?.commandName, 'stop');
  assert.equal(parseNaturalLanguageIntent('xem trạng thái')?.slashCommand?.commandName, 'status');
  assert.equal(parseNaturalLanguageIntent('xem quota nhé')?.slashCommand?.commandName, 'usage');
  assert.equal(parseNaturalLanguageIntent('mở bảng model')?.slashCommand?.commandName, 'model');
  assert.equal(parseNaturalLanguageIntent('hướng dẫn')?.slashCommand?.commandName, 'help');

  // Attachments disable standalone slash & setting interception
  assert.equal(parseNaturalLanguageIntent('xem trạng thái', { hasAttachments: true }).kind, 'task');
  assert.equal(parseNaturalLanguageIntent('đổi mặc định sang claude', { hasAttachments: true }).kind, 'task');

  // Persistent setting updates
  const setClaude = parseNaturalLanguageIntent('đổi mặc định sang claude');
  assert.equal(setClaude.kind, 'setting');
  assert.equal(setClaude.settingUpdate?.defaultHarness, 'claude');
  assert.equal(setClaude.settingUpdate?.preferredModel, null);

  const pinOpus = parseNaturalLanguageIntent('ghim opus');
  assert.equal(pinOpus.kind, 'setting');
  assert.equal(pinOpus.settingUpdate?.defaultHarness, 'claude');
  assert.equal(pinOpus.settingUpdate?.preferredModel, 'opus');

  const pinHaiku = parseNaturalLanguageIntent('ghim haiku');
  assert.equal(pinHaiku.kind, 'setting');
  assert.ok(pinHaiku.settingUpdate?.rejectedReason?.includes('Haiku'));

  const clearPin = parseNaturalLanguageIntent('gỡ ghim');
  assert.equal(clearPin.kind, 'setting');
  assert.equal(clearPin.settingUpdate?.preferredModel, null);

  const resetAuto = parseNaturalLanguageIntent('quay về auto');
  assert.equal(resetAuto.kind, 'setting');
  assert.equal(resetAuto.settingUpdate?.resetAuto, true);

  const setTier = parseNaturalLanguageIntent('đổi bậc mặc định sang cao');
  assert.equal(setTier.kind, 'setting');
  assert.equal(setTier.settingUpdate?.defaultTier, 'high');

  const setSplit = parseNaturalLanguageIntent('đổi chia pha sang 2 pha');
  assert.equal(setSplit.kind, 'setting');
  assert.equal(setSplit.settingUpdate?.splitStrategy, 'phased');

  // Per-turn scope phrase prevents persistent setting classification
  const scoped = parseNaturalLanguageIntent('đổi sang opus cho prompt này, review code');
  assert.equal(scoped.kind, 'task');
  assert.equal(scoped.taskOverrides?.preferredModel, 'opus');
});

test('TaskQueue integration: NL overrides do not leak pinned model, persistent settings, slash dispatch, and /run auto-creates thread + full reply + no Stop button', async () => {
  const dir = createTempDir('ca-nl-run-');
  try {
    const store = new AssistantStore({ dbPath: ':memory:' });
    const proj = store.upsertProject({
      name: 'DemoProj',
      discordChannelId: 'ch-proj',
      workdir: dir,
      defaultMode: 'turbo',
      defaultHarness: 'agy',
      defaultTier: 'medium',
      preferredModel: 'Orchestrator (Neon)',
    });
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: dir }, { requireDefaultWorkdir: true });
    const capturedInputs: ExecuteTaskInput[] = [];
    const sentMessages: Array<{ channelId: string; payload: unknown }> = [];
    const editedMessages: Array<{ channelId: string; messageId: string; payload: unknown }> = [];
    const createdThreads: Array<{ channelId: string; name: string; threadId: string }> = [];
    let threadSeq = 0;

    const queue = new SingleFlightTaskQueue({
      store,
      engine: makeFakeEngine(capturedInputs, 'FULL_REPORT_7700_CHARS'),
      workdirPolicy,
      notifier: {
        async sendHandoffCard() {
          return { channelId: 'ch-proj', messageId: 'hof_1' };
        },
        async sendMessageToChannel(channelId, payload) {
          sentMessages.push({ channelId, payload });
          return { channelId, messageId: `msg_${sentMessages.length}` };
        },
        async editChannelMessage(channelId, messageId, payload) {
          editedMessages.push({ channelId, messageId, payload });
          return true;
        },
        async createThreadFromMessage(channelId, _messageId, name) {
          threadSeq += 1;
          const threadId = `thr_msg_${threadSeq}`;
          createdThreads.push({ channelId, name, threadId });
          return { threadId, parentId: channelId, name };
        },
        async createThreadInChannel(channelId, name) {
          threadSeq += 1;
          const threadId = `thr_run_${threadSeq}`;
          createdThreads.push({ channelId, name, threadId });
          return { threadId, parentId: channelId, name };
        },
        async getChannelInfo(channelId) {
          return { id: channelId, type: 0, parentId: null };
        },
      },
      onLog() {},
    });
    queue.start();

    // 1. NL "xài claude ..." in bound channel must NOT inherit project's pinned Orchestrator (Neon)
    await queue.handleMessageCreate({
      messageId: 'm1',
      channelId: 'ch-proj',
      authorId: 'u1',
      content: 'xài claude cho prompt này, kiểm tra bảo mật',
    });
    await queue.waitForIdle();
    assert.equal(capturedInputs.length, 1);
    assert.equal(capturedInputs[0]!.harness, 'claude');
    assert.equal(capturedInputs[0]!.model, undefined);
    assert.equal(capturedInputs[0]!.tier, 'auto');
    assert.equal(capturedInputs[0]!.prompt, 'kiểm tra bảo mật');

    // 2. NL "xài haiku ..." posts warning note and runs Claude low without Haiku
    await queue.handleMessageCreate({
      messageId: 'm2',
      channelId: 'ch-proj',
      authorId: 'u1',
      content: 'xài haiku, tóm tắt thay đổi',
    });
    await queue.waitForIdle();
    assert.equal(capturedInputs.length, 2);
    assert.equal(capturedInputs[1]!.harness, 'claude');
    assert.equal(capturedInputs[1]!.tier, 'low');
    assert.equal(capturedInputs[1]!.model, undefined);
    assert.ok(
      sentMessages.some((m) => m.channelId === 'thr_msg_2' && String(m.payload).includes('Haiku')),
    );

    // 3. NL persistent setting update & haiku rejection
    await queue.handleMessageCreate({
      messageId: 'm3',
      channelId: 'ch-proj',
      authorId: 'u1',
      content: 'ghim haiku',
    });
    assert.equal(store.getProject(proj.id)?.preferredModel, 'Orchestrator (Neon)');
    assert.ok(sentMessages.some((m) => m.channelId === 'ch-proj' && String(m.payload).includes('Haiku')));

    await queue.handleMessageCreate({
      messageId: 'm4',
      channelId: 'ch-proj',
      authorId: 'u1',
      content: 'đổi mặc định sang claude',
    });
    assert.equal(store.getProject(proj.id)?.defaultHarness, 'claude');
    assert.equal(store.getProject(proj.id)?.preferredModel, null);

    // 4. NL standalone slash command dispatch ("mở bảng model")
    const beforeModelMsg = sentMessages.length;
    await queue.handleMessageCreate({
      messageId: 'm5',
      channelId: 'ch-proj',
      authorId: 'u1',
      content: 'mở bảng model',
    });
    assert.ok(sentMessages.length > beforeModelMsg);
    const modelPanelPayload = sentMessages[sentMessages.length - 1]!.payload as {
      embeds?: unknown[];
      components?: unknown[];
    };
    assert.ok(Array.isArray(modelPanelPayload.embeds) && modelPanelPayload.embeds.length > 0);
    assert.ok(Array.isArray(modelPanelPayload.components) && modelPanelPayload.components.length > 0);

    // 5. /run in bound channel auto-creates thread, sends full reply to that thread, and clears Stop button
    const runResp = await queue.handleSlashCommand({
      commandName: 'run',
      options: { prompt: 'xét 4 repo core và assistant' },
      guildId: 'g1',
      channelId: 'ch-proj',
      userId: 'u1',
      interactionId: 'ir1',
      interactionToken: 'tr1',
      applicationId: 'a1',
    });
    assert.match(runResp.content, /<#thr_run_3>/);
    await queue.waitForIdle();
    assert.ok(createdThreads.some((t) => t.threadId === 'thr_run_3'));
    assert.ok(
      sentMessages.some((m) => m.channelId === 'thr_run_3' && m.payload === 'FULL_REPORT_7700_CHARS'),
    );
    const finishedEdit = editedMessages.find((e) => e.channelId === 'thr_run_3')!.payload as {
      embeds: Array<{ title: string }>;
      components: unknown[];
    };
    assert.match(finishedEdit.embeds[0]!.title, /COMPLETED/);
    assert.deepEqual(finishedEdit.components, []);

    // 6. /run inside existing thread reuses that thread (does not create a new one)
    const threadCountBefore = createdThreads.length;
    const runInThreadResp = await queue.handleSlashCommand({
      commandName: 'run',
      options: { prompt: 'hỏi tiếp trong thread' },
      guildId: 'g1',
      channelId: 'thr_run_3',
      userId: 'u1',
      interactionId: 'ir2',
      interactionToken: 'tr2',
      applicationId: 'a1',
    });
    assert.match(runInThreadResp.content, /<#thr_run_3>/);
    await queue.waitForIdle();
    assert.equal(createdThreads.length, threadCountBefore);

    // 7. buildTaskProgressFinishedPayload directly has empty components
    const finCard = buildTaskProgressFinishedPayload({
      taskId: 't_1',
      title: 'Done',
      status: 'completed',
      summary: 'ok',
    });
    assert.deepEqual(finCard.components, []);

    await queue.stop();
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DiscordGatewayClient.createThreadInChannel posts guild public thread and caches channel info', async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  const gateway = new DiscordGatewayClient({
    config: {
      botToken: 'test-token',
      applicationId: 'app-1',
      guildId: 'guild-1',
      channelId: 'ch-1',
      allowedUserIds: ['u-1'],
      apiBaseUrl: 'https://discord.example/api/v10',
      gatewayUrl: 'wss://gateway.example/?v=10&encoding=json',
      gatewayIntents: 33281,
      slashCommandsEnabled: false,
    },
    onHitlDecision: async () => ({ accepted: false }),
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), method: init?.method, body: String(init?.body ?? '') });
      return {
        ok: true,
        status: 201,
        json: async () => ({ id: 'thr_new_1', parent_id: 'ch-1', name: 'My Run Thread', type: 11 }),
        text: async () => '',
      };
    },
  });

  const created = await gateway.createThreadInChannel('ch-1', 'My Run Thread');
  assert.deepEqual(created, { threadId: 'thr_new_1', parentId: 'ch-1', name: 'My Run Thread' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://discord.example/api/v10/channels/ch-1/threads');
  assert.equal(calls[0]!.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0]!.body!), {
    name: 'My Run Thread',
    type: 11,
    auto_archive_duration: 1440,
  });
});

test('NL parser: trailing mentions and negations are not treated as directives', () => {
  for (const prompt of [
    'review repo, không dùng claude',
    'review repo, đừng dùng claude cho prompt này',
    "review repo, don't use codex",
    'app này đang dùng codex',
  ]) {
    const parsed = parseNaturalLanguageIntent(prompt);
    assert.equal(parsed.taskOverrides, undefined, prompt);
    assert.equal(parsed.cleanedPrompt, prompt);
  }

  const scoped = parseNaturalLanguageIntent('sửa lỗi auth dùng opus cho prompt này');
  assert.equal(scoped.taskOverrides?.preferredModel, 'opus');
  assert.equal(scoped.cleanedPrompt, 'sửa lỗi auth');
});
