import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  loadDiscordConfig,
  runSmokeHitl,
  type FetchLike,
  type WebSocketLike,
} from '../src/discord/index.ts';

const execFileAsync = promisify(execFile);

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

const VALID_ENV = {
  DISCORD_BOT_TOKEN: 'TEST_FAKE_BOT_TOKEN_1234567890_SAFE',
  DISCORD_CHANNEL_ID: '123456789012345678',
  DISCORD_ALLOWED_USER_IDS: '987654321098765432',
};

function createMockFetch(calls: Array<{ url: string; body: Record<string, unknown> }>): FetchLike {
  return async (input, init) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ url, body });
    return {
      ok: true,
      status: 200,
      async json() {
        return { id: 'msg_smoke_1', channel_id: VALID_ENV.DISCORD_CHANNEL_ID };
      },
      async text() {
        return '';
      },
    };
  };
}

test('runSmokeHitl waits for READY, enforces allowlist & hitlId, resolves on pause, and closes WS', async () => {
  const mockWs = new MockWebSocket();
  const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

  const promise = runSmokeHitl({
    config: loadDiscordConfig(VALID_ENV),
    hitlId: 'smoke_test_01',
    runId: 'smoke_run_01',
    timeoutMs: 2_000,
    readyTimeoutMs: 1_000,
    webSocketFactory: () => mockWs,
    fetchImpl: createMockFetch(fetchCalls),
  });

  // Trigger HELLO -> READY
  mockWs.emit('message', {
    data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }),
  });
  mockWs.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 1,
      t: 'READY',
      d: { session_id: 'sess_1', resume_gateway_url: 'wss://gateway.discord.gg/?v=10' },
    }),
  });

  // Wait for card POST
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fetchCalls.length, 1);
  const cardPayload = fetchCalls[0].body as {
    components: Array<{ components: Array<{ label: string; custom_id: string }> }>;
  };
  assert.deepEqual(
    cardPayload.components[0].components.map((b) => b.label),
    ['Approve', 'Reject', 'Pause'],
  );

  // 1) Unauthorized user click -> blocked (type 4)
  mockWs.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 2,
      t: 'INTERACTION_CREATE',
      d: {
        type: 3,
        id: 'int_unauth',
        token: 'tok_unauth',
        channel_id: VALID_ENV.DISCORD_CHANNEL_ID,
        data: { custom_id: 'hitl:approve:smoke_test_01' },
        member: { user: { id: '111111111111111111', username: 'intruder' } },
      },
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(fetchCalls[fetchCalls.length - 1].body.type, 4);

  // 2) Authorized user click for a different hitlId -> ignored (type 4)
  mockWs.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 3,
      t: 'INTERACTION_CREATE',
      d: {
        type: 3,
        id: 'int_other',
        token: 'tok_other',
        channel_id: VALID_ENV.DISCORD_CHANNEL_ID,
        data: { custom_id: 'hitl:approve:smoke_other_99' },
        member: { user: { id: '987654321098765432', username: 'owner' } },
      },
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(fetchCalls[fetchCalls.length - 1].body.type, 4);

  // 3) Authorized user clicks Pause on active smoke card -> updates card (type 7) and resolves
  mockWs.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 4,
      t: 'INTERACTION_CREATE',
      d: {
        type: 3,
        id: 'int_ok',
        token: 'tok_ok',
        channel_id: VALID_ENV.DISCORD_CHANNEL_ID,
        data: { custom_id: 'hitl:pause:smoke_test_01' },
        member: { user: { id: '987654321098765432', username: 'owner' } },
      },
    }),
  });

  const result = await promise;
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.status, 'resolved');
    assert.equal(result.hitlId, 'smoke_test_01');
    assert.equal(result.messageId, 'msg_smoke_1');
    assert.equal(result.action, 'pause');
    assert.equal(result.decision, 'paused');
    assert.equal(result.userId, '987654321098765432');
    assert.equal(result.username, 'owner');
  }
  assert.equal(fetchCalls[fetchCalls.length - 1].body.type, 7);
  assert.equal(mockWs.closed, true);
});

test('runSmokeHitl returns SMOKE_HITL_TIMEOUT and closes WS when no click arrives', async () => {
  const mockWs = new MockWebSocket();
  const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

  const promise = runSmokeHitl({
    config: loadDiscordConfig(VALID_ENV),
    timeoutMs: 40,
    readyTimeoutMs: 500,
    webSocketFactory: () => mockWs,
    fetchImpl: createMockFetch(fetchCalls),
  });

  mockWs.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 1,
      t: 'READY',
      d: { session_id: 'sess_timeout' },
    }),
  });

  const result = await promise;
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 'timeout');
    assert.equal(result.error.code, 'SMOKE_HITL_TIMEOUT');
    assert.equal(result.messageId, 'msg_smoke_1');
  }
  assert.equal(mockWs.closed, true);
});

test('runSmokeHitl rejects and closes WS on READY timeout', async () => {
  const mockWs = new MockWebSocket();

  await assert.rejects(
    () =>
      runSmokeHitl({
        config: loadDiscordConfig(VALID_ENV),
        timeoutMs: 500,
        readyTimeoutMs: 40,
        webSocketFactory: () => mockWs,
        fetchImpl: createMockFetch([]),
      }),
    /Timed out waiting for Discord Gateway READY/,
  );

  assert.equal(mockWs.closed, true);
});

test('CLI smoke-hitl fails closed with JSON error when DISCORD_* env is missing', async () => {
  const binPath = path.resolve(process.cwd(), 'bin', 'the-assistant.ts');
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  delete cleanEnv.DISCORD_BOT_TOKEN;
  delete cleanEnv.DISCORD_CHANNEL_ID;
  delete cleanEnv.DISCORD_ALLOWED_USER_IDS;

  let exitCode = 0;
  let stdout = '';
  try {
    const res = await execFileAsync(process.execPath, [binPath, 'smoke-hitl'], {
      env: cleanEnv,
    });
    stdout = res.stdout;
  } catch (err) {
    const e = err as { code?: number; stdout?: string };
    exitCode = e.code ?? -1;
    stdout = e.stdout ?? '';
  }

  assert.equal(exitCode, 2);
  const parsed = JSON.parse(stdout) as { ok: boolean; error: { code: string } };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, 'MISSING_ENV');
});
