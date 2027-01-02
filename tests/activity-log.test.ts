import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { logActivity, payloadText, startActivityLog, toolTarget } from '../src/activity.ts';
import { DiscordGatewayClient } from '../src/discord/gateway.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

const SECRET = `ghp_${'a1B2'.repeat(9)}`;

function collect(t: { after: (fn: () => void) => void }) {
  const lines: Array<{ type: string; message: string }> = [];
  t.after(startActivityLog((type, message) => lines.push({ type, message })));
  return lines;
}

test('Every task change reaches the log, whichever code made it, and nothing stays in the database file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-'));
  const dbPath = path.join(dir, 'db.sqlite');
  const store = new AssistantStore({ dbPath });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lines: Array<{ level: string; type: string; message: string; runId?: string }> = [];
  store.watchChanges((level, type, message, runId) => lines.push({ level, type, message, runId }));

  const task = store.enqueueTask({ prompt: 'làm trang chủ', workdir: dir, source: 'discord:learn', requestedBy: 'auto' });
  store.claimNextQueuedTask(task.id);
  store.recoverInterruptedTasks('cut off');
  const changes = lines.filter((l) => l.type === 'task_status').map((l) => l.message);
  assert.match(changes[0]!, /added: status=queued source=discord:learn .*prompt=làm trang chủ/);
  assert.match(changes[1]!, /updated: status=queued → running/);
  assert.match(changes[2]!, /updated: status=running → failed .*last_error=cut off/);
  assert.equal(lines.some((l) => l.type === 'task_recovered_on_startup' && l.level === 'warn'), true);

  const run = store.createRun({ taskTitle: 't', workerName: 'agy' });
  store.recordHandoff({
    runId: run.id, summary: 's', riskLevel: 'LOW', decision: 'auto_approved', reasons: [],
    payload: { status: 'ok', touchedFiles: ['a.ts'], commands: [`curl -H ${SECRET}`, 'npm test'], summary: 's' },
  });
  store.appendLog({ runId: run.id, level: 'error', eventType: 'step_failed', message: 'boom' });
  assert.match(lines.find((l) => l.type === 'run_result')!.message, /touchedFiles=a\.ts commands=.*npm test/);
  assert.deepEqual(lines.at(-1), { level: 'error', type: 'step_failed', message: 'boom', runId: run.id });
  assert.equal(JSON.stringify(lines).includes(SECRET), false);

  // The same value again is not a change.
  store.setDaemonState('auto_learn', 'off');
  const count = lines.length;
  store.setDaemonState('auto_learn', 'off');
  assert.equal(lines.length, count);

  store.close();
  const again = new AssistantStore({ dbPath });
  again.setDaemonState('auto_learn', 'on');
  assert.equal(lines.length, count);
  again.close();
});

test('A reporter that fails does not undo the change', () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  store.watchChanges(() => { throw new Error('no space'); });
  store.setDaemonState('k', 'v');
  assert.equal(store.getDaemonState('k'), 'v');
  store.close();
});

test('Discord calls are logged with their result and text, without the tokens in their address', async (t) => {
  const lines = collect(t);
  const gateway = new DiscordGatewayClient({
    config: { botToken: 'x', channelId: '1', apiBaseUrl: 'https://discord.test/api/v10', allowedUserIds: new Set(['u']), applicationId: '9' } as any,
    fetchImpl: (async (url: string) => {
      const ok = !url.includes('/channels/2/');
      return { ok, status: ok ? 200 : 403, text: async () => 'Missing Access', json: async () => ({ id: 'm1' }) };
    }) as any,
  });
  await gateway.sendMessageToChannel('1', { content: `Xem http://h/r/wt_1/${'ab12'.repeat(8)}`, embeds: [{ title: 'Thẻ' }] });
  await assert.rejects(gateway.sendMessageToChannel('2', 'hi'));
  await gateway.sendFollowupMessage('interaction-token', 'xong');
  const text = lines.map((l) => l.message);
  assert.match(text[0]!, /POST \/channels\/1\/messages → 200 .*Xem http:\/\/h\/r\/wt_1\/\*\*\* \| Thẻ/);
  assert.match(text[1]!, /POST \/channels\/2\/messages → 403/);
  assert.match(text[2]!, /POST \/webhooks\/9\/\*\*\* → 200 .*xong/);
  assert.equal(JSON.stringify(lines).includes('interaction-token'), false);
});

test('Programs the bot runs are logged with their exit code, until the log is stopped', async () => {
  const lines: string[] = [];
  const stop = startActivityLog((_type, message) => lines.push(message));
  const run = (bin: string, args: string[]) => new Promise((resolve) => execFile(bin, args, resolve));
  await run(process.execPath, ['-e', 'process.exit(3)', SECRET]);
  await run('no-such-program', []);
  assert.match(lines[0]!, /^exit=3 \d+ms: .*process\.exit\(3\)/);
  assert.match(lines[1]!, /^not started \(.*ENOENT/);
  assert.equal(lines.join().includes(SECRET), false);
  stop();
  await run(process.execPath, ['-e', '']);
  logActivity('x', 'y');
  assert.equal(lines.length, 2);
});

test('A tool step names its command or file, never the file contents', () => {
  assert.equal(toolTarget({ description: 'Run tests', command: 'npm test' }), 'npm test');
  assert.equal(toolTarget({ file_path: '/a.ts', content: 'secret text' }), '/a.ts');
  assert.equal(toolTarget({ name: 'run_command', input: { CommandLine: 'ls -la' } }), 'ls -la');
  assert.equal(toolTarget({ name: 'x', old: 'secret text' }), 'old');
  assert.equal(payloadText({ content: 'a', components: [{ components: [{ label: 'b', custom_id: 'c' }] }] }), 'a | b');
});
