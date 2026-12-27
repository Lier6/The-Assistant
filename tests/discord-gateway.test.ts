import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  DISCORD_CUSTOM_ID_MAX_LEN,
  DISCORD_EMBED_FOOTER_MAX_LEN,
  DISCORD_MESSAGE_CONTENT_MAX_LEN,
  DiscordConfigError,
  DiscordGatewayClient,
  buildHandoffCardPayload,
  buildHitlCustomId,
  buildResolvedCardUpdate,
  loadDiscordConfig,
  parseHitlCustomId,
  truncate,
  type FetchLike,
  type HitlDecisionEvent,
  type WebSocketLike,
} from '../src/discord/index.ts';
import { TheAssistantOrchestrator } from '../src/orchestrator/orchestrator.ts';
import { PolicyGate } from '../src/policy/policy-gate.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

const execFileAsync = promisify(execFile);

class MockWebSocket implements WebSocketLike {
  readyState = 1;
  sent: string[] = [];
  closed = false;
  closeCode?: number;
  closeReason?: string;
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = 3;
    this.emit('close', { code, reason });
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

test('loadDiscordConfig fails closed on missing or placeholder env', () => {
  assert.throws(() => loadDiscordConfig({}), DiscordConfigError);
  assert.throws(
    () => loadDiscordConfig({ ...VALID_ENV, DISCORD_BOT_TOKEN: 'REPLACE_WITH_DISCORD_BOT_TOKEN' }),
    (err: unknown) => err instanceof DiscordConfigError && err.code === 'INVALID_ENV',
  );
  assert.throws(
    () => loadDiscordConfig({ ...VALID_ENV, DISCORD_ALLOWED_USER_IDS: '' }),
    (err: unknown) => err instanceof DiscordConfigError && err.code === 'MISSING_ENV',
  );
  assert.throws(
    () => loadDiscordConfig({ ...VALID_ENV, DISCORD_CHANNEL_ID: 'not-a-snowflake' }),
    (err: unknown) => err instanceof DiscordConfigError && err.code === 'INVALID_ENV',
  );

  const cfg = loadDiscordConfig(VALID_ENV);
  assert.equal(cfg.channelId, VALID_ENV.DISCORD_CHANNEL_ID);
  assert.ok(cfg.allowedUserIds.has('987654321098765432'));
});

test('buildHandoffCardPayload renders Approve/Reject/Pause buttons and redacts secrets', () => {
  const payload = buildHandoffCardPayload({
    hitlId: 'hitl_abc123',
    runId: 'run_xyz',
    taskTitle: 'Deploy check',
    riskLevel: 'HIGH',
    summary: 'Tried reading DISCORD_BOT_TOKEN=supersecret12345',
    reasons: ['Touched sensitive file: .env'],
    consecutiveErrors: 0,
    verifyStatus: 'PASS',
  });

  const buttons = payload.components[0].components;
  assert.deepEqual(
    buttons.map((b) => b.custom_id),
    ['hitl:approve:hitl_abc123', 'hitl:reject:hitl_abc123', 'hitl:pause:hitl_abc123'],
  );
  assert.ok(!payload.embeds[0].description.includes('supersecret12345'));
});

test('DiscordGatewayClient handles HELLO/IDENTIFY, sends card, and enforces HITL allowlist', async () => {
  const mockWs = new MockWebSocket();
  const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const decisions: HitlDecisionEvent[] = [];

  const mockFetch: FetchLike = async (input, init) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    fetchCalls.push({ url, body });
    return {
      ok: true,
      status: 200,
      async json() {
        return { id: 'msg_001', channel_id: VALID_ENV.DISCORD_CHANNEL_ID };
      },
      async text() {
        return '';
      },
    };
  };

  const client = new DiscordGatewayClient({
    config: loadDiscordConfig(VALID_ENV),
    webSocketFactory: () => mockWs,
    fetchImpl: mockFetch,
    onHitlDecision: (event) => {
      decisions.push(event);
      return { accepted: true, decision: 'approved' };
    },
  });

  client.connect();
  mockWs.emit('message', {
    data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }),
  });

  const sentOps = mockWs.sent.map((frame) => (JSON.parse(frame) as { op: number }).op);
  assert.ok(sentOps.includes(1)); // HEARTBEAT
  assert.ok(sentOps.includes(2)); // IDENTIFY

  const sentMsg = await client.sendHandoffCard({
    hitlId: 'hitl_42',
    runId: 'run_42',
    taskTitle: 'Gate test',
    riskLevel: 'HIGH',
    summary: 'git push origin main',
    reasons: ['Dangerous git command: git push origin main'],
    consecutiveErrors: 0,
    verifyStatus: 'PASS',
  });
  assert.equal(sentMsg.messageId, 'msg_001');

  // Unauthorized click MUST be blocked fail-closed.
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
        data: { custom_id: 'hitl:approve:hitl_42' },
        member: { user: { id: '111111111111111111', username: 'intruder' } },
      },
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(decisions.length, 0);
  const unauthReply = fetchCalls[fetchCalls.length - 1];
  assert.equal(unauthReply.body.type, 4);

  // Authorized click invokes callback and updates card (type 7).
  mockWs.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 3,
      t: 'INTERACTION_CREATE',
      d: {
        type: 3,
        id: 'int_ok',
        token: 'tok_ok',
        channel_id: VALID_ENV.DISCORD_CHANNEL_ID,
        data: { custom_id: 'hitl:approve:hitl_42' },
        member: { user: { id: '987654321098765432', username: 'owner' } },
      },
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].action, 'approve');
  assert.equal(decisions[0].hitlId, 'hitl_42');
  const authReply = fetchCalls[fetchCalls.length - 1];
  assert.equal(authReply.body.type, 7);

  client.disconnect();
  assert.equal(mockWs.closed, true);
});

