import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import type { WorkerHandoff } from '../src/adapters/types.ts';
import { buildSanitizedSubprocessEnv } from '../src/adapters/types.ts';
import {
  PolicyConfigError,
  PolicyGate,
  USER_HOME_TOKEN,
  redactSecrets,
  redactUnknown,
} from '../src/policy/index.ts';

function makeLowRiskHandoff(overrides: Partial<WorkerHandoff> = {}): WorkerHandoff {
  return {
    schemaVersion: 1,
    source: 'mock-worker',
    status: 'ok',
    summary: 'Updated helper function and added unit test',
    touchedFiles: ['src/helper.ts', 'tests/helper.test.ts'],
    commands: ['npm test'],
    actions: [{ kind: 'edit', target: 'src/helper.ts' }],
    targetBranch: 'feat/small-fix',
    verifyStatus: 'PASS',
    ...overrides,
  };
}

test('PolicyGate auto-approves LOW risk handoff including .env.example', () => {
  const gate = new PolicyGate();
  const result = gate.evaluate({
    handoff: makeLowRiskHandoff({ touchedFiles: ['src/app.ts', '.env.example'] }),
    consecutiveErrors: 0,
    reviewerVerdict: { approved: true, reasons: [] },
  });
  assert.equal(result.riskLevel, 'LOW');
  assert.equal(result.decision, 'AUTO_APPROVE');
  assert.deepEqual(result.matchedRules, []);
});

test('PolicyGate flags .env, secrets, and private keys as HIGH risk', () => {
  const gate = new PolicyGate();

  for (const sensitiveFile of ['.env', '.env.local', 'config/prod.env', 'certs/server.key', 'id_ed25519']) {
    const res = gate.evaluate({
      handoff: makeLowRiskHandoff({ touchedFiles: [sensitiveFile] }),
      consecutiveErrors: 0,
    });
    assert.equal(res.riskLevel, 'HIGH', `Expected HIGH for ${sensitiveFile}`);
    assert.equal(res.decision, 'HITL_REQUIRED');
    assert.ok(res.matchedRules.includes('SENSITIVE_ENV_OR_SECRET'));
  }
});

test('PolicyGate flags git push, merge main, file deletion, and system commands', () => {
  const gate = new PolicyGate();

  const gitPush = gate.evaluate({
    handoff: makeLowRiskHandoff({ commands: ['git push origin feat/x'] }),
    consecutiveErrors: 0,
  });
  assert.equal(gitPush.decision, 'HITL_REQUIRED');
  assert.ok(gitPush.matchedRules.includes('GIT_DANGEROUS_OP'));

  const mergeMain = gate.evaluate({
    handoff: makeLowRiskHandoff({
      commands: ['git merge feat/x'],
      targetBranch: 'main',
    }),
    consecutiveErrors: 0,
  });
  assert.equal(mergeMain.decision, 'HITL_REQUIRED');
  assert.ok(mergeMain.matchedRules.includes('GIT_DANGEROUS_OP'));

  const deleteFile = gate.evaluate({
    handoff: makeLowRiskHandoff({
      actions: [{ kind: 'delete', target: 'src/old.ts' }],
    }),
    consecutiveErrors: 0,
  });
  assert.equal(deleteFile.decision, 'HITL_REQUIRED');
  assert.ok(deleteFile.matchedRules.includes('FILE_DELETION'));

  const sysCmd = gate.evaluate({
    handoff: makeLowRiskHandoff({ commands: ['sudo systemctl restart the-assistant'] }),
    consecutiveErrors: 0,
  });
  assert.equal(sysCmd.decision, 'HITL_REQUIRED');
  assert.ok(sysCmd.matchedRules.includes('SYSTEM_COMMAND'));
});

test('PolicyGate fails closed on consecutive error threshold, invalid handoff, and reviewer rejection', () => {
  const gateDefault = new PolicyGate();
  assert.equal(gateDefault.maxConsecutiveErrors, 2);
  assert.equal(
    gateDefault.evaluate({ handoff: makeLowRiskHandoff(), consecutiveErrors: 1 }).decision,
    'AUTO_APPROVE',
  );
  const hit2 = gateDefault.evaluate({ handoff: makeLowRiskHandoff(), consecutiveErrors: 2 });
  assert.equal(hit2.decision, 'HITL_REQUIRED');
  assert.ok(hit2.matchedRules.includes('CONSECUTIVE_ERROR_THRESHOLD'));

  const gateRelaxed = new PolicyGate({ maxConsecutiveErrors: 3 });
  assert.equal(
    gateRelaxed.evaluate({ handoff: makeLowRiskHandoff(), consecutiveErrors: 2 }).decision,
    'AUTO_APPROVE',
  );
  assert.equal(
    gateRelaxed.evaluate({ handoff: makeLowRiskHandoff(), consecutiveErrors: 3 }).decision,
    'HITL_REQUIRED',
  );

  assert.throws(() => new PolicyGate({ maxConsecutiveErrors: 1 }), PolicyConfigError);

  const missingHandoff = gateDefault.evaluate({ handoff: null, consecutiveErrors: 0 });
  assert.equal(missingHandoff.riskLevel, 'HIGH');
  assert.ok(missingHandoff.matchedRules.includes('INVALID_HANDOFF'));

  const reviewerReject = gateDefault.evaluate({
    handoff: makeLowRiskHandoff(),
    consecutiveErrors: 0,
    reviewerVerdict: { approved: false, reasons: ['Missing test coverage'] },
  });
  assert.equal(reviewerReject.riskLevel, 'HIGH');
  assert.ok(reviewerReject.matchedRules.includes('REVIEWER_ESCALATED'));
});

