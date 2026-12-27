import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { WorkerAdapter, WorkerTaskInput } from '../src/adapters/index.ts';
import type { DiscordConfig } from '../src/discord/config.ts';
import type { FetchLike, WebSocketLike } from '../src/discord/gateway.ts';
import { createDaemonRuntime } from '../src/orchestrator/daemon.ts';

class MockWebSocket implements WebSocketLike {
  readyState = 1;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeDiscordConfig(): DiscordConfig {
  return {
    botToken: 'xoxb-fake-discord-bot-token-for-c4-tests-123456',
    channelId: '100000000000000001',
    allowedUserIds: new Set(['200000000000000001']),
    apiBaseUrl: 'http://127.0.0.1:9999/api/v10',
    gatewayUrl: 'ws://127.0.0.1:9999',
    applicationId: '300000000000000001',
    guildId: '400000000000000001',
    slashCommandsEnabled: true,
  };
}

function makeFakeWorker(captured: WorkerTaskInput[]): WorkerAdapter {
  return {
    name: 'agy-cli',
    async execute(task) {
      captured.push(task);
      return {
        adapter: 'agy-cli',
        exitCode: 0,
        durationMs: 5,
        conversationId: 'conv_forum_1',
        handoff: {
          schemaVersion: 1,
          source: 'agy-cli',
          status: 'ok',
          summary: 'Done',
          reply: 'OK done!',
          touchedFiles: [],
          commands: [],
          actions: [],
          verifyStatus: 'SKIPPED',
          done: true,
        },
      };
    },
  };
}

test('C4: THREAD_CREATE caches Forum Post (type 11), skips GET /channels/:id, prepends [Post: title] only on first message', async () => {
  const root = makeTempDir('ca-c4-thread-create-');
  const workspace = path.join(root, 'demo-shop');
  fs.mkdirSync(workspace, { recursive: true });

  const mockWs = new MockWebSocket();
  const capturedTasks: WorkerTaskInput[] = [];
  const getChannelCalls: string[] = [];

  const fetchImpl: FetchLike = async (url, init) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    if (method === 'GET' && u.includes('/channels/')) {
      getChannelCalls.push(u);
    }
    if (method === 'POST' && u.endsWith('/messages')) {
      return {
        ok: true,
        status: 200,
        async json() { return { id: 'msg_1', channel_id: '800000000000000011' }; },
        async text() { return ''; },
      };
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return ''; } };
  };

  const runtime = createDaemonRuntime({
    discordConfig: makeDiscordConfig(),
    dbPath: path.join(root, 'test.sqlite'),
    logDir: path.join(root, 'logs'),
    maxConsecutiveErrors: 2,
    hitlSchedulerConfig: { timeoutMs: 60_000, sweepIntervalMs: 30_000, timeoutSec: 60, sweepIntervalSec: 30 },
    workdirPolicy: { defaultWorkdir: workspace, allowedWorkdirs: [workspace], allowedRoots: [workspace] },
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
    adapterOverrides: { agy: makeFakeWorker(capturedTasks) },
    webSocketFactory: () => mockWs,
    fetchImpl,
    onLogLine: () => {},
  });