test('Phase 2A (a): authorized user clicking in wrong or missing channel_id is rejected fail-closed without mutating SQLite', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  const run = store.createRun({ taskTitle: 'Channel lock test', workerName: 'agy-cli' });
  const hitl = store.enqueueHitl({ runId: run.id, reason: 'Needs review' });

  const mockWs = new MockWebSocket();
  const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const decisions: HitlDecisionEvent[] = [];

  const mockFetch: FetchLike = async (input, init) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    fetchCalls.push({ url, body });
    return { ok: true, status: 200, async json() { return {}; }, async text() { return ''; } };
  };

  const client = new DiscordGatewayClient({
    config: loadDiscordConfig(VALID_ENV),
    webSocketFactory: () => mockWs,
    fetchImpl: mockFetch,
    onHitlDecision: (event) => {
      decisions.push(event);
      store.resolveHitl(event.hitlId, 'approved', event.userId);
      return { accepted: true, decision: 'approved' };
    },
  });

  client.connect();

  // Wrong channel_id with allowlisted user
  mockWs.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 1,
      t: 'INTERACTION_CREATE',
      d: {
        type: 3,
        id: 'int_wrong_ch',
        token: 'tok_wrong_ch',
        channel_id: '999999999999999999',
        data: { custom_id: `hitl:approve:${hitl.id}` },
        member: { user: { id: '987654321098765432', username: 'owner' } },
      },
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(decisions.length, 0);
  assert.equal(store.getHitlItem(hitl.id)?.status, 'pending');
  assert.equal(fetchCalls[fetchCalls.length - 1].body.type, 4);
  const wrongData = fetchCalls[fetchCalls.length - 1].body.data as { flags?: number; content?: string };
  assert.equal(wrongData.flags, 64);
  assert.match(wrongData.content ?? '', /channel/i);

  // Missing channel_id with allowlisted user
  mockWs.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 2,
      t: 'INTERACTION_CREATE',
      d: {
        type: 3,
        id: 'int_missing_ch',
        token: 'tok_missing_ch',
        data: { custom_id: `hitl:approve:${hitl.id}` },
        member: { user: { id: '987654321098765432', username: 'owner' } },
      },
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(decisions.length, 0);
  assert.equal(store.getHitlItem(hitl.id)?.status, 'pending');
  assert.equal(fetchCalls[fetchCalls.length - 1].body.type, 4);

  client.disconnect();
  store.close();
});

