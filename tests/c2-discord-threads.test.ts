import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AgyCliAdapter } from '../src/adapters/agy-cli-adapter.ts';
import { AdapterError, NativeCommandRunner, type WorkerAdapter } from '../src/adapters/types.ts';
import {
  DEFAULT_DISCORD_GATEWAY_INTENTS,
  DISCORD_CUSTOM_ID_MAX_LEN,
  DiscordConfigError,
  DiscordGatewayClient,
  buildTaskProgressCardPayload,
  buildTaskProgressFinishedPayload,
  buildTaskStopCustomId,
  loadDiscordConfig,
  parseTaskStopCustomId,
  type DiscordMessageCreateEvent,
  type FetchLike,
  type TaskStopEvent,
  type WebSocketLike,
} from '../src/discord/index.ts';
import { createDaemonRuntime, parseHitlSchedulerConfig } from '../src/orchestrator/index.ts';
import { loadWorkdirPolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

class MockWebSocket implements WebSocketLike {
  readyState = 1;
  sent: string[] = [];
  closed = false;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.emit('close', {});
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event);
    }
  }
}

function createDeferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const BASE_DISCORD_ENV = {
  DISCORD_BOT_TOKEN: 'TEST_FAKE_BOT_TOKEN_1234567890_SAFE',
  DISCORD_APPLICATION_ID: '111222333444555666',
  DISCORD_GUILD_ID: '222333444555666777',
  DISCORD_CHANNEL_ID: '123456789012345678',
  DISCORD_ALLOWED_USER_IDS: '987654321098765432',
  DISCORD_SLASH_COMMANDS_ENABLED: 'true',
};

