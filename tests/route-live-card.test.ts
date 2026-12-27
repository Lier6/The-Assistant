import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterRegistry, type CoreCliAdapter } from '../src/adapters/index.ts';
import { TaskExecutionEngine } from '../src/orchestrator/execution-engine.ts';
import { PolicyGate } from '../src/policy/index.ts';
import { TheAssistantOrchestrator } from '../src/orchestrator/orchestrator.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

test('onRouteResolved fires with resolved tier and model before worker execute runs', async () => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ta-route-live-')));
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const order: string[] = [];
    const resolvedEvents: Array<{
      requestedTier?: string;
      effectiveTier: string;
      modelId?: string;
      workerName: string;
    }> = [];

    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate(),
    });
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      workdirPolicy: { allowedRoots: [tmpDir], defaultWorkdir: tmpDir },
      coreAdapter: {
        async routeAuto() {
          return {
            ok: true,
            groupId: 'gemini-helium',
            provider: 'agy-cli',
            modelId: 'Gemini Helium (Medium)',
            effectiveTier: 'medium',
          };
        },
        async route(tier: string) {
          return {
            ok: true,
            groupId: 'gemini-helium',
            provider: 'agy-cli',
            modelId: 'Gemini Helium (Medium)',
            effectiveTier: tier,
          };
        },
      } as unknown as CoreCliAdapter,
      adapterRegistry: new AdapterRegistry({
        adapters: {
          agy: {
            name: 'agy-cli',
            async execute(task) {
              order.push('execute');
              return {
                adapter: 'agy-cli',
                exitCode: 0,
                durationMs: 1,
                resolvedModel: task.model,
                handoff: {
                  summary: 'ok',
                  reply: 'ok',
                  status: 'ok',
                  verifyStatus: 'SKIPPED',
                  touchedFiles: [],
                  commands: [],
                  actions: [],
                },
              };
            },
          },
        },
      }),
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });

    await engine.executeTask({
      prompt: 'Check status',
      workdir: tmpDir,
      mode: 'plan',
      allowEdits: false,
      tier: 'auto',
      onRouteResolved: ({ routeDecision, workerName }) => {
        order.push('route_resolved');
        resolvedEvents.push({
          requestedTier: routeDecision.requestedTier,
          effectiveTier: routeDecision.effectiveTier,
          modelId: routeDecision.modelId,
          workerName,
        });
      },
    });

    assert.ok(resolvedEvents.length >= 1);
    assert.equal(order[0], 'route_resolved');
    assert.ok(order.indexOf('route_resolved') < order.indexOf('execute'));
    assert.equal(resolvedEvents[0]?.workerName, 'agy-cli');
    assert.equal(resolvedEvents[0]?.modelId, 'Gemini Helium (Medium)');
    assert.equal(resolvedEvents[0]?.effectiveTier, 'medium');
    assert.equal(resolvedEvents[0]?.requestedTier, 'auto');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
