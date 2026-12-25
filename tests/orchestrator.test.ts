import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterError, type WorkerAdapter, type WorkerHandoff } from '../src/adapters/types.ts';
import type { HandoffCardInput, HitlNotifier } from '../src/discord/index.ts';
import { TheAssistantOrchestrator } from '../src/orchestrator/index.ts';
import { PolicyGate } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

function mockWorker(fn: () => Promise<WorkerHandoff> | WorkerHandoff): WorkerAdapter {
  return {
    name: 'mock-worker',
    async execute() {
      const handoff = await fn();
      return { adapter: 'mock-worker', handoff, exitCode: 0, durationMs: 5 };
    },
  };
}

function mockNotifier(shouldFail = false): { notifier: HitlNotifier; cards: HandoffCardInput[] } {
  const cards: HandoffCardInput[] = [];
  const notifier: HitlNotifier = {
    async sendHandoffCard(card) {
      if (shouldFail) {
        throw new Error('Discord API unreachable');
      }
      cards.push(card);
      return { channelId: '123456789012345678', messageId: `msg_${cards.length}` };
    },
  };
  return { notifier, cards };
}

test('Orchestrator auto-approves LOW risk flow and persists in SQLite', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const { notifier, cards } = mockNotifier();
    const orch = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate(),
      hitlNotifier: notifier,
    });
    const run = store.createRun({ taskTitle: 'Refactor util', workerName: 'mock-worker' });

    const outcome = await orch.runStep({
      runId: run.id,
      worker: mockWorker(() => ({
        schemaVersion: 1,
        source: 'mock-worker',
        status: 'ok',
        summary: 'Clean refactor in src/util.ts',
        touchedFiles: ['src/util.ts'],
        commands: ['npm test'],
        actions: [{ kind: 'edit', target: 'src/util.ts' }],
        verifyStatus: 'PASS',
        done: true,
      })),
      task: { runId: run.id, prompt: 'refactor' },
    });

    assert.equal(outcome.outcome, 'auto_approved');
    assert.equal(outcome.riskLevel, 'LOW');
    assert.equal(cards.length, 0);
    assert.equal(store.getRun(run.id)?.status, 'completed');
    assert.equal(store.listPendingHitl().length, 0);
    assert.equal(store.listHandoffs(run.id).length, 1);
  } finally {
    store.close();
  }
});

test('Orchestrator stops HIGH risk flow for Discord HITL and resolves idempotently', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const { notifier, cards } = mockNotifier();
    const orch = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate(),
      hitlNotifier: notifier,
    });
    const run = store.createRun({ taskTitle: 'Sensitive update', workerName: 'mock-worker' });

    const outcome = await orch.runStep({
      runId: run.id,
      worker: mockWorker(() => ({
        schemaVersion: 1,
        source: 'mock-worker',
        status: 'ok',
        summary: 'Update .env and push to main',
        touchedFiles: ['.env'],
        commands: ['git push origin main'],
        actions: [{ kind: 'edit', target: '.env' }],
        targetBranch: 'main',
        verifyStatus: 'PASS',
      })),
      task: { runId: run.id, prompt: 'push' },
    });

    assert.equal(outcome.outcome, 'hitl_required');
    assert.equal(outcome.notified, true);
    assert.equal(cards.length, 1);
    assert.equal(store.getRun(run.id)?.status, 'waiting_hitl');

    const firstResolve = await orch.handleHitlDecision({
      hitlId: outcome.hitlId,
      action: 'approve',
      userId: '987654321098765432',
      username: 'owner',
      interactionId: 'i1',
      interactionToken: 't1',
    });
    assert.deepEqual(firstResolve, { accepted: true, decision: 'approved' });
    assert.equal(store.getRun(run.id)?.status, 'approved');

    // Second click on same HITL item must be rejected fail-closed.
    const dupResolve = await orch.handleHitlDecision({
      hitlId: outcome.hitlId,
      action: 'reject',
      userId: '987654321098765432',
      interactionId: 'i2',
      interactionToken: 't2',
    });
    assert.equal(dupResolve.accepted, false);
    assert.equal(dupResolve.reason, 'HITL_NOT_PENDING');
  } finally {
    store.close();
  }
});

