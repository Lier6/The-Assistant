import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterRegistry, type CoreCliAdapter } from '../src/adapters/index.ts';
import { TheAssistantOrchestrator, TaskExecutionEngine } from '../src/orchestrator/index.ts';
import { PolicyGate, loadWorkdirPolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

type Call = { driver: string; mode?: string; model?: string; conversationId?: string };

async function run(opts: {
  baseModel: string;
  workerDriver: 'agy-cli' | 'claude-cli';
  splitStrategy: 'auto' | 'phased';
  conversationId?: string;
}): Promise<Call[]> {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ta-resume-split-')));
  const store = new AssistantStore({ dbPath: ':memory:' });
  const calls: Call[] = [];
  const route = (model: string, tier: string, driver = 'agy-cli') => ({
    ok: true,
    groupId: model,
    provider: driver,
    modelId: model,
    effectiveTier: tier,
  });
  const core = {
    async routeAuto() {
      return {
        ...route(opts.baseModel, 'high'),
        classification: {
          recommendedTier: 'high',
          loadLevel: 'NANG',
          category: 'architecture_orchestration',
          workloadRole: 'deep_architect',
          taskKind: 'reasoning_arch',
          score: 0.74,
          confidence: 0.9,
          reason: 'tier=high',
          signals: [],
        },
        decomposition: {
          shouldDecompose: true,
          strategy: 'plan_then_implement',
          coordinatorTier: 'high',
          workerTier: 'medium',
        },
      };
    },
    async route(tier: string) {
      return tier === 'high'
        ? route('architect-high', tier)
        : route('worker-medium', tier, opts.workerDriver);
    },
  } as unknown as CoreCliAdapter;
  const adapter = (name: 'agy-cli' | 'claude-code-cli') => ({
    name,
    async execute(task: { mode?: string; model?: string; conversationId?: string }) {
      calls.push({ driver: name, mode: task.mode, model: task.model, conversationId: task.conversationId });
      return {
        adapter: name,
        exitCode: 0,
        durationMs: 1,
        ...(task.mode === 'plan' ? { conversationId: 'conv-after-plan' } : {}),
        handoff: {
          schemaVersion: 1,
          source: 'mock',
          status: 'ok' as const,
          summary: 'Blueprint: update src/a.ts',
          reply: 'Blueprint: update src/a.ts',
          touchedFiles: [],
          commands: [],
          actions: [],
          verifyStatus: 'PASS' as const,
          done: true,
        },
      };
    },
  });

  try {
    const engine = new TaskExecutionEngine({
      store,
      orchestrator: new TheAssistantOrchestrator({
        store,
        policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
        hitlNotifier: { async sendHandoffCard() { return { messageId: 'm1', channelId: 'c1' }; } },
      }),
      adapterRegistry: new AdapterRegistry({
        adapters: { agy: adapter('agy-cli'), 'claude-cli': adapter('claude-code-cli') },
      }),
      workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: tmpDir }),
      coreAdapter: core,
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    await engine.executeTask({
      prompt: 'Thiết kế lại router và triển khai',
      workdir: tmpDir,
      mode: 'turbo',
      allowEdits: true,
      tier: 'auto',
      splitStrategy: opts.splitStrategy,
      ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
    });
    return calls;
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('a thread with an existing session still splits, and a same-CLI phase 2 continues it', async () => {
  const calls = await run({
    baseModel: 'base-high',
    workerDriver: 'agy-cli',
    splitStrategy: 'auto',
    conversationId: 'conv-1',
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.mode, 'plan');
  assert.equal(calls[0]?.conversationId, 'conv-1');
  assert.equal(calls[1]?.model, 'worker-medium');
  assert.equal(calls[1]?.conversationId, 'conv-after-plan');
});

test('the session ID is never handed to a different CLI', async () => {
  const calls = await run({
    baseModel: 'base-high',
    workerDriver: 'claude-cli',
    splitStrategy: 'auto',
    conversationId: 'conv-1',
  });
  assert.equal(calls[1]?.driver, 'claude-code-cli');
  assert.equal(calls[1]?.conversationId, undefined);
});

test('the native orchestrator is never split, even when phased is forced', async () => {
  const calls = await run({
    baseModel: 'Orchestrator (Neon)',
    workerDriver: 'agy-cli',
    splitStrategy: 'phased',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.model, 'Orchestrator (Neon)');
  assert.equal(calls[0]?.mode, 'turbo');
});
