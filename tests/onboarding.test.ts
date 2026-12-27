import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { vscodeUri } from '../src/review/editor-link.ts';
import { fillEnvTemplate, runSetup } from '../src/setup.ts';
import { AssistantStore } from '../src/store/index.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'setup-'));

test('setup writes a private env file with absolute paths and never overwrites it', async () => {
  const dir = tmp();
  const envPath = path.join(dir, 'conf', 'a.env');
  const options = { envPath, coreDir: path.join(dir, 'no-core'), workdir: dir, log: () => {} };
  const answers = ['123456789012345678', 'tok.en', 'not-an-id', '', '223456789012345678', '323456789012345678'];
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
