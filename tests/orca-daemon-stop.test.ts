import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadDiscordConfig } from '../src/discord/index.ts';
import { createDaemonRuntime, parseHitlSchedulerConfig } from '../src/orchestrator/index.ts';
import { loadFeatureConfig } from '../src/orchestrator/features.ts';
import { loadWorkdirPolicy } from '../src/policy/index.ts';
import { getActivePreExecGate } from '../src/policy/preexec-gate.ts';

test('stop() before the approval gate is listening never starts the queue', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-stop-'));
  const socket = { readyState: 1, send() {}, close() {}, addEventListener() {}, removeEventListener() {} };
  const runtime = createDaemonRuntime({
    discordConfig: loadDiscordConfig({
      DISCORD_BOT_TOKEN: 'TEST_FAKE_BOT_TOKEN_1234567890_SAFE',
      DISCORD_APPLICATION_ID: '111222333444555666',
      DISCORD_GUILD_ID: '222333444555666777',
      DISCORD_CHANNEL_ID: '123456789012345678',
      DISCORD_ALLOWED_USER_IDS: '987654321098765432',
    }),
    dbPath: path.join(root, 'db.sqlite'),
    logDir: path.join(root, 'logs'),
    maxConsecutiveErrors: 2,
    hitlSchedulerConfig: parseHitlSchedulerConfig({}),
    workdirPolicy: loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: root }),
    features: loadFeatureConfig({ THE_ASSISTANT_PREEXEC_GATE: 'claude' }),
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
    webSocketFactory: () => socket as never,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }),
    onLogLine: () => {},
  });
  let queueStarted = false;
  runtime.taskQueue.start = () => {
    queueStarted = true;
  };
  try {
    runtime.start();
    await runtime.stop();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(queueStarted, false);
    assert.equal(getActivePreExecGate(), null);
  } finally {
    await runtime.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