test('Phase 2A (b): expired HITL persists atomically, disables card buttons, and blocks late clicks', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  const run = store.createRun({ taskTitle: 'Expiry test', workerName: 'agy-cli' });
  const hitl = store.enqueueHitl({ runId: run.id, reason: 'Sensitive action' });

  const fetchCalls: Array<{ url: string; method?: string; body: Record<string, unknown> }> = [];
  const mockFetch: FetchLike = async (input, init) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    fetchCalls.push({ url, method: init?.method, body });
    return {
      ok: true,
      status: 200,
      async json() { return { id: 'msg_exp_1', channel_id: VALID_ENV.DISCORD_CHANNEL_ID }; },
      async text() { return ''; },
    };
  };

  const client = new DiscordGatewayClient({
    config: loadDiscordConfig(VALID_ENV),
    fetchImpl: mockFetch,
    onHitlDecision: async (event) => orchestrator.handleHitlDecision(event),
  });

  const orchestrator = new TheAssistantOrchestrator({
    store,
    policyGate: new PolicyGate(),
    hitlNotifier: client,
  });

  // Transition pending -> expired atomically
  const expired = orchestrator.expireHitlItem(hitl.id, 'Timed out after 60s');
  assert.ok(expired);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.decidedBy, 'system:timeout');
  assert.ok(expired.decidedAt);
  assert.equal(expired.decisionNote, 'Timed out after 60s');

  // Re-expiring or resolving again must fail atomically (changes === 0)
  assert.equal(store.expireHitl(hitl.id, 'duplicate'), null);
  assert.equal(store.resolveHitl(hitl.id, 'approved', '987654321098765432'), null);
  assert.equal(store.getHitlItem(hitl.id)?.status, 'expired');

  // Card update disables all buttons
  const expiredCard = buildResolvedCardUpdate({
    hitlId: hitl.id,
    decision: 'expired',
    decidedBy: 'system:timeout',
    note: 'Timed out after 60s',
  });
  assert.ok(expiredCard.components[0].components.every((btn) => btn.disabled === true));

  // PATCH call via expireHandoffCard sends disabled card
  await client.expireHandoffCard({
    channelId: VALID_ENV.DISCORD_CHANNEL_ID,
    messageId: 'msg_exp_1',
    hitlId: hitl.id,
  });
  assert.equal(fetchCalls[0].method, 'PATCH');
  const patchedComponents = (fetchCalls[0].body.components as Array<{
    components: Array<{ disabled?: boolean }>;
  }>)[0].components;
  assert.ok(patchedComponents.every((btn) => btn.disabled === true));

  // Late click after expiry is blocked with HITL_EXPIRED
  const lateOutcome = await orchestrator.handleHitlDecision({
    hitlId: hitl.id,
    action: 'approve',
    userId: '987654321098765432',
    username: 'owner',
    interactionId: 'int_late',
    interactionToken: 'tok_late',
  });
  assert.equal(lateOutcome.accepted, false);
  assert.equal(lateOutcome.reason, 'HITL_EXPIRED');
  assert.equal(store.getHitlItem(hitl.id)?.status, 'expired');

  store.close();
});

