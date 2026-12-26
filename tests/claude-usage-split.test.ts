import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AdapterError,
  AdapterRegistry,
  ClaudeCodeCliAdapter,
  type CommandRunner,
  type WorkerTaskInput,
} from '../src/adapters/index.ts';
import { PolicyGate, loadWorkdirPolicy } from '../src/policy/index.ts';
import { TheAssistantOrchestrator, SingleFlightTaskQueue, TaskExecutionEngine } from '../src/orchestrator/index.ts';
import type { StepUsageInfo } from '../src/orchestrator/execution-engine.ts';
import { AssistantStore } from '../src/store/index.ts';

const RESULT_USAGE = {
  input_tokens: 120,
  output_tokens: 45,
  cache_read_input_tokens: 3000,
  cache_creation_input_tokens: 200,
};

function handoffJson(summary: string): string {
  return JSON.stringify({ schemaVersion: 1, source: 'mock', status: 'ok', summary, reply: summary, verifyStatus: 'PASS' });
}

function claudeRunner(exitCode: number, isError: boolean, result: string): CommandRunner {
  return {
    async run() {
      const line = JSON.stringify({
        type: 'result',
        is_error: isError,
        result,
        total_cost_usd: 0.0123,
        usage: RESULT_USAGE,
      });
      return { exitCode, stdout: `${line}\n`, stderr: '' };
    },
  };
}

test('ClaudeCodeCliAdapter reports usage from the result event on success and on failure', async () => {
  const ok = new ClaudeCodeCliAdapter({ enabled: true, runner: claudeRunner(0, false, handoffJson('ok')) });
  const res = await ok.execute({ runId: 'r1', prompt: 'hi', mode: 'plan', model: 'claude-heavy-high' });
  assert.deepEqual(res.usage, {
    inputTokens: 120,
    outputTokens: 45,
    cacheReadTokens: 3000,
    cacheCreationTokens: 200,
    costUsd: 0.0123,
    model: 'opus',
  });

  const bad = new ClaudeCodeCliAdapter({ enabled: true, runner: claudeRunner(1, true, 'boom') });
  await assert.rejects(
    () => bad.execute({ runId: 'r2', prompt: 'hi', mode: 'plan' }),
    (err: unknown) => err instanceof AdapterError && err.usage?.outputTokens === 45,
  );
});

test('AssistantStore keeps Claude usage apart from agy quota usage, per project and thread', () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const base = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0 };
    store.recordClaudeUsage({ ...base, projectId: 'p1', threadId: 't1', model: 'opus', costUsd: 0.5 });
    store.recordClaudeUsage({ ...base, projectId: 'p1', model: 'opus', costUsd: 0.25 });
    store.recordClaudeUsage({ ...base, projectId: 'p2', model: 'sonnet', costUsd: null });

    const p1 = store.getClaudeUsageSummary({ projectId: 'p1' });
    assert.equal(p1.length, 1);
    assert.equal(p1[0]!.calls, 2);
    assert.equal(p1[0]!.costUsd, 0.75);
    assert.equal(store.getClaudeUsageSummary({ threadId: 't1' })[0]!.calls, 1);
    assert.equal(store.getClaudeUsageSummary().length, 2);
    assert.equal(store.getProjectUsageAnalytics({ period: 'all' }).bucketDetails.length, 0);
  } finally {
    store.close();
  }
});

type Seen = { cli: string; model?: string; mode?: string; conversationId?: string };

