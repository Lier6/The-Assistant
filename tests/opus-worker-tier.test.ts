import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import type { CoreCliAdapter } from '../src/core/index.ts';
import { TheAssistantOrchestrator, TaskExecutionEngine } from '../src/orchestrator/index.ts';
import { PolicyGate, loadWorkdirPolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

const handoffJson = (summary: string) => ({
  schemaVersion: 1 as const,
  source: 'claude-code-cli',
  status: 'ok' as const,
  summary,
  touchedFiles: [],
  commands: [],
  actions: [],
  verifyStatus: 'PASS' as const,
  done: true,
});

async function workerModel(workerTier: 'low' | 'medium'): Promise<string | undefined> {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ca-opus-worker-')));
  const store = new AssistantStore({ dbPath: ':memory:' });
  const calls: Array<{ mode?: string; model?: string }> = [];
  try {
    const route = {
      ok: true,
      groupId: 'claude-opus',
      provider: 'claude-cli',
      modelId: 'claude-heavy-high',
      effectiveTier: 'high',
    };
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
              calls.push({ mode: task.mode, model: task.model });
              return {
                adapter: 'claude-code-cli',
                exitCode: 0,
                durationMs: 5,
                handoff: handoffJson('Blueprint: update src/router.ts'),
              };
            },
          },
        },
      }),
      workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: tmpDir }),
      coreAdapter: {
        async routeAuto() {
          return {
            ...route,
            decomposition: { shouldDecompose: false, workerTier, coordinatorTier: 'high' },
          };
        },
        async route(tier: string) {
          return { ...route, effectiveTier: tier, provider: 'agy-cli', modelId: 'series-4-beta-low' };
        },
      } as unknown as CoreCliAdapter,
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });

    await engine.executeTask({
      prompt: 'Refactor router',
      workdir: tmpDir,
      mode: 'turbo',
      allowEdits: true,
      tier: 'auto',
      harness: 'claude',
    });

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.mode, 'plan');
    return calls[1]?.model;
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('An Opus plan delegates light work to Haiku', async () => {
  assert.equal(await workerModel('low'), 'claude-light-low');
});

test('An Opus plan delegates medium work to Sonnet', async () => {
  assert.equal(await workerModel('medium'), 'claude-heavy-medium');
});
