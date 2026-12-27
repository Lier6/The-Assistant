import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DiscordConfigError,
  DiscordGatewayClient,
  SLASH_COMMAND_NAMES,
  loadDiscordCommandRegistrationConfig,
  loadDiscordConfig,
  registerGuildSlashCommands,
  type FetchLike,
  type SlashCommandEvent,
  type WebSocketLike,
} from '../src/discord/index.ts';
import { createDaemonRuntime, parseHitlSchedulerConfig } from '../src/orchestrator/index.ts';
import { loadWorkdirPolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';
import type { WorkerAdapter } from '../src/adapters/types.ts';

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

const SLASH_ENV = {
  DISCORD_BOT_TOKEN: 'TEST_FAKE_BOT_TOKEN_1234567890_SAFE',
  DISCORD_APPLICATION_ID: '111222333444555666',
  DISCORD_GUILD_ID: '222333444555666777',
  DISCORD_CHANNEL_ID: '123456789012345678',
  DISCORD_ALLOWED_USER_IDS: '987654321098765432',
  DISCORD_SLASH_COMMANDS_ENABLED: 'true',
};

function createDeferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test('loadDiscordConfig enforces fail-closed DISCORD_APPLICATION_ID and DISCORD_GUILD_ID when slash commands enabled', () => {
  const enabledCfg = loadDiscordConfig(SLASH_ENV);
  assert.equal(enabledCfg.slashCommandsEnabled, true);
  assert.equal(enabledCfg.applicationId, SLASH_ENV.DISCORD_APPLICATION_ID);
  assert.equal(enabledCfg.guildId, SLASH_ENV.DISCORD_GUILD_ID);

  // Explicit enabled flag missing appId or guildId fails closed.
  assert.throws(
    () => loadDiscordConfig({ ...SLASH_ENV, DISCORD_APPLICATION_ID: '' }),
    (err: unknown) => err instanceof DiscordConfigError && err.code === 'MISSING_ENV',
  );
  assert.throws(
    () => loadDiscordConfig({ ...SLASH_ENV, DISCORD_GUILD_ID: '' }),
    (err: unknown) => err instanceof DiscordConfigError && err.code === 'MISSING_ENV',
  );

  // Partial config (only one of appId / guildId set) fails closed.
  assert.throws(
    () => loadDiscordConfig({ ...SLASH_ENV, DISCORD_SLASH_COMMANDS_ENABLED: '', DISCORD_GUILD_ID: '' }),
    (err: unknown) => err instanceof DiscordConfigError && err.code === 'MISSING_ENV',
  );

  // requireSlashCommands option enforces both even without explicit flag.
  assert.throws(
    () => loadDiscordConfig({
      DISCORD_BOT_TOKEN: SLASH_ENV.DISCORD_BOT_TOKEN,
      DISCORD_CHANNEL_ID: SLASH_ENV.DISCORD_CHANNEL_ID,
      DISCORD_ALLOWED_USER_IDS: SLASH_ENV.DISCORD_ALLOWED_USER_IDS,
    }, { requireSlashCommands: true }),
    (err: unknown) => err instanceof DiscordConfigError && err.code === 'MISSING_ENV',
  );
});

test('registerGuildSlashCommands supports dry-run, guild-scoped REST PUT mock, and CLI fail-closed check', async () => {
  const regConfig = loadDiscordCommandRegistrationConfig(SLASH_ENV);

  // Dry-run performs zero fetch calls.
  let fetchCalled = false;
  const dryRes = await registerGuildSlashCommands({
    config: regConfig,
    dryRun: true,
    fetchImpl: async () => {
      fetchCalled = true;
      throw new Error('Must not fetch in dry-run');
    },
  });
  assert.equal(fetchCalled, false);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.method, 'PUT');
  assert.equal(
    dryRes.url,
    `https://discord.com/api/v10/applications/${SLASH_ENV.DISCORD_APPLICATION_ID}/guilds/${SLASH_ENV.DISCORD_GUILD_ID}/commands`,
  );
  assert.deepEqual(
    dryRes.commands.map((c) => c.name),
    [...SLASH_COMMAND_NAMES],
  );
  const runCmd = dryRes.commands.find((c) => c.name === 'run')!;
  assert.deepEqual(runCmd.options?.map((o) => o.name), ['prompt', 'workflow', 'workdir', 'isolation', 'harness', 'tier', 'split']);
  const projectCmd = dryRes.commands.find((c) => c.name === 'project')!;
  assert.ok(projectCmd);
  const bindCmd = projectCmd.options?.find((o) => o.name === 'bind' && o.type === 1)!;
  assert.ok(bindCmd);
  assert.deepEqual(bindCmd.options?.map((o) => o.name), ['name', 'workdir', 'mode', 'isolation', 'busy_mode', 'harness', 'tier', 'channel']);
  assert.deepEqual(
    bindCmd.options?.find((o) => o.name === 'busy_mode')?.choices?.map((c) => c.value),
    ['queue', 'steer'],
  );
  assert.deepEqual(
    bindCmd.options?.find((o) => o.name === 'mode')?.choices?.map((c) => c.value),
    ['turbo', 'accept-edits', 'plan'],
  );
  assert.equal(bindCmd.options?.find((o) => o.name === 'channel')?.type, 7);
  assert.deepEqual(bindCmd.options?.find((o) => o.name === 'channel')?.channel_types, [0, 15]);
  const forumCmd = projectCmd.options?.find((o) => o.name === 'forum' && o.type === 1)!;
  assert.ok(forumCmd);
  assert.deepEqual(forumCmd.options?.map((o) => o.name), ['name', 'workdir', 'mode', 'isolation', 'busy_mode', 'harness', 'tier', 'category']);
  assert.equal(forumCmd.options?.find((o) => o.name === 'category')?.type, 7);
  assert.deepEqual(forumCmd.options?.find((o) => o.name === 'category')?.channel_types, [4]);

  // Real mock PUT sends guild-scoped payload.
  const calls: Array<{ url: string; method?: string; body: unknown }> = [];
  const putRes = await registerGuildSlashCommands({
    config: regConfig,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body)) });
      return {
        ok: true,
        status: 200,
        async json() { return [{ id: 'cmd_1' }, { id: 'cmd_2' }, { id: 'cmd_3' }, { id: 'cmd_4' }, { id: 'cmd_5' }]; },
        async text() { return ''; },
      };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PUT');
  assert.equal(putRes.registeredIds?.length, 5);

  // CLI register-commands --dry-run --json fails closed when missing env, succeeds when set.
  const cliPath = path.resolve('bin/the-assistant.ts');
  const failCli = spawnSync(process.execPath, [cliPath, 'register-commands', '--dry-run', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, DISCORD_BOT_TOKEN: '', DISCORD_APPLICATION_ID: '', DISCORD_GUILD_ID: '' },
  });
  assert.equal(failCli.status, 2);
  assert.equal((JSON.parse(failCli.stdout) as { error: { code: string } }).error.code, 'MISSING_ENV');

  const okCli = spawnSync(process.execPath, [cliPath, 'register-commands', '--dry-run', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, ...SLASH_ENV },
  });
  assert.equal(okCli.status, 0, okCli.stdout + okCli.stderr);
  const okCliJson = JSON.parse(okCli.stdout) as { ok: boolean; dryRun: boolean; commandCount: number };
  assert.equal(okCliJson.ok, true);
  assert.equal(okCliJson.dryRun, true);
  assert.equal(okCliJson.commandCount, SLASH_COMMAND_NAMES.length);
});