async function runEngine(options: {
  agyFailsWithQuota: boolean;
  harness?: 'auto' | 'claude';
  splitStrategy?: 'single';
  conversationId?: string;
}): Promise<{ seen: Seen[]; steps: StepUsageInfo[]; phaseTrace: string[] }> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ca-claude-split-')));
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const seen: Seen[] = [];
    const record = (cli: string, task: WorkerTaskInput): void => {
      seen.push({ cli, model: task.model, mode: task.mode, conversationId: task.conversationId });
    };
    const registry = new AdapterRegistry({
      adapters: {
        agy: {
          name: 'agy-cli',
          async execute(task: WorkerTaskInput) {
            record('agy', task);
            if (options.agyFailsWithQuota) {
              store.setCooldown({
                groupId: 'agy-group',
                provider: 'agy-cli',
                reason: 'quota_exhausted',
                cooldownUntilMs: Date.now() + 600_000,
              });
              throw new AdapterError('QUOTA_EXHAUSTED', 'agy quota exhausted');
            }
            return { adapter: 'agy-cli', exitCode: 0, durationMs: 1, handoff: JSON.parse(handoffJson('agy')) };
          },
        },
        'claude-cli': {
          name: 'claude-code-cli',
          async execute(task: WorkerTaskInput) {
            record('claude', task);
            return {
              adapter: 'claude-code-cli',
              exitCode: 0,
              durationMs: 1,
              handoff: JSON.parse(handoffJson('claude')),
              usage: {
                inputTokens: 1,
                outputTokens: 2,
                cacheReadTokens: 0,
                cacheCreationTokens: 0,
                costUsd: 0.01,
                model: task.model,
              },
            };
          },
        },
      },
    });
    const claudeDecision = (tier: string) => ({
      ok: true,
      decision: tier === 'high'
        ? { groupId: 'claude-opus', provider: 'claude-cli', modelId: 'opus', effectiveTier: 'high' }
        : { groupId: 'claude-sonnet', provider: 'claude-cli', modelId: 'sonnet', effectiveTier: tier },
    });
    const fakeCore = {
      async route(tier: string, opts?: Record<string, unknown>) {
        if (opts?.provider === 'claude-cli') return claudeDecision(tier);
        return {
          ok: true,
          decision: { groupId: 'agy-group', provider: 'agy-cli', modelId: 'agy-model', effectiveTier: tier },
        };
      },
    };
    const engine = new TaskExecutionEngine({
      store,
      orchestrator: new TheAssistantOrchestrator({
        store,
        policyGate: new PolicyGate({ maxConsecutiveErrors: 3 }),
        hitlNotifier: { async sendHandoffCard() { return { messageId: 'm', channelId: 'c' }; } },
        logDir: path.join(root, 'logs'),
      }),
      adapterRegistry: registry,
      workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: root }),
      coreAdapter: fakeCore as unknown as import('../src/adapters/core-cli-adapter.ts').CoreCliAdapter,
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    const steps: StepUsageInfo[] = [];
    const result = await engine.executeTask({
      prompt: 'refactor the module',
      workdir: root,
      mode: 'turbo',
      allowEdits: true,
      tier: 'high',
      isolation: 'none',
      harness: options.harness ?? 'auto',
      ...(options.splitStrategy ? { splitStrategy: options.splitStrategy } : {}),
      ...(options.conversationId ? { conversationId: options.conversationId } : {}),
      onStepUsage: (step) => steps.push(step),
    });
    return { seen, steps, phaseTrace: result.routeDecision.phaseTrace ?? [] };
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('Claude high tier with edits plans on opus (read-only) and implements on sonnet', async () => {
  const { seen, steps, phaseTrace } = await runEngine({ agyFailsWithQuota: false, harness: 'claude' });
  assert.deepEqual(seen.map((s) => [s.cli, s.model, s.mode]), [
    ['claude', 'opus', 'plan'],
    ['claude', 'sonnet', 'turbo'],
  ]);
  assert.equal(steps.length, 2);
  assert.equal(phaseTrace.length, 2);
});

test('agy quota failover does not leak the agy session into claude and still splits opus/sonnet', async () => {
  const { seen, steps } = await runEngine({ agyFailsWithQuota: true, conversationId: 'agy-session-1' });
  assert.deepEqual(seen.map((s) => [s.cli, s.model, s.conversationId]), [
    ['agy', 'agy-model', 'agy-session-1'],
    ['claude', 'opus', undefined],
    ['claude', 'sonnet', undefined],
  ]);
  assert.deepEqual(steps.map((s) => s.worker), ['agy-cli', 'claude-code-cli', 'claude-code-cli']);
});

test('resumed claude session still plans on opus and implements on sonnet in that session', async () => {
  const { seen } = await runEngine({ agyFailsWithQuota: false, harness: 'claude', conversationId: 'claude-session-1' });
  assert.deepEqual(seen.map((s) => [s.model, s.mode, s.conversationId]), [
    ['opus', 'plan', 'claude-session-1'],
    ['sonnet', 'turbo', 'claude-session-1'],
  ]);
});

test('split=single keeps claude opus as a single step', async () => {
  const { seen } = await runEngine({ agyFailsWithQuota: false, harness: 'claude', splitStrategy: 'single' });
  assert.deepEqual(seen.map((s) => [s.model, s.mode]), [['opus', 'turbo']]);
});