test('Phase 2A (c): footer.text and outcome.reason redact secrets and truncate to Discord limits; custom_id enforces 100-char limit', async () => {
  const secretToken = 'DISCORD_BOT_TOKEN=ULTRA_SECRET_TOKEN_987654321';
  const longHitlId = `${'a'.repeat(50)}_${secretToken}_${'b'.repeat(2200)}`;

  // custom_id enforces 100-char fail-closed limit (never truncates hitlId and breaks lookup)
  assert.throws(
    () =>
      buildResolvedCardUpdate({
        hitlId: longHitlId,
        decision: 'approved',
        decidedBy: '987654321098765432',
        note: `note with ${secretToken}`,
      }),
    /exceeds Discord limit/,
  );

  // footer.text via card builder redacts secrets and stays <= 2048 chars
  const secretHitlId = `hitl_${secretToken}`;
  const resolvedWithSecret = buildResolvedCardUpdate({
    hitlId: secretHitlId,
    decision: 'approved',
    decidedBy: '987654321098765432',
    note: `note with ${secretToken} ${'n'.repeat(1200)}`,
  });
  const cardFooter = resolvedWithSecret.embeds[0].footer.text;
  assert.ok(cardFooter.length <= DISCORD_EMBED_FOOTER_MAX_LEN);
  assert.ok(!cardFooter.includes('ULTRA_SECRET_TOKEN_987654321'));
  assert.ok(!resolvedWithSecret.embeds[0].description.includes('ULTRA_SECRET_TOKEN_987654321'));
  assert.ok(resolvedWithSecret.embeds[0].description.length <= 1000);

  // truncate() helper directly enforces DISCORD_EMBED_FOOTER_MAX_LEN and redacts
  const truncatedFooter = truncate(`HITL ID: ${secretToken} ${'b'.repeat(2200)}`, DISCORD_EMBED_FOOTER_MAX_LEN);
  assert.equal(truncatedFooter.length, DISCORD_EMBED_FOOTER_MAX_LEN);
  assert.ok(!truncatedFooter.includes('ULTRA_SECRET_TOKEN_987654321'));

  const maxSafeHitlId = 'x'.repeat(DISCORD_CUSTOM_ID_MAX_LEN - 'hitl:approve:'.length);
  const validCustomId = buildHitlCustomId('approve', maxSafeHitlId);
  assert.equal(validCustomId.length, DISCORD_CUSTOM_ID_MAX_LEN);
  assert.deepEqual(parseHitlCustomId(validCustomId), { action: 'approve', hitlId: maxSafeHitlId });

  assert.throws(
    () => buildHitlCustomId('approve', `${maxSafeHitlId}z`),
    /exceeds Discord limit/,
  );
  assert.throws(
    () => buildHitlCustomId('approve', 'bad:id'),
    /must not contain ":"/,
  );
  assert.equal(parseHitlCustomId(`hitl:approve:${'x'.repeat(120)}`), null);

  // outcome.reason in ephemeral response is redacted and truncated <= 2000 chars
  const mockWs = new MockWebSocket();
  const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const client = new DiscordGatewayClient({
    config: loadDiscordConfig(VALID_ENV),
    webSocketFactory: () => mockWs,
    fetchImpl: async (input, init) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      fetchCalls.push({ url: String(input), body });
      return { ok: true, status: 200, async json() { return {}; }, async text() { return ''; } };
    },
    onHitlDecision: () => ({
      accepted: false,
      reason: `Rejected because ${secretToken} ${'r'.repeat(2500)}`,
    }),
  });

  client.connect();
  mockWs.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 1,
      t: 'INTERACTION_CREATE',
      d: {
        type: 3,
        id: 'int_long_reason',
        token: 'tok_long_reason',
        channel_id: VALID_ENV.DISCORD_CHANNEL_ID,
        data: { custom_id: 'hitl:approve:hitl_short' },
        member: { user: { id: '987654321098765432', username: 'owner' } },
      },
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const replyData = fetchCalls[fetchCalls.length - 1].body.data as { content?: string };
  assert.ok(replyData.content);
  assert.ok(replyData.content.length <= DISCORD_MESSAGE_CONTENT_MAX_LEN);
  assert.ok(!replyData.content.includes('ULTRA_SECRET_TOKEN_987654321'));

  client.disconnect();
});

