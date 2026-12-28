import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AdapterError } from '../src/adapters/types.ts';
import { loadFeatureConfig } from '../src/orchestrator/features.ts';
import { MAX_QUOTA_RESUMES, planQuotaResume } from '../src/orchestrator/quota-resume.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { loadWorkdirPolicy } from '../src/policy/workdir.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

const HOUR = 3_600_000;
const settle = () => new Promise((r) => setTimeout(r, 40));

interface EngineInput {
  prompt: string;
  onRunCreated?: (id: string) => void;
}

function setup(execute: (input: EngineInput, store: AssistantStore, call: number) => Promise<unknown>, maxWaitMs = 6 * HOUR) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-quota-'));
  const store = new AssistantStore({ dbPath: ':memory:' });
  const clock = { now: Date.now() };
  const started: string[] = [];
  const options = {
    store,
    engine: {
      executeTask(input: EngineInput) {
        started.push(input.prompt);
        return execute(input, store, started.length);
      },
    } as never,
    workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: root }),
    nowFn: () => clock.now,
    quotaResumeMaxWaitMs: maxWaitMs,
  };
  const queue = new SingleFlightTaskQueue(options);
  const cool = (untilMs: number, groupId = 'g', provider = 'agy-cli') =>
    store.setCooldown({ groupId, provider, reason: 'quota_exhausted', cooldownUntilMs: untilMs, nowMs: clock.now });
  const add = (prompt: string, mode: 'plan' | 'turbo' = 'plan') =>
    queue.enqueueFromCommand({ prompt, workdir: root, mode, source: 'discord', requestedBy: 'u' });
  const close = async () => {
    await queue.stop();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { store, queue, clock, started, cool, add, close, options };
}

const exhausted = () => Promise.reject(new AdapterError('QUOTA_EXHAUSTED', 'No eligible model group'));

test('planQuotaResume waits for the soonest usable reset and refuses unsafe or endless reruns', () => {
  const base = {
    maxWaitMs: 6 * HOUR, nowMs: 0, previousResumes: 0, harness: 'auto' as const, editsMayHaveRun: false,
    cooldowns: [
      { provider: 'claude-cli', cooldownUntilMs: 5 * HOUR },
      { provider: 'agy-cli', cooldownUntilMs: HOUR },
    ],
  };
  assert.equal(planQuotaResume(base), HOUR + 30_000);
  assert.equal(planQuotaResume({ ...base, harness: 'claude' }), 5 * HOUR + 30_000);
  assert.equal(planQuotaResume({ ...base, harness: 'codex' }), null);
  assert.equal(planQuotaResume({ ...base, editsMayHaveRun: true }), null);
  assert.equal(planQuotaResume({ ...base, previousResumes: MAX_QUOTA_RESUMES }), null);
  assert.equal(planQuotaResume({ ...base, maxWaitMs: 0 }), null);
  assert.equal(planQuotaResume({ ...base, maxWaitMs: HOUR / 2 }), null);
  assert.equal(planQuotaResume({ ...base, cooldowns: [] }), null);
});

test('a task with no model left waits for the reset, lets others run, then runs again', async () => {
  const t = setup((input, _store, call) => (input.prompt === 'p1' && call === 1 ? exhausted() : Promise.reject(new Error('ran'))));
  try {
    t.cool(t.clock.now + HOUR);
    t.queue.start();
    const task = t.add('p1');
    await settle();
    const parked = t.store.getTask(task.id)!;
    assert.equal(parked.status, 'queued');
    assert.equal(parked.quotaResumes, 1);
    assert.equal(parked.resumeAfterMs, t.clock.now + HOUR + 30_000);
    assert.match(t.queue.formatStatusSummary(), /Waiting for quota reset/);

    t.add('p2');
    await settle();
    assert.deepEqual(t.started, ['p1', 'p2'], 'the parked task neither runs early nor blocks p2');

    t.clock.now += HOUR + 31_000;
    t.queue.kick();
    await settle();
    assert.deepEqual(t.started, ['p1', 'p2', 'p1']);
    assert.equal(t.store.getTask(task.id)!.resumeAfterMs, null);
  } finally {
    await t.close();
  }
});