test('queue records agy delta and Claude tokens for a mixed run; /usage and /model show them apart', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ca-claude-queue-')));
  const store = new AssistantStore({ dbPath: ':memory:' });
  const project = store.upsertProject({
    name: 'demo',
    workdir: root,
    discordChannelId: '100000000000000077',
    busyInputMode: 'queue',
    defaultMode: 'plan',
    defaultTier: 'auto',
    isolationMode: 'none',
  });
  let remaining = 50;
  const usage = { inputTokens: 1500, outputTokens: 20, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.02 };
  const queue = new SingleFlightTaskQueue({
    store,
    workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: root }),
    checkUsage: async () => {
      remaining -= 1;
      return {
        ok: true,
        checkedBuckets: ['gemini-weekly'],
        buckets: [{ bucket: 'gemini-weekly', remainingPercent: remaining, usedPercent: 100 - remaining, resetHint: null, resetAtMs: null }],
      };
    },
    engine: {
      listEnabledHarnesses: () => ['agy', 'claude'],
      async resolveChatRoute(tier: string, _now?: number, _prompt?: string, opts?: { preferredProvider?: string }) {
        const claude = opts?.preferredProvider === 'claude-cli';
        return {
          source: 'core',
          driver: claude && tier !== 'fast' ? 'claude-cli' : 'agy',
          groupId: claude ? 'claude-group' : 'agy-group',
          modelId: claude ? 'sonnet' : 'agy-model',
          effectiveTier: tier,
        };
      },
      async executeTask(input: { onStepUsage?: (step: StepUsageInfo) => void }) {
        input.onStepUsage?.({ worker: 'agy-cli', tier: 'high', model: 'agy-model' });
        input.onStepUsage?.({ worker: 'claude-code-cli', tier: 'medium', model: 'sonnet', usage });
        return {
          dryRun: false,
          runId: 'run_mixed',
          workdir: root,
          effectiveCwd: root,
          workerName: 'claude-code-cli',
          mode: 'plan',
          isolation: 'none',
          routeDecision: { effectiveTier: 'medium', groupId: 'claude-sonnet', modelId: 'sonnet', driver: 'claude-cli', source: 'core' },
          fallbackUsed: true,
          stepOutcome: { outcome: 'auto_approved', runId: 'run_mixed', summary: 'ok', reply: 'ok' },
        };
      },
    } as never,
  });
  const command = (commandName: string, options: Record<string, string>) =>
    queue.handleSlashCommand({
      interactionId: commandName,
      interactionToken: 'tok',
      applicationId: 'app',
      userId: 'u1',
      channelId: project.discordChannelId!,
      commandName,
      options,
    } as never);
  try {
    const task = store.enqueueTask({
      prompt: 'mixed',
      workdir: root,
      mode: 'plan',
      isolationMode: 'none',
      harness: 'auto',
      source: 'discord',
      requestedBy: 'discord:u1',
      channelId: project.discordChannelId,
    });
    queue.start();
    queue.kick();
    const deadline = Date.now() + 5_000;
    while (store.getTask(task.id)?.status !== 'completed') {
      assert.ok(Date.now() < deadline, `task status: ${store.getTask(task.id)?.status}`);
      await new Promise((r) => setTimeout(r, 20));
    }

    const analytics = store.getProjectUsageAnalytics({ projectId: project.id, period: 'all' });
    assert.equal(analytics.bucketDetails[0]?.bucket, 'gemini-weekly');
    assert.equal(analytics.bucketDetails[0]?.usedPercentTotal, 1);
    assert.equal(store.getClaudeUsageSummary({ projectId: project.id })[0]?.outputTokens, 20);

    const usageText = JSON.stringify((await command('usage', { scope: 'project' })).embeds);
    assert.match(usageText, /Claude CLI \(token/);
    assert.match(usageText, /in 1\.5k \/ out 20/);

    const modelText = JSON.stringify((await command('model', { action: 'status' })).embeds);
    assert.match(modelText, /Ma trận Bậc tải → Claude CLI/);
    assert.match(modelText, /claude • sonnet/);
    assert.doesNotMatch(modelText, /claude-group|agy-group/);
    assert.match(modelText, /không khả dụng/);

    // Claude-only data must not hit the "No usage recorded" early return.
    store.upsertProject({ name: 'other', discordChannelId: '100000000000000078', workdir: `${root}/x` });
    const other = store.getProjectByChannelId('100000000000000078')!;
    store.recordClaudeUsage({ ...usage, projectId: other.id, model: 'haiku' });
    const onlyClaude = await queue.handleSlashCommand({
      interactionId: 'o',
      interactionToken: 'tok',
      applicationId: 'app',
      userId: 'u1',
      channelId: '100000000000000078',
      commandName: 'usage',
      options: { scope: 'project' },
    } as never);
    assert.match(JSON.stringify(onlyClaude.embeds), /haiku/);
  } finally {
    queue.stop();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
