import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { WorkerAdapter } from '../src/adapters/types.ts';
import type { DiscordMessagePayload } from '../src/discord/cards.ts';
import {
  TheAssistantOrchestrator,
  SingleFlightTaskQueue,
  TaskExecutionEngine,
} from '../src/orchestrator/index.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { PolicyGate, loadWorkdirPolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

function createTestHarness(opts: {
  workdir: string;
  adapter: WorkerAdapter;
  checkUsage?: () => Promise<{ buckets: Array<{ bucket: string; remainingPercent: number }> }>;
}) {
  const dbPath = path.join(opts.workdir, 'test.sqlite');
  const logDir = path.join(opts.workdir, 'logs');
  const store = new AssistantStore({ dbPath });
  const workdirPolicy = loadWorkdirPolicy(
    { THE_ASSISTANT_WORKDIR: opts.workdir },
    { requireDefaultWorkdir: true },
  );
  const postedMessages: Array<{ channelId: string; messageId: string; payload: unknown }> = [];
  const editedMessages: Array<{ channelId: string; messageId: string; payload: DiscordMessagePayload }> = [];
  const hitlCards: Array<{ hitlId: string; runId: string }> = [];
  const sentTexts: string[] = [];
  let nextMsgId = 1;

  const notifier = {
    async sendHandoffCard(card: { hitlId: string; runId: string }) {
      hitlCards.push({ hitlId: card.hitlId, runId: card.runId });
      return { channelId: '123456789012345678', messageId: `hitl_msg_${hitlCards.length}` };
    },
    async sendMessageToChannel(channelId: string, payload: unknown) {
      const messageId = `prog_msg_${nextMsgId++}`;
      postedMessages.push({ channelId, messageId, payload });
      return { channelId, messageId };
    },
    async editChannelMessage(channelId: string, messageId: string, payload: DiscordMessagePayload) {
      editedMessages.push({ channelId, messageId, payload });
      return true;
    },
    async sendChannelMessage(...args: unknown[]) {
      sentTexts.push(JSON.stringify(args));
      return true;
    },
  };

  const registry = new AdapterRegistry({
    adapters: {
      agy: opts.adapter,
    },
  });

  let taskQueue!: SingleFlightTaskQueue;
  const orchestrator = new TheAssistantOrchestrator({
    store,
    policyGate: new PolicyGate(),
    hitlNotifier: notifier,
    logDir,
    onHitlStateChange: (runId, state, note) => {
      taskQueue.handleHitlOutcome(runId, state, note);
    },
  });

  const engine = new TaskExecutionEngine({
    store,
    orchestrator,
    adapterRegistry: registry,
    workdirPolicy,
    agyCliBin: 'agy',
    skipBinaryExistsCheck: true,
  });

  taskQueue = new SingleFlightTaskQueue({
    store,
    engine,
    workdirPolicy,
    notifier,
    defaultChannelId: '123456789012345678',
    ...(opts.checkUsage ? { checkUsage: opts.checkUsage as never } : {}),
  });

  return { store, orchestrator, taskQueue, postedMessages, editedMessages, hitlCards, sentTexts };
}