test('DiscordGatewayClient enforces fail-closed type=2 auth, defaults intents=33281 with explicit override, ACKs type=5 before slow handler, and preserves type=3 HITL', async () => {
  const mockWs = new MockWebSocket();
  const fetchCalls: Array<{ url: string; body: Record<string, unknown>; ts: number }> = [];
  const logs: Array<{ level: string; eventType: string; message: string }> = [];
  const slashEvents: SlashCommandEvent[] = [];
  const hitlEvents: string[] = [];
  const releaseHandler = createDeferred<void>();

  const mockFetch: FetchLike = async (input, init) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    fetchCalls.push({ url: String(input), body, ts: Date.now() });
    return {
      ok: true,
      status: 200,
      async json() { return { id: 'msg_1', channel_id: SLASH_ENV.DISCORD_CHANNEL_ID }; },
      async text() { return ''; },
    };
  };

  const client = new DiscordGatewayClient({
    config: loadDiscordConfig(SLASH_ENV),
    webSocketFactory: () => mockWs,
    fetchImpl: mockFetch,
    onLog: (level, eventType, message) => {
      logs.push({ level, eventType, message });
    },
    onHitlDecision: (event) => {
      hitlEvents.push(event.hitlId);
      return { accepted: true, decision: 'approved' };
    },
    onSlashCommand: async (event) => {
      slashEvents.push(event);
      await releaseHandler.promise;
      return { content: 'Result with DISCORD_BOT_TOKEN=LEAKED_SLASH_SECRET' };
    },
  });

  client.connect();
  mockWs.emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }) });
  const identify = mockWs.sent
    .map((s) => JSON.parse(s) as { op: number; d?: { intents?: number } })
    .find((f) => f.op === 2);
  assert.equal(identify?.d?.intents, 33281); // GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT

  // Explicit options.intents override still takes precedence.
  const overrideWs = new MockWebSocket();
  const overrideClient = new DiscordGatewayClient({
    config: loadDiscordConfig(SLASH_ENV),
    intents: 513,
    webSocketFactory: () => overrideWs,
    fetchImpl: mockFetch,
    onHitlDecision: () => ({ accepted: true, decision: 'approved' }),
  });
  overrideClient.connect();
  overrideWs.emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }) });
  const overrideIdentify = overrideWs.sent
    .map((s) => JSON.parse(s) as { op: number; d?: { intents?: number } })
    .find((f) => f.op === 2);
  assert.equal(overrideIdentify?.d?.intents, 513);
  overrideClient.disconnect();

  const sendSlash = (overrides: Record<string, unknown>) => {
    mockWs.emit('message', {
      data: JSON.stringify({
        op: 0,
        s: 1,
        t: 'INTERACTION_CREATE',
        d: {
          type: 2,
          id: 'int_1',
          token: 'tok_1',
          application_id: SLASH_ENV.DISCORD_APPLICATION_ID,
          guild_id: SLASH_ENV.DISCORD_GUILD_ID,
          channel_id: SLASH_ENV.DISCORD_CHANNEL_ID,
          data: { name: 'status' },
          member: { user: { id: SLASH_ENV.DISCORD_ALLOWED_USER_IDS, username: 'owner', bot: false } },
          ...overrides,
        },
      }),
    });
  };

  // Fail-closed rejections: bot, wrong guild, wrong channel, unauthorized user.
  sendSlash({ id: 'int_bot', member: { user: { id: SLASH_ENV.DISCORD_ALLOWED_USER_IDS, bot: true } } });
  sendSlash({ id: 'int_guild', guild_id: '999999999999999999' });
  sendSlash({ id: 'int_chan', channel_id: '888888888888888888' });
  sendSlash({ id: 'int_user', member: { user: { id: '777777777777777777', username: 'intruder' } } });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(slashEvents.length, 0);
  assert.equal(fetchCalls.length, 4);
  for (const call of fetchCalls) {
    assert.equal(call.body.type, 4);
    assert.equal((call.body.data as { flags?: number }).flags, 64);
  }
  assert.ok(logs.some((l) => l.eventType === 'discord_slash_bot_blocked'));
  assert.ok(logs.some((l) => l.eventType === 'discord_slash_wrong_guild'));
  assert.ok(logs.some((l) => l.eventType === 'discord_slash_wrong_channel'));
  assert.ok(logs.some((l) => l.eventType === 'discord_slash_unauthorized'));

  // Valid command MUST ACK type=5 immediately BEFORE handler resolves, then send redacted follow-up.
  const startedAt = Date.now();
  sendSlash({ id: 'int_valid', token: 'tok_valid' });
  await new Promise((r) => setTimeout(r, 25));

  const ackCall = fetchCalls[4];
  assert.ok(ackCall);
  assert.equal(ackCall.body.type, 5);
  assert.ok(ackCall.ts - startedAt < 3000);
  assert.equal(slashEvents.length, 1);

  releaseHandler.resolve();
  await new Promise((r) => setTimeout(r, 25));

  const followupCall = fetchCalls[5];
  assert.ok(followupCall);
  assert.ok(followupCall.url.endsWith(`/webhooks/${SLASH_ENV.DISCORD_APPLICATION_ID}/tok_valid`));
  assert.ok(!String(followupCall.body.content).includes('LEAKED_SLASH_SECRET'));

  // Type=3 HITL button click still works in the same gateway client.
  mockWs.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 2,
      t: 'INTERACTION_CREATE',
      d: {
        type: 3,
        id: 'int_hitl',
        token: 'tok_hitl',
        channel_id: SLASH_ENV.DISCORD_CHANNEL_ID,
        data: { custom_id: 'hitl:approve:hitl_99' },
        member: { user: { id: SLASH_ENV.DISCORD_ALLOWED_USER_IDS, username: 'owner' } },
      },
    }),
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(hitlEvents, ['hitl_99']);
  assert.equal(fetchCalls[fetchCalls.length - 1].body.type, 7);

  client.disconnect();
});