test('C2: SQLite schema, idempotent migration on pre-C2 DB, and CRUD for projects, threads, kanban_tasks, and task_queue metadata', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-c2-db-'));
  const dbPath = path.join(tmpDir, 'legacy.sqlite');

  try {
    // Seed a legacy pre-C2 database with task_queue lacking C2 columns.
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        task_title TEXT NOT NULL,
        worker_name TEXT NOT NULL,
        status TEXT NOT NULL,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE task_queue (
        id TEXT PRIMARY KEY,
        run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
        prompt TEXT NOT NULL,
        workdir TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'plan',
        source TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting_hitl', 'completed', 'failed', 'cancelled')),
        result_summary TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );
      INSERT INTO task_queue (id, prompt, workdir, mode, source, requested_by, status, created_at, updated_at)
      VALUES ('task_legacy_1', 'old prompt', '/tmp/work', 'plan', 'discord', 'user_1', 'completed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    legacyDb.close();

    // First open migrates task_queue and creates new C2 tables + indexes.
    const store1 = new AssistantStore({ dbPath });
    const legacyTask = store1.getTask('task_legacy_1');
    assert.ok(legacyTask);
    assert.equal(legacyTask.threadId, null);
    assert.equal(legacyTask.channelId, null);
    assert.equal(legacyTask.conversationId, null);
    assert.equal(legacyTask.progressMessageId, null);

    // Projects CRUD + upsert preserving id on same channel.
    const proj = store1.upsertProject({
      name: 'Cloud Assistant',
      discordChannelId: '300000000000000001',
      workdir: tmpDir,
      busyInputMode: 'queue',
    });
    assert.equal(proj.defaultMode, 'turbo');
    assert.equal(proj.defaultTier, 'medium');
    assert.equal(proj.busyInputMode, 'queue');

    const projUpdated = store1.upsertProject({
      name: 'Cloud Assistant v2',
      discordChannelId: '300000000000000001',
      workdir: tmpDir,
      busyInputMode: 'steer',
    });
    assert.equal(projUpdated.id, proj.id);
    assert.equal(projUpdated.busyInputMode, 'steer');
    assert.equal(store1.getProjectByChannelId('300000000000000001')?.name, 'Cloud Assistant v2');

    // Threads CRUD.
    const thread = store1.upsertThread({
      threadId: '400000000000000001',
      projectId: proj.id,
      title: 'Fix login bug',
    });
    assert.equal(thread.conversationId, null);
    assert.equal(thread.status, 'active');

    const threadWithConv = store1.updateThreadConversationId(thread.threadId, 'conv_abc_123');
    assert.equal(threadWithConv?.conversationId, 'conv_abc_123');
    assert.equal(store1.listThreadsByProject(proj.id).length, 1);

    // Enqueue task with thread/channel/conversation + update metadata.
    const queued = store1.enqueueTask({
      prompt: 'Inspect tests',
      workdir: tmpDir,
      source: 'discord:thread',
      requestedBy: '987654321098765432',
      threadId: thread.threadId,
      channelId: proj.discordChannelId,
      conversationId: 'conv_abc_123',
    });
    assert.equal(queued.threadId, thread.threadId);
    assert.equal(queued.channelId, proj.discordChannelId);
    assert.equal(queued.conversationId, 'conv_abc_123');
    assert.equal(queued.progressMessageId, null);

    const updatedMeta = store1.updateTaskMetadata(queued.id, {
      progressMessageId: 'msg_prog_1',
      conversationId: 'conv_abc_456',
    });
    assert.equal(updatedMeta?.progressMessageId, 'msg_prog_1');
    assert.equal(updatedMeta?.conversationId, 'conv_abc_456');

    // Kanban tasks CRUD.
    const kb1 = store1.createKanbanTask({
      projectId: proj.id,
      threadId: thread.threadId,
      taskQueueId: queued.id,
      title: 'Inspect tests',
      columnStatus: 'todo',
    });
    assert.equal(kb1.position, 0);
    const kb2 = store1.createKanbanTask({
      projectId: proj.id,
      title: 'Second task',
      columnStatus: 'todo',
    });
    assert.equal(kb2.position, 1);
    assert.equal(store1.listKanbanTasks(proj.id, 'todo').length, 2);

    const moved = store1.updateKanbanTaskStatusByQueueId(queued.id, 'in_progress');
    assert.equal(moved?.columnStatus, 'in_progress');
    assert.equal(store1.getKanbanTaskByTaskQueueId(queued.id)?.columnStatus, 'in_progress');
    store1.close();

    // Second open on same migrated DB must be completely idempotent and retain data + indexes.
    const store2 = new AssistantStore({ dbPath });
    assert.equal(store2.getProject(proj.id)?.busyInputMode, 'steer');
    assert.equal(store2.getThread(thread.threadId)?.conversationId, 'conv_abc_123');
    assert.equal(store2.getTask(queued.id)?.progressMessageId, 'msg_prog_1');
    assert.equal(store2.getKanbanTask(kb1.id)?.columnStatus, 'in_progress');
    store2.close();

    // Verify required indexes exist.
    const verifyDb = new DatabaseSync(dbPath);
    const indexes = verifyDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all() as unknown as Array<{ name: string }>;
    const idxNames = new Set(indexes.map((r) => r.name));
    assert.ok(idxNames.has('idx_projects_channel_id'));
    assert.ok(idxNames.has('idx_threads_project_updated'));
    assert.ok(idxNames.has('idx_kanban_tasks_board'));
    verifyDb.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('C2: DISCORD_GATEWAY_INTENTS config parsing, cards custom_id/redaction, and MESSAGE_CREATE / Stop button fail-closed auth', async () => {
  // Config intents default undefined, positive int accepted, invalid rejected fail-closed.
  assert.equal(loadDiscordConfig(BASE_DISCORD_ENV).gatewayIntents, undefined);
  assert.equal(
    loadDiscordConfig({ ...BASE_DISCORD_ENV, DISCORD_GATEWAY_INTENTS: '33281' }).gatewayIntents,
    33281,
  );
  assert.throws(
    () => loadDiscordConfig({ ...BASE_DISCORD_ENV, DISCORD_GATEWAY_INTENTS: '0' }),
    (err: unknown) => err instanceof DiscordConfigError && err.code === 'INVALID_ENV',
  );
  assert.throws(
    () => loadDiscordConfig({ ...BASE_DISCORD_ENV, DISCORD_GATEWAY_INTENTS: '-5' }),
    (err: unknown) => err instanceof DiscordConfigError && err.code === 'INVALID_ENV',
  );
  assert.throws(
    () => loadDiscordConfig({ ...BASE_DISCORD_ENV, DISCORD_GATEWAY_INTENTS: 'abc' }),
    (err: unknown) => err instanceof DiscordConfigError && err.code === 'INVALID_ENV',
  );

  // Stop custom_id builder/parser + 100-char limit + progress card redaction.
  const maxTaskId = 't'.repeat(DISCORD_CUSTOM_ID_MAX_LEN - 'task:stop:'.length);
  const validStopId = buildTaskStopCustomId(maxTaskId);
  assert.equal(validStopId.length, DISCORD_CUSTOM_ID_MAX_LEN);
  assert.deepEqual(parseTaskStopCustomId(validStopId), { taskId: maxTaskId });
  assert.throws(() => buildTaskStopCustomId(`${maxTaskId}z`), /exceeds Discord limit/);
  assert.throws(() => buildTaskStopCustomId('bad:id'), /must not contain ":"/);
  assert.equal(parseTaskStopCustomId('task:stop:bad:id'), null);

  const runningCard = buildTaskProgressCardPayload({
    taskId: 'task_secret_1',
    title: 'Run DISCORD_BOT_TOKEN=TOP_SECRET_CARD_VAL',
    status: 'running',
    detail: 'Working with Bearer abcdefgh12345678',
  });
  assert.equal(runningCard.components[0].components[0].custom_id, 'task:stop:task_secret_1');
  assert.equal(runningCard.components[0].components[0].disabled, undefined);
  assert.ok(!runningCard.embeds[0].title.includes('TOP_SECRET_CARD_VAL'));
  assert.ok(!runningCard.embeds[0].description.includes('abcdefgh12345678'));

  const finishedCard = buildTaskProgressFinishedPayload({
    taskId: 'task_secret_1',
    title: 'Done',
    status: 'completed',
    summary: 'Finished',
  });
  assert.equal(finishedCard.components[0].components[0].disabled, true);

  // Gateway MESSAGE_CREATE + Stop button auth + env intents override.
  const mockWs = new MockWebSocket();
  const fetchCalls: Array<{ url: string; method?: string; body: Record<string, unknown> }> = [];
  const receivedMessages: DiscordMessageCreateEvent[] = [];
  const receivedStops: TaskStopEvent[] = [];
  const logs: Array<{ level: string; eventType: string; message: string }> = [];

  const mockFetch: FetchLike = async (input, init) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    fetchCalls.push({ url: String(input), method: init?.method, body });
    return {
      ok: true,
      status: 200,
      async json() {
        return { id: 'ch_thread_1', type: 11, parent_id: '300000000000000001', name: 'Existing Thread' };
      },
      async text() { return ''; },
    };
  };

  const client = new DiscordGatewayClient({
    config: loadDiscordConfig({ ...BASE_DISCORD_ENV, DISCORD_GATEWAY_INTENTS: String(DEFAULT_DISCORD_GATEWAY_INTENTS) }),
    webSocketFactory: () => mockWs,
    fetchImpl: mockFetch,
    onHitlDecision: () => ({ accepted: true, decision: 'approved' }),
    onMessageCreate: (evt) => { receivedMessages.push(evt); },
    onTaskStop: (evt) => {
      receivedStops.push(evt);
      return {
        accepted: true,
        status: 'cancelled',
        updatedCard: buildTaskProgressFinishedPayload({
          taskId: evt.taskId,
          title: 'Stopped',
          status: 'cancelled',
          actor: evt.userId,
        }),
      };
    },
    onLog: (level, eventType, message) => { logs.push({ level, eventType, message }); },
  });

  client.connect();

  const emitMsg = (d: Record<string, unknown>) => {
    mockWs.emit('message', {
      data: JSON.stringify({ op: 0, s: 1, t: 'MESSAGE_CREATE', d }),
    });
  };

  // Ignored: bot, webhook, empty content, wrong guild, unauthorized user.
  emitMsg({
    id: 'm_bot',
    channel_id: '300000000000000001',
    guild_id: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
    content: 'from bot',
    author: { id: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS, bot: true },
  });
  emitMsg({
    id: 'm_hook',
    channel_id: '300000000000000001',
    guild_id: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
    webhook_id: '555555555555555555',
    content: 'from webhook',
    author: { id: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS, bot: false },
  });
  emitMsg({
    id: 'm_empty',
    channel_id: '300000000000000001',
    guild_id: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
    content: '   ',
    author: { id: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS, bot: false },
  });
  emitMsg({
    id: 'm_wrong_guild',
    channel_id: '300000000000000001',
    guild_id: '999999999999999999',
    content: 'wrong guild',
    author: { id: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS, bot: false },
  });
  emitMsg({
    id: 'm_unauth',
    channel_id: '300000000000000001',
    guild_id: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
    content: 'intruder message',
    author: { id: '777777777777777777', bot: false },
  });
  // Accepted: allowlisted user in configured guild.
  emitMsg({
    id: 'm_valid',
    channel_id: '300000000000000001',
    guild_id: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
    content: '  hello thread  ',
    author: { id: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS, username: 'owner', bot: false },
  });

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(receivedMessages.length, 1);
  assert.equal(receivedMessages[0].messageId, 'm_valid');
  assert.equal(receivedMessages[0].content, 'hello thread');
  assert.ok(logs.some((l) => l.eventType === 'discord_message_unauthorized'));
  assert.ok(logs.some((l) => l.eventType === 'discord_message_wrong_guild'));

  // getChannelInfo caches parent_id lookups in memory (second call hits cache, no extra fetch).
  const info1 = await client.getChannelInfo('ch_thread_1');
  const info2 = await client.getChannelInfo('ch_thread_1');
  assert.equal(info1?.parentId, '300000000000000001');
  assert.equal(info2?.parentId, '300000000000000001');
  assert.equal(fetchCalls.filter((c) => c.method === 'GET').length, 1);

  // Stop button fail-closed: unauthorized user blocked, authorized user succeeds with type=7 update.
  mockWs.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 2,
      t: 'INTERACTION_CREATE',
      d: {
        type: 3,
        id: 'int_stop_unauth',
        token: 'tok_stop_unauth',
        guild_id: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
        channel_id: '400000000000000001',
        data: { custom_id: 'task:stop:task_123' },
        member: { user: { id: '777777777777777777', username: 'intruder', bot: false } },
      },
    }),
  });
  mockWs.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 3,
      t: 'INTERACTION_CREATE',
      d: {
        type: 3,
        id: 'int_stop_ok',
        token: 'tok_stop_ok',
        guild_id: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
        channel_id: '400000000000000001',
        message: { id: 'msg_prog_1' },
        data: { custom_id: 'task:stop:task_123' },
        member: { user: { id: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS, username: 'owner', bot: false } },
      },
    }),
  });

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(receivedStops.length, 1);
  assert.equal(receivedStops[0].taskId, 'task_123');
  const callbackCalls = fetchCalls.filter((c) => c.url.includes('/interactions/'));
  assert.equal(callbackCalls.length, 2);
  assert.equal(callbackCalls[0].body.type, 4);
  assert.equal((callbackCalls[0].body.data as { flags?: number }).flags, 64);
  assert.equal(callbackCalls[1].body.type, 7);

  client.disconnect();
});

