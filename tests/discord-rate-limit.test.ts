import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DiscordGatewayClient, loadDiscordConfig, type FetchLike } from '../src/discord/index.ts';
import { createWorktreeFollowup } from '../src/review/worktree-followup.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

const CHANNEL = '123456789012345678';

function gatewayWith(fetchImpl: FetchLike): DiscordGatewayClient {
  return new DiscordGatewayClient({
    config: loadDiscordConfig({
      DISCORD_BOT_TOKEN: 'TEST_FAKE_BOT_TOKEN_1234567890_SAFE',
      DISCORD_APPLICATION_ID: '111222333444555666',
      DISCORD_GUILD_ID: '222333444555666777',
      DISCORD_CHANNEL_ID: CHANNEL,
      DISCORD_ALLOWED_USER_IDS: '987654321098765432',
    }),
    onHitlDecision: () => ({ ok: true }) as never,
    fetchImpl,
  });
}

const limited = (retryAfter: number) => {
  const body = JSON.stringify({ message: 'You are being rate limited.', retry_after: retryAfter, global: false });
  return { ok: false, status: 429, json: async () => JSON.parse(body), text: async () => body };
};
const sent = { ok: true, status: 200, json: async () => ({ id: 'm1', channel_id: CHANNEL }), text: async () => '' };

test('a rate-limited message is sent again after the wait Discord asks for', async () => {
  const bodies: unknown[] = [];
  const startedAt = Date.now();
  const gateway = gatewayWith(async (_url, init) => {
    bodies.push(init?.body);
    return bodies.length === 1 ? limited(0.1) : sent;
  });
  assert.equal((await gateway.sendMessageToChannel(CHANNEL, 'part 2')).messageId, 'm1');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.ok(Date.now() - startedAt >= 100);
});

test('rate-limit retries are bounded and long waits are reported at once', async () => {
  let calls = 0;
  await assert.rejects(
    gatewayWith(async () => { calls += 1; return limited(0); }).sendMessageToChannel(CHANNEL, 'x'),
    /HTTP 429/,
  );
  assert.equal(calls, 5);

  calls = 0;
  await assert.rejects(
    gatewayWith(async () => { calls += 1; return limited(600); }).sendMessageToChannel(CHANNEL, 'x'),
    /HTTP 429.*rate limited/,
  );
  assert.equal(calls, 1);
});

test('other errors are not resent', async () => {
  let calls = 0;
  const gateway = gatewayWith(async () => {
    calls += 1;
    return { ok: false, status: 500, json: async () => ({}), text: async () => 'boom' };
  });
  await assert.rejects(gateway.sendMessageToChannel(CHANNEL, 'x'), /HTTP 500/);
  assert.equal(calls, 1);
});

test('a blocked auto-review is reported in the thread', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-review-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString().trim();
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(root, 'a.txt'), 'two\n');
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    const project = store.upsertProject({ name: 'P', workdir: root, discordChannelId: 'c1' });
    const wt = store.createWorktree({
      projectId: project.id, threadId: null, repoWorkdir: root, worktreePath: root, branchName: 'cloud/x', baseSha,
    });
    const messages: string[] = [];
    const followup = createWorktreeFollowup({
      store,
      adapterRegistry: { resolve: () => ({ execute: async () => { throw new Error('quota 0%'); } }) } as never,
      autoReview: true,
      send: async (_channel, content) => void messages.push(content),
    });
    await assert.rejects(followup({ worktreeId: wt.id, channelId: 'c1', runId: 'r', workerName: 'agy-cli' }), /quota 0%/);
    assert.equal(messages.length, 1);
    assert.match(messages[0]!, /Chưa auto-review được.*quota 0%/);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