test('Daemon runtime single-flight queue: /run, /status, /pause, /resume, startup recovery, and HIGH-risk HITL integration', async () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-daemon-e2e-'));
  const dbPath = path.join(workdir, 'daemon.sqlite');
  const logDir = path.join(workdir, 'logs');

  try {
    // Seed a stale 'running' task to verify crash/restart recovery on startup.
    const seedStore = new AssistantStore({ dbPath });
    const staleRun = seedStore.createRun({ taskTitle: 'stale', workerName: 'agy-cli' });
    seedStore.updateRunStatus(staleRun.id, 'running');
    const staleTask = seedStore.enqueueTask({
      id: 'task_stale_boot',
      prompt: 'interrupted task',
      workdir,
      source: 'discord',
      requestedBy: SLASH_ENV.DISCORD_ALLOWED_USER_IDS,
    });
    seedStore.claimNextQueuedTask();
    seedStore.attachTaskRun(staleTask.id, staleRun.id);
    seedStore.close();

    let activeCount = 0;
    let maxConcurrent = 0;
    const executedPrompts: string[] = [];
    const firstGate = createDeferred<void>();

    const mockWorker: WorkerAdapter = {
      name: 'agy-cli',
      async execute(task) {
        activeCount++;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        executedPrompts.push(task.prompt);
        try {
          if (task.prompt.includes('TASK_ONE')) {
            await firstGate.promise;
          }
          const isHigh = task.prompt.includes('HIGH_RISK');
          return {
            adapter: 'agy-cli',
            exitCode: 0,
            durationMs: 5,
            handoff: {
              schemaVersion: 1,
              source: 'agy-cli',
              status: 'ok',
              summary: isHigh ? 'git push origin main' : 'Safe read-only analysis complete',
              touchedFiles: isHigh ? ['.env'] : [],
              commands: isHigh ? ['git push origin main'] : [],
              actions: [],
              verifyStatus: 'PASS',
              done: true,
            },
          };
        } finally {
          activeCount--;
        }
      },
    };

    const runtime = createDaemonRuntime({
      discordConfig: loadDiscordConfig(SLASH_ENV),
      dbPath,
      logDir,
      maxConsecutiveErrors: 2,
      hitlSchedulerConfig: parseHitlSchedulerConfig({
        THE_ASSISTANT_HITL_TIMEOUT_SEC: '1800',
        THE_ASSISTANT_HITL_SWEEP_INTERVAL_SEC: '600',
      }),
      workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workdir }, { requireDefaultWorkdir: true }),
      agyCliBin: process.execPath,
      skipBinaryExistsCheck: true,
      adapterOverrides: { agy: mockWorker },
      webSocketFactory: () => new MockWebSocket(),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() { return { id: 'msg_card_1', channel_id: SLASH_ENV.DISCORD_CHANNEL_ID }; },
        async text() { return ''; },
      }),
      onLogLine: () => {},
    });

    runtime.start();

    // 1) Stale task recovered safely on startup.
    assert.equal(runtime.store.getTask('task_stale_boot')?.status, 'failed');
    assert.equal(runtime.store.getRun(staleRun.id)?.status, 'failed');

    // 2) /run with traversal workdir rejected before enqueue.
    const badRunResp = await runtime.taskQueue.handleSlashCommand({
      commandName: 'run',
      options: { prompt: 'bad', workdir: '../escape' },
      guildId: SLASH_ENV.DISCORD_GUILD_ID,
      channelId: SLASH_ENV.DISCORD_CHANNEL_ID,
      userId: SLASH_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'i_bad',
      interactionToken: 't_bad',
      applicationId: SLASH_ENV.DISCORD_APPLICATION_ID,
    });
    assert.match(badRunResp.content, /Rejected \/run/i);

    // 3) Enqueue two tasks concurrently; verify strict single-flight (maxConcurrent === 1).
    await runtime.taskQueue.handleSlashCommand({
      commandName: 'run',
      options: { prompt: 'TASK_ONE' },
      guildId: SLASH_ENV.DISCORD_GUILD_ID,
      channelId: SLASH_ENV.DISCORD_CHANNEL_ID,
      userId: SLASH_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'i_1',
      interactionToken: 't_1',
      applicationId: SLASH_ENV.DISCORD_APPLICATION_ID,
    });
    await runtime.taskQueue.handleSlashCommand({
      commandName: 'run',
      options: { prompt: 'TASK_TWO' },
      guildId: SLASH_ENV.DISCORD_GUILD_ID,
      channelId: SLASH_ENV.DISCORD_CHANNEL_ID,
      userId: SLASH_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'i_2',
      interactionToken: 't_2',
      applicationId: SLASH_ENV.DISCORD_APPLICATION_ID,
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(executedPrompts.length, 1);
    assert.equal(maxConcurrent, 1);

    // /pause while TASK_ONE is running prevents TASK_TWO from starting after TASK_ONE finishes.
    await runtime.taskQueue.handleSlashCommand({
      commandName: 'pause',
      options: {},
      guildId: SLASH_ENV.DISCORD_GUILD_ID,
      channelId: SLASH_ENV.DISCORD_CHANNEL_ID,
      userId: SLASH_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'i_p',
      interactionToken: 't_p',
      applicationId: SLASH_ENV.DISCORD_APPLICATION_ID,
    });
    firstGate.resolve();
    await runtime.taskQueue.waitForIdle();
    assert.equal(executedPrompts.length, 1);

    const statusResp = await runtime.taskQueue.handleSlashCommand({
      commandName: 'status',
      options: {},
      guildId: SLASH_ENV.DISCORD_GUILD_ID,
      channelId: SLASH_ENV.DISCORD_CHANNEL_ID,
      userId: SLASH_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'i_s',
      interactionToken: 't_s',
      applicationId: SLASH_ENV.DISCORD_APPLICATION_ID,
    });
    assert.match(statusResp.content, /PAUSED/);
    assert.match(statusResp.content, /Queued tasks: 1/);

    // /resume drains TASK_TWO.
    await runtime.taskQueue.handleSlashCommand({
      commandName: 'resume',
      options: {},
      guildId: SLASH_ENV.DISCORD_GUILD_ID,
      channelId: SLASH_ENV.DISCORD_CHANNEL_ID,
      userId: SLASH_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'i_r',
      interactionToken: 't_r',
      applicationId: SLASH_ENV.DISCORD_APPLICATION_ID,
    });
    await runtime.taskQueue.waitForIdle();
    assert.equal(executedPrompts.length, 2);
    assert.equal(maxConcurrent, 1);

    // 4) HIGH-risk task triggers Policy Gate HIGH -> HITL card -> blocks queue until approved.
    await runtime.taskQueue.handleSlashCommand({
      commandName: 'run',
      options: { prompt: 'HIGH_RISK deploy' },
      guildId: SLASH_ENV.DISCORD_GUILD_ID,
      channelId: SLASH_ENV.DISCORD_CHANNEL_ID,
      userId: SLASH_ENV.DISCORD_ALLOWED_USER_IDS,
      interactionId: 'i_h',
      interactionToken: 't_h',
      applicationId: SLASH_ENV.DISCORD_APPLICATION_ID,
    });
    await runtime.taskQueue.waitForIdle();
    const pendingHitl = runtime.store.listPendingHitl();
    assert.equal(pendingHitl.length, 1);
    assert.equal(runtime.store.countTasksByStatus().waiting_hitl, 1);

    const resolved = await runtime.orchestrator.handleHitlDecision({
      hitlId: pendingHitl[0].id,
      action: 'approve',
      userId: SLASH_ENV.DISCORD_ALLOWED_USER_IDS,
      username: 'owner',
      interactionId: 'i_btn',
      interactionToken: 't_btn',
    });
    assert.equal(resolved.accepted, true);
    assert.equal(runtime.store.listPendingHitl().length, 0);
    assert.equal(runtime.store.countTasksByStatus().waiting_hitl, 0);

    await runtime.stop();
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});