test('C2: /bind workdir validation, thread creation, 1-1 conversation_id reuse, and kanban_tasks transitions', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-c2-bind-'));
  const projDir = path.join(rootDir, 'repo-a');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-c2-outside-'));
  fs.mkdirSync(projDir, { recursive: true });
  const dbPath = path.join(rootDir, 'c2.sqlite');
  const logDir = path.join(rootDir, 'logs');

  try {
    const projectChannelId = '300000000000000010';
    const createdThreadId = '400000000000000010';
    const untrackedThreadId = '400000000000000011';

    let msgCounter = 0;
    const restCalls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      restCalls.push({ method, url, body });

      if (method === 'POST' && url.endsWith(`/channels/${projectChannelId}/messages/m_root_1/threads`)) {
        return {
          ok: true,
          status: 201,
          async json() {
            return { id: createdThreadId, parent_id: projectChannelId, name: body?.name ?? 'Task Thread', type: 11 };
          },
          async text() { return ''; },
        };
      }
      if (method === 'GET' && url.endsWith(`/channels/${untrackedThreadId}`)) {
        return {
          ok: true,
          status: 200,
          async json() {
            return { id: untrackedThreadId, parent_id: projectChannelId, name: 'Recovered Thread', type: 11 };
          },
          async text() { return ''; },
        };
      }
      if (method === 'POST' && url.includes('/messages')) {
        msgCounter++;
        return {
          ok: true,
          status: 200,
          async json() { return { id: `msg_bot_${msgCounter}`, channel_id: createdThreadId }; },
          async text() { return ''; },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() { return { id: 'ok' }; },
        async text() { return ''; },
      };
    };

    const seenTasks: Array<{ prompt: string; conversationId?: string; cwd?: string }> = [];
    const mockWorker: WorkerAdapter = {
      name: 'agy-cli',
      async execute(task) {
        seenTasks.push({ prompt: task.prompt, conversationId: task.conversationId, cwd: task.cwd });
        // Match the current request only; thread history may quote earlier triggers.
        const request = task.prompt.split('[EXTERNAL_DATA')[0]!;
        const isHitl = request.includes('TRIGGER_HITL');
        const isFail = request.includes('TRIGGER_FAIL');
        if (isFail) {
          throw new AdapterError('CLI_FAILED', 'Simulated worker error');
        }
        return {
          adapter: 'agy-cli',
          exitCode: 0,
          durationMs: 5,
          conversationId: task.conversationId ?? (task.prompt.includes('UNTRACKED') ? 'conv_untracked_1' : 'conv_thread_1'),
          handoff: {
            schemaVersion: 1,
            source: 'agy-cli',
            status: 'ok',
            summary: isHitl ? 'git push origin main' : 'Read-only analysis done',
            touchedFiles: isHitl ? ['.env'] : [],
            commands: isHitl ? ['git push origin main'] : [],
            actions: [],
            verifyStatus: 'PASS',
            done: true,
          },
        };
      },
    };

    const runtime = createDaemonRuntime({
      discordConfig: loadDiscordConfig(BASE_DISCORD_ENV),
      dbPath,
      logDir,
      maxConsecutiveErrors: 3,
      hitlSchedulerConfig: parseHitlSchedulerConfig({
        THE_ASSISTANT_HITL_TIMEOUT_SEC: '1800',
        THE_ASSISTANT_HITL_SWEEP_INTERVAL_SEC: '600',
      }),
      workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: rootDir }, { requireDefaultWorkdir: true }),
      agyCliBin: process.execPath,
      skipBinaryExistsCheck: true,
      adapterOverrides: { agy: mockWorker },
      webSocketFactory: () => new MockWebSocket(),
      fetchImpl: mockFetch,
      onLogLine: () => {},
    });

    runtime.start();

    // /bind rejects traversal and outside-allowlist paths fail-closed.
    const traversalResp = await runtime.taskQueue.handleSlashCommand({
      commandName: 'bind',
      options: { name: 'Bad', workdir: '../escape' },
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      channelId: projectChannelId,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'i_b1',
      interactionToken: 't_b1',
      applicationId: BASE_DISCORD_ENV.DISCORD_APPLICATION_ID,
    });
    assert.equal(traversalResp.ephemeral, true);
    assert.match(traversalResp.content, /Rejected \/bind/i);

    const outsideResp = await runtime.taskQueue.handleSlashCommand({
      commandName: 'bind',
      options: { name: 'Outside', workdir: outsideDir },
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      channelId: projectChannelId,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'i_b2',
      interactionToken: 't_b2',
      applicationId: BASE_DISCORD_ENV.DISCORD_APPLICATION_ID,
    });
    assert.equal(outsideResp.ephemeral, true);
    assert.match(outsideResp.content, /Rejected \/bind/i);

    // /bind accepts valid allowlisted project subdir in a non-default guild channel.
    const okBind = await runtime.taskQueue.handleSlashCommand({
      commandName: 'bind',
      options: { name: 'Repo A', workdir: 'repo-a', busy_mode: 'queue' },
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      channelId: projectChannelId,
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'i_b3',
      interactionToken: 't_b3',
      applicationId: BASE_DISCORD_ENV.DISCORD_APPLICATION_ID,
    });
    assert.match(okBind.content, /Bound channel/i);
    const project = runtime.store.getProjectByChannelId(projectChannelId);
    assert.ok(project);
    assert.equal(project.workdir, fs.realpathSync(projDir));
    assert.equal(project.busyInputMode, 'queue');

    // 1) Root message in bound channel creates Discord thread, stores thread + kanban, runs task, saves conversation_id.
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm_root_1',
      channelId: projectChannelId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'Analyze repo architecture',
    });
    await runtime.taskQueue.waitForIdle();

    const trackedThread = runtime.store.getThread(createdThreadId);
    assert.ok(trackedThread);
    assert.equal(trackedThread.conversationId, 'conv_thread_1');
    assert.equal(seenTasks.length, 1);
    assert.equal(seenTasks[0].conversationId, undefined);
    assert.equal(seenTasks[0].cwd, fs.realpathSync(projDir));

    const kbAfterFirst = runtime.store.listKanbanTasks(project.id);
    assert.equal(kbAfterFirst.length, 1);
    assert.equal(kbAfterFirst[0].columnStatus, 'done');

    // 2) Follow-up message inside tracked thread reuses stored conversation_id.
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm_follow_1',
      channelId: createdThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'Follow up with details',
    });
    await runtime.taskQueue.waitForIdle();

    assert.equal(seenTasks.length, 2);
    assert.equal(seenTasks[1].conversationId, 'conv_thread_1');

    // 3) Message in an untracked thread resolves parent_id via getChannelInfo and auto-registers thread row.
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm_untracked_1',
      channelId: untrackedThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'UNTRACKED thread prompt',
    });
    await runtime.taskQueue.waitForIdle();

    assert.equal(runtime.store.getThread(untrackedThreadId)?.conversationId, 'conv_untracked_1');
    assert.equal(seenTasks.length, 3);

    // 4) Failed task moves kanban_tasks -> blocked; HITL task moves kanban_tasks -> review -> done on approve.
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm_fail_1',
      channelId: createdThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'TRIGGER_FAIL test',
    });
    await runtime.taskQueue.waitForIdle();
    const failedTask = runtime.store.listTasks(1)[0];
    assert.equal(failedTask.status, 'failed');
    assert.equal(runtime.store.getKanbanTaskByTaskQueueId(failedTask.id)?.columnStatus, 'blocked');

    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm_hitl_1',
      channelId: createdThreadId,
      guildId: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'TRIGGER_HITL test',
    });
    await runtime.taskQueue.waitForIdle();
    const hitlTask = runtime.store.listTasks(1)[0];
    assert.equal(hitlTask.status, 'waiting_hitl');
    assert.equal(runtime.store.getKanbanTaskByTaskQueueId(hitlTask.id)?.columnStatus, 'review');

    const pendingHitl = runtime.store.listPendingHitl()[0];
    await runtime.orchestrator.handleHitlDecision({
      hitlId: pendingHitl.id,
      action: 'approve',
      userId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'i_h_ok',
      interactionToken: 't_h_ok',
    });
    assert.equal(runtime.store.getKanbanTaskByTaskQueueId(hitlTask.id)?.columnStatus, 'done');

    await runtime.stop();
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('C2: busy_input_mode queue vs steer aborts active task cleanly on steer and reuses conversation_id', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-c2-busy-'));
  const dbPath = path.join(rootDir, 'busy.sqlite');
  const logDir = path.join(rootDir, 'logs');

  try {
    const queueChannelId = '300000000000000020';
    const steerChannelId = '300000000000000021';
    const queueThreadId = '400000000000000020';
    const steerThreadId = '400000000000000021';

    let gateA = createDeferred<void>();
    let startedA = createDeferred<void>();
    let startedSteerFirst = createDeferred<void>();
    const invocations: Array<{ prompt: string; conversationId?: string; aborted: boolean }> = [];

    const mockWorker: WorkerAdapter = {
      name: 'agy-cli',
      async execute(task) {
        const entry = { prompt: task.prompt, conversationId: task.conversationId, aborted: false };
        invocations.push(entry);

        if (task.prompt.includes('QUEUE_FIRST')) {
          startedA.resolve();
          await gateA.promise;
          return {
            adapter: 'agy-cli',
            exitCode: 0,
            durationMs: 5,
            conversationId: 'conv_queue_1',
            handoff: {
              schemaVersion: 1,
              source: 'agy-cli',
              status: 'ok',
              summary: 'Queue first done',
              touchedFiles: [],
              commands: [],
              actions: [],
              verifyStatus: 'PASS',
              done: true,
            },
          };
        }

        if (task.prompt.includes('STEER_FIRST')) {
          startedSteerFirst.resolve();
          await new Promise<void>((resolve, reject) => {
            if (task.signal?.aborted) {
              entry.aborted = true;
              reject(new AdapterError('CANCELLED', 'Aborted by steer'));
              return;
            }
            task.signal?.addEventListener('abort', () => {
              entry.aborted = true;
              reject(new AdapterError('CANCELLED', 'Aborted by steer'));
            }, { once: true });
          });
        }

        return {
          adapter: 'agy-cli',
          exitCode: 0,
          durationMs: 5,
          conversationId: task.conversationId ?? 'conv_default',
          handoff: {
            schemaVersion: 1,
            source: 'agy-cli',
            status: 'ok',
            summary: 'Completed',
            touchedFiles: [],
            commands: [],
            actions: [],
            verifyStatus: 'PASS',
            done: true,
          },
        };
      },
    };

    const runtime = createDaemonRuntime({
      discordConfig: loadDiscordConfig(BASE_DISCORD_ENV),
      dbPath,
      logDir,
      maxConsecutiveErrors: 2,
      hitlSchedulerConfig: parseHitlSchedulerConfig({
        THE_ASSISTANT_HITL_TIMEOUT_SEC: '1800',
        THE_ASSISTANT_HITL_SWEEP_INTERVAL_SEC: '600',
      }),
      workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: rootDir }, { requireDefaultWorkdir: true }),
      agyCliBin: process.execPath,
      skipBinaryExistsCheck: true,
      adapterOverrides: { agy: mockWorker },
      webSocketFactory: () => new MockWebSocket(),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() { return { id: 'msg_p_1', channel_id: queueThreadId }; },
        async text() { return ''; },
      }),
      onLogLine: () => {},
    });

    // Bind two projects: one in 'queue' mode, one in 'steer' mode.
    const queueProj = runtime.store.upsertProject({
      name: 'QueueProj',
      discordChannelId: queueChannelId,
      workdir: rootDir,
      busyInputMode: 'queue',
    });
    const steerProj = runtime.store.upsertProject({
      name: 'SteerProj',
      discordChannelId: steerChannelId,
      workdir: rootDir,
      busyInputMode: 'steer',
    });

    runtime.store.upsertThread({ threadId: queueThreadId, projectId: queueProj.id, title: 'Queue Thread' });
    runtime.store.upsertThread({
      threadId: steerThreadId,
      projectId: steerProj.id,
      conversationId: 'conv_steer_existing',
      title: 'Steer Thread',
    });

    runtime.start();

    // --- Queue mode: second message waits behind first, then inherits first's conversation_id ---
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm_q1',
      channelId: queueThreadId,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'QUEUE_FIRST',
    });
    await startedA.promise;

    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm_q2',
      channelId: queueThreadId,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'QUEUE_SECOND',
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].aborted, false);

    gateA.resolve();
    await runtime.taskQueue.waitForIdle();

    assert.equal(invocations.length, 2);
    assert.equal(invocations[1].conversationId, 'conv_queue_1');

    // --- Steer mode: second message aborts active task cleanly and runs next on same conversation_id ---
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm_s1',
      channelId: steerThreadId,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'STEER_FIRST',
    });
    await startedSteerFirst.promise;

    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm_s2',
      channelId: steerThreadId,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'STEER_SECOND',
    });
    await runtime.taskQueue.waitForIdle();

    assert.equal(invocations.length, 4);
    assert.equal(invocations[2].aborted, true);
    assert.equal(invocations[3].conversationId, 'conv_steer_existing');

    const steerTasks = runtime.store.listTasks(10).filter((t) => t.threadId === steerThreadId);
    const firstSteerTask = steerTasks.find((t) => t.prompt === 'STEER_FIRST')!;
    const secondSteerTask = steerTasks.find((t) => t.prompt === 'STEER_SECOND')!;
    assert.equal(firstSteerTask.status, 'cancelled');
    assert.equal(runtime.store.getKanbanTaskByTaskQueueId(firstSteerTask.id)?.columnStatus, 'blocked');
    assert.equal(secondSteerTask.status, 'completed');
    assert.equal(runtime.store.getKanbanTaskByTaskQueueId(secondSteerTask.id)?.columnStatus, 'done');
    assert.equal(runtime.store.getActiveCooldownGroups().length, 0);
    assert.equal(runtime.store.listPendingHitl().length, 0);

    await runtime.stop();
  } finally {
    try {
      fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows can briefly hold the temp dir handle after killing a spawned child process.
    }
  }
});