test('Orchestrator pauses for HITL on 3 consecutive worker errors including invalid JSON', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const { notifier, cards } = mockNotifier();
    const orch = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate({ maxConsecutiveErrors: 3 }),
      hitlNotifier: notifier,
    });
    const run = store.createRun({ taskTitle: 'Flaky task', workerName: 'mock-worker' });
    const failingWorker = mockWorker(() => {
      throw new AdapterError('INVALID_JSON', 'Malformed handoff JSON');
    });

    const step1 = await orch.runStep({ runId: run.id, worker: failingWorker, task: { runId: run.id, prompt: '1' } });
    assert.equal(step1.outcome, 'step_failed');
    assert.equal(step1.consecutiveErrors, 1);
    assert.equal(cards.length, 0);

    const step2 = await orch.runStep({ runId: run.id, worker: failingWorker, task: { runId: run.id, prompt: '2' } });
    assert.equal(step2.outcome, 'step_failed');
    assert.equal(step2.consecutiveErrors, 2);
    assert.equal(cards.length, 0);

    const step3 = await orch.runStep({ runId: run.id, worker: failingWorker, task: { runId: run.id, prompt: '3' } });
    assert.equal(step3.outcome, 'hitl_required');
    assert.equal(step3.consecutiveErrors, 3);
    assert.equal(cards.length, 1);
    assert.equal(store.getRun(run.id)?.status, 'waiting_hitl');
  } finally {
    store.close();
  }
});

test('Orchestrator stays fail-closed in waiting_hitl when Discord notifier throws and persists on disk', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'the-assistant-test-'));
  const dbPath = path.join(tempDir, 'state.sqlite');
  const logDir = path.join(tempDir, 'logs');
  try {
    const store = new AssistantStore({ dbPath });
    const { notifier } = mockNotifier(true);
    const orch = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate(),
      hitlNotifier: notifier,
      logDir,
    });
    const run = store.createRun({ taskTitle: 'Offline notify test', workerName: 'mock-worker' });

    const outcome = await orch.runStep({
      runId: run.id,
      worker: mockWorker(() => ({
        schemaVersion: 1,
        source: 'mock-worker',
        status: 'ok',
        summary: 'Remove temp file',
        touchedFiles: [],
        commands: ['rm -rf /tmp/foo'],
        actions: [{ kind: 'delete', target: '/tmp/foo' }],
        verifyStatus: 'PASS',
      })),
      task: { runId: run.id, prompt: 'cleanup' },
    });

    assert.equal(outcome.outcome, 'hitl_required');
    assert.equal(outcome.notified, false);
    assert.equal(store.getRun(run.id)?.status, 'waiting_hitl');
    store.close();

    // Reopen from disk to confirm persistence.
    const reopened = new AssistantStore({ dbPath });
    assert.equal(reopened.listPendingHitl().length, 1);
    assert.equal(reopened.getRun(run.id)?.status, 'waiting_hitl');
    reopened.close();
    assert.ok(fs.existsSync(path.join(logDir, 'orchestrator.jsonl')));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('CLI check-env fails closed with exit code 2 when Discord env vars are missing', () => {
  const entry = path.resolve(import.meta.dirname, '..', 'bin', 'the-assistant.ts');
  const res = spawnSync(process.execPath, [entry, 'check-env', '--json'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
  });
  assert.equal(res.status, 2);
  const parsed = JSON.parse(res.stdout) as { ok: boolean; error: { code: string } };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, 'MISSING_ENV');

  const helpOut = execFileSync(process.execPath, [entry, '--help'], { encoding: 'utf8' });
  assert.ok(helpOut.includes('the-assistant'));
});