  try {
    runtime.start();
    const forumId = '800000000000000001';
    const postId = '800000000000000011';
    runtime.store.upsertProject({
      name: 'demo-shop',
      discordChannelId: forumId,
      workdir: workspace,
      defaultMode: 'turbo',
    });

    // Gateway dispatches THREAD_CREATE for new Forum Post (type 11, parent_id = forumId)
    mockWs.emit('message', {
      data: JSON.stringify({
        op: 0,
        s: 1,
        t: 'THREAD_CREATE',
        d: { id: postId, type: 11, parent_id: forumId, name: 'Fix login crash' },
      }),
    });
    await new Promise((r) => setTimeout(r, 20));

    // First message in Forum Post -> uses cache (no GET /channels/:id) and prepends [Post: Fix login crash]
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm1',
      channelId: postId,
      guildId: '400000000000000001',
      authorId: '200000000000000001',
      content: 'Repro happens on empty password.',
    });
    await runtime.taskQueue.waitForIdle();

    assert.equal(getChannelCalls.length, 0, 'THREAD_CREATE cache should prevent GET /channels/:id');
    assert.equal(capturedTasks.length, 1);
    assert.match(capturedTasks[0].prompt, /\[Post: Fix login crash\]\n\nRepro happens on empty password\./);
    assert.equal(runtime.store.listKanbanTasks(runtime.store.getProjectByChannelId(forumId)!.id)[0]?.title, 'Fix login crash');

    // Follow-up message in same post -> does NOT prepend [Post: ...] again
    await runtime.taskQueue.handleMessageCreate({
      messageId: 'm2',
      channelId: postId,
      guildId: '400000000000000001',
      authorId: '200000000000000001',
      content: 'Add unit test too.',
    });
    await runtime.taskQueue.waitForIdle();

    assert.equal(capturedTasks.length, 2);
    assert.doesNotMatch(capturedTasks[1].prompt, /\[Post: Fix login crash\]/);
    assert.match(capturedTasks[1].prompt, /Add unit test too\./);
  } finally {
    await runtime.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('C4: /bind supports explicit channel option and auto-resolves Forum Post to parent Forum (type 15)', async () => {
  const root = makeTempDir('ca-c4-bind-forum-');
  const workspace = path.join(root, 'demo-app');
  fs.mkdirSync(workspace, { recursive: true });

  const forumId = '900000000000000001';
  const postId = '900000000000000011';
  const explicitForumId = '900000000000000002';

  const fetchImpl: FetchLike = async (url) => {
    const u = String(url);
    if (u.endsWith(`/channels/${postId}`)) {
      return {
        ok: true,
        status: 200,
        async json() { return { id: postId, type: 11, parent_id: forumId, name: 'Setup CI' }; },
        async text() { return ''; },
      };
    }
    if (u.endsWith(`/channels/${forumId}`)) {
      return {
        ok: true,
        status: 200,
        async json() { return { id: forumId, type: 15, parent_id: null, name: 'demo-app' }; },
        async text() { return ''; },
      };
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return ''; } };
  };

  const runtime = createDaemonRuntime({
    discordConfig: makeDiscordConfig(),
    dbPath: path.join(root, 'test.sqlite'),
    logDir: path.join(root, 'logs'),
    maxConsecutiveErrors: 2,
    hitlSchedulerConfig: { timeoutMs: 60_000, sweepIntervalMs: 30_000, timeoutSec: 60, sweepIntervalSec: 30 },
    workdirPolicy: { defaultWorkdir: workspace, allowedWorkdirs: [workspace], allowedRoots: [workspace] },
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
    fetchImpl,
    onLogLine: () => {},
  });

  try {
    // 1. /bind with explicit channel option binds that forum channel.
    const explicitRes = await runtime.taskQueue.handleSlashCommand({
      commandName: 'bind',
      options: { name: 'demo-app-explicit', workdir: workspace, channel: explicitForumId },
      guildId: '400000000000000001',
      channelId: '100000000000000001',
      userId: '200000000000000001',
      interactionId: 'i1',
      interactionToken: 't1',
      applicationId: '300000000000000001',
    });
    assert.match(explicitRes.content, new RegExp(`<#${explicitForumId}>`));
    assert.ok(runtime.store.getProjectByChannelId(explicitForumId));

    // 2. /bind run inside a Forum Post auto-resolves to parent Forum (type 15).
    const autoParentRes = await runtime.taskQueue.handleSlashCommand({
      commandName: 'bind',
      options: { name: 'demo-app', workdir: workspace },
      guildId: '400000000000000001',
      channelId: postId,
      userId: '200000000000000001',
      interactionId: 'i2',
      interactionToken: 't2',
      applicationId: '300000000000000001',
    });
    assert.match(autoParentRes.content, new RegExp(`<#${forumId}>`));
    assert.ok(runtime.store.getProjectByChannelId(forumId));
    assert.equal(runtime.store.getProjectByChannelId(postId), null);
  } finally {
    await runtime.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('C4: /forum creates type-15 Forum channel via REST and binds project; HTTP 403 gives actionable Manage Channels error', async () => {
  const root = makeTempDir('ca-c4-forum-cmd-');
  const workspace = path.join(root, 'demo-portal');
  fs.mkdirSync(workspace, { recursive: true });

  let statusToReturn = 201;
  const createdPayloads: Array<Record<string, unknown>> = [];

  const fetchImpl: FetchLike = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/guilds/400000000000000001/channels') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      createdPayloads.push(body);
      if (statusToReturn === 403) {
        return {
          ok: false,
          status: 403,
          async json() { return { message: 'Missing Permissions' }; },
          async text() { return 'Missing Permissions'; },
        };
      }
      return {
        ok: true,
        status: 201,
        async json() { return { id: '950000000000000001', name: body.name, type: 15, parent_id: body.parent_id ?? null }; },
        async text() { return ''; },
      };
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return ''; } };
  };

  const runtime = createDaemonRuntime({
    discordConfig: makeDiscordConfig(),
    dbPath: path.join(root, 'test.sqlite'),
    logDir: path.join(root, 'logs'),
    maxConsecutiveErrors: 2,
    hitlSchedulerConfig: { timeoutMs: 60_000, sweepIntervalMs: 30_000, timeoutSec: 60, sweepIntervalSec: 30 },
    workdirPolicy: { defaultWorkdir: workspace, allowedWorkdirs: [workspace], allowedRoots: [workspace] },
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
    fetchImpl,
    onLogLine: () => {},
  });

  try {
    const okRes = await runtime.taskQueue.handleSlashCommand({
      commandName: 'forum',
      options: { name: 'Demo Portal', workdir: workspace, category: '940000000000000001' },
      guildId: '400000000000000001',
      channelId: '100000000000000001',
      userId: '200000000000000001',
      interactionId: 'i1',
      interactionToken: 't1',
      applicationId: '300000000000000001',
    });
    assert.equal(createdPayloads.length, 1);
    assert.equal(createdPayloads[0].type, 15);
    assert.equal(createdPayloads[0].name, 'demo-portal');
    assert.equal(createdPayloads[0].parent_id, '940000000000000001');
    assert.match(okRes.content, /<#950000000000000001>/);
    assert.equal(runtime.store.getProjectByChannelId('950000000000000001')?.defaultMode, 'turbo');

    statusToReturn = 403;
    const deniedRes = await runtime.taskQueue.handleSlashCommand({
      commandName: 'forum',
      options: { name: 'NoPerm', workdir: workspace },
      guildId: '400000000000000001',
      channelId: '100000000000000001',
      userId: '200000000000000001',
      interactionId: 'i2',
      interactionToken: 't2',
      applicationId: '300000000000000001',
    });
    assert.equal(deniedRes.ephemeral, true);
    assert.match(deniedRes.content, /Manage Channels/);
  } finally {
    await runtime.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('C4: async parent fallback allows /mode, /tier, /kanban, /status, /new inside a new Forum Post before any message', async () => {
  const root = makeTempDir('ca-c4-slash-fallback-');
  const workspace = path.join(root, 'billing-guard');
  fs.mkdirSync(workspace, { recursive: true });

  const forumId = '960000000000000001';
  const postId = '960000000000000011';

  const fetchImpl: FetchLike = async (url) => {
    const u = String(url);
    if (u.endsWith(`/channels/${postId}`)) {
      return {
        ok: true,
        status: 200,
        async json() { return { id: postId, type: 11, parent_id: forumId, name: 'Audit billing' }; },
        async text() { return ''; },
      };
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return ''; } };
  };

  const runtime = createDaemonRuntime({
    discordConfig: makeDiscordConfig(),
    dbPath: path.join(root, 'test.sqlite'),
    logDir: path.join(root, 'logs'),
    maxConsecutiveErrors: 2,
    hitlSchedulerConfig: { timeoutMs: 60_000, sweepIntervalMs: 30_000, timeoutSec: 60, sweepIntervalSec: 30 },
    workdirPolicy: { defaultWorkdir: workspace, allowedWorkdirs: [workspace], allowedRoots: [workspace] },
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
    fetchImpl,
    onLogLine: () => {},
  });

  try {
    runtime.store.upsertProject({
      name: 'billing-guard',
      discordChannelId: forumId,
      workdir: workspace,
      defaultMode: 'turbo',
    });

    const baseEvent = {
      guildId: '400000000000000001',
      channelId: postId,
      userId: '200000000000000001',
      interactionId: 'i1',
      interactionToken: 't1',
      applicationId: '300000000000000001',
    };

    const modeRes = await runtime.taskQueue.handleSlashCommand({
      ...baseEvent,
      commandName: 'mode',
      options: { mode: 'plan' },
    });
    assert.match(modeRes.content, /`plan`/);

    const tierRes = await runtime.taskQueue.handleSlashCommand({
      ...baseEvent,
      commandName: 'tier',
      options: { tier: 'high' },
    });
    assert.match(tierRes.content, /`high`/);

    const statusRes = await runtime.taskQueue.handleSlashCommand({
      ...baseEvent,
      commandName: 'status',
      options: {},
    });
    assert.match(statusRes.content, /Project: \*\*billing-guard\*\*/);

    const kanbanRes = await runtime.taskQueue.handleSlashCommand({
      ...baseEvent,
      commandName: 'kanban',
      options: {},
    });
    assert.match(kanbanRes.content, /billing-guard/);

    const newRes = await runtime.taskQueue.handleSlashCommand({
      ...baseEvent,
      commandName: 'new',
      options: {},
    });
    assert.match(newRes.content, /reset/i);
  } finally {
    await runtime.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
