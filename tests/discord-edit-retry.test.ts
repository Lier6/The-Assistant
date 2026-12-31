import assert from 'node:assert/strict';
import test from 'node:test';

import { DiscordGatewayClient, loadDiscordConfig, type FetchLike } from '../src/discord/index.ts';

const CHANNEL = '123456789012345678';
const MESSAGE = '999888777666555444';

function gatewayWith(
  fetchImpl: FetchLike,
  logs: Array<{ level: string; eventType: string; message: string }> = [],
  editTimeoutMs?: number,
): DiscordGatewayClient {
  return new DiscordGatewayClient({
    config: loadDiscordConfig({
      DISCORD_BOT_TOKEN: 'TEST_FAKE_BOT_TOKEN_1234567890_SAFE',
      DISCORD_APPLICATION_ID: '111222333444555666',
      DISCORD_GUILD_ID: '222333444555666777',
      DISCORD_CHANNEL_ID: CHANNEL,
      DISCORD_ALLOWED_USER_IDS: '987654321098765432',
    }),
    onHitlDecision: () => ({ ok: true }) as never,
    onLog: (level, eventType, message) => {
      logs.push({ level, eventType, message });
    },
    fetchImpl,
    editTimeoutMs,
  });
}

const okResponse = { ok: true, status: 200, json: async () => ({ id: MESSAGE }), text: async () => '' };

test('editChannelMessage retries transient network errors (fetch failed) and succeeds without logging an error', async () => {
  const logs: Array<{ level: string; eventType: string; message: string }> = [];
  const methods: Array<string | undefined> = [];
  const bodies: unknown[] = [];
  const gateway = gatewayWith(async (_url, init) => {
    methods.push(init?.method);
    bodies.push(init?.body);
    if (methods.length < 3) {
      throw new TypeError('fetch failed');
    }
    return okResponse;
  }, logs);

  const ok = await gateway.editChannelMessage(CHANNEL, MESSAGE, 'Task completed');
  assert.equal(ok, true);
  assert.equal(methods.length, 3);
  assert.deepEqual(methods, ['PATCH', 'PATCH', 'PATCH']);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(bodies[1], bodies[2]);
  assert.equal(logs.filter((l) => l.eventType === 'discord_edit_message_failed').length, 0);
});

test('editChannelMessage retries transient HTTP 5xx responses and succeeds', async () => {
  const logs: Array<{ level: string; eventType: string; message: string }> = [];
  let calls = 0;
  const gateway = gatewayWith(async () => {
    calls += 1;
    if (calls === 1) {
      return { ok: false, status: 502, json: async () => ({}), text: async () => 'Bad Gateway' };
    }
    return okResponse;
  }, logs);

  const ok = await gateway.editChannelMessage(CHANNEL, MESSAGE, 'Final card');
  assert.equal(ok, true);
  assert.equal(calls, 2);
  assert.equal(logs.filter((l) => l.eventType === 'discord_edit_message_failed').length, 0);
});

test('editChannelMessage bounds retries on persistent network errors and logs once', async () => {
  const logs: Array<{ level: string; eventType: string; message: string }> = [];
  let calls = 0;
  const gateway = gatewayWith(async () => {
    calls += 1;
    throw new TypeError('fetch failed');
  }, logs);

  const ok = await gateway.editChannelMessage(CHANNEL, MESSAGE, 'Still failing');
  assert.equal(ok, false);
  assert.equal(calls, 3);
  const editLogs = logs.filter((l) => l.eventType === 'discord_edit_message_failed');
  assert.equal(editLogs.length, 1);
  assert.equal(editLogs[0]!.level, 'error');
  assert.match(editLogs[0]!.message, /Network error: fetch failed/);
});