test('HITL approve after consecutive execution errors (hitl_enqueued_errors) re-queues and completes task', async () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-hitl-resume-err-'));
  let attempts = 0;

  const adapter: WorkerAdapter = {
    name: 'agy-cli',
    async execute() {
      attempts += 1;
      if (attempts <= 2) {
        throw new Error(`Simulated worker crash #${attempts}`);
      }
      return {
        adapter: 'agy-cli',
        exitCode: 0,
        durationMs: 5,
        handoff: {
          schemaVersion: 1,
          source: 'agy-cli',
          status: 'ok',
          summary: 'Recovered on retry',
          touchedFiles: [],
          commands: [],
          actions: [],
          verifyStatus: 'PASS',
          done: true,
        },
      };
    },
  };

  const h = createTestHarness({ workdir, adapter });
  try {
    h.taskQueue.start();
    const task = h.taskQueue.enqueueFromCommand({
      prompt: 'Check service health',
      source: 'discord',
      requestedBy: 'user_1',
      channelId: '123456789012345678',
    });

    await h.taskQueue.waitForIdle();
    const runId = h.store.getTask(task.id)!.runId!;
    assert.equal(attempts, 1);
    assert.equal(h.store.getTask(task.id)?.status, 'failed');

    // Trigger 2nd consecutive error on the same run so orchestrator enqueues hitl_enqueued_errors.
    const step2 = await h.orchestrator.runStep({
      runId,
      worker: adapter,
      task: {
        runId,
        prompt: 'Check service health',
        cwd: workdir,
        tier: 'medium',
        mode: 'plan',
        allowEdits: false,
      },
    });
    assert.equal(step2.outcome, 'hitl_required');
    assert.equal(attempts, 2);
    h.store.updateTaskStatus(task.id, 'waiting_hitl', { resultSummary: 'Waiting HITL' });

    const pending = h.store.listPendingHitl();
    assert.equal(pending.length, 1);
    const decision = await h.orchestrator.handleHitlDecision({
      hitlId: pending[0].id,
      action: 'approve',
      userId: '987654321098765432',
      username: 'owner',
      interactionId: 'int_err',
      interactionToken: 'tok_err',
    });
    assert.equal(decision.accepted, true);

    await h.taskQueue.waitForIdle();
    assert.equal(attempts, 3);
    assert.equal(h.store.getTask(task.id)?.status, 'completed');
    assert.equal(h.store.countTasksByStatus().waiting_hitl, 0);
    assert.equal(h.store.listPendingHitl().length, 0);
  } finally {
    await h.taskQueue.stop();
    h.store.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test('HITL approve on error handoff re-queues task and executes again; progress card is reused', async () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-hitl-resume-err2-'));
  let attempts = 0;

  const adapter: WorkerAdapter = {
    name: 'agy-cli',
    async execute() {
      attempts += 1;
      if (attempts === 1) {
        return {
          adapter: 'agy-cli',
          exitCode: 0,
          durationMs: 5,
          handoff: {
            schemaVersion: 1,
            source: 'agy-cli',
            status: 'error',
            summary: 'Missing or malformed handoff payload (fail-closed)',
            touchedFiles: [],
            commands: [],
            actions: [],
            verifyStatus: 'FAIL',
            done: false,
          },
        };
      }
      return {
        adapter: 'agy-cli',
        exitCode: 0,
        durationMs: 5,
        handoff: {
          schemaVersion: 1,
          source: 'agy-cli',
          status: 'ok',
          summary: 'Completed after HITL approve',
          touchedFiles: [],
          commands: [],
          actions: [],
          verifyStatus: 'PASS',
          done: true,
        },
      };
    },
  };

  const h = createTestHarness({ workdir, adapter });
  try {
    h.taskQueue.start();
    const task = h.taskQueue.enqueueFromCommand({
      prompt: 'Check demo-shop',
      source: 'discord',
      requestedBy: 'user_1',
      channelId: '123456789012345678',
    });

    await h.taskQueue.waitForIdle();
    assert.equal(attempts, 1);
    assert.equal(h.store.getTask(task.id)?.status, 'waiting_hitl');
    const pending = h.store.listPendingHitl();
    assert.equal(pending.length, 1);
    const initialCardCount = h.postedMessages.length;
    assert.equal(initialCardCount, 1);

    const decision = await h.orchestrator.handleHitlDecision({
      hitlId: pending[0].id,
      action: 'approve',
      userId: '987654321098765432',
      username: 'owner',
      interactionId: 'int_1',
      interactionToken: 'tok_1',
    });
    assert.equal(decision.accepted, true);

    await h.taskQueue.waitForIdle();
    assert.equal(attempts, 2);
    assert.equal(h.store.getTask(task.id)?.status, 'completed');
    assert.equal(h.store.countTasksByStatus().waiting_hitl, 0);
    assert.equal(h.store.listPendingHitl().length, 0);
    // Reused the existing progress card instead of posting a duplicate.
    assert.equal(h.postedMessages.length, initialCardCount);
    const lastEdit = h.editedMessages[h.editedMessages.length - 1];
    assert.ok(lastEdit);
    assert.match(String(lastEdit.payload.embeds?.[0]?.title ?? ''), /TASK COMPLETED/);
  } finally {
    await h.taskQueue.stop();
    h.store.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test('HITL approve on completed HIGH-risk handoff marks task completed without re-running', async () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-hitl-high-ok-'));
  let attempts = 0;

  const adapter: WorkerAdapter = {
    name: 'agy-cli',
    async execute() {
      attempts += 1;
      return {
        adapter: 'agy-cli',
        exitCode: 0,
        durationMs: 5,
        handoff: {
          schemaVersion: 1,
          source: 'agy-cli',
          status: 'ok',
          summary: 'git push origin main',
          touchedFiles: ['.env'],
          commands: ['git push origin main'],
          actions: [],
          verifyStatus: 'PASS',
          done: true,
        },
      };
    },
  };

  const h = createTestHarness({ workdir, adapter });
  try {
    h.taskQueue.start();
    const task = h.taskQueue.enqueueFromCommand({
      prompt: 'HIGH_RISK deploy',
      source: 'discord',
      requestedBy: 'user_1',
      channelId: '123456789012345678',
    });

    await h.taskQueue.waitForIdle();
    assert.equal(attempts, 1);
    assert.equal(h.store.getTask(task.id)?.status, 'waiting_hitl');
    const pending = h.store.listPendingHitl();
    assert.equal(pending.length, 1);

    const decision = await h.orchestrator.handleHitlDecision({
      hitlId: pending[0].id,
      action: 'approve',
      userId: '987654321098765432',
      username: 'owner',
      interactionId: 'int_2',
      interactionToken: 'tok_2',
    });
    assert.equal(decision.accepted, true);

    await h.taskQueue.waitForIdle();
    assert.equal(attempts, 1);
    assert.equal(h.store.getTask(task.id)?.status, 'completed');
    assert.equal(h.store.countTasksByStatus().waiting_hitl, 0);
    assert.equal(h.store.listPendingHitl().length, 0);
    const lastEdit = h.editedMessages[h.editedMessages.length - 1];
    assert.ok(lastEdit);
    assert.match(String(lastEdit.payload.embeds?.[0]?.title ?? ''), /TASK COMPLETED/);
  } finally {
    await h.taskQueue.stop();
    h.store.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test('HITL approve race during checkUsage() after execution does not leave task stuck in waiting_hitl', async () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-hitl-race-'));
  let attempts = 0;
  let usageCalls = 0;
  let h!: ReturnType<typeof createTestHarness>;

  const adapter: WorkerAdapter = {
    name: 'agy-cli',
    async execute() {
      attempts += 1;
      if (attempts === 1) {
        return {
          adapter: 'agy-cli',
          exitCode: 0,
          durationMs: 5,
          handoff: {
            schemaVersion: 1,
            source: 'agy-cli',
            status: 'error',
            summary: 'Transient failure needing retry',
            touchedFiles: [],
            commands: [],
            actions: [],
            verifyStatus: 'FAIL',
            done: false,
          },
        };
      }
      return {
        adapter: 'agy-cli',
        exitCode: 0,
        durationMs: 5,
        handoff: {
          schemaVersion: 1,
          source: 'agy-cli',
          status: 'ok',
          summary: 'Succeeded after race-free re-queue',
          touchedFiles: [],
          commands: [],
          actions: [],
          verifyStatus: 'PASS',
          done: true,
        },
      };
    },
  };

  h = createTestHarness({
    workdir,
    adapter,
    checkUsage: async () => {
      usageCalls += 1;
      // On the usageAfter call of attempt #1, resolve the open HITL card while task.status is still 'running'.
      if (usageCalls === 2) {
        const pending = h.store.listPendingHitl();
        if (pending.length > 0) {
          await h.orchestrator.handleHitlDecision({
            hitlId: pending[0].id,
            action: 'approve',
            userId: '987654321098765432',
            username: 'owner',
            interactionId: 'int_race',
            interactionToken: 'tok_race',
          });
        }
      }
      return { buckets: [{ bucket: 'gemini_5h', remainingPercent: 80 }] };
    },
  });

  try {
    const project = h.store.upsertProject({
      name: 'race-proj',
      discordChannelId: '123456789012345678',
      workdir,
    });
    assert.ok(project.id);

    h.taskQueue.start();
    const task = h.taskQueue.enqueueFromCommand({
      prompt: 'Run race test',
      source: 'discord',
      requestedBy: 'user_1',
      channelId: '123456789012345678',
    });

    await h.taskQueue.waitForIdle();
    assert.equal(attempts, 2);
    assert.equal(h.store.getTask(task.id)?.status, 'completed');
    assert.equal(h.store.countTasksByStatus().waiting_hitl, 0);
    assert.equal(h.store.listPendingHitl().length, 0);
  } finally {
    await h.taskQueue.stop();
    h.store.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test('Startup reconciliation resolves orphaned waiting_hitl tasks while keeping active pending HITL tasks intact', async () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-hitl-reconcile-'));
  const adapter: WorkerAdapter = {
    name: 'agy-cli',
    async execute() {
      return {
        adapter: 'agy-cli',
        exitCode: 0,
        durationMs: 5,
        handoff: {
          schemaVersion: 1,
          source: 'agy-cli',
          status: 'ok',
          summary: 'noop',
          touchedFiles: [],
          commands: [],
          actions: [],
          verifyStatus: 'PASS',
          done: true,
        },
      };
    },
  };

  const h = createTestHarness({ workdir, adapter });
  try {
    // 1) Orphaned: HITL approved on error/incomplete run -> failed
    const rErr = h.store.createRun({ taskTitle: 'err-run', workerName: 'agy' });
    const hErr = h.store.recordHandoff({
      runId: rErr.id,
      summary: 'Worker execution error: boom',
      riskLevel: 'HIGH',
      decision: 'hitl_required',
      reasons: ['error'],
      payload: { error: 'boom', worker: 'agy' },
    });
    const hitlErr = h.store.enqueueHitl({ runId: rErr.id, handoffId: hErr.id, reason: 'error' });
    h.store.resolveHitl(hitlErr.id, 'approved', 'owner');
    const tErr = h.store.enqueueTask({ prompt: 'orphan err', workdir, source: 'discord', requestedBy: 'owner' });
    h.store.attachTaskRun(tErr.id, rErr.id);
    h.store.updateTaskStatus(tErr.id, 'waiting_hitl');

    // 2) Orphaned: HITL approved on completed HIGH-risk handoff -> completed
    const rDone = h.store.createRun({ taskTitle: 'done-run', workerName: 'agy' });
    const hDone = h.store.recordHandoff({
      runId: rDone.id,
      summary: 'Completed HIGH risk',
      riskLevel: 'HIGH',
      decision: 'hitl_required',
      reasons: ['policy'],
      payload: { status: 'ok', summary: 'ok', verifyStatus: 'PASS', done: true },
    });
    const hitlDone = h.store.enqueueHitl({ runId: rDone.id, handoffId: hDone.id, reason: 'policy' });
    h.store.resolveHitl(hitlDone.id, 'approved', 'owner');
    const tDone = h.store.enqueueTask({ prompt: 'orphan done', workdir, source: 'discord', requestedBy: 'owner' });
    h.store.attachTaskRun(tDone.id, rDone.id);
    h.store.updateTaskStatus(tDone.id, 'waiting_hitl');

    // 3) Orphaned: no HITL item at all (null runId) -> failed
    const tNoHitl = h.store.enqueueTask({ prompt: 'orphan no hitl', workdir, source: 'discord', requestedBy: 'owner' });
    h.store.updateTaskStatus(tNoHitl.id, 'waiting_hitl');

    // 4) Active: pending HITL item exists -> stays waiting_hitl
    const rActive = h.store.createRun({ taskTitle: 'active-run', workerName: 'agy' });
    const hActive = h.store.recordHandoff({
      runId: rActive.id,
      summary: 'Waiting human',
      riskLevel: 'HIGH',
      decision: 'hitl_required',
      reasons: ['policy'],
      payload: { status: 'ok', summary: 'ok', verifyStatus: 'PASS', done: true },
    });
    h.store.enqueueHitl({ runId: rActive.id, handoffId: hActive.id, reason: 'policy' });
    const tActive = h.store.enqueueTask({ prompt: 'active hitl', workdir, source: 'discord', requestedBy: 'owner' });
    h.store.attachTaskRun(tActive.id, rActive.id);
    h.store.updateTaskStatus(tActive.id, 'waiting_hitl');

    assert.equal(h.store.countTasksByStatus().waiting_hitl, 4);

    h.taskQueue.start();
    await h.taskQueue.waitForIdle();

    assert.equal(h.store.getTask(tErr.id)?.status, 'failed');
    assert.equal(h.store.getTask(tDone.id)?.status, 'completed');
    assert.equal(h.store.getTask(tNoHitl.id)?.status, 'failed');
    assert.equal(h.store.getTask(tActive.id)?.status, 'waiting_hitl');
    assert.equal(h.store.countTasksByStatus().waiting_hitl, 1);
    assert.equal(h.store.listPendingHitl().length, 1);
  } finally {
    await h.taskQueue.stop();
    h.store.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

for (const early of [false, true]) {
  test(`HITL reject ${early ? 'before the reply is sent' : 'from the card'} keeps the work and shows cancelled`, async () => {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-hitl-reject-'));
    let usageCalls = 0;
    let h!: ReturnType<typeof createTestHarness>;
    const adapter: WorkerAdapter = {
      name: 'agy-cli',
      async execute() {
        return {
          adapter: 'agy-cli',
          exitCode: 0,
          durationMs: 5,
          handoff: {
            schemaVersion: 1,
            source: 'agy-cli',
            status: 'ok',
            summary: 'git push origin main',
            reply: 'REPLY_BODY_MARKER',
            touchedFiles: ['.env'],
            commands: ['git push origin main'],
            actions: [],
            verifyStatus: 'PASS',
            done: true,
          },
        };
      },
    };
    const reject = () =>
      h.orchestrator.handleHitlDecision({
        hitlId: h.store.listPendingHitl()[0].id,
        action: 'reject',
        userId: '987654321098765432',
        username: 'owner',
        interactionId: 'int_reject',
        interactionToken: 'tok_reject',
      });
    h = createTestHarness({
      workdir,
      adapter,
      checkUsage: async () => {
        usageCalls += 1;
        if (early && usageCalls === 2 && h.store.listPendingHitl().length > 0) await reject();
        return { buckets: [{ bucket: 'gemini_5h', remainingPercent: 80 }] };
      },
    });

    try {
      h.taskQueue.start();
      const task = h.taskQueue.enqueueFromCommand({
        prompt: 'HIGH_RISK deploy',
        source: 'discord:thread',
        requestedBy: 'user_1',
        channelId: '123456789012345678',
        threadId: '223456789012345678',
      });
      await h.taskQueue.waitForIdle();
      if (!early) await reject();
      await h.taskQueue.waitForIdle();

      assert.equal(h.store.getTask(task.id)?.status, 'failed');
      const sent = JSON.stringify([h.sentTexts, h.postedMessages]);
      assert.equal(sent.split('REPLY_BODY_MARKER').length - 1 >= 1, true);
      if (!early) {
        const lastEdit = h.editedMessages.at(-1)!.payload;
        assert.match(String(lastEdit.embeds?.[0]?.title ?? ''), /CANCELLED/);
        assert.match(JSON.stringify(lastEdit), /git push origin main/);
      }
    } finally {
      await h.taskQueue.stop();
      h.store.close();
      fs.rmSync(workdir, { recursive: true, force: true });
    }
  });
}
