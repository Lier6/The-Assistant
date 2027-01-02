import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { vscodeUri } from '../src/review/editor-link.ts';
import { fillEnvTemplate, nextSteps, runSetup } from '../src/setup.ts';
import { AssistantStore } from '../src/store/index.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'setup-'));

test('setup writes a private env file with absolute paths and never overwrites it', async () => {
  const dir = tmp();
  const envPath = path.join(dir, 'conf', 'a.env');
  const offline = async () => { throw new Error('offline'); };
  const options = { envPath, coreDir: path.join(dir, 'no-core'), workdir: dir, log: () => {}, fetchImpl: offline as typeof fetch };
  const answers = ['tok.en', '123456789012345678', 'not-an-id', '', '223456789012345678', '323456789012345678'];
  const first = await runSetup({ ...options, ask: async () => answers.shift() ?? '' });
  assert.equal(first.created, true);
  assert.deepEqual(first.missing, ['DISCORD_GUILD_ID']);
  const text = fs.readFileSync(envPath, 'utf8');
  assert.match(text, /^DISCORD_BOT_TOKEN=tok\.en$/m);
  assert.match(text, /^DISCORD_CHANNEL_ID=223456789012345678$/m);
  assert.ok(text.includes(`\nTHE_ASSISTANT_WORKDIR=${dir}\n`));
  if (process.platform !== 'win32') assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);

  assert.equal((await runSetup(options)).created, false);
  assert.equal(fs.readFileSync(envPath, 'utf8'), text);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('setup refuses to put the env file inside the repository', async () => {
  await assert.rejects(runSetup({ envPath: path.resolve('x.env'), coreDir: '/nonexistent', log: () => {} }));
});

test('fillEnvTemplate replaces existing keys and appends new ones', () => {
  assert.equal(fillEnvTemplate('# c\nA=1\n', { A: '2', B: '3' }), '# c\nA=2\nB=3\n');
});

test('new projects default to plan', () => {
  const dir = tmp();
  const store = new AssistantStore({ dbPath: path.join(dir, 'a.sqlite') });
  const project = store.upsertProject({ name: 'p', discordChannelId: '123456789012345678', workdir: dir });
  assert.equal(project.defaultMode, 'plan');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('vscodeUri covers local, Remote-SSH, unset and unsafe hosts', () => {
  assert.equal(vscodeUri('/w/a b', 'local'), 'vscode://file/w/a%20b');
  assert.equal(vscodeUri('/w/x', 'devbox'), 'vscode://vscode-remote/ssh-remote+devbox/w/x');
  assert.equal(vscodeUri('/w/x', undefined), undefined);
  assert.throws(() => vscodeUri('/w/x', 'a/b'));
});

const APP = '100000000000000001';
const OWNER = '200000000000000002';
const GUILD = '300000000000000003';
const CHANNEL = '400000000000000004';

/** A fake Discord: the bot joins its server once the invite link has been shown. */
function fakeDiscord(over: { flags?: number; patchStatus?: number } = {}) {
  const calls: string[] = [];
  const state = { invited: false, flags: over.flags ?? 0 };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const route = String(url).replace(/^.*\/api\/v10/, '');
    calls.push(`${init.method} ${route}`);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if ((init.headers as Record<string, string>).Authorization !== 'Bot good.token') return json({}, 401);
    if (route === '/applications/@me') {
      if (init.method === 'PATCH') {
        if (over.patchStatus) return json({}, over.patchStatus);
        state.flags = JSON.parse(String(init.body)).flags;
      }
      return json({ id: APP, name: 'My Bot', flags: state.flags, owner: { id: OWNER, username: 'me' } });
    }
    if (route === '/users/@me/guilds') return json(state.invited ? [{ id: GUILD, name: 'Home' }] : []);
    if (route === `/guilds/${GUILD}/channels`) {
      return json([
        { id: '500000000000000005', name: 'voice', type: 2, position: 0 },
        { id: '600000000000000006', name: 'later', type: 0, position: 2 },
        { id: CHANNEL, name: 'general', type: 0, position: 1 },
      ]);
    }
    return json({}, 404);
  }) as unknown as typeof fetch;
  return { calls, state, fetchImpl };
}

test('setup looks up every Discord ID from the token and turns on message content', async () => {
  const dir = tmp();
  const envPath = path.join(dir, 'a.env');
  const discord = fakeDiscord({ flags: 1 << 23 });
  const logs: string[] = [];
  const base = { envPath, coreDir: path.join(dir, 'no-core'), workdir: path.join(dir, 'work'), detectedClis: ['claude'] as const, log: (l: string) => logs.push(l) };

  // An AI runs setup first without a terminal; the person adds only the token later.
  assert.equal((await runSetup(base)).missing.length, 5);
  fs.appendFileSync(envPath, 'MY_NOTE=keep\n');
  const result = await runSetup({
    ...base,
    fetchImpl: discord.fetchImpl,
    ask: async (question, secret) => {
      if (secret) return logs.some((l) => l.includes('từ chối')) ? 'good.token' : 'bad.token';
      if (question.startsWith('Mời xong')) discord.state.invited = true;
      return '';
    },
  });

  assert.deepEqual(result.missing, []);
  const text = fs.readFileSync(envPath, 'utf8');
  for (const line of [
    'DISCORD_BOT_TOKEN=good.token', `DISCORD_APPLICATION_ID=${APP}`, `DISCORD_GUILD_ID=${GUILD}`,
    `DISCORD_CHANNEL_ID=${CHANNEL}`, `DISCORD_ALLOWED_USER_IDS=${OWNER}`, 'CLAUDE_CLI_ENABLED=true', 'MY_NOTE=keep',
  ]) assert.ok(text.includes(`${line}\n`), line);
  assert.equal(discord.state.flags, (1 << 23) | (1 << 19));
  assert.ok(logs.some((l) => l.includes(`client_id=${APP}&scope=bot%20applications.commands&permissions=309237763088`)));
  assert.ok(!logs.join('\n').includes('good.token'));

  // A filled file is never touched again.
  await runSetup({ ...base, ask: async () => 'other.token' });
  assert.equal(fs.readFileSync(envPath, 'utf8'), text);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('setup resumes from a saved token and replaces one that stopped working', async () => {
  const dir = tmp();
  const envPath = path.join(dir, 'a.env');
  const discord = fakeDiscord();
  discord.state.invited = true;
  const base = { envPath, coreDir: path.join(dir, 'no-core'), workdir: dir, detectedClis: ['claude'] as const, log: () => {}, fetchImpl: discord.fetchImpl };
  const edit = (key: string, value: string) =>
    fs.writeFileSync(envPath, fillEnvTemplate(fs.readFileSync(envPath, 'utf8'), { [key]: value }));
  await runSetup(base);

  // The token is on file but the IDs are not: no second token prompt.
  edit('DISCORD_BOT_TOKEN', 'good.token');
  edit('DISCORD_ALLOWED_USER_IDS', '700000000000000007');
  assert.deepEqual((await runSetup(base)).missing, ['DISCORD_APPLICATION_ID', 'DISCORD_GUILD_ID', 'DISCORD_CHANNEL_ID']);
  const resumed = await runSetup({ ...base, ask: async (_q, secret) => { assert.equal(secret, false); return ''; } });
  assert.deepEqual(resumed.missing, []);
  assert.match(fs.readFileSync(envPath, 'utf8'), new RegExp(`^DISCORD_GUILD_ID=${GUILD}$`, 'm'));

  // After "Reset Token" only the token changes; values the person set by hand stay.
  edit('DISCORD_BOT_TOKEN', 'old.token');
  edit('DISCORD_CHANNEL_ID', '800000000000000008');
  await runSetup({ ...base, replaceToken: true, ask: async (_q, secret) => (secret ? 'good.token' : '') });
  const text = fs.readFileSync(envPath, 'utf8');
  for (const line of ['DISCORD_BOT_TOKEN=good.token', 'DISCORD_CHANNEL_ID=800000000000000008', 'DISCORD_ALLOWED_USER_IDS=700000000000000007']) {
    assert.ok(text.includes(`${line}\n`), line);
  }
  // Enter at the token question changes nothing.
  await runSetup({ ...base, replaceToken: true, ask: async () => '' });
  assert.equal(fs.readFileSync(envPath, 'utf8'), text);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('setup explains the manual switch when Discord refuses to turn on message content', async () => {
  const dir = tmp();
  const discord = fakeDiscord({ patchStatus: 403 });
  discord.state.invited = true;
  const logs: string[] = [];
  const result = await runSetup({
    envPath: path.join(dir, 'a.env'), coreDir: path.join(dir, 'no-core'), workdir: dir, detectedClis: ['agy'],
    log: (l) => logs.push(l), fetchImpl: discord.fetchImpl, ask: async (_q, secret) => (secret ? 'good.token' : ''),
  });
  assert.deepEqual(result.missing, []);
  assert.ok(logs.some((l) => l.includes('Privileged Gateway Intents')));
  if (process.platform !== 'win32') {
    const steps = nextSteps(result).join('\n');
    assert.match(steps, /AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy login/);
    assert.match(steps, /deploy\/start\.sh/);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('setup turns on the Claude groups only when Claude is chosen, and keeps an existing routing file', async () => {
  const dir = tmp();
  const coreDir = path.join(dir, 'core');
  const local = path.join(coreDir, 'config', 'routing.local.json');
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.mkdirSync(path.join(coreDir, 'bin'));
  fs.writeFileSync(path.join(coreDir, 'bin', 'the-core.ts'), '');
  fs.writeFileSync(path.join(coreDir, 'config', 'routing.preset.agy-claude.example.json'), JSON.stringify({
    groups: { opus: { provider: 'claude-cli', disabled: true }, codex: { provider: 'codex-cli', disabled: true } },
  }));
  const run = (name: string, cli: 'agy' | 'claude') =>
    runSetup({ envPath: path.join(dir, name), coreDir, workdir: dir, detectedClis: [cli], log: () => {} });
  const groups = () => JSON.parse(fs.readFileSync(local, 'utf8')).groups;

  await run('a.env', 'agy');
  assert.equal(groups().opus.disabled, true);
  await run('b.env', 'claude');
  assert.equal(groups().opus.disabled, true);
  fs.rmSync(local);
  await run('c.env', 'claude');
  assert.equal(groups().opus.disabled, false);
  assert.equal(groups().codex.disabled, true);
  fs.rmSync(dir, { recursive: true, force: true });
});
