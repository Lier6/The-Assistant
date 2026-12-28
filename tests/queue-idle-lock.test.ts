import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';
import { loadWorkdirPolicy } from '../src/policy/workdir.ts';

test('a task waiting for a publish lock on an idle queue does not starve the event loop', { timeout: 10_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-idle-lock-'));
  const store = new AssistantStore({ dbPath: ':memory:' });
  const started: string[] = [];
  const queue = new SingleFlightTaskQueue({
    store,
    engine: {
      executeTask(input: { prompt: string }) {
        started.push(input.prompt);
        return Promise.reject(new Error('done'));
      },
    } as never,
    workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: root }),
    maxConcurrentTasks: 2,
  });
  const settle = () => new Promise((r) => setTimeout(r, 30));
  try {
    queue.start();
    let finish!: (value: string) => void;
    const publishing = queue.withCheckoutLock(
      { id: 'wt', taskQueueId: null, threadId: null, repoWorkdir: root },
      () => new Promise<string>((r) => (finish = r)),
    );
    queue.enqueueFromCommand({ prompt: 'p1', workdir: root, source: 'discord', requestedBy: 'u' });
    await settle();
    assert.deepEqual(started, [], 'p1 waits for the publish');
    finish('merged');
    assert.equal(await publishing, 'merged');
    await settle();
    assert.deepEqual(started, ['p1']);
  } finally {
    await queue.stop();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