test('the reset timer alone restarts a parked task, also after a daemon restart', async () => {
  const t = setup(() => Promise.reject(new Error('ran')));
  try {
    const task = t.add('p1');
    t.store.claimNextQueuedTask();
    t.store.parkTaskForQuota(task.id, Date.now() + 120, 'quota');
    const restarted = new SingleFlightTaskQueue({ ...t.options, nowFn: () => Date.now() });
    restarted.start();
    await settle();
    assert.deepEqual(t.started, []);
    const deadline = Date.now() + 5000;
    while (t.started.length === 0 && Date.now() < deadline) await settle();
    assert.deepEqual(t.started, ['p1']);
    await restarted.stop();
  } finally {
    await t.close();
  }
});

test('a reset that lands right after the dispatcher scan still restarts the task', async () => {
  const t = setup(() => Promise.reject(new Error('ran')));
  try {
    const task = t.add('p1');
    t.store.claimNextQueuedTask();
    t.store.parkTaskForQuota(task.id, t.clock.now + 5, 'quota');
    const claim = t.store.claimNextQueuedTask.bind(t.store);
    t.store.claimNextQueuedTask = (...args) => {
      const claimed = claim(...args);
      t.clock.now += 5;
      return claimed;
    };
    t.queue.start();
    const deadline = Date.now() + 5000;
    while (t.started.length === 0 && Date.now() < deadline) await settle();
    assert.deepEqual(t.started, ['p1']);
  } finally {
    await t.close();
  }
});

test('a turbo run that already started fails instead of rerunning; a plan run may wait', async () => {
  const t = setup((input, store) => {
    const run = store.createRun({ taskTitle: input.prompt, workerName: 'w' });
    input.onRunCreated?.(run.id);
    return Promise.resolve({
      dryRun: false, runId: run.id, workerName: 'w', mode: 'plan', fallbackUsed: false,
      routeDecision: { groupId: 'g', effectiveTier: 'low' },
      stepOutcome: { outcome: 'step_failed', error: 'quota', consecutiveErrors: 1 },
    });
  });
  try {
    t.cool(t.clock.now + HOUR);
    t.queue.start();
    const turbo = t.add('edit', 'turbo');
    const plan = t.add('read', 'plan');
    await settle();
    assert.equal(t.store.getTask(turbo.id)!.status, 'failed');
    assert.equal(t.store.getTask(plan.id)!.status, 'queued');
    assert.equal(t.store.getTask(plan.id)!.runId, null);
  } finally {
    await t.close();
  }
});

test('Stop cancels a parked task, and the feature can be turned off', async () => {
  const t = setup(exhausted);
  const off = setup(exhausted, 0);
  try {
    for (const s of [t, off]) {
      s.cool(s.clock.now + HOUR);
      s.queue.start();
    }
    const task = t.add('p1');
    const failed = off.add('p1');
    await settle();
    assert.equal(off.store.getTask(failed.id)!.status, 'failed');
    await t.queue.handleTaskStop({ taskId: task.id, channelId: 'c', userId: 'u' } as never);
    t.clock.now += 2 * HOUR;
    t.queue.kick();
    await settle();
    assert.equal(t.store.getTask(task.id)!.status, 'cancelled');
    assert.deepEqual(t.started, ['p1']);
  } finally {
    await t.close();
    await off.close();
  }
});

test('quota resume window comes from the environment', () => {
  assert.equal(loadFeatureConfig({}).quotaResumeMaxHours, 6);
  assert.equal(loadFeatureConfig({ THE_ASSISTANT_QUOTA_RESUME_MAX_HOURS: '0' }).quotaResumeMaxHours, 0);
  assert.throws(() => loadFeatureConfig({ THE_ASSISTANT_QUOTA_RESUME_MAX_HOURS: '999' }), /between 0 and 168/);
});
