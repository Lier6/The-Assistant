import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import type { WorkerAdapter } from '../src/adapters/types.ts';
import {
  TheAssistantOrchestrator,
  SingleFlightTaskQueue,
  TaskExecutionEngine,
  formatTaskNotificationRef,
} from '../src/orchestrator/index.ts';
import { PolicyGate, loadWorkdirPolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

function createQueueHarness(opts: {
  workdir: string;
  adapter: WorkerAdapter;
  defaultChannelId?: string;
  guildId?: string;
  maxConsecutiveErrors?: number;
}) {
  const dbPath = path.join(opts.workdir, 'test.sqlite');
  const logDir = path.join(opts.workdir, 'logs');
  const store = new AssistantStore({ dbPath });
  const workdirPolicy = loadWorkdirPolicy(
    { THE_ASSISTANT_WORKDIR: opts.workdir },
    { requireDefaultWorkdir: true },
  );
  const channelMessages: string[] = [];
  const followupMessages: string[] = [];
  const postedMessages: Array<{ channelId: string; messageId: string }> = [];
  let nextMsgId = 1;

  const notifier = {
    async sendHandoffCard() {
      return { channelId: opts.defaultChannelId ?? '111000000000000001', messageId: 'hitl_msg_1' };
    },
    async sendMessageToChannel(channelId: string) {
      const messageId = `prog_msg_${nextMsgId++}`;
      postedMessages.push({ channelId, messageId });
      return { channelId, messageId };
    },
    async editChannelMessage() {
      return true;
    },
    async sendChannelMessage(content: string) {
      channelMessages.push(content);
      return true;
    },
    async sendFollowupMessage(_token: string, content: string) {
      followupMessages.push(content);
      return true;
    },
  };

  const registry = new AdapterRegistry({
    adapters: {
      agy: opts.adapter,
    },
  });

  const orchestrator = new TheAssistantOrchestrator({
    store,
    policyGate: new PolicyGate(),
    hitlNotifier: notifier,
    logDir,
  });

  const engine = new TaskExecutionEngine({
    store,
    orchestrator,
    adapterRegistry: registry,
    workdirPolicy,
    agyCliBin: 'agy',
    skipBinaryExistsCheck: true,
  });

  const taskQueue = new SingleFlightTaskQueue({
    store,
    engine,
    workdirPolicy,
    notifier,
    defaultChannelId: opts.defaultChannelId ?? '111000000000000001',
    guildId: opts.guildId ?? '400000000000000001',
    maxConsecutiveErrors: opts.maxConsecutiveErrors ?? 1,
  });

  return { store, taskQueue, channelMessages, followupMessages, postedMessages };
}

test('formatTaskNotificationRef formats thread, separate channel, progress message link, and fallback', () => {
  assert.equal(
    formatTaskNotificationRef({
      taskId: 'task_1',
      threadId: '888000000000000001',
      channelId: '111000000000000001',
      hasFollowup: true,
      defaultChannelId: '111000000000000001',
      guildId: '400000000000000001',
    }),
    '<#888000000000000001>',
  );

  assert.equal(
    formatTaskNotificationRef({
      taskId: 'task_2',
      threadId: '888000000000000002',
      channelId: '999000000000000001',
      hasFollowup: false,
      defaultChannelId: '111000000000000001',
      guildId: '400000000000000001',
    }),
    '<#888000000000000002>',
  );

  assert.equal(
    formatTaskNotificationRef({
      taskId: 'task_3',
      threadId: null,
      channelId: '999000000000000001',
      progressMessageId: 'prog_msg_1',
      hasFollowup: false,
      defaultChannelId: '111000000000000001',
      guildId: '400000000000000001',
    }),
    '<#999000000000000001> ([task_3](https://discord.com/channels/400000000000000001/999000000000000001/prog_msg_1))',
  );

  assert.equal(
    formatTaskNotificationRef({
      taskId: 'task_3b',
      threadId: null,
      channelId: '999000000000000001',
      progressMessageId: null,
      hasFollowup: false,
      defaultChannelId: '111000000000000001',
      guildId: '400000000000000001',
    }),
    '<#999000000000000001> (`task_3b`)',
  );

  assert.equal(
    formatTaskNotificationRef({
      taskId: 'task_3c',
      threadId: null,
      channelId: '999000000000000001',
      progressMessageId: 'prog_msg_1',
      hasFollowup: false,
      defaultChannelId: '111000000000000001',
      guildId: null,
    }),
    '<#999000000000000001> (`task_3c`)',
  );

  assert.equal(
    formatTaskNotificationRef({
      taskId: 'task_4',
      threadId: null,
      channelId: '111000000000000001',
      progressMessageId: 'prog_msg_7',
      hasFollowup: false,
      defaultChannelId: '111000000000000001',
      guildId: '400000000000000001',
    }),
    '[task_4](https://discord.com/channels/400000000000000001/111000000000000001/prog_msg_7)',
  );

  assert.equal(
    formatTaskNotificationRef({
      taskId: 'task_5',
      threadId: null,
      channelId: '999000000000000001',
      progressMessageId: 'prog_msg_9',
      hasFollowup: true,
      defaultChannelId: '111000000000000001',
      guildId: '400000000000000001',
    }),
    '[task_5](https://discord.com/channels/400000000000000001/999000000000000001/prog_msg_9)',
  );

  assert.equal(
    formatTaskNotificationRef({
      taskId: 'task_6',
      threadId: null,
      channelId: '111000000000000001',
      progressMessageId: null,
      hasFollowup: false,
      defaultChannelId: '111000000000000001',
      guildId: '400000000000000001',
    }),
    '`task_6`',
  );
});

test('SingleFlightTaskQueue links completed and failed notifications to the thread or progress message', async () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-task-notif-link-'));
  const adapter: WorkerAdapter = {
    name: 'agy-cli',
    async execute(task) {
      if (task.prompt.includes('FORCE_FAIL')) {
        throw new Error('boom');
      }
      return {
        adapter: 'agy-cli',
        exitCode: 0,
        durationMs: 5,
        handoff: {
          schemaVersion: 1,
          source: 'agy-cli',
          status: 'ok',
          summary: 'All good',
          touchedFiles: [],
          commands: [],
          actions: [],
          verifyStatus: 'PASS',
          done: true,
        },
      };
    },
  };

  const h = createQueueHarness({
    workdir,
    adapter,
    defaultChannelId: '111000000000000001',
    guildId: '400000000000000001',
  });

  try {
    h.taskQueue.start();

    // 1) Separate forum thread / channel (no threadId, no followup) -> <#channelId> + card link
    const radarTask = h.taskQueue.enqueueFromCommand({
      prompt: 'Radar task complete',
      workdir,
      mode: 'plan',
      source: 'hot-repo-radar',
      requestedBy: 'user_1',
      channelId: '999000000000000001',
      threadId: null,
    });
    await h.taskQueue.waitForIdle();
    assert.equal(h.channelMessages.length, 1);
    assert.match(
      h.channelMessages[0]!,
      new RegExp(`^Task <#999000000000000001> \\(\\[${radarTask.id}\\]\\(https://discord\\.com/channels/400000000000000001/999000000000000001/prog_msg_\\d+\\)\\) \\*\\*completed\\*\\*:`),
    );

    // 2) Slash /run-style task with threadId + followup -> <#threadId>
    h.taskQueue.enqueueFromCommand({
      prompt: 'Thread followup task',
      workdir,
      mode: 'plan',
      source: 'discord',
      requestedBy: 'user_1',
      channelId: '111000000000000001',
      threadId: '888000000000000001',
      followup: {
        interactionToken: 'tok_1',
        applicationId: 'app_1',
      },
    });
    await h.taskQueue.waitForIdle();
    assert.equal(h.followupMessages.length, 1);
    assert.match(h.followupMessages[0]!, /^Task <#888000000000000001> \*\*completed\*\*:/);

    // 3) Direct default-channel task -> deep link to progress card message
    const directTask = h.taskQueue.enqueueFromCommand({
      prompt: 'Direct channel task',
      workdir,
      mode: 'plan',
      source: 'discord',
      requestedBy: 'user_1',
      channelId: '111000000000000001',
      threadId: null,
    });
    await h.taskQueue.waitForIdle();
    assert.equal(h.channelMessages.length, 2);
    assert.match(
      h.channelMessages[1]!,
      new RegExp(`^Task \\[${directTask.id}\\]\\(https://discord\\.com/channels/400000000000000001/111000000000000001/prog_msg_\\d+\\) \\*\\*completed\\*\\*:`),
    );

    // 4) Failed task in separate channel -> <#channelId> + card link
    const failedTask = h.taskQueue.enqueueFromCommand({
      prompt: 'FORCE_FAIL radar task',
      workdir,
      mode: 'plan',
      source: 'hot-repo-radar',
      requestedBy: 'user_1',
      channelId: '999000000000000002',
      threadId: null,
    });
    await h.taskQueue.waitForIdle();
    assert.equal(h.channelMessages.length, 3);
    assert.match(
      h.channelMessages[2]!,
      new RegExp(`^Task <#999000000000000002> \\(\\[${failedTask.id}\\]\\(https://discord\\.com/channels/400000000000000001/999000000000000002/prog_msg_\\d+\\)\\) \\*\\*failed\\*\\*`),
    );
  } finally {
    await h.taskQueue.stop();
    h.store.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});
