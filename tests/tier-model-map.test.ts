import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import type { CoreCliAdapter } from '../src/core/index.ts';
import { TheAssistantOrchestrator, SingleFlightTaskQueue, TaskExecutionEngine } from '../src/orchestrator/index.ts';
import { PolicyGate, loadWorkdirPolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';
import type { ThreadTurnRecord } from '../src/store/sqlite-store.ts';

async function modelFor(tier: 'auto' | 'low' | 'fast', turns: ThreadTurnRecord[] = []): Promise<string | undefined> {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ca-tier-map-')));
  const store = new AssistantStore({ dbPath: ':memory:' });
  store.listThreadTurns = () => turns;
  let model: string | undefined;
  const route = { ok: true, groupId: 'fast-triage', provider: 'agy-cli', modelId: 'agy-model' };
  try {
    const engine = new TaskExecutionEngine({
      store,
      orchestrator: new TheAssistantOrchestrator({
        store,
        policyGate: new PolicyGate(),
        hitlNotifier: { async sendHandoffCard() { return { messageId: 'm1', channelId: 'c1' }; } },
      }),
      adapterRegistry: new AdapterRegistry({
        adapters: {
          'claude-cli': {
            name: 'claude-code-cli',
            async execute(task) {
              model = task.model;
              return {
                adapter: 'claude-code-cli',
                exitCode: 0,
                durationMs: 5,
                handoff: {
                  schemaVersion: 1 as const,
                  source: 'claude-code-cli',
                  status: 'ok' as const,
                  summary: 'done',
                  touchedFiles: [],
                  commands: [],
                  actions: [],
                  verifyStatus: 'PASS' as const,
                  done: true,
                },
              };
            },
          },
        },
      }),
      workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: tmpDir }),
      coreAdapter: {
        async routeAuto() {
          return { ...route, effectiveTier: 'fast', classification: { recommendedTier: 'fast', taskKind: 'simple_qa' } };
        },
        async route(requested: string) {
          return { ...route, effectiveTier: requested };
        },
      } as unknown as CoreCliAdapter,
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    await engine.executeTask({ prompt: 'check again', workdir: tmpDir, tier, harness: 'claude', threadId: 't1' });
    return model;
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const earlier: ThreadTurnRecord = {
  prompt: 'fix the router',
  status: 'completed',
  conversationId: null,
  lastError: null,
  reply: 'done',
};

test('A routed Claude turn never runs on Haiku, even on fast', async () => {
  assert.equal(await modelFor('low'), 'claude-heavy-medium');
  assert.equal(await modelFor('fast'), 'claude-heavy-medium');
});

test('A short message runs on Sonnet with or without thread history', async () => {
  assert.equal(await modelFor('auto', [earlier]), 'claude-heavy-medium');
  assert.equal(await modelFor('auto'), 'claude-heavy-medium');
});

test('/model status shows the chat model, the Helium lock and no Haiku fallback', async () => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ca-model-card-')));
  const store = new AssistantStore({ dbPath: ':memory:' });
  store.setCooldown({
    groupId: 'fast-triage',
    provider: 'agy-cli',
    reason: 'usage_threshold',
    cooldownUntilMs: Date.now() + 60_000,
  });
  const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: tmpDir });
  try {
    const engine = new TaskExecutionEngine({
      store,
      orchestrator: new TheAssistantOrchestrator({
        store,
        policyGate: new PolicyGate(),
        hitlNotifier: { async sendHandoffCard() { return { messageId: 'm1', channelId: 'c1' }; } },
      }),
      workdirPolicy,
      adapterRegistry: new AdapterRegistry({ claudeOptions: { enabled: true } }),
      coreAdapter: {
        async route(tier: string) {
          return {
            ok: true,
            groupId: 'claude-sonnet',
            provider: 'claude-cli',
            modelId: tier === 'fast' ? 'haiku' : 'sonnet',
            effectiveTier: tier,
            fallbackCandidates: [{ groupId: 'claude-sonnet', provider: 'claude-cli', modelId: 'haiku' }],
          };
        },
      } as unknown as CoreCliAdapter,
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    const queue = new SingleFlightTaskQueue({ store, engine, workdirPolicy });
    const res = await queue.handleSlashCommand({
      interactionId: 'i1',
      interactionToken: 't1',
      applicationId: 'app1',
      userId: 'u1',
      channelId: 'ch1',
      commandName: 'model',
      options: { action: 'status' },
    } as never);
    const text = JSON.stringify(res.embeds);
    assert.match(text, /FAST\*\* \(`NHE`\) → \*\*claude • sonnet\*\* — nhóm model nhẹ đang khóa quota/);
    assert.doesNotMatch(text, /dự phòng: `haiku`/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
