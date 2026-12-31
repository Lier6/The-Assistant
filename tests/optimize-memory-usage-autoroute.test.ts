import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ClaudeCodeCliAdapter,
  parseClaudePlanLimits,
  parseClaudeResetHintToMs,
} from '../src/adapters/claude-code-cli-adapter.ts';
import { CoreCliAdapter } from '../src/adapters/core-cli-adapter.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { type CommandRunner } from '../src/adapters/types.ts';
import {
  MAX_PERSONAL_MEMORY_CHARS,
  PersonalMemoryError,
  addPersonalMemoryEntry,
  compactPersonalMemory,
  inspectPersonalMemoryHealth,
  loadPersonalMemory,
} from '../src/context/index.ts';
import { buildUsageQuotaEmbed } from '../src/discord/cards.ts';
import {
  TaskExecutionEngine,
  analyzePromptStructuralSignals,
} from '../src/orchestrator/execution-engine.ts';
import type { TheAssistantOrchestrator } from '../src/orchestrator/orchestrator.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function embedAllText(embed: Record<string, unknown>): string {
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

test('MEMORY.md health, normalized dedupe, compact, and auto-compact retry on MEMORY_FULL', async () => {
  const tmp = makeTmpDir('ta-mem-opt-');
  const memPath = path.join(tmp, 'MEMORY.md');
  const store = new AssistantStore({ dbPath: path.join(tmp, 'test.db') });
  try {
    const first = addPersonalMemoryEntry('Prefer concise Vietnamese summaries for ops checks.', memPath);
    assert.equal(first.added, true);
    assert.equal(first.nearCap, false);

    // Same entry with different casing, trailing punctuation, and NFD form is detected as duplicate.
    const dup = addPersonalMemoryEntry(
      'prefer concise vietnamese summaries for ops checks!!!'.normalize('NFD'),
      memPath,
    );
    assert.equal(dup.added, false);
    assert.equal(dup.duplicate, true);

    // Manually seed raw MEMORY.md with exact + substring redundancies to verify inspect + compact.
    const raw = [
      '# MEMORY',
      '- Prefer concise Vietnamese summaries.',
      '- Prefer concise Vietnamese summaries for Linux server ops checks.',
      '-   Deploy daemon from /opt/the-assistant after verification.   ',
      '- deploy daemon from /opt/the-assistant after verification!',
      '',
    ].join('\n');
    fs.writeFileSync(memPath, raw, 'utf8');

    const health = inspectPersonalMemoryHealth(memPath);
    assert.equal(health.entryCount, 4);
    assert.ok(health.duplicatePairs.length >= 2);
    assert.ok(health.longestEntries.length === 4);

    const compacted = compactPersonalMemory(memPath);
    assert.equal(compacted.changed, true);
    assert.equal(compacted.removedCount, 2);
    assert.ok(compacted.savedChars > 0);
    const after = loadPersonalMemory(memPath);
    assert.ok(after);
    assert.equal(after.entries.length, 2);
    assert.ok(after.entries.some((e) => e.includes('for Linux server ops checks')));

    // Near-cap + auto-compact retry inside SingleFlightTaskQueue.
    const fillerLines: string[] = ['# MEMORY'];
    for (let i = 0; i < 25; i += 1) {
      fillerLines.push(`- Filler note ${i}: ${'a'.repeat(216)}`);
    }
    fillerLines.push('- Keep deploy steps concise and verified on host.');
    fillerLines.push('- keep deploy steps concise and verified on host!');
    fs.writeFileSync(memPath, `${fillerLines.join('\n')}\n`, 'utf8');
    const preHealth = inspectPersonalMemoryHealth(memPath);
    assert.equal(preHealth.nearCap, true);

    assert.throws(
      () => addPersonalMemoryEntry(`New preference: ${'b'.repeat(250)}`, memPath),
      (err: unknown) => err instanceof PersonalMemoryError && err.code === 'MEMORY_FULL',
    );

    const logs: Array<{ eventType: string; message: string }> = [];
    const queue = new SingleFlightTaskQueue({
      store,
      workdirPolicy: { defaultRoot: tmp, allowedRoots: [tmp] },
      contextOptions: { personalMemoryPath: memPath },
      onLog: (_lvl, eventType, message) => logs.push({ eventType, message }),
      engine: {
        async executeTask() {
          return {
            dryRun: false,
            runId: 'run-auto-compact',
            workdir: tmp,
            workerName: 'mock-worker',
            mode: 'plan',
            isolation: 'none',
            routeDecision: { source: 'default', driver: 'agy', groupId: 'g', effectiveTier: 'medium' },
            fallbackUsed: false,
            stepOutcome: {
              outcome: 'auto_approved',
              runId: 'run-auto-compact',
              summary: 'ok',
              reply: 'done',
              memoryProposals: ['New short user preference saved after compaction.'],
            },
          };
        },
      },
    });
    const task = store.enqueueTask({
      prompt: 'save pref',
      workdir: tmp,
      mode: 'plan',
      isolationMode: 'none',
      harness: 'auto',
      source: 'discord',
      requestedBy: 'discord:u1',
      channelId: '100000000000000001',
    });
    queue.start();
    queue.kick();
    const deadline = Date.now() + 5_000;
    while (store.getTask(task.id)?.status !== 'completed') {
      assert.ok(Date.now() < deadline, `unexpected task status: ${store.getTask(task.id)?.status}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    queue.stop();

    assert.ok(logs.some((l) => l.eventType === 'personal_memory_auto_compacted'));
    assert.ok(loadPersonalMemory(memPath)?.entries.some((e) => e.includes('after compaction')));
    assert.ok((loadPersonalMemory(memPath)?.charCount ?? 0) <= MAX_PERSONAL_MEMORY_CHARS);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CoreCliAdapter curation wrappers handle sync --check exit 1, NFC normalize, and legacy flag fallback', async () => {
  const calls: Array<{ args: readonly string[]; stdin?: string }> = [];
  const runner: CommandRunner = {
    async run(_bin, args, opts) {
      calls.push({ args, stdin: opts?.stdin });
      if (args[1] === 'learning' && args[2] === 'sync' && args.includes('--check')) {
        return {
          exitCode: 1,
          stdout: JSON.stringify({ ok: false, mode: 'check', inSync: false, activeCount: 3, missingInIndex: ['x'] }),
          stderr: '',
        };
      }
      if (args[1] === 'learning' && args[2] === 'archive') {
        return { exitCode: 0, stdout: JSON.stringify({ id: 'old-1', previousStatus: 'active', status: 'archived' }), stderr: '' };
      }
      if (args[1] === 'learning' && args[2] === 'supersede') {
        return { exitCode: 0, stdout: JSON.stringify({ id: 'old-1', previousStatus: 'active', status: 'superseded', supersededBy: 'new-2' }), stderr: '' };
      }
      if (args[1] === 'learning' && args[2] === 'promote') {
        return { exitCode: 0, stdout: JSON.stringify({ id: 'l-1', previousStatus: 'active', status: 'promoted_to_skill', promotedSkill: 'sqlite-patterns' }), stderr: '' };
      }
      if (args[1] === 'memory' && args[2] === 'search') {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, query: '', strategy: 'recent', hits: [] }), stderr: '' };
      }
      if (args[1] === 'route' && args[2] === 'auto') {
        if (args.includes('--min-tier')) {
          return { exitCode: 2, stdout: '', stderr: 'Unknown flag --min-tier' };
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, effectiveTier: 'low', groupId: 'g', modelId: 'm' }), stderr: '' };
      }
      return { exitCode: 0, stdout: '{}', stderr: '' };
    },
  };

  const adapter = new CoreCliAdapter({ coreEntryPath: 'bin/the-core.ts', runner });

  const syncCheck = await adapter.syncLearning({ checkOnly: true });
  assert.equal(syncCheck.inSync, false);
  assert.equal(syncCheck.activeCount, 3);

  const archived = await adapter.archiveLearning('old-1');
  assert.equal(archived.status, 'archived');

  const superseded = await adapter.supersedeLearning('old-1', { supersededBy: 'new-2' });
  assert.equal(superseded.supersededBy, 'new-2');

  const promoted = await adapter.promoteLearning('l-1', 'sqlite-patterns');
  assert.equal(promoted.promotedSkill, 'sqlite-patterns');

  const search = await adapter.searchMemory('', { limit: 10 });
  assert.equal(search.strategy, 'recent');

  const nfdPrompt = 'Kiểm tra lỗi đăng nhập'.normalize('NFD');
  const route = await adapter.routeAuto(nfdPrompt, { minTier: 'low', escalateAmbiguous: 'medium' });
  assert.equal(route.effectiveTier, 'low');

  const routeCalls = calls.filter((c) => c.args[1] === 'route' && c.args[2] === 'auto');
  assert.equal(routeCalls.length, 2);
  assert.ok(routeCalls[0]!.args.includes('--min-tier'));
  assert.ok(!routeCalls[1]!.args.includes('--min-tier'));
  assert.equal(routeCalls[1]!.stdin, nfdPrompt.normalize('NFC'));
});

test('/memory slash commands support view warning, compact, audit, archive, supersede, promote, and sync', async () => {
  const tmp = makeTmpDir('ta-mem-cmd-');
  const memPath = path.join(tmp, 'MEMORY.md');
  const store = new AssistantStore({ dbPath: path.join(tmp, 'test.db') });
  const nowMs = Date.parse('2026-12-27T00:00:00.000Z');
  try {
    const lines = ['# MEMORY'];
    for (let i = 0; i < 25; i += 1) {
      lines.push(`- Long operational note ${i}: ${'x'.repeat(205)}`);
    }
    lines.push('- Keep backups concise.');
    lines.push('- keep backups concise!');
    fs.writeFileSync(memPath, `${lines.join('\n')}\n`, 'utf8');

    const mockCore = {
      async syncLearning(opts?: { checkOnly?: boolean }) {
        if (opts?.checkOnly) {
          return {
            ok: false,
            mode: 'check' as const,
            inSync: false,
            activeCount: 4,
            archivedCount: 1,
            supersededCount: 0,
            promotedCount: 0,
            verifiedCount: 3,
            unverifiedCount: 1,
          };
        }
        return { ok: true, mode: 'sync' as const, alreadyInSync: false, rebuilt: true, indexedCount: 4, skippedFiles: [] };
      },
      async searchMemory() {
        return {
          ok: true as const,
          query: '',
          strategy: 'recent',
          hits: [
            {
              entry: {
                id: 'old-unverified',
                title: 'Old rough note',
                tags: ['ops'],
                verified: false,
                status: 'active',
                reinforceCount: 0,
                createdAt: '2026-09-01T00:00:00.000Z',
                updatedAt: '2026-09-01T00:00:00.000Z',
                content: 'x',
              },
              effectiveScore: 0.5,
            },
            {
              entry: {
                id: 'dup-old',
                title: 'SQLite WAL tuning pattern',
                tags: ['sqlite', 'perf'],
                verified: true,
                status: 'active',
                reinforceCount: 1,
                createdAt: '2026-10-01T00:00:00.000Z',
                updatedAt: '2026-10-01T00:00:00.000Z',
                content: 'x',
              },
              effectiveScore: 0.9,
            },
            {
              entry: {
                id: 'dup-new',
                title: 'SQLite WAL tuning pattern!',
                tags: ['sqlite', 'perf'],
                verified: true,
                status: 'active',
                reinforceCount: 2,
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
                content: 'x',
              },
              effectiveScore: 1,
            },
            {
              entry: {
                id: 'locked-canon',
                title: 'Deploy before reporting fixed',
                tags: ['z-ops', 'z-deploy'],
                verified: true,
                locked: true,
                status: 'active',
                reinforceCount: 0,
                createdAt: '2026-09-01T00:00:00.000Z',
                updatedAt: '2026-09-01T00:00:00.000Z',
                content: 'x',
              },
              effectiveScore: 0.95,
            },
            {
              entry: {
                id: 'dup-unlocked',
                title: 'Deploy before reporting fixed',
                tags: ['z-ops', 'z-deploy'],
                verified: true,
                locked: false,
                status: 'active',
                reinforceCount: 0,
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
                content: 'x',
              },
              effectiveScore: 0.9,
            },
          ],
        };
      },
      async archiveLearning(id: string) {
        return { id, previousStatus: 'active', status: 'archived' };
      },
      async supersedeLearning(id: string, opts?: { supersededBy?: string }) {
        return { id, previousStatus: 'active', status: 'superseded', supersededBy: opts?.supersededBy };
      },
      async promoteLearning(id: string, slug: string) {
        return { id, previousStatus: 'active', status: 'promoted_to_skill', promotedSkill: slug };
      },
    } as unknown as CoreCliAdapter;

    const queue = new SingleFlightTaskQueue({
      store,
      coreAdapter: mockCore,
      workdirPolicy: { defaultRoot: tmp, allowedRoots: [tmp] },
      contextOptions: { personalMemoryPath: memPath },
      nowFn: () => nowMs,
      engine: { async executeTask() { throw new Error('unused'); } },
    });

    const callMem = (options: Record<string, string>) =>
      queue.handleSlashCommand({
        interactionId: '1',
        interactionToken: 'tok',
        applicationId: 'app',
        userId: 'u1',
        channelId: '100000000000000001',
        commandName: 'memory',
        options,
      });

    const viewRes = await callMem({ action: 'view' });
    assert.match(String(viewRes.content), /Sắp đầy trần/);

    const auditRes = await callMem({ action: 'audit' });
    assert.match(String(auditRes.content), /drift/);
    assert.match(String(auditRes.content), /old-unverified/);
    assert.match(String(auditRes.content), /dup-old.*dup-new/);
    assert.match(String(auditRes.content), /sqlite/);
    assert.doesNotMatch(String(auditRes.content), /action:archive match:locked-canon/);
    assert.doesNotMatch(String(auditRes.content), /action:supersede match:locked-canon/);
    assert.match(String(auditRes.content), /action:supersede match:dup-unlocked text:locked-canon/);

    const compactRes = await callMem({ action: 'compact' });
    assert.match(String(compactRes.content), /gỡ \*\*1\*\* mục/);

    const archRes = await callMem({ action: 'archive', match: 'old-unverified' });
    assert.match(String(archRes.content), /Archived Core lesson `old-unverified`/);

    const supRes = await callMem({ action: 'supersede', match: 'dup-old', text: 'dup-new' });
    assert.match(String(supRes.content), /replaced by `dup-new`/);

    const promRes = await callMem({ action: 'promote', match: 'dup-new', text: 'sqlite-patterns' });
    assert.match(String(promRes.content), /sqlite-patterns/);

    const syncRes = await callMem({ action: 'sync' });
    assert.match(String(syncRes.content), /Rebuilt Core FTS5 index/);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Claude reset hint parsing, TTL cache, project breakdown, and /usage reporting enhancements', async () => {
  const nowMs = Date.parse('2026-12-26T15:00:00.000Z');
  assert.equal(
    parseClaudeResetHintToMs('in 3h 42m', nowMs),
    nowMs + (3 * 60 + 42) * 60_000,
  );
  assert.equal(
    parseClaudeResetHintToMs('Dec 27, 3:40am (Asia/Ho_Chi_Minh)', nowMs),
    Date.parse('2026-12-26T20:40:00.000Z'),
  );
  assert.equal(parseClaudeResetHintToMs('unknown format', nowMs), null);

  const sample = [
    'Current session: 20% used · resets Dec 27, 3:40am (Asia/Ho_Chi_Minh)',
    'Current week (all models): 10% used · resets Dec 30, 8pm (Asia/Ho_Chi_Minh)',
  ].join('\n');
  const parsedBuckets = parseClaudePlanLimits(sample, nowMs);
  assert.equal(parsedBuckets[0]!.resetAtMs, Date.parse('2026-12-26T20:40:00.000Z'));
  assert.equal(parsedBuckets[1]!.resetAtMs, Date.parse('2026-12-30T13:00:00.000Z'));

  let clockMs = nowMs;
  let runnerCalls = 0;
  const adapter = new ClaudeCodeCliAdapter({
    enabled: true,
    nowFn: () => clockMs,
    runner: {
      async run() {
        runnerCalls += 1;
        return { exitCode: 0, stdout: JSON.stringify({ result: sample }), stderr: '' };
      },
    },
  });
  await adapter.inspectPlanLimits();
  await adapter.inspectPlanLimits();
  assert.equal(runnerCalls, 1);
  clockMs += 61_000;
  await adapter.inspectPlanLimits();
  assert.equal(runnerCalls, 2);
  await adapter.inspectPlanLimits({ forceRefresh: true });
  assert.equal(runnerCalls, 3);

  const tmp = makeTmpDir('ta-claude-usage-opt-');
  const store = new AssistantStore({ dbPath: path.join(tmp, 'test.db') });
  try {
    const p1 = store.upsertProject({ name: 'alpha', workdir: tmp, discordChannelId: '100000000000000011' });
    const p2 = store.upsertProject({ name: 'beta', workdir: tmp, discordChannelId: '100000000000000012' });
    store.recordClaudeUsage({
      projectId: p1.id,
      model: 'sonnet',
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 3000,
      cacheCreationTokens: 0,
      costUsd: 0.3,
      recordedAt: new Date(nowMs - 2 * 60 * 60_000).toISOString(),
    });
    store.recordClaudeUsage({
      projectId: p2.id,
      model: 'opus',
      inputTokens: 500,
      outputTokens: 200,
      cacheReadTokens: 500,
      cacheCreationTokens: 0,
      costUsd: 0.1,
      recordedAt: new Date(nowMs - 2 * 60 * 60_000).toISOString(),
    });

    const projBreakdown = store.getClaudeProjectUsageBreakdown({ period: 'all', nowMs });
    assert.equal(projBreakdown.length, 2);
    assert.equal(projBreakdown[0]!.projectName, 'alpha');
    assert.equal(projBreakdown[0]!.sharePercent, 75);
    assert.equal(projBreakdown[1]!.projectName, 'beta');
    assert.equal(projBreakdown[1]!.sharePercent, 25);

    const queue = new SingleFlightTaskQueue({
      store,
      workdirPolicy: { defaultRoot: tmp, allowedRoots: [tmp] },
      nowFn: () => nowMs,
      checkUsage: async () => ({
        ok: true,
        checkedBuckets: ['Gemini Models'],
        buckets: [{ bucket: 'Gemini Models', remainingPercent: 90, usedPercent: 10, resetHint: null, resetAtMs: null }],
      }),
      checkClaudeLimits: async () => parsedBuckets,
      engine: { async executeTask() { throw new Error('unused'); } },
    });

    const limitRes = await queue.handleSlashCommand({
      interactionId: 'l1',
      interactionToken: 'tok',
      applicationId: 'app',
      userId: 'u1',
      channelId: '100000000000000011',
      commandName: 'usage',
      options: { scope: 'limit' },
    });
    const limitText = embedAllText(limitRes.embeds![0]!);
    assert.match(limitText, /24h — token & chi phí ước tính/);
    assert.match(limitText, /cache hit/);

    const allRes = await queue.handleSlashCommand({
      interactionId: 'p1',
      interactionToken: 'tok',
      applicationId: 'app',
      userId: 'u1',
      channelId: '100000000000000011',
      commandName: 'usage',
      options: { scope: 'project', target: 'all' },
    });
    const allText = embedAllText(allRes.embeds![0]!);
    assert.match(allText, /Claude CLI theo Project/);
    assert.match(allText, /alpha/);
    assert.match(allText, /75\.0%/);
    assert.match(allText, /Hạn mức gói hiện tại/);

    const embed = buildUsageQuotaEmbed({
      title: 'Test',
      claudeUsage: store.getClaudeUsageSummary({ period: 'all', nowMs }),
    });
    assert.match(embedAllText(embed), /\*\*Tổng:\*\*/);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Auto-tier structural guardrails bump ambiguous, stack-trace, multi-file, and post-failure turns while keeping simple QA fast', async () => {
  const stackSignals = analyzePromptStructuralSignals('Got TypeError: cannot read properties of undefined\n  at foo(src/a.ts:12:4)');
  assert.equal(stackSignals.hasStackTraceOrError, true);
  assert.equal(stackSignals.suggestsMedium, true);

  const multiFileSignals = analyzePromptStructuralSignals('Compare src/a/foo.ts with src/b/bar.ts and align types');
  assert.equal(multiFileSignals.multiFileRefCount, 2);
  assert.equal(multiFileSignals.suggestsMedium, true);

  const simpleSignals = analyzePromptStructuralSignals('hello ping');
  assert.equal(simpleSignals.suggestsMedium, false);

  const tmp = makeTmpDir('ta-autoroute-opt-');
  const store = new AssistantStore({ dbPath: path.join(tmp, 'test.db') });
  const makeEngine = (
    classification: { recommendedTier: string; taskKind: string; confidence: number; ambiguous?: boolean },
    capturedRouteOpts?: Array<{ tier: string; opts: unknown }>,
  ) => {
    const mockCore = {
      async routeAuto() {
        return {
          ok: true,
          groupId: 'fast-low',
          provider: 'agy-cli',
          modelId: 'fast-model',
          effectiveTier: classification.recommendedTier,
          classification: {
            ...classification,
            loadLevel: 'NHE',
            preferredCapabilities: ['fast'],
            score: 0.1,
            reason: 'mock',
            signals: [],
          },
        };
      },
      async route(tier: string, opts?: unknown) {
        capturedRouteOpts?.push({ tier, opts });
        return {
          ok: true,
          groupId: `${tier}-group`,
          provider: 'agy-cli',
          modelId: `${tier}-model`,
          effectiveTier: tier,
        };
      },
    } as unknown as CoreCliAdapter;
    return new TaskExecutionEngine({
      store,
      orchestrator: {} as TheAssistantOrchestrator,
      adapterRegistry: new AdapterRegistry(),
      workdirPolicy: { defaultRoot: tmp, allowedRoots: [tmp] },
      coreAdapter: mockCore,
    });
  };

  try {
    const capturedRouteOpts: Array<{ tier: string; opts: unknown }> = [];
    const ambEngine = makeEngine(
      { recommendedTier: 'fast', taskKind: 'simple_qa', confidence: 0.45, ambiguous: true },
      capturedRouteOpts,
    );
    const ambRoute = await ambEngine.resolveRoute('auto', 1000, 'check this weird thing', { allowEdits: true });
    assert.equal(ambRoute.effectiveTier, 'medium');
    assert.equal(ambRoute.loadLevel, 'VUA');
    assert.equal(ambRoute.autoAmbiguous, true);
    assert.match(ambRoute.tierAdjustmentReason ?? '', /ambiguous_auto_route/);
    const bumpedPrefs = (capturedRouteOpts[0]?.opts as { preferredCapabilities?: string[] } | undefined)?.preferredCapabilities ?? [];
    assert.equal(bumpedPrefs.includes('fast'), false);
    assert.equal((ambRoute.preferredCapabilities ?? []).includes('fast'), false);

    const structEngine = makeEngine({ recommendedTier: 'fast', taskKind: 'simple_qa', confidence: 0.9, ambiguous: false });
    const structRoute = await structEngine.resolveRoute('auto', 1000, 'Fix src/foo.ts and src/bar.ts', { allowEdits: false });
    assert.equal(structRoute.effectiveTier, 'medium');
    assert.match(structRoute.tierAdjustmentReason ?? '', /structural:multi_file\(2\)/);

    const failRoute = await structEngine.resolveRoute('auto', 1000, 'try again', { allowEdits: false, recentThreadFailure: true });
    assert.equal(failRoute.effectiveTier, 'medium');
    assert.match(failRoute.tierAdjustmentReason ?? '', /recent_thread_failure/);

    const fastRoute = await structEngine.resolveRoute('auto', 1000, 'hello ping', { allowEdits: true });
    assert.equal(fastRoute.effectiveTier, 'fast');
    assert.equal(fastRoute.autoAmbiguous, undefined);
    assert.equal(fastRoute.tierAdjustmentReason, undefined);

    const queue = new SingleFlightTaskQueue({
      store,
      workdirPolicy: { defaultRoot: tmp, allowedRoots: [tmp] },
      engine: {
        async executeTask() { throw new Error('unused'); },
        async resolveChatRoute() {
          return {
            source: 'core' as const,
            driver: 'agy',
            groupId: 'medium-group',
            modelId: 'medium-model',
            effectiveTier: 'medium',
            loadLevel: 'VUA' as const,
            autoScore: 0.2,
            autoConfidence: 0.45,
            autoAmbiguous: true,
            autoReason: 'ambiguous=true',
            tierAdjustmentReason: 'fast->medium (reason=ambiguous_auto_route)',
          };
        },
      },
    });
    const testRes = await queue.handleSlashCommand({
      interactionId: 'm1',
      interactionToken: 'tok',
      applicationId: 'app',
      userId: 'u1',
      channelId: '100000000000000001',
      commandName: 'model',
      options: { action: 'test', prompt: 'xem hộ cái này' },
    });
    const testText = embedAllText(testRes.embeds![0]!);
    assert.match(testText, /Ambiguous: ⚠️ Có/);
    assert.match(testText, /Assistant điều chỉnh:.*ambiguous_auto_route/);
    assert.match(testText, /\/tier/);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