test('editChannelMessage does not retry permanent 4xx errors or AbortError', async () => {
  const logs404: Array<{ level: string; eventType: string; message: string }> = [];
  let calls404 = 0;
  const gw404 = gatewayWith(async () => {
    calls404 += 1;
    return {
      ok: false,
      status: 404,
      json: async () => ({ code: 10008, message: 'Unknown Message' }),
      text: async () => '{"code":10008,"message":"Unknown Message"}',
    };
  }, logs404);

  assert.equal(await gw404.editChannelMessage(CHANNEL, MESSAGE, 'missing'), false);
  assert.equal(calls404, 1);
  assert.equal(logs404.filter((l) => l.eventType === 'discord_edit_message_failed').length, 1);

  const logsAbort: Array<{ level: string; eventType: string; message: string }> = [];
  let callsAbort = 0;
  const gwAbort = gatewayWith(async () => {
    callsAbort += 1;
    throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
  }, logsAbort);

  assert.equal(await gwAbort.editChannelMessage(CHANNEL, MESSAGE, 'aborted'), false);
  assert.equal(callsAbort, 1);
  assert.equal(logsAbort.filter((l) => l.eventType === 'discord_edit_message_failed').length, 1);
});

test('editOriginalInteractionMessage retries transient network errors and succeeds', async () => {
  const logs: Array<{ level: string; eventType: string; message: string }> = [];
  let calls = 0;
  const gateway = gatewayWith(async () => {
    calls += 1;
    if (calls === 1) {
      throw new TypeError('fetch failed');
    }
    return okResponse;
  }, logs);

  const ok = await gateway.editOriginalInteractionMessage('interaction_token_1', { content: 'Done' });
  assert.equal(ok, true);
  assert.equal(calls, 2);
  assert.equal(logs.filter((l) => l.eventType === 'discord_edit_original_failed').length, 0);
});

test('editChannelMessage stops after 3 persistent 5xx responses and logs the HTTP status once', async () => {
  const logs: Array<{ level: string; eventType: string; message: string }> = [];
  let calls = 0;
  const gateway = gatewayWith(async () => {
    calls += 1;
    return { ok: false, status: 503, json: async () => ({}), text: async () => 'Service Unavailable' };
  }, logs);

  assert.equal(await gateway.editChannelMessage(CHANNEL, MESSAGE, 'Unavailable'), false);
  assert.equal(calls, 3);
  const editLogs = logs.filter((l) => l.eventType === 'discord_edit_message_failed');
  assert.equal(editLogs.length, 1);
  assert.match(editLogs[0]!.message, /HTTP 503/);
});

test('a newer edit of a message is sent after the older one finishes retrying', async () => {
  const sent: string[] = [];
  const gateway = gatewayWith(async (_url, init) => {
    sent.push((JSON.parse(String(init?.body)) as { content: string }).content);
    if (sent.length === 1) {
      throw new TypeError('fetch failed');
    }
    return okResponse;
  });

  const older = gateway.editChannelMessage(CHANNEL, MESSAGE, 'waiting');
  const newer = gateway.editChannelMessage(CHANNEL, MESSAGE, 'rejected');
  assert.deepEqual(await Promise.all([older, newer]), [true, true]);
  assert.deepEqual(sent, ['waiting', 'waiting', 'rejected']);
});

test('a failed edit does not block the next edit of the same message', async () => {
  let calls = 0;
  const gateway = gatewayWith(async () => {
    calls += 1;
    if (calls === 1) {
      return { ok: false, status: 400, json: async () => ({}), text: async () => 'Bad Request' };
    }
    return okResponse;
  });

  const results = await Promise.all([
    gateway.editChannelMessage(CHANNEL, MESSAGE, 'bad'),
    gateway.editChannelMessage(CHANNEL, MESSAGE, 'good'),
  ]);
  assert.deepEqual(results, [false, true]);
});

test('edits of different messages do not wait for each other', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gateway = gatewayWith(async (url) => {
    if (String(url).endsWith(MESSAGE)) await held;
    return okResponse;
  });

  const slow = gateway.editChannelMessage(CHANNEL, MESSAGE, 'slow');
  assert.equal(await gateway.editChannelMessage(CHANNEL, '999888777666555445', 'fast'), true);
  release();
  assert.equal(await slow, true);
});

test('a hung edit request times out and is retried', async () => {
  let calls = 0;
  const gateway = gatewayWith((_url, init) => {
    calls += 1;
    if (calls > 1) return Promise.resolve(okResponse);
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
  }, [], 20);
  // AbortSignal.timeout does not keep the event loop alive; a real socket would.
  const keepAlive = setTimeout(() => {}, 5_000);
  try {
    assert.equal(await gateway.editChannelMessage(CHANNEL, MESSAGE, 'hung'), true);
    assert.equal(calls, 2);
  } finally {
    clearTimeout(keepAlive);
  }
});