test('DiscordGatewayClient handles OP_RECONNECT safely: resumes session, prevents duplicate sockets, and resets backoff after RESUMED', async () => {
  const sockets: MockWebSocket[] = [];
  const urls: string[] = [];
  const logs: Array<{ level: string; eventType: string; message: string }> = [];

  const client = new DiscordGatewayClient({
    config: loadDiscordConfig(VALID_ENV),
    reconnectDelayMs: 25,
    maxReconnectDelayMs: 200,
    reconnectJitterRatio: 0,
    webSocketFactory: (url) => {
      urls.push(url);
      const ws = new MockWebSocket();
      sockets.push(ws);
      return ws;
    },
    onHitlDecision: () => ({ accepted: false, reason: 'unused' }),
    onLog: (level, eventType, message) => {
      logs.push({ level, eventType, message });
    },
  });

  client.connect();
  // Calling connect() again while socket is already OPEN must be a no-op (no duplicate connection).
  client.connect();
  assert.equal(sockets.length, 1);

  const ws1 = sockets[0];
  ws1.emit('message', {
    data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }),
  });
  ws1.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 42,
      t: 'READY',
      d: {
        session_id: 'sess_reconnect_01',
        resume_gateway_url: 'wss://resume-gateway.discord.gg',
      },
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Simulate Discord Gateway OP_RECONNECT (op=7).
  ws1.emit('message', {
    data: JSON.stringify({ op: 7, d: null }),
  });
  // Stale/duplicate OP_RECONNECT and close events on old socket must be ignored.
  ws1.emit('message', {
    data: JSON.stringify({ op: 7, d: null }),
  });
  ws1.emit('close', { code: 4000, reason: 'duplicate_close' });

  assert.equal(ws1.closed, true);
  assert.equal(ws1.closeCode, 4000);
  assert.equal(ws1.closeReason, 'reconnect');
  assert.ok(
    logs.some(
      (l) => l.eventType === 'discord_ws_reconnect' && l.message === 'Gateway requested reconnect.',
    ),
  );
  assert.equal(
    logs.filter((l) => l.eventType === 'discord_ws_reconnect_scheduled').length,
    1,
  );

  // Wait for scheduled reconnect to fire and open exactly one replacement socket.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(sockets.length, 2);
  assert.equal(urls[1], 'wss://resume-gateway.discord.gg/?v=10&encoding=json');

  // New socket receives HELLO -> must send OP_RESUME (op=6) with saved session_id and seq.
  const ws2 = sockets[1];
  ws2.emit('message', {
    data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }),
  });
  const ws2Frames = ws2.sent.map((frame) => JSON.parse(frame) as { op: number; d?: Record<string, unknown> });
  const resumeFrame = ws2Frames.find((f) => f.op === 6);
  assert.ok(resumeFrame, 'Expected OP_RESUME frame on reconnected socket');
  assert.equal(resumeFrame.d?.session_id, 'sess_reconnect_01');
  assert.equal(resumeFrame.d?.seq, 42);
  assert.equal(ws2Frames.some((f) => f.op === 2), false, 'Should not send OP_IDENTIFY when resuming');

  // RESUMED resets backoff counter.
  ws2.emit('message', {
    data: JSON.stringify({ op: 0, s: 43, t: 'RESUMED', d: {} }),
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(logs.some((l) => l.eventType === 'discord_resumed'));

  // Trigger another OP_RECONNECT -> must start back at attempt 1 (25ms), then cancel cleanly on disconnect().
  ws2.emit('message', {
    data: JSON.stringify({ op: 7, d: null }),
  });
  const scheduledLogs = logs.filter((l) => l.eventType === 'discord_ws_reconnect_scheduled');
  assert.equal(scheduledLogs.length, 2);
  assert.match(scheduledLogs[1].message, /attempt 1 in 25ms/);

  client.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(sockets.length, 2, 'disconnect() must cancel pending reconnect timer');
});