test('C2: throttled progress card edits coalesce rapid updates and final card never gets overwritten', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-c2-prog-'));
  const dbPath = path.join(rootDir, 'prog.sqlite');
  const logDir = path.join(rootDir, 'logs');

  try {
    const threadId = '400000000000000030';
    const channelId = '300000000000000030';
    const patchPayloads: Array<{ embeds: Array<{ title: string; description: string }>; components: Array<{ components: Array<{ disabled?: boolean }> }> }> = [];

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (method === 'POST' && url.includes('/messages')) {
        return {
          ok: true,
          status: 200,
          async json() { return { id: 'msg_prog_throttle_1', channel_id: threadId }; },
          async text() { return ''; },
        };
      }
      if (method === 'PATCH' && url.includes('/messages/msg_prog_throttle_1')) {
        patchPayloads.push(body);
      }
      return {
        ok: true,
        status: 200,
        async json() { return { id: 'msg_prog_throttle_1' }; },
        async text() { return ''; },
      };
    };

    const workerStarted = createDeferred<void>();
    const releaseWorker = createDeferred<void>();

    const mockWorker: WorkerAdapter = {
      name: 'agy-cli',
      async execute() {
        workerStarted.resolve();
        await releaseWorker.promise;
        return {
          adapter: 'agy-cli',
          exitCode: 0,
          durationMs: 10,
          handoff: {
            schemaVersion: 1,
            source: 'agy-cli',
            status: 'ok',
            summary: 'Throttle test finished',
            touchedFiles: [],
            commands: [],
            actions: [],
            verifyStatus: 'PASS',
            done: true,
          },
        };
      },
    };

    const runtime = createDaemonRuntime({
      discordConfig: loadDiscordConfig(BASE_DISCORD_ENV),
      dbPath,
      logDir,
      maxConsecutiveErrors: 2,
      hitlSchedulerConfig: parseHitlSchedulerConfig({
        THE_ASSISTANT_HITL_TIMEOUT_SEC: '1800',
        THE_ASSISTANT_HITL_SWEEP_INTERVAL_SEC: '600',
      }),
      workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: rootDir }, { requireDefaultWorkdir: true }),
      agyCliBin: process.execPath,
      skipBinaryExistsCheck: true,
      progressEditThrottleMs: 80,
      adapterOverrides: { agy: mockWorker },
      webSocketFactory: () => new MockWebSocket(),
      fetchImpl: mockFetch,
      onLogLine: () => {},
    });

    const proj = runtime.store.upsertProject({
      name: 'ProgProj',
      discordChannelId: channelId,
      workdir: rootDir,
      busyInputMode: 'queue',
    });
    runtime.store.upsertThread({ threadId, projectId: proj.id, title: 'Progress Thread' });

    runtime.start();
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm_prog_1',
      channelId: threadId,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'Long running task',
    });
    await workerStarted.promise;

    const runningTask = runtime.store.getRunningTask()!;
    assert.ok(runningTask);

    // Emit 10 rapid updates inside a single 80ms throttle window.
    for (let i = 1; i <= 10; i++) {
      runtime.taskQueue.reportTaskProgress(runningTask.id, `Step ${i} DISCORD_BOT_TOKEN=SHOULD_REDACT`);
    }
    // Wait for the single coalesced trailing edit.
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(patchPayloads.length, 1);
    assert.match(patchPayloads[0].embeds[0].description, /Step 10/);
    assert.ok(!patchPayloads[0].embeds[0].description.includes('SHOULD_REDACT'));

    // Emit another update that is still pending in throttle window, then finish immediately.
    runtime.taskQueue.reportTaskProgress(runningTask.id, 'Stale update that must be cancelled');
    releaseWorker.resolve();
    await runtime.taskQueue.waitForIdle();
    await new Promise((r) => setTimeout(r, 120));

    // Final PATCH must be COMPLETED with disabled Stop button, never overwritten by stale edit.
    const lastPatch = patchPayloads[patchPayloads.length - 1];
    assert.match(lastPatch.embeds[0].title, /COMPLETED/);
    assert.equal(lastPatch.components[0].components[0].disabled, true);

    await runtime.stop();
  } finally {
    try {
      fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows can briefly hold the temp dir handle after killing a spawned child process.
    }
  }
});

