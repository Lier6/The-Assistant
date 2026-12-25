import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import type { CoreCliAdapter } from '../src/adapters/core-cli-adapter.ts';
import { TaskExecutionEngine } from '../src/orchestrator/execution-engine.ts';
import type { TheAssistantOrchestrator } from '../src/orchestrator/orchestrator.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createEngineHarness(input: {
  taskKind: string;
  autoTier?: string;
}) {
  const tmpDir = createTempDir('the-assistant-floor-');
  const store = new AssistantStore({ dbPath: path.join(tmpDir, 'test.db') });
  const logs: Array<{ level: string; eventType: string; message: string }> = [];
  const routeCalls: string[] = [];

  const mockCore = {
    async routeAuto() {
      return {
        ok: true,
        groupId: 'fast-low',
        provider: 'agy-cli',
        modelId: 'fast-model',
        effectiveTier: input.autoTier ?? 'fast',
        classification: {
          recommendedTier: input.autoTier ?? 'fast',
          taskKind: input.taskKind,
          score: 0.08,
          confidence: 0.85,
          reason: `tier=${input.autoTier ?? 'fast'} kind=${input.taskKind}`,
          signals: [],
        },
      };
    },
    async route(tier: string) {
      routeCalls.push(tier);
      return {
        ok: true,
        groupId: tier === 'medium' ? 'heavy-medium' : 'light-low',
        provider: 'agy-cli',
        modelId: tier === 'medium' ? 'medium-model' : 'low-model',
        effectiveTier: tier,
      };
    },
  } as unknown as CoreCliAdapter;

  const engine = new TaskExecutionEngine({
    store,
    orchestrator: {} as TheAssistantOrchestrator,
    adapterRegistry: new AdapterRegistry(),
    workdirPolicy: { defaultRoot: tmpDir, allowedRoots: [tmpDir] },
    coreAdapter: mockCore,
    onLog: (level, eventType, message) => logs.push({ level, eventType, message }),
  });

  return {
    engine,
    logs,
    routeCalls,
    cleanup() {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('resolveRoute bumps fast -> medium when allowEdits=true and taskKind is not simple_qa', async () => {
  const h = createEngineHarness({ taskKind: 'code_edit' });
  try {
    const decision = await h.engine.resolveRoute('auto', 1000, 'update helper', {
      allowEdits: true,
      hasAttachments: false,
    });
    assert.deepEqual(h.routeCalls, ['medium']);
    assert.equal(decision.effectiveTier, 'medium');
    assert.equal(decision.groupId, 'heavy-medium');
    assert.equal(decision.modelId, 'medium-model');
    assert.equal(decision.requestedTier, 'auto');
    assert.equal(decision.autoScore, 0.08);
    assert.equal(decision.autoConfidence, 0.85);
    assert.ok(h.logs.some((l) => l.eventType === 'COMPLEXITY_FLOOR_BUMP' && l.message.includes('fast->medium')));
  } finally {
    h.cleanup();
  }
});

test('resolveRoute keeps fast when allowEdits=true and taskKind is simple_qa without attachments', async () => {
  const h = createEngineHarness({ taskKind: 'simple_qa' });
  try {
    const decision = await h.engine.resolveRoute('auto', 1000, 'hello ping', {
      allowEdits: true,
      hasAttachments: false,
    });
    assert.deepEqual(h.routeCalls, []);
    assert.equal(decision.effectiveTier, 'fast');
    assert.equal(decision.groupId, 'fast-low');
    assert.equal(decision.modelId, 'fast-model');
  } finally {
    h.cleanup();
  }
});

test('resolveRoute bumps fast -> low when hasAttachments=true', async () => {
  const h = createEngineHarness({ taskKind: 'simple_qa' });
  try {
    const decision = await h.engine.resolveRoute('auto', 1000, 'check image', {
      allowEdits: false,
      hasAttachments: true,
    });
    assert.deepEqual(h.routeCalls, ['low']);
    assert.equal(decision.effectiveTier, 'low');
    assert.equal(decision.groupId, 'light-low');
    assert.equal(decision.modelId, 'low-model');
    assert.equal(decision.requestedTier, 'auto');
    assert.ok(h.logs.some((l) => l.eventType === 'COMPLEXITY_FLOOR_BUMP' && l.message.includes('fast->low')));
  } finally {
    h.cleanup();
  }
});