test('DiscordGatewayClient applies capped exponential backoff, recovers from factory throws, and falls back from dead resume_gateway_url', async () => {
  const urls: string[] = [];
  const sockets: MockWebSocket[] = [];
  const logs: Array<{ level: string; eventType: string; message: string }> = [];
  let connectCall = 0;

  const client = new DiscordGatewayClient({
    config: loadDiscordConfig(VALID_ENV),
    reconnectDelayMs: 15,
    maxReconnectDelayMs: 45,
    reconnectJitterRatio: 0,
    webSocketFactory: (url) => {
      connectCall += 1;
      urls.push(url);
      if (connectCall === 3) {
        throw new Error('simulated transient constructor failure');
      }
      const ws = new MockWebSocket();
      sockets.push(ws);
      return ws;
    },
    onHitlDecision: () => ({ accepted: false, reason: 'unused' }),
    onLog: (level, eventType, message) => {
      logs.push({ level, eventType, message });
    },
  });

  client.connect();
  const ws1 = sockets[0];
  ws1.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 10,
      t: 'READY',
      d: { session_id: 'sess_backoff', resume_gateway_url: 'wss://resume-dead.discord.gg' },
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Attempt 1 (15ms) -> connects to resume_gateway_url -> closes immediately before RESUMED.
  ws1.emit('message', { data: JSON.stringify({ op: 7, d: null }) });
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(connectCall, 2);
  assert.equal(urls[1], 'wss://resume-dead.discord.gg/?v=10&encoding=json');

  // Attempt 2 (30ms) -> webSocketFactory throws synchronously -> logs failure, clears resume_gateway_url, schedules attempt 3 (45ms cap).
  sockets[1].close(1006, 'network_drop');
  await new Promise((resolve) => setTimeout(resolve, 55));
  assert.equal(connectCall, 3);
  assert.ok(logs.some((l) => l.eventType === 'discord_ws_connect_failed'));

  // Wait for attempt 3 (45ms cap) -> falls back to default config.gatewayUrl.
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.equal(connectCall, 4);
  assert.equal(urls[3], 'wss://gateway.discord.gg/?v=10&encoding=json');

  const scheduledMsgs = logs
    .filter((l) => l.eventType === 'discord_ws_reconnect_scheduled')
    .map((l) => l.message);
  assert.equal(scheduledMsgs.length, 3);
  assert.match(scheduledMsgs[0], /attempt 1 in 15ms/);
  assert.match(scheduledMsgs[1], /attempt 2 in 30ms/);
  assert.match(scheduledMsgs[2], /attempt 3 in 45ms/);

  client.disconnect();
});

test('DiscordGatewayClient keeps Node.js event loop alive during OP_RECONNECT delay (does not exit with code 0)', async () => {
  const gatewayModuleUrl = pathToFileURL(
    `${process.cwd()}/src/discord/index.ts`,
  ).href;

  const script = `
    import { DiscordGatewayClient, loadDiscordConfig } from ${JSON.stringify(gatewayModuleUrl)};

    class BareMockWebSocket {
      readyState = 1;
      sent = [];
      listeners = new Map();
      send(data) { this.sent.push(data); }
      close(code, reason) {
        this.readyState = 3;
        this.emit('close', { code, reason });
      }
      addEventListener(type, fn) {
        const set = this.listeners.get(type) ?? new Set();
        set.add(fn);
        this.listeners.set(type, set);
      }
      removeEventListener(type, fn) {
        this.listeners.get(type)?.delete(fn);
      }
      emit(type, ev) {
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
    }

    const config = loadDiscordConfig({
      DISCORD_BOT_TOKEN: 'TEST_FAKE_BOT_TOKEN_1234567890_SAFE',
      DISCORD_CHANNEL_ID: '123456789012345678',
      DISCORD_ALLOWED_USER_IDS: '987654321098765432',
    });

    const sockets = [];
    let resumed = false;
    let sawReconnectLog = false;

    const client = new DiscordGatewayClient({
      config,
      reconnectDelayMs: 80,
      reconnectJitterRatio: 0,
      onHitlDecision: () => ({ accepted: false, reason: 'unused' }),
      onLog: (_level, eventType, message) => {
        if (eventType === 'discord_ws_reconnect' && message === 'Gateway requested reconnect.') {
          sawReconnectLog = true;
        }
        if (eventType === 'discord_resumed') {
          resumed = true;
        }
      },
      webSocketFactory: () => {
        const ws = new BareMockWebSocket();
        sockets.push(ws);
        if (sockets.length === 2) {
          queueMicrotask(() => {
            ws.emit('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 60000 } }) });
            ws.emit('message', { data: JSON.stringify({ op: 0, s: 8, t: 'RESUMED', d: {} }) });
            queueMicrotask(() => {
              const sentResume = ws.sent.some((raw) => JSON.parse(raw).op === 6);
              console.log(JSON.stringify({
                ok: true,
                wsCount: sockets.length,
                sawReconnectLog,
                sentResume,
                resumed,
              }));
              client.disconnect();
            });
          });
        }
        return ws;
      },
    });

    client.connect();
    sockets[0].emit('message', {
      data: JSON.stringify({ op: 0, s: 7, t: 'READY', d: { session_id: 'sess_proc_alive' } }),
    });
    // Trigger Gateway requested reconnect. With no other ref'd handles, only the reconnect timer
    // keeps Node.js alive until sockets[1] is created 80ms later.
    sockets[0].emit('message', {
      data: JSON.stringify({ op: 7, d: null }),
    });
  `;

  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    timeout: 5_000,
  });

  const result = JSON.parse(stdout.trim()) as {
    ok: boolean;
    wsCount: number;
    sawReconnectLog: boolean;
    sentResume: boolean;
    resumed: boolean;
  };
  assert.deepEqual(result, {
    ok: true,
    wsCount: 2,
    sawReconnectLog: true,
    sentResume: true,
    resumed: true,
  });
});