test('C2: Stop button cancels queued task and aborts real spawned agy subprocess cleanly via SIGTERM/SIGKILL without auth or cooldown errors', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-c2-stop-'));
  const dbPath = path.join(rootDir, 'stop.sqlite');
  const logDir = path.join(rootDir, 'logs');
  const markerFile = path.join(rootDir, 'child-started.txt');
  const fakeAgyScript = path.join(rootDir, 'fake-agy.mjs');

  // Create an executable Node script that ignores SIGTERM (to exercise SIGTERM -> SIGKILL escalation)
  // and signals startup via a marker file.
  fs.writeFileSync(
    fakeAgyScript,
    `#!/usr/bin/env node
import fs from 'node:fs';
process.on('SIGTERM', () => {
  // Intentionally ignore SIGTERM to verify SIGKILL escalation after grace timeout.
});
fs.writeFileSync(${JSON.stringify(markerFile)}, String(process.pid), 'utf8');
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );

  try {
    const channelId = '300000000000000040';
    const threadId = '400000000000000040';
    const mockWs = new MockWebSocket();
    const patchCalls: Array<Record<string, unknown>> = [];
    const callbackCalls: Array<Record<string, unknown>> = [];

    const mockFetch: FetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.includes('/interactions/')) {
        callbackCalls.push(body);
      } else if (method === 'PATCH' && url.includes('/messages/')) {
        patchCalls.push(body);
      } else if (method === 'POST' && url.includes('/messages')) {
        return {
          ok: true,
          status: 200,
          async json() { return { id: 'msg_stop_card_1', channel_id: threadId }; },
          async text() { return ''; },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() { return { id: 'ok' }; },
        async text() { return ''; },
      };
    };

    const realSubprocessAdapter = new AgyCliAdapter({
      bin: fakeAgyScript,
      mode: 'plan',
      preflightUsage: false,
      runner: new NativeCommandRunner(),
      timeoutMs: 30_000,
    });

    const runtime = createDaemonRuntime({
      discordConfig: loadDiscordConfig(BASE_DISCORD_ENV),
      dbPath,
      logDir,
      maxConsecutiveErrors: 2,
      hitlSchedulerConfig: parseHitlSchedulerConfig({
        THE_ASSISTANT_HITL_TIMEOUT_SEC: '1800',
        THE_ASSISTANT_HITL_SWEEP_INTERVAL_SEC: '600',
      }),
      workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: rootDir }, { requireDefaultWorkdir: true }),
      agyCliBin: fakeAgyScript,
      skipBinaryExistsCheck: true,
      adapterOverrides: { agy: realSubprocessAdapter },
      webSocketFactory: () => mockWs,
      fetchImpl: mockFetch,
      onLogLine: () => {},
    });

    const proj = runtime.store.upsertProject({
      name: 'StopProj',
      discordChannelId: channelId,
      workdir: rootDir,
      busyInputMode: 'queue',
      defaultMode: 'plan',
    });
    runtime.store.upsertThread({ threadId, projectId: proj.id, title: 'Stop Thread' });

    runtime.start();

    // Enqueue two tasks in the thread: first runs real subprocess, second stays queued.
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm_stop_1',
      channelId: threadId,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'SUBPROCESS_RUN_1',
    });
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm_stop_2',
      channelId: threadId,
      authorId: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS,
      content: 'QUEUED_TASK_2',
    });

    // Wait for child process to actually spawn and write markerFile.
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(markerFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(fs.existsSync(markerFile), 'Expected fake agy child process to start');
    const childPid = Number(fs.readFileSync(markerFile, 'utf8').trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0);

    const runningTask = runtime.store.getRunningTask()!;
    const queuedTask = runtime.store.listQueuedTasks(5)[0]!;
    assert.ok(runningTask);
    assert.ok(queuedTask);

    // 1) Click Stop on queued task via Gateway INTERACTION_CREATE -> cancelled immediately.
    mockWs.emit('message', {
      data: JSON.stringify({
        op: 0,
        s: 1,
        t: 'INTERACTION_CREATE',
        d: {
          type: 3,
          id: 'int_stop_queued',
          token: 'tok_stop_queued',
          guild_id: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
          channel_id: threadId,
          data: { custom_id: buildTaskStopCustomId(queuedTask.id) },
          member: { user: { id: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS, username: 'owner', bot: false } },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(runtime.store.getTask(queuedTask.id)?.status, 'cancelled');
    assert.equal(runtime.store.getKanbanTaskByTaskQueueId(queuedTask.id)?.columnStatus, 'blocked');

    // 2) Click Stop on running subprocess task via Gateway INTERACTION_CREATE -> kills child cleanly.
    mockWs.emit('message', {
      data: JSON.stringify({
        op: 0,
        s: 2,
        t: 'INTERACTION_CREATE',
        d: {
          type: 3,
          id: 'int_stop_running',
          token: 'tok_stop_running',
          guild_id: BASE_DISCORD_ENV.DISCORD_GUILD_ID,
          channel_id: threadId,
          message: { id: 'msg_stop_card_1' },
          data: { custom_id: buildTaskStopCustomId(runningTask.id) },
          member: { user: { id: BASE_DISCORD_ENV.DISCORD_ALLOWED_USER_IDS, username: 'owner', bot: false } },
        },
      }),
    });

    await runtime.taskQueue.waitForIdle();

    const stoppedTask = runtime.store.getTask(runningTask.id)!;
    assert.equal(stoppedTask.status, 'cancelled');
    assert.equal(runtime.store.getKanbanTaskByTaskQueueId(runningTask.id)?.columnStatus, 'blocked');
    assert.equal(runtime.store.getRun(stoppedTask.runId!)?.status, 'cancelled');
    assert.equal(runtime.store.getRun(stoppedTask.runId!)?.consecutiveErrors, 0);
    assert.equal(runtime.store.getActiveCooldownGroups().length, 0);
    assert.equal(runtime.store.listPendingHitl().length, 0);

    // Verify child PID is actually dead.
    let childAlive = false;
    try {
      process.kill(childPid, 0);
      childAlive = true;
    } catch {
      childAlive = false;
    }
    assert.equal(childAlive, false, 'Subprocess must be terminated after Stop button abort');

    // Verify Discord interaction updated card (type=7) and progress card PATCH had disabled Stop button.
    assert.ok(callbackCalls.some((c) => c.type === 7));
    assert.ok(patchCalls.length >= 1);
    const lastPatch = patchCalls[patchCalls.length - 1] as {
      embeds: Array<{ title: string }>;
      components: Array<{ components: Array<{ disabled?: boolean }> }>;
    };
    assert.match(lastPatch.embeds[0].title, /CANCELLED/);
    assert.equal(lastPatch.components[0].components[0].disabled, true);

    await runtime.stop();
  } finally {
    try {
      fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows can briefly hold the temp dir handle after killing a spawned child process.
    }
  }
});
