import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AdapterRegistry,
  AgyCliAdapter,
  detectUnsupportedCliFlag,
  evaluateAgyUsageJson,
  normalizeAgyEffort,
  normalizeHandoffObject,
  parseAgyModelsOutput,
  resolveAgyModelSelection,
  truncateAtWordBoundary,
  type CoreCliAdapter,
} from '../src/adapters/index.ts';
import {
  SLASH_COMMAND_DEFINITIONS,
  SLASH_COMMAND_NAMES,
  buildTaskProgressCardPayload,
  buildTaskProgressFinishedPayload,
  sanitizeDiscordMarkdownLinks,
} from '../src/discord/index.ts';
import {
  TheAssistantOrchestrator,
  SingleFlightTaskQueue,
  TaskExecutionEngine,
} from '../src/orchestrator/index.ts';
import { PolicyGate, loadWorkdirPolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

function handoffJson(summary: string) {
  return {
    schemaVersion: 1,
    source: 'mock',
    status: 'ok' as const,
    summary,
    reply: summary,
    touchedFiles: [],
    commands: [],
    actions: [],
    verifyStatus: 'PASS' as const,
    done: true,
  };
}

test('All Discord slash commands satisfy API v10 length limits, VI localizations, and required-first ordering', () => {
  assert.ok(SLASH_COMMAND_NAMES.includes('help'));
  assert.ok(SLASH_COMMAND_NAMES.includes('setting'));
  assert.ok(SLASH_COMMAND_NAMES.includes('model'));
  assert.equal(SLASH_COMMAND_DEFINITIONS.length, SLASH_COMMAND_NAMES.length);

  for (const cmd of SLASH_COMMAND_DEFINITIONS) {
    assert.ok(
      cmd.description.length >= 1 && cmd.description.length <= 100,
      `/${cmd.name} description length ${cmd.description.length} > 100`,
    );
    assert.ok(cmd.description_localizations?.vi, `/${cmd.name} missing description_localizations.vi`);
    assert.ok(
      cmd.description_localizations!.vi.length >= 1 && cmd.description_localizations!.vi.length <= 100,
      `/${cmd.name} VI description length ${cmd.description_localizations!.vi.length} > 100`,
    );

    let seenOptional = false;
    for (const opt of cmd.options ?? []) {
      if (opt.required) {
        assert.equal(
          seenOptional,
          false,
          `/${cmd.name} option "${opt.name}" is required after an optional option`,
        );
      } else {
        seenOptional = true;
      }
      assert.ok(
        opt.description.length >= 1 && opt.description.length <= 100,
        `/${cmd.name} opt ${opt.name} description length ${opt.description.length} > 100`,
      );
      assert.ok(
        opt.description_localizations?.vi &&
          opt.description_localizations.vi.length >= 1 &&
          opt.description_localizations.vi.length <= 100,
        `/${cmd.name} opt ${opt.name} invalid VI description`,
      );
      for (const ch of opt.choices ?? []) {
        assert.ok(ch.name.length >= 1 && ch.name.length <= 100, `/${cmd.name} choice ${ch.value} name > 100`);
        if (ch.name_localizations?.vi) {
          assert.ok(
            ch.name_localizations.vi.length >= 1 && ch.name_localizations.vi.length <= 100,
            `/${cmd.name} choice ${ch.value} VI name > 100`,
          );
        }
      }
    }
  }
});

test('resolveAgyModelSelection matches canonical family+effort slugs via catalog_normalized without false-matching custom slugs', () => {
  const catalog = parseAgyModelsOutput(
    [
      'series-alpha-high\tSeries Alpha (High)',
      'series-beta-high\tSeries Beta (High)',
      'series-beta-medium\tSeries Beta (Medium)',
      'series-gamma-low\tSeries Gamma (Low)',
    ].join('\n'),
  );

  const normalized = resolveAgyModelSelection({
    requestedModel: 'series-4-beta-high',
    catalog,
  });
  assert.equal(normalized.source, 'catalog_normalized');
  assert.equal(normalized.resolvedModel, 'Series Beta (High)');

  const unknown = resolveAgyModelSelection({
    requestedModel: 'custom-direct-slug',
    catalog,
  });
  assert.equal(unknown.source, 'direct_explicit');
  assert.equal(unknown.resolvedModel, 'custom-direct-slug');
});

test('Phased load splitting (Architect high/plan -> Worker medium/turbo), Claude tier mapping, and /help /model /tier UX', async () => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ca-load-split-')));
  const store = new AssistantStore({ dbPath: ':memory:' });
  const workerCalls: Array<{ tier?: string; mode?: string; allowEdits?: boolean; model?: string; prompt: string }> = [];

  try {
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: tmpDir });
    const policyGate = new PolicyGate({ maxConsecutiveErrors: 2 });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate,
      hitlNotifier: { async sendHandoffCard() { return { messageId: 'm1', channelId: 'c1' }; } },
    });

    const mockCore = {
      async routeAuto(prompt: string) {
        return {
          ok: true,
          groupId: 'heavy-high',
          provider: 'agy-cli',
          modelId: 'series-4-beta-high',
          effectiveTier: 'high',
          fallbackCandidates: [
            { tier: 'high', groupId: 'heavy-high', provider: 'agy-cli', modelId: 'series-4-alpha-high' },
            { tier: 'medium', groupId: 'heavy-medium', provider: 'agy-cli', modelId: 'series-4-beta-medium' },
          ],
          classification: {
            recommendedTier: 'high',
            loadLevel: 'NANG',
            category: 'architecture_orchestration',
            taskKind: 'reasoning_arch',
            score: 0.74,
            confidence: 0.9,
            reason: `tier=high load=NANG len=${prompt.length}`,
            signals: ['floor:reasoning_markers'],
          },
          decomposition: {
            shouldDecompose: true,
            strategy: 'plan_then_implement',
            coordinatorTier: 'high',
            workerTier: 'medium',
            escalateToTier: 'high',
            quotaOptimizationNote: 'Architect plans on high, worker implements on medium.',
          },
        };
      },
      async route(tier: string) {
        return {
          ok: true,
          groupId: tier === 'high' ? 'heavy-high' : 'heavy-medium',
          provider: 'agy-cli',
          modelId: tier === 'high' ? 'series-4-beta-high' : 'series-4-beta-medium',
          effectiveTier: tier,
        };
      },
    } as unknown as CoreCliAdapter;

    const adapterRegistry = new AdapterRegistry({
      adapters: {
        agy: {
          name: 'agy-cli',
          async execute(task) {
            workerCalls.push({
              tier: task.tier,
              mode: task.mode,
              allowEdits: task.allowEdits,
              model: task.model,
              prompt: task.prompt,
            });
            return {
              adapter: 'agy-cli',
              exitCode: 0,
              durationMs: 5,
              resolvedModel: task.model === 'series-4-beta-high' ? 'Series Beta (High)' : 'Series Beta (Medium)',
              modelResolutionSource: 'catalog_normalized',
              handoff: handoffJson(
                task.mode === 'plan'
                  ? 'Blueprint: 1) Update src/router.ts 2) Run npm test'
                  : 'Implemented blueprint and passed npm test',
              ),
            };
          },
        },
        'claude-cli': {
          name: 'claude-code-cli',
          async execute(task) {
            workerCalls.push({
              tier: task.tier,
              mode: task.mode,
              allowEdits: task.allowEdits,
              model: task.model,
              prompt: task.prompt,
            });
            return {
              adapter: 'claude-code-cli',
              exitCode: 0,
              durationMs: 5,
              resolvedModel: task.model,
              handoff: handoffJson('claude done'),
            };
          },
        },
      },
    });

    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry,
      workdirPolicy,
      coreAdapter: mockCore,
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });

    // 1. Phased split runs Phase 1 (high/plan) -> Phase 2 (medium/turbo)
    const progressUpdates: string[] = [];
    const execRes = await engine.executeTask({
      prompt: 'Thiết kế lại kiến trúc router và triển khai chia bậc tải',
      workdir: tmpDir,
      mode: 'turbo',
      allowEdits: true,
      tier: 'auto',
      splitStrategy: 'auto',
      onProgress: (d) => progressUpdates.push(d),
    });

    assert.equal(workerCalls.length, 2);
    assert.equal(workerCalls[0]?.mode, 'plan');
    assert.equal(workerCalls[0]?.allowEdits, false);
    assert.equal(workerCalls[0]?.tier, 'high');
    assert.equal(workerCalls[1]?.mode, 'turbo');
    assert.equal(workerCalls[1]?.allowEdits, true);
    assert.equal(workerCalls[1]?.tier, 'medium');
    assert.match(workerCalls[1]!.prompt, /<architect_blueprint>/);
    assert.equal(execRes.routeDecision.phasedSplitUsed, true);
    assert.equal(execRes.routeDecision.phaseTrace?.length, 2);
    assert.ok(progressUpdates.some((p) => p.includes('Phase 1/2')));
    assert.ok(progressUpdates.some((p) => p.includes('Phase 2/2')));

    // 2. Explicit Claude harness still runs resolveRoute(auto) and maps tier -> claude model alias
    const claudeRes = await engine.executeTask({
      prompt: 'Thiết kế kiến trúc bảo mật',
      workdir: tmpDir,
      mode: 'plan',
      tier: 'auto',
      harness: 'claude',
      dryRun: true,
    });
    assert.equal(claudeRes.routeDecision.effectiveTier, 'high');
    assert.equal(claudeRes.routeDecision.modelId, 'claude-heavy-high');

    // 3. Slash commands /help, /model (status, test, set, clear), and /tier (view + split)
    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      workdirPolicy,
      coreAdapter: mockCore,
    });

    const baseEvent = {
      guildId: 'g1',
      channelId: 'ch1',
      userId: 'u1',
      interactionId: 'i1',
      interactionToken: 't1',
      applicationId: 'app1',
    };

    const helpRes = await queue.handleSlashCommand({
      ...baseEvent,
      commandName: 'help',
      options: { topic: 'routing' },
    });
    assert.equal(helpRes.ephemeral, true);
    assert.equal(helpRes.embeds?.length, 1);

    await queue.handleSlashCommand({
      ...baseEvent,
      commandName: 'bind',
      options: { name: 'CoreProj', workdir: tmpDir, tier: 'auto' },
    });
    const bound = store.getProjectByChannelId('ch1');
    assert.equal(bound?.defaultTier, 'auto');

    const modelTestRes = await queue.handleSlashCommand({
      ...baseEvent,
      commandName: 'model',
      options: { action: 'test', prompt: 'Tối ưu quy trình chia bậc tải' },
    });
    assert.equal(modelTestRes.ephemeral, true);
    assert.equal(modelTestRes.embeds?.length, 1);

    const modelSetRes = await queue.handleSlashCommand({
      ...baseEvent,
      commandName: 'model',
      options: { action: 'set', model: 'Series Beta (High)' },
    });
    assert.match(modelSetRes.content, /Series Beta \(High\)/);
    assert.equal(store.getProjectByChannelId('ch1')?.preferredModel, 'Series Beta (High)');

    const tierViewRes = await queue.handleSlashCommand({
      ...baseEvent,
      commandName: 'tier',
      options: {},
    });
    assert.equal(tierViewRes.ephemeral, true);
    assert.match(tierViewRes.content, /tier=`auto`/);

    const tierSplitRes = await queue.handleSlashCommand({
      ...baseEvent,
      commandName: 'tier',
      options: { split: 'phased' },
    });
    assert.match(tierSplitRes.content, /phased/);
    assert.equal(store.getProjectByChannelId('ch1')?.splitStrategy, 'phased');

    // 4. Progress & finished card embeds carry Load Tier, Model / CLI, Duration, and Phase Trace
    const progCard = buildTaskProgressCardPayload({
      taskId: 'task_1',
      title: 'Refactor router',
      status: 'running',
      elapsedSec: 75,
      tierLabel: 'AUTO → HIGH (NANG)',
      modelLabel: 'agy-cli • Series Beta (High)',
      modeLabel: 'turbo • worktree',
    });
    assert.ok(progCard.embeds[0]?.fields.some((f) => f.name === 'Elapsed' && f.value === '1m 15s'));
    assert.ok(progCard.embeds[0]?.fields.some((f) => f.name === 'Load Tier'));
    assert.ok(progCard.embeds[0]?.fields.some((f) => f.name === 'Model / CLI'));

    const finCard = buildTaskProgressFinishedPayload({
      taskId: 'task_1',
      title: 'Refactor router',
      status: 'completed',
      elapsedSec: 95,
      tierLabel: 'AUTO → MEDIUM (VUA)',
      modelLabel: 'agy-cli • Series Beta (Medium)',
      phaseTrace: ['architect:high(Series Beta (High))', 'implement:medium(Series Beta (Medium))'],
    });
    assert.ok(finCard.embeds[0]?.fields.some((f) => f.name === 'Load Split Phases'));
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Regression: pinned model policy (flexible vs strict), Phase 1 cooldown fallback, /bind preserve, /setting, dryRun, and /help top placement', async () => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ta-pin-reg-')));
  const store = new AssistantStore({ dbPath: ':memory:' });
  const workerCalls: Array<{ tier?: string; mode?: string; model?: string; groupId?: string }> = [];
  const routeCalls: Array<{ fn: string; tierOrPrompt: string; opts?: Record<string, unknown> }> = [];

  try {
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: tmpDir });
    const policyGate = new PolicyGate({ maxConsecutiveErrors: 2 });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate,
      hitlNotifier: { async sendHandoffCard() { return { messageId: 'm1', channelId: 'c1' }; } },
    });

    let failMode: 'none' | 'phase1_cooldown' | 'worker_cooldown' | 'worker_non_cooldown' = 'none';

    const mockCore = {
      async routeAuto(prompt: string, opts?: Record<string, unknown>) {
        routeCalls.push({ fn: 'routeAuto', tierOrPrompt: prompt, opts });
        return {
          ok: true,
          groupId: 'heavy-high',
          provider: 'agy-cli',
          modelId: 'model-high-a',
          effectiveTier: 'high',
          classification: {
            recommendedTier: 'high',
            loadLevel: 'NANG',
            category: 'architecture_orchestration',
            taskKind: 'reasoning_arch',
            score: 0.8,
            confidence: 0.9,
            reason: 'tier=high',
            signals: ['floor:reasoning_markers'],
          },
          decomposition: {
            shouldDecompose: true,
            strategy: 'plan_then_implement',
            coordinatorTier: 'high',
            workerTier: 'medium',
            escalateToTier: 'high',
          },
        };
      },
      async route(tier: string, opts?: Record<string, unknown>) {
        routeCalls.push({ fn: 'route', tierOrPrompt: tier, opts });
        const excludedModels = (opts?.excludeModels as string[] | undefined) ?? [];
        if (excludedModels.includes('model-high-a') || excludedModels.includes('pinned-model')) {
          return {
            ok: true,
            groupId: 'heavy-backup',
            provider: 'agy-cli',
            modelId: 'model-backup',
            effectiveTier: tier,
          };
        }
        return {
          ok: true,
          groupId: tier === 'high' ? 'heavy-high' : 'heavy-medium',
          provider: 'agy-cli',
          modelId: tier === 'high' ? 'model-high-a' : 'model-med-a',
          effectiveTier: tier,
        };
      },
    } as unknown as CoreCliAdapter;

    const adapterRegistry = new AdapterRegistry({
      adapters: {
        agy: {
          name: 'agy-cli',
          async execute(task) {
            workerCalls.push({ tier: task.tier, mode: task.mode, model: task.model, groupId: task.groupId });
            if (failMode === 'phase1_cooldown' && task.mode === 'plan' && task.groupId === 'heavy-high') {
              store.setCooldown({
                groupId: 'heavy-high',
                provider: 'agy-cli',
                reason: 'quota_exhausted',
                cooldownUntilMs: Date.now() + 60_000,
              });
              throw new Error('quota exhausted');
            }
            if (failMode === 'worker_cooldown' && task.model === 'pinned-model') {
              store.setCooldown({
                groupId: 'heavy-high',
                provider: 'agy-cli',
                reason: 'quota_exhausted',
                cooldownUntilMs: Date.now() + 60_000,
              });
              throw new Error('quota exhausted');
            }
            if (failMode === 'worker_non_cooldown' && task.tier === 'medium' && task.mode === 'turbo') {
              throw new Error('unit test failed');
            }
            return {
              adapter: 'agy-cli',
              exitCode: 0,
              durationMs: 5,
              resolvedModel: task.model,
              handoff: handoffJson(task.mode === 'plan' ? 'Blueprint ready' : 'Implemented ok'),
            };
          },
        },
      },
    });

    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry,
      workdirPolicy,
      coreAdapter: mockCore,
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });

    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      workdirPolicy,
      coreAdapter: mockCore,
    });

    const baseEvent = {
      guildId: 'g1',
      channelId: 'ch_reg',
      userId: 'u1',
      interactionId: 'i1',
      interactionToken: 't1',
      applicationId: 'app1',
    };

    // 1. /help overview puts /setting first at the top
    const helpOverview = await queue.handleSlashCommand({
      ...baseEvent,
      commandName: 'help',
      options: {},
    });
    const overviewFields = (helpOverview.embeds![0] as { fields: Array<{ name: string }> }).fields;
    assert.match(overviewFields[0]?.name ?? '', /\/setting/);

    // 2. /bind re-bind preserves preferredModel and splitStrategy
    await queue.handleSlashCommand({
      ...baseEvent,
      commandName: 'bind',
      options: { name: 'RegProj', workdir: tmpDir, tier: 'auto' },
    });
    await queue.handleSlashCommand({
      ...baseEvent,
      commandName: 'model',
      options: { action: 'set', model: 'pinned-model' },
    });
    await queue.handleSlashCommand({
      ...baseEvent,
      commandName: 'tier',
      options: { split: 'phased' },
    });
    await queue.handleSlashCommand({
      ...baseEvent,
      commandName: 'bind',
      options: { name: 'RegProjRenamed', workdir: tmpDir },
    });
    const rebound = store.getProjectByChannelId('ch_reg')!;
    assert.equal(rebound.name, 'RegProjRenamed');
    assert.equal(rebound.preferredModel, 'pinned-model');
    assert.equal(rebound.splitStrategy, 'phased');
    // Explicit null still clears preferredModel
    store.upsertProject({
      name: 'RegProjRenamed',
      discordChannelId: 'ch_reg',
      workdir: tmpDir,
      preferredModel: null,
    });
    assert.equal(store.getProjectByChannelId('ch_reg')?.preferredModel, null);

    // 3. /model status and test pass dryRun: true
    routeCalls.length = 0;
    await queue.handleSlashCommand({ ...baseEvent, commandName: 'model', options: { action: 'status' } });
    assert.ok(routeCalls.length === 4);
    assert.ok(routeCalls.every((c) => c.opts?.dryRun === true));

    routeCalls.length = 0;
    await queue.handleSlashCommand({ ...baseEvent, commandName: 'model', options: { action: 'test', prompt: 'design architecture' } });
    assert.equal(routeCalls[0]?.opts?.dryRun, true);

    // 4. Flexible pinned policy: phased-split Phase 2 worker uses routed model, NOT pinned model
    workerCalls.length = 0;
    failMode = 'none';
    const flexSplit = await engine.executeTask({
      prompt: 'Design router and implement tests',
      workdir: tmpDir,
      mode: 'turbo',
      allowEdits: true,
      tier: 'auto',
      model: 'pinned-model',
      splitStrategy: 'phased',
    });
    assert.equal(workerCalls.length, 2);
    assert.equal(workerCalls[0]?.model, 'pinned-model');
    assert.equal(workerCalls[1]?.model, 'model-med-a');
    assert.equal(flexSplit.routeDecision.phasedSplitUsed, true);

    // 5. Flexible pinned policy: failure escalation uses escalated tier model, NOT pinned model
    workerCalls.length = 0;
    failMode = 'worker_non_cooldown';
    const flexEsc = await engine.executeTask({
      prompt: 'Design router and implement tests',
      workdir: tmpDir,
      mode: 'turbo',
      allowEdits: true,
      tier: 'auto',
      model: 'pinned-model',
      splitStrategy: 'phased',
    });
    assert.equal(workerCalls.length, 3);
    assert.equal(workerCalls[1]?.model, 'model-med-a');
    assert.equal(workerCalls[2]?.model, 'model-high-a');
    assert.equal(flexEsc.fallbackUsed, true);

    // 6. Flexible pinned policy: cooldown failover retries on backup group/model, NOT pinned model
    workerCalls.length = 0;
    failMode = 'worker_cooldown';
    const flexCd = await engine.executeTask({
      prompt: 'Single pass pinned task',
      workdir: tmpDir,
      mode: 'turbo',
      allowEdits: true,
      tier: 'high',
      model: 'pinned-model',
      splitStrategy: 'single',
    });
    assert.equal(workerCalls.length, 2);
    assert.equal(workerCalls[0]?.model, 'pinned-model');
    assert.equal(workerCalls[1]?.model, 'model-backup');
    assert.equal(flexCd.fallbackUsed, true);
    store.clearCooldown('heavy-high');

    // 7. MED #4: Phase 1 quota/cooldown failure does NOT re-run cooled heavy-high
    workerCalls.length = 0;
    failMode = 'phase1_cooldown';
    const p1Cd = await engine.executeTask({
      prompt: 'Design router and implement tests',
      workdir: tmpDir,
      mode: 'turbo',
      allowEdits: true,
      tier: 'auto',
      splitStrategy: 'phased',
    });
    assert.equal(workerCalls.filter((c) => c.groupId === 'heavy-high').length, 1);
    assert.equal(workerCalls.length, 2);
    assert.equal(workerCalls[1]?.groupId, 'heavy-backup');
    assert.equal(p1Cd.fallbackUsed, true);
    store.clearCooldown('heavy-high');

    // 8. /setting command toggles strict + capability_first and persists + resets
    const setRes = await queue.handleSlashCommand({
      ...baseEvent,
      commandName: 'setting',
      options: { pinned_policy: 'strict', capability_mode: 'capability_first' },
    });
    assert.equal(setRes.embeds?.length, 1);
    assert.equal(store.getPinnedModelPolicyOverride(), 'strict');
    assert.equal(store.getRoutingCapabilityModeOverride(), 'capability_first');

    routeCalls.length = 0;
    workerCalls.length = 0;
    failMode = 'worker_cooldown';
    const strictRes = await engine.executeTask({
      prompt: 'Design router and implement tests',
      workdir: tmpDir,
      mode: 'turbo',
      allowEdits: true,
      tier: 'auto',
      model: 'pinned-model',
      splitStrategy: 'phased',
    });
    // Strict disables phased split and disables cooldown swap away from pinned model
    assert.equal(workerCalls.length, 1);
    assert.equal(workerCalls[0]?.model, 'pinned-model');
    assert.equal(strictRes.fallbackUsed, false);
    assert.equal(routeCalls[0]?.opts?.capabilityMode, 'capability_first');

    const resetRes = await queue.handleSlashCommand({
      ...baseEvent,
      commandName: 'setting',
      options: { reset: 'defaults' },
    });
    assert.equal(resetRes.embeds?.length, 1);
    assert.equal(store.getPinnedModelPolicyOverride(), null);
    assert.equal(store.getRoutingCapabilityModeOverride(), null);
    assert.equal(engine.getEffectiveRoutingSettings().pinnedModelPolicy, 'flexible');
    assert.equal(engine.getEffectiveRoutingSettings().capabilityMode, 'tier_first');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Pending proposals UX: mixed breakdown on /status, cross-command hints on /skills, and zero-friction defaults on /user, /memory, /radar', async () => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ta-ux-defaults-')));
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: tmpDir });
    const policyGate = new PolicyGate({ maxConsecutiveErrors: 2 });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate,
      hitlNotifier: { async sendHandoffCard() { return { messageId: 'm1', channelId: 'c1' }; } },
    });
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: new AdapterRegistry({ adapters: {} }),
      workdirPolicy,
      skipBinaryExistsCheck: true,
    });
    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      contextOptions: {
        userProfilePath: path.join(tmpDir, 'USER.md'),
        personalMemoryPath: path.join(tmpDir, 'MEMORY.md'),
      },
      onLog() {},
    });

    const baseEvent = {
      guildId: 'g1',
      channelId: 'ch1',
      userId: 'u1',
      interactionId: 'int1',
      interactionToken: 'tok1',
    };

    // 1. Mixed pending proposals show all 3 categories and their list commands in /status
    store.createProposal({
      kind: 'skill_candidate',
      title: 'skill-a',
      payload: { slug: 'skill-a', lessonCount: 2, checklist: { passed: true } },
      source: 'test',
    });
    store.createProposal({
      kind: 'user_habit',
      title: 'Prefer concise replies',
      payload: { note: 'Prefer concise replies' },
      source: 'test',
    });
    store.createProposal({
      kind: 'hot_repo',
      title: 'owner/cool-repo',
      payload: { stars: 123, matchedProfiles: ['ai'] },
      source: 'test',
    });

    const status = queue.formatStatusSummary();
    assert.match(status, /Pending proposals: 3 \(non-blocking\) — /);
    assert.match(status, /skill=1/);
    assert.match(status, /habit=1/);
    assert.match(status, /radar=1/);
    assert.match(status, /\/skills action:candidates/);
    assert.match(status, /\/user action:proposals/);
    assert.match(status, /\/radar action:list/);

    // 2. When no skill_candidate is pending, /skills action:candidates surfaces other pending kinds
    const skillProp = store.listProposals({ status: 'pending', kind: 'skill_candidate' })[0]!;
    store.resolveProposal(skillProp.id, 'rejected', 'test');
    const candEmpty = await queue.handleSlashCommand({
      ...baseEvent,
      commandName: 'skills',
      options: { action: 'candidates' },
    });
    assert.match(candEmpty.content, /không có đề xuất `skill_candidate`/i);
    assert.match(candEmpty.content, /habit=1/);
    assert.match(candEmpty.content, /radar=1/);
    assert.match(candEmpty.content, /\/skills action:propose/);

    // 3. Zero-friction defaults: empty options on /user, /memory, /radar succeed cleanly
    const userRes = await queue.handleSlashCommand({ ...baseEvent, commandName: 'user', options: {} });
    assert.match(userRes.content, /USER\.md is empty/);
    assert.match(userRes.content, /\/user action:proposals/);

    const memRes = await queue.handleSlashCommand({ ...baseEvent, commandName: 'memory', options: {} });
    assert.match(memRes.content, /MEMORY\.md is empty/);

    const radarRes = await queue.handleSlashCommand({ ...baseEvent, commandName: 'radar', options: {} });
    assert.match(radarRes.content, /Hot-Repo Radar/);
    assert.match(radarRes.content, /\/radar action:list/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Regression: word-boundary truncation, Discord file:/// sanitization, 2D role UI, phased preferredCapabilities, and Radar memory block', async () => {
  const longNote =
    'Personal note about local operations: always keep SQLite backups encrypted outside git workspaces, verify systemd hardening directives before restarting services, maintain separate staging and production environment files, and check disk health before large workspace syncs every week cleanly.';
  assert.ok(longNote.length > 240 && longNote.length <= 300, `len=${longNote.length}`);
  const normalized = normalizeHandoffObject(
    {
      summary: 'ok',
      status: 'ok',
      verifyStatus: 'PASS',
      touchedFiles: [],
      commands: [],
      actions: [],
      memoryProposals: [longNote, `${longNote} plus extra trailing words beyond three hundred characters to force word boundary truncation cleanly here.`],
    },
    'mock',
  );
  assert.equal(normalized.memoryProposals![0], longNote);
  assert.ok(normalized.memoryProposals![1]!.length <= 300);
  assert.ok(normalized.memoryProposals![1]!.endsWith('…'));
  assert.equal(truncateAtWordBoundary('alpha beta gamma delta', 15), 'alpha beta…');

  const mdInput = [
    'Xem [task-queue.ts](file:///mnt/data/workspaces/app/src/orchestrator/task-queue.ts#L1895) và [cards.ts](file:///mnt/data/workspaces/app/src/discord/cards.ts#L1612-L1688).',
    'Hoặc <file:///mnt/data/workspaces/app/src/adapters/types.ts#L524> và `[raw](file:///keep/in/inline)`.',
    'Web link [docs](https://example.com/docs).',
    '```md',
    '[keep](file:///inside/fence.ts#L1)',
    '```',
  ].join('\n');
  const mdOut = sanitizeDiscordMarkdownLinks(mdInput);
  assert.match(mdOut, /`task-queue\.ts#L1895`/);
  assert.match(mdOut, /`cards\.ts#L1612-L1688`/);
  assert.match(mdOut, /`adapters\/types\.ts#L524`/);
  assert.match(mdOut, /`\[raw\]\(file:\/\/\/keep\/in\/inline\)`/);
  assert.match(mdOut, /\[docs\]\(https:\/\/example\.com\/docs\)/);
  assert.match(mdOut, /\[keep\]\(file:\/\/\/inside\/fence\.ts#L1\)/);

  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ta-2d-reg-')));
  const memPath = path.join(tmpDir, 'MEMORY.md');
  const store = new AssistantStore({ dbPath: ':memory:' });
  const routeCalls: Array<{ tier: string; preferredCapabilities?: readonly string[] }> = [];

  try {
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: tmpDir });
    const policyGate = new PolicyGate({ maxConsecutiveErrors: 2 });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate,
      hitlNotifier: { async sendHandoffCard() { return { messageId: 'm1', channelId: 'c1' }; } },
    });
    const mockCore = {
      async routeAuto() {
        return {
          ok: true,
          groupId: 'agentic-coder',
          provider: 'agy-cli',
          modelId: 'agentic-coder-high',
          effectiveTier: 'high',
          classification: {
            recommendedTier: 'high',
            loadLevel: 'NANG',
            category: 'architecture_orchestration',
            workloadRole: 'agentic_coding',
            preferredCapabilities: ['agentic_coding', 'code'],
            taskKind: 'code_agent',
            score: 0.72,
            confidence: 0.9,
            reason: 'tier=high load=NANG role=agentic_coding category=quick_lookup',
            signals: [],
          },
          decomposition: {
            shouldDecompose: true,
            strategy: 'plan_then_implement',
            coordinatorTier: 'high',
            workerTier: 'medium',
            coordinatorCapabilities: ['architecture', 'agentic_coding', 'reasoning'],
            workerCapabilities: ['agentic_coding', 'code'],
            escalateToTier: 'high',
            quotaOptimizationNote: 'Single-pass note with `quick_lookup` safe backticks.',
          },
        };
      },
      async route(tier: string, opts?: { preferredCapabilities?: readonly string[] }) {
        routeCalls.push({ tier, preferredCapabilities: opts?.preferredCapabilities });
        const isArch = opts?.preferredCapabilities?.includes('architecture');
        return {
          ok: true,
          groupId: isArch ? 'system-architect' : 'agentic-coder',
          provider: 'agy-cli',
          modelId: isArch ? 'system-architect-high' : tier === 'medium' ? 'agentic-coder-medium' : 'agentic-coder-high',
          effectiveTier: tier,
        };
      },
    } as unknown as CoreCliAdapter;

    const adapterRegistry = new AdapterRegistry({
      adapters: {
        agy: {
          name: 'agy-cli',
          async execute(task) {
            return {
              adapter: 'agy-cli',
              exitCode: 0,
              durationMs: 5,
              resolvedModel: task.model,
              handoff: {
                ...handoffJson('done'),
                memoryProposals: ['Research insight from Radar repo should not enter personal MEMORY.md'],
              },
            };
          },
        },
      },
    });

    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry,
      workdirPolicy,
      coreAdapter: mockCore,
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });

    await engine.executeTask({
      prompt: 'Refactor multi-module router and verify tests',
      workdir: tmpDir,
      mode: 'turbo',
      allowEdits: true,
      tier: 'auto',
      splitStrategy: 'auto',
    });
    assert.ok(routeCalls.length >= 2);
    assert.equal(routeCalls[0]?.tier, 'high');
    assert.ok(routeCalls[0]?.preferredCapabilities?.includes('architecture'));
    assert.equal(routeCalls[1]?.tier, 'medium');
    assert.ok(routeCalls[1]?.preferredCapabilities?.includes('agentic_coding'));

    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      defaultWorkdir: tmpDir,
      hermesOptions: { personalMemoryPath: memPath },
    });

    const testResp = await queue.handleSlashCommand({
      guildId: 'g1',
      channelId: 'ch1',
      userId: 'u1',
      interactionId: 'int1',
      interactionToken: 'tok1',
      commandName: 'model',
      options: { action: 'test', prompt: 'check lại hệ thống' },
    });
    const embedJson = JSON.stringify(testResp.embeds);
    assert.equal(/orca|hermes/i.test(embedJson), false);
    assert.match(embedJson, /Vai trò: `agentic_coding`/);
    assert.equal(embedJson.includes('_Single-pass'), false);

    store.enqueueTask({
      prompt: 'Extract Radar repo patterns',
      workdir: tmpDir,
      mode: 'plan',
      source: 'hot-repo-radar',
      requestedBy: 'u1',
    });
    queue.kick();
    await queue.waitForIdle();
    assert.equal(fs.existsSync(memPath), false, 'Radar task must not write MEMORY.md');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Native Orchestrator: omits --effort, retries effort error, maps gemini quota bucket, skips double-split, and renders UI label', async () => {
  const neonOrch = normalizeAgyEffort('high', 'Orchestrator (Neon)');
  assert.equal(neonOrch.isOrchestratorModel, true);
  assert.equal(neonOrch.omittedDueToOrchestrator, true);
  assert.equal(neonOrch.omittedDueToModelSuffix, false);

  const proOrch = normalizeAgyEffort('medium', 'gemini-pro-orchestrator');
  assert.equal(proOrch.isOrchestratorModel, true);
  assert.equal(proOrch.omittedDueToOrchestrator, true);

  const emptyOrch = normalizeAgyEffort('', 'Orchestrator (Carbon)');
  assert.equal(emptyOrch.isOrchestratorModel, true);

  const capturedArgs: string[][] = [];
  const agyAdapter = new AgyCliAdapter({
    bin: 'agy',
    defaultEffort: 'high',
    runner: {
      async run(_bin, args) {
        capturedArgs.push([...args]);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            event: 'result',
            result: {
              status: 'SUCCESS',
              response: JSON.stringify(handoffJson('ok')),
            },
          }),
          stderr: '',
          durationMs: 5,
        };
      },
    },
  });
  await agyAdapter.execute({
    runId: 'run-orch-1',
    prompt: 'Implement feature',
    cwd: os.tmpdir(),
    tier: 'medium',
    mode: 'accept-edits',
    allowEdits: true,
    model: 'Orchestrator (Neon)',
  });
  const streamArgs = capturedArgs.find((a) => a.includes('--input-format'));
  assert.ok(streamArgs, 'Expected stream-json invocation');
  assert.ok(streamArgs.includes('--model'));
  assert.equal(streamArgs.includes('--effort'), false);

  assert.equal(
    detectUnsupportedCliFlag(
      "Effort isn't adjustable for Orchestrator (Neon).",
      '',
      ['--model', 'Orchestrator (Neon)', '--effort', 'high'],
    ),
    '--effort',
  );

  const usageJson = JSON.stringify({
    buckets: [
      { name: 'gemini-5h', remaining_percent: 80, used_percent: 20 },
      { name: 'gemini-weekly', remaining_percent: 70, used_percent: 30 },
      { name: '3p-5h', remaining_percent: 0, used_percent: 100 },
    ],
  });
  const evalNeonOrch = evaluateAgyUsageJson(usageJson, {
    groupId: 'orchestrator-neon',
    provider: 'agy-cli',
    modelId: 'Orchestrator (Neon)',
    minRemainingPercent: 5,
  });
  assert.equal(evalNeonOrch.ok, true);
  assert.deepEqual(evalNeonOrch.checkedBuckets, ['gemini-5h', 'gemini-weekly']);

  const evalGenericOrch = evaluateAgyUsageJson(usageJson, {
    groupId: 'orch',
    provider: 'agy-cli',
    modelId: 'orchestrator',
    minRemainingPercent: 5,
  });
  assert.equal(evalGenericOrch.ok, true);
  assert.deepEqual(evalGenericOrch.checkedBuckets, ['gemini-5h', 'gemini-weekly']);

  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ta-orch-split-')));
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: tmpDir });
    const policyGate = new PolicyGate({ maxConsecutiveErrors: 2 });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate,
      hitlNotifier: { async sendHandoffCard() { return { messageId: 'm1', channelId: 'c1' }; } },
    });

    let returnedModel = 'Orchestrator (Neon)';
    const mockCore = {
      async routeAuto() {
        return {
          ok: true,
          groupId: returnedModel.includes('Orchestrator') ? 'orchestrator-coder' : 'agentic-coder',
          provider: 'agy-cli',
          modelId: returnedModel,
          effectiveTier: 'high',
          classification: {
            recommendedTier: 'high',
            loadLevel: 'NANG',
            category: 'architecture_orchestration',
            workloadRole: 'system_architect',
            preferredCapabilities: ['orchestrator_system', 'system_architecture'],
            taskKind: 'code_agent',
            score: 0.81,
            confidence: 0.92,
            reason: 'tier=high load=NANG role=system_architect',
            signals: [],
          },
          decomposition: {
            shouldDecompose: true,
            strategy: 'plan_then_implement',
            coordinatorTier: 'high',
            workerTier: 'medium',
            coordinatorCapabilities: ['system_architecture', 'deep_reasoning'],
            workerCapabilities: ['agentic_coding', 'code'],
            escalateToTier: 'high',
            quotaOptimizationNote: 'Coordinator-worker split.',
          },
        };
      },
      async route(tier: string) {
        return {
          ok: true,
          groupId: tier === 'high' ? 'system-architect' : 'agentic-coder',
          provider: 'agy-cli',
          modelId: tier === 'high' ? 'system-architect-high' : 'agentic-coder-medium',
          effectiveTier: tier,
        };
      },
    } as unknown as CoreCliAdapter;

    let executeCalls = 0;
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: new AdapterRegistry({
        adapters: {
          agy: {
            name: 'agy-cli',
            async execute(task) {
              executeCalls++;
              return {
                adapter: 'agy-cli',
                exitCode: 0,
                durationMs: 5,
                resolvedModel: task.model,
                handoff: handoffJson('done'),
              };
            },
          },
        },
      }),
      workdirPolicy,
      coreAdapter: mockCore,
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });

    executeCalls = 0;
    returnedModel = 'Orchestrator (Neon)';
    await engine.executeTask({
      prompt: 'Refactor all repos and implement',
      workdir: tmpDir,
      mode: 'turbo',
      allowEdits: true,
      tier: 'auto',
      splitStrategy: 'auto',
    });
    assert.equal(executeCalls, 1, 'Native Orchestrator must skip external 2-phase split');

    executeCalls = 0;
    returnedModel = 'gemini-4-neon-high';
    await engine.executeTask({
      prompt: 'Refactor module router and implement',
      workdir: tmpDir,
      mode: 'turbo',
      allowEdits: true,
      tier: 'auto',
      splitStrategy: 'auto',
    });
    assert.equal(executeCalls, 2, 'Single model must still run external 2-phase split');

    returnedModel = 'Orchestrator (Neon)';
    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      defaultWorkdir: tmpDir,
    });
    const testResp = await queue.handleSlashCommand({
      guildId: 'g1',
      channelId: 'ch1',
      userId: 'u1',
      interactionId: 'int1',
      interactionToken: 'tok1',
      commandName: 'model',
      options: { action: 'test', prompt: 'Thêm lệnh /usage với SQLite WAL' },
    });
    const embedJson = JSON.stringify(testResp.embeds);
    assert.match(embedJson, /Native Orchestrator/);
    assert.match(embedJson, /Orchestrator \(Neon\)/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