test('HITL resolved card preserves original embed title, description, and fields while redacting secrets', async () => {
  const secretToken = 'DISCORD_BOT_TOKEN=ULTRA_SECRET_TOKEN_987654321';
  const originalCard = buildHandoffCardPayload({
    hitlId: 'hitl_preserve_1',
    runId: 'run_abc123',
    taskTitle: 'Khảo sát ruvnet/ruflo',
    riskLevel: 'HIGH',
    summary: `Chi tiết khảo sát ban đầu với ${secretToken}`,
    reasons: ['Risky flag detected'],
    consecutiveErrors: 1,
    verifyStatus: 'FAIL',
  });

  const resolved = buildResolvedCardUpdate({
    hitlId: 'hitl_preserve_1',
    decision: 'approved',
    decidedBy: '987654321098765432',
    originalEmbed: {
      title: originalCard.embeds[0].title,
      description: originalCard.embeds[0].description,
      fields: [
        ...originalCard.embeds[0].fields,
        { name: 'Status', value: 'OLD_STATUS', inline: true },
        { name: 'Actor', value: 'OLD_ACTOR', inline: true },
      ],
    },
  });

  const embed = resolved.embeds[0];
  assert.equal(embed.title, '[HITL APPROVED] Khảo sát ruvnet/ruflo');
  assert.match(embed.description, /Decision: \*\*APPROVED\*\* by <@987654321098765432>/);
  assert.match(embed.description, /Chi tiết khảo sát ban đầu/);
  assert.ok(!embed.description.includes('ULTRA_SECRET_TOKEN_987654321'));
  assert.equal(embed.fields.find((f) => f.name === 'Run ID')?.value, 'run_abc123');
  assert.equal(embed.fields.find((f) => f.name === 'Verify')?.value, 'FAIL');
  assert.equal(embed.fields.find((f) => f.name === 'Errors')?.value, '1');
  assert.equal(embed.fields.find((f) => f.name === 'Reasons')?.value, '- Risky flag detected');
  assert.equal(embed.fields.filter((f) => f.name === 'Status').length, 1);
  assert.equal(embed.fields.find((f) => f.name === 'Status')?.value, 'APPROVED');
  assert.equal(embed.fields.filter((f) => f.name === 'Actor').length, 1);
  assert.equal(embed.fields.find((f) => f.name === 'Actor')?.value, '987654321098765432');
  assert.ok(resolved.components[0].components.every((btn) => btn.disabled === true));

  // Verify gateway interaction handler extracts interaction.message.embeds[0]
  const mockWs = new MockWebSocket();
  const callbackBodies: Array<Record<string, unknown>> = [];
  const client = new DiscordGatewayClient({
    config: loadDiscordConfig(VALID_ENV),
    webSocketFactory: () => mockWs,
    fetchImpl: async (_url, init) => {
      if (init?.body) callbackBodies.push(JSON.parse(String(init.body)));
      return { ok: true, status: 204, async json() { return {}; }, async text() { return ''; } };
    },
    onHitlDecision: async () => ({ accepted: true, decision: 'rejected' }),
  });

  client.connect();
  mockWs.emit('message', {
    data: JSON.stringify({
      op: 0,
      s: 1,
      t: 'INTERACTION_CREATE',
      d: {
        id: 'int_keep_1',
        token: 'tok_keep_1',
        type: 3,
        guild_id: VALID_ENV.DISCORD_GUILD_ID,
        channel_id: VALID_ENV.DISCORD_CHANNEL_ID,
        member: { user: { id: '987654321098765432', username: 'owner', bot: false } },
        data: { custom_id: buildHitlCustomId('reject', 'hitl_preserve_2') },
        message: { embeds: originalCard.embeds },
      },
    }),
  });
  await new Promise((r) => setTimeout(r, 25));
  client.disconnect();

  assert.equal(callbackBodies.length, 1);
  const resp = callbackBodies[0] as { type: number; data: { embeds: Array<{ title: string; description: string; fields: Array<{ name: string; value: string }> }> } };
  assert.equal(resp.type, 7);
  assert.equal(resp.data.embeds[0].title, '[HITL REJECTED] Khảo sát ruvnet/ruflo');
  assert.match(resp.data.embeds[0].description, /Chi tiết khảo sát ban đầu/);
  assert.equal(resp.data.embeds[0].fields.find((f) => f.name === 'Run ID')?.value, 'run_abc123');
  assert.equal(resp.data.embeds[0].fields.find((f) => f.name === 'Status')?.value, 'REJECTED');
});