test('redactSecrets masks Discord tokens, auth headers, secret assignments, and USER_HOME paths', () => {
  const fakeDiscordToken = [
    'MTIzNDU2Nzg5MDEyMzQ1Njc4OQ',
    'AbCdEf',
    'abcdefghijklmnopqrstuvwxyz123456',
  ].join('.');
  const homeDir = os.homedir();
  const samplePath = path.join(homeDir, 'secret-workspace', 'note.txt');
  const raw = `Authorization: Bot ${fakeDiscordToken} DISCORD_BOT_TOKEN=${fakeDiscordToken} API_KEY=supersecretvalue path=${samplePath}`;
  const redacted = redactSecrets(raw);
  assert.ok(!redacted.includes(fakeDiscordToken));
  assert.ok(!redacted.includes('supersecretvalue'));
  assert.ok(!redacted.toLowerCase().includes(homeDir.toLowerCase()));
  assert.ok(redacted.includes('[REDACTED]'));
  assert.ok(redacted.includes(USER_HOME_TOKEN));

  const redactedObj = redactUnknown({ nested: { path: samplePath, token: 'abc' } });
  assert.ok(!JSON.stringify(redactedObj).toLowerCase().includes(homeDir.toLowerCase()));
  assert.equal(redactedObj.nested.token, '[REDACTED]');

  // Extra secret prefixes (Slack/GitLab/GitHub server tokens) must be redacted too.
  const extraRaw = 'slack=xoxb-123456789012-abcdefghijkl gitlab=glpat-abcdef1234567890 gh=ghs_abcdef1234567890';
  const extraRedacted = redactSecrets(extraRaw);
  assert.ok(!extraRedacted.includes('xoxb-123456789012-abcdefghijkl'));
  assert.ok(!extraRedacted.includes('glpat-abcdef1234567890'));
  assert.ok(!extraRedacted.includes('ghs_abcdef1234567890'));

  // Non-secret telemetry metrics like tokenCount:0.25 must not be redacted.
  const metricLine = 'signals=technicalTerms:0.33,tokenCount:0.25,maxTokens=4096';
  assert.equal(redactSecrets(metricLine), metricLine);

  // Ordinary code and commands with sb/xs/fr/cookie identifiers must stay intact.
  for (const snippet of [
    'const sb = createClient(url, key)',
    'xs = [1, 2, 3]',
    'fr = open(path)',
    '{ cookie: req.headers.cookie }',
  ]) {
    assert.equal(redactSecrets(snippet), snippet);
  }
  assert.equal(redactSecrets('Cookie: xs=secret123; c_user=999'), 'Cookie: [REDACTED]');
  assert.equal(redactSecrets('Set-Cookie: session=abc123; Path=/; HttpOnly'), 'Set-Cookie: [REDACTED]');
  assert.equal(
    redactSecrets("curl -H 'Cookie: c_user=123; xs=secret' https://example.com"),
    "curl -H 'Cookie: [REDACTED]' https://example.com",
  );
});

test('buildSanitizedSubprocessEnv strips DISCORD_BOT_TOKEN and secrets while preserving PATH/HOME', () => {
  const env = buildSanitizedSubprocessEnv(
    {
      PATH: '/usr/bin:/bin',
      HOME: '/var/lib/the-assistant',
      DISCORD_BOT_TOKEN: 'secret-bot-token',
      THE_ASSISTANT_DB_PATH: '/var/lib/the-assistant/data/the-assistant.sqlite',
      GITHUB_TOKEN: 'ghp_allowed_when_requested',
    },
    ['GITHUB_TOKEN'],
  );
  assert.equal(env.PATH, '/usr/bin:/bin');
  assert.equal(env.HOME, '/var/lib/the-assistant');
  assert.equal(env.GITHUB_TOKEN, 'ghp_allowed_when_requested');
  assert.equal(env.DISCORD_BOT_TOKEN, undefined);
  assert.equal(env.THE_ASSISTANT_DB_PATH, undefined);
});
