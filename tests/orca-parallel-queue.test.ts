import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';
import { loadWorkdirPolicy } from '../src/policy/workdir.ts';

test('queue runs independent workdirs in parallel, serializes a shared one, and Stop hits one task', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-par-'));
  for (const name of ['a', 'b']) fs.mkdirSync(path.join(root, name));
  const store = new AssistantStore({ dbPath: ':memory:' });
  const started: string[] = [];
  const release = new Map<string, () => void>();
  const engine = {
    executeTask(input: { prompt: string; signal: AbortSignal }) {
      started.push(input.prompt);
      return new Promise((_resolve, reject) => {
        const stop = () => reject(new Error('stopped'));
        input.signal.addEventListener('abort', stop);
        release.set(input.prompt, stop);
      });
    },
  };
  const queue = new SingleFlightTaskQueue({
    store,
    engine: engine as never,
    workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: root }),
    maxConcurrentTasks: 3,
  });
  const settle = () => new Promise((r) => setTimeout(r, 30));
  try {
    queue.start();
    const add = (prompt: string, dir: string) => queue.enqueueFromCommand({
      prompt, workdir: path.join(root, dir), source: 'discord', requestedBy: 'u',
    });
    const first = add('a1', 'a');
    add('a2', 'a');
    add('b1', 'b');
    await settle();
    assert.deepEqual(started, ['a1', 'b1'], 'a2 waits for the checkout a1 holds');

    await queue.handleTaskStop({ taskId: first.id, channelId: 'c', userId: 'u' } as never);
    await settle();
    assert.deepEqual(started, ['a1', 'b1', 'a2']);
    assert.equal(store.getTask(first.id)!.status, 'cancelled');

    await queue.stop();
    assert.equal(store.countTasksByStatus().running, 0);
  } finally {
    await queue.stop();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('merge/PR is refused while a task uses the thread or checkout, and holds it while publishing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-pub-'));
  for (const name of ['a', 'b']) fs.mkdirSync(path.join(root, name));
  const store = new AssistantStore({ dbPath: ':memory:' });
  const started: string[] = [];
  const engine = {
    executeTask(input: { prompt: string; signal: AbortSignal }) {
      started.push(input.prompt);
      return new Promise((_resolve, reject) => {
        input.signal.addEventListener('abort', () => reject(new Error('stopped')));
      });
    },
  };
  const queue = new SingleFlightTaskQueue({
    store,
    engine: engine as never,
    workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: root }),
    maxConcurrentTasks: 2,
  });
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const wt = (dir: string) => ({ id: `wt-${dir}`, taskQueueId: null, threadId: null, repoWorkdir: path.join(root, dir) });
  const add = (prompt: string, dir: string) => queue.enqueueFromCommand({
    prompt, workdir: path.join(root, dir), source: 'discord', requestedBy: 'u',
  });
  try {
    queue.start();
    const first = add('a1', 'a');
    await settle();
    await assert.rejects(queue.withCheckoutLock(wt('a'), async () => 'merged'), /still using/);
    await assert.rejects(
      queue.withCheckoutLock({ ...wt('b'), taskQueueId: first.id }, async () => 'merged'),
      /still using/,
    );

    let finish!: (value: string) => void;
    const publishing = queue.withCheckoutLock(wt('b'), () => new Promise<string>((r) => (finish = r)));
    add('b1', 'b');
    await settle();
    assert.deepEqual(started, ['a1'], 'b1 waits for the publish');
    finish('merged');
    assert.equal(await publishing, 'merged');
    await settle();
    assert.deepEqual(started, ['a1', 'b1']);
  } finally {
    await queue.stop();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