test('DiscordGatewayClient stops reconnecting on fatal close codes and explains the fix', async () => {
  for (const code of [4004, 4013, 4014]) {
    const sockets: MockWebSocket[] = [];
    const logs: string[] = [];
    const client = new DiscordGatewayClient({
      config: loadDiscordConfig(VALID_ENV),
      reconnectDelayMs: 1,
      webSocketFactory: () => {
        const ws = new MockWebSocket();
        sockets.push(ws);
        return ws;
      },
      onLog: (_level, eventType, message) => logs.push(`${eventType} ${message}`),
    });
    client.connect();
    sockets[0]!.emit('close', { code });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sockets.length, 1);
    assert.ok(logs.some((l) => l.startsWith('discord_ws_fatal') && l.includes(String(code))));
    client.disconnect();
  }
});

test('DiscordGatewayClient calls onFatal exactly once on close code 4014', () => {
  const sockets: MockWebSocket[] = [];
  const fatal: number[] = [];
  const client = new DiscordGatewayClient({
    config: loadDiscordConfig(VALID_ENV),
    webSocketFactory: () => {
      const ws = new MockWebSocket();
      sockets.push(ws);
      return ws;
    },
    onFatal: (code) => fatal.push(code),
  });
  client.connect();
  sockets[0]!.emit('close', { code: 4014 });
  sockets[0]!.emit('close', { code: 4014 });
  assert.deepEqual(fatal, [4014]);
  client.disconnect();
});

test('check-env reports THE_ASSISTANT_DEFAULT_MODE and rejects unknown values', async () => {
  const run = (mode: string) => execFileAsync(process.execPath, ['bin/the-assistant.ts', 'check-env', '--json'], {
    env: { ...VALID_ENV, THE_ASSISTANT_WORKDIR: process.cwd(), THE_ASSISTANT_DEFAULT_MODE: mode },
  });
  assert.equal(JSON.parse((await run('turbo')).stdout).execution.defaultBoundMode, 'turbo');
  assert.equal(JSON.parse((await run('')).stdout).execution.defaultBoundMode, 'plan');
  await assert.rejects(run('yolo'), (err: { stdout?: string }) => /THE_ASSISTANT_DEFAULT_MODE/.test(err.stdout ?? ''));
});
