import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { CoreCliAdapter } from '../src/adapters/core-cli-adapter.ts';
import {
  MAX_PERSONAL_MEMORY_CHARS,
  PROJECT_NOTES_PROMPT_CHARS,
  addPersonalMemoryEntry,
  addProjectMemoryEntry,
  applyTidy,
  buildTidyPrompt,
  countNewNotes,
  loadPersonalMemory,
  recordNoteUse,
  removePersonalMemoryEntry,
  resolveProjectMemoryPath,
  selectProjectNotes,
  splitGlobalNote,
  undoTidy,
} from '../src/context/index.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

function tmpDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-memory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('A full project memory archives its oldest notes instead of refusing new ones', (t) => {
  const file = resolveProjectMemoryPath('proj_a', path.join(tmpDir(t), 'MEMORY.md'));
  const notes = Array.from({ length: 70 }, (_, i) => `Note number ${i}: ${String(i).repeat(100)}`);
  for (const note of notes) assert.equal(addProjectMemoryEntry(note, file).added, true);

  const kept = loadPersonalMemory(file)!;
  assert.ok(kept.charCount <= MAX_PERSONAL_MEMORY_CHARS);
  const undated = (e: string) => e.replace(/ \(\d{4}-\d{2}-\d{2}\)$/, '');
  assert.equal(undated(kept.entries.at(-1)!), notes.at(-1));
  const archived = fs.readFileSync(path.join(path.dirname(file), 'MEMORY.archive.md'), 'utf8')
    .trim().split('\n').map((l) => l.replace(/^- /, ''));
  assert.deepEqual([...archived, ...kept.entries].map(undated), notes, 'every note is still on disk, in order');
});

test('Long project notes are narrowed to the newest and the relevant ones, archive included', (t) => {
  const file = resolveProjectMemoryPath('proj_a', path.join(tmpDir(t), 'MEMORY.md'));
  assert.equal(selectProjectNotes(file, 'x'), null);
  addProjectMemoryEntry('Máy in dùng nhựa PETG, sấy 6 giờ trước khi in.', file, new Date(2026, 11, 31));
  assert.equal(selectProjectNotes(file, 'deploy'), '- Máy in dùng nhựa PETG, sấy 6 giờ trước khi in. (2026-12-31)', 'short notes go whole');
  for (let i = 0; i < 60; i += 1) addProjectMemoryEntry(`Topic${i} keeps setting ${i}: ${'z'.repeat(150)}`, file);
  assert.ok(!loadPersonalMemory(file)!.entries.some((e) => e.includes('PETG')), 'the first note was archived');

  const hit = selectProjectNotes(file, 'sấy nhựa petg bao lâu, giống topic30')!;
  assert.match(hit, /PETG/, 'found in the archive');
  assert.match(hit, /Topic30 /);
  assert.match(hit, /Topic59 /, 'newest is always there');
  assert.doesNotMatch(hit, /Topic12 /);
  assert.ok(hit.includes(file) && hit.includes('MEMORY.archive.md'), 'says where the rest is');
  assert.ok(hit.length < PROJECT_NOTES_PROMPT_CHARS + 500);
  assert.match(selectProjectNotes(file, 'say nhua')!, /PETG/, 'typed without accents');
  assert.doesNotMatch(selectProjectNotes(file, 'tiếp tục')!, /PETG/);
});

test('Rules are sent even when the request shares no word with them, within their own room', (t) => {
  const file = resolveProjectMemoryPath('proj_a', path.join(tmpDir(t), 'MEMORY.md'));
  addProjectMemoryEntry('[rule] Hỏi chủ máy trước khi đổi giá.', file);
  addProjectMemoryEntry('Không bao giờ xoá đơn cũ.', file);
  addProjectMemoryEntry('Ordinary old note about shipping.', file);
  for (let i = 0; i < 60; i += 1) addProjectMemoryEntry(`Topic${i} keeps setting ${i}: ${'z'.repeat(150)}`, file);
  const sent = selectProjectNotes(file, 'fix topic30')!;
  assert.match(sent, /Hỏi chủ máy/, 'marked rule, already archived');
  assert.match(sent, /xoá đơn/, 'a plain "never" counts as a rule');
  assert.match(sent, /Topic30 /);
  assert.doesNotMatch(sent, /shipping/);

  for (let i = 0; i < 40; i += 1) addProjectMemoryEntry(`[rule] Rule${i} ${'r'.repeat(150)}`, file);
  const crowded = selectProjectNotes(file, 'fix topic30')!;
  assert.match(crowded, /Topic30 /, 'many rules still leave room for matching notes');
  assert.match(crowded, /Rule39 /);
  assert.ok(crowded.length < PROJECT_NOTES_PROMPT_CHARS + 500);
  assert.deepEqual(splitGlobalNote('[rule] [global] Ask first.'), { text: '[rule] Ask first.', global: true });
});

test('A running session only gets notes it has not seen that clearly match', (t) => {
  const file = resolveProjectMemoryPath('proj_a', path.join(tmpDir(t), 'MEMORY.md'));
  const seen = new Set<string>();
  addProjectMemoryEntry('Alpha builds with make.', file);
  assert.match(selectProjectNotes(file, 'x', seen)!, /Alpha/);
  assert.equal(selectProjectNotes(file, 'alpha', seen), null, 'nothing new');
  addProjectMemoryEntry('Beta ships on Friday.', file);
  assert.match(selectProjectNotes(file, 'x', seen)!, /^- Beta[^\n]*$/, 'a note saved meanwhile');

  for (let i = 0; i < 60; i += 1) addProjectMemoryEntry(`Topic${i} keeps setting ${i}: ${'z'.repeat(150)}`, file);
  assert.equal(selectProjectNotes(file, 'keeps going', seen), null, 'a common word is not a match');
  const more = selectProjectNotes(file, 'now topic30', seen)!;
  assert.match(more, /Showing 1 more of 62 notes[\s\S]*Topic30 /);
  assert.equal(selectProjectNotes(file, 'now topic30', seen), null);
  addProjectMemoryEntry('[rule] Ask before deploying.', file);
  assert.match(selectProjectNotes(file, 'thanks', seen)!, /Ask before deploying/);
});

test('Saving the same note on another day does not add it twice', (t) => {
  const file = resolveProjectMemoryPath('proj_a', path.join(tmpDir(t), 'MEMORY.md'));
  assert.equal(addProjectMemoryEntry('Deploy with make ship.', file, new Date(2026, 0, 1)).added, true);
  assert.equal(addProjectMemoryEntry('Deploy with make ship.', file, new Date(2026, 5, 1)).duplicate, true);
  assert.equal(addProjectMemoryEntry('x'.repeat(320), file).added, true, 'a note at the limit is kept, undated');
});

test('Project ids cannot escape the memory folder', () => {
  assert.throws(() => resolveProjectMemoryPath('../x', '/tmp/MEMORY.md'));
});

test('A finished task saves to its project even when the shared file is full, and the next task reads it', async (t) => {
  const dir = tmpDir(t);
  const store = new AssistantStore({ dbPath: path.join(dir, 'a.sqlite') });
  t.after(() => store.close());
  const memPath = path.join(dir, 'memory', 'MEMORY.md');
  fs.mkdirSync(path.dirname(memPath), { recursive: true });
  for (let i = 0; i < 23; i += 1) addPersonalMemoryEntry(`Shared ${i}: ${'s'.repeat(225)}`, memPath);
  const sharedBefore = fs.readFileSync(memPath, 'utf8');

  const project = (name: string, channelId: string) => {
    const workdir = path.join(dir, name);
    fs.mkdirSync(workdir);
    return store.upsertProject({ name, discordChannelId: channelId, workdir });
  };
  const alpha = project('alpha', '600000000000000001');
  const beta = project('beta', '600000000000000002');

  const contexts: string[] = [];
  const handoffs: Array<{ rootDir?: string; scope?: string }> = [];
  const queue = new SingleFlightTaskQueue({
    store,
    workdirPolicy: { defaultRoot: dir, allowedRoots: [dir] },
    contextOptions: { personalMemoryPath: memPath },
    coreAdapter: {
      async fetchHandoff(req: { rootDir?: string; scope?: string }) {
        handoffs.push(req);
        const hits = req.rootDir ? [] : [{ title: 'Lesson kept in core', filePath: '/core/data/memory/kept.md' }];
        return { ok: true, compactText: 'handoff', memory: { hits } };
      },
    } as unknown as CoreCliAdapter,
    engine: {
      async executeTask(input: unknown) {
        contexts.push(JSON.stringify(input));
        return {
          dryRun: false, runId: `run-${contexts.length}`, workdir: dir, workerName: 'mock', mode: 'plan', isolation: 'none',
          routeDecision: { source: 'default', driver: 'agy', groupId: 'g', effectiveTier: 'medium' },
          fallbackUsed: false,
          stepOutcome: {
            outcome: 'auto_approved', runId: `run-${contexts.length}`, summary: 'ok', reply: 'done',
            memoryProposals: contexts.length === 1 ? [`Alpha builds with make. ${'x'.repeat(200)}`, '[global] Answer in Vietnamese.'] : [],
          },
        };
      },
    } as never,
  });
  t.after(() => queue.stop());
  queue.start();
  const run = async (p: typeof alpha) => {
    const task = store.enqueueTask({
      prompt: 'build it', workdir: p.workdir, mode: 'plan', isolationMode: 'none', harness: 'auto',
      source: 'discord', requestedBy: 'discord:u1', channelId: p.discordChannelId,
    });
    queue.kick();
    const deadline = Date.now() + 5_000;
    while (store.getTask(task.id)?.status !== 'completed') {
      assert.ok(Date.now() < deadline, `status: ${store.getTask(task.id)?.status}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  await run(alpha);
  await run(alpha);
  await run(beta);

  const sharedAfter = fs.readFileSync(memPath, 'utf8');
  assert.equal(sharedAfter, `${sharedBefore}- Answer in Vietnamese.\n`, 'only the [global] note goes to the shared file');
  assert.equal(loadPersonalMemory(resolveProjectMemoryPath(alpha.id, memPath))?.entries.length, 1);
  assert.ok(contexts[1]!.includes('Alpha builds with make'), 'next task of the project sees the note');
  assert.ok(!contexts[2]!.includes('Alpha builds with make'), 'other projects do not');
  assert.ok(contexts[1]!.includes('Lesson kept in core (/core/data/memory/kept.md)'));
  assert.ok(handoffs.some((h) => !h.rootDir && h.scope === 'project:alpha'), 'lessons come from the core store');

  const event = {
    guildId: '400000000000000001', channelId: alpha.discordChannelId, userId: 'u1',
    interactionId: 'i', interactionToken: 't', applicationId: 'a', commandName: 'memory' as const,
  };
  const view = await queue.handleSlashCommand({ ...event, options: { action: 'view' } } as never);
  assert.match(view.content!, /Memory của alpha[\s\S]*Alpha builds with make[\s\S]*dùng chung/);
  assert.equal(view.split, true, 'long memory is sent in parts, not cut');
  assert.ok(view.content!.includes('Shared 22:'));
  assert.match(view.content!, /dùng chung\*\* \(\d+\/\d+ chars • [\d.]+%\)[\s\S]*Sắp đầy trần/);
  await queue.handleSlashCommand({ ...event, options: { action: 'remove', match: 'alpha builds' } } as never);
  assert.equal(loadPersonalMemory(resolveProjectMemoryPath(alpha.id, memPath))?.entries.length, 0);
  assert.equal(fs.readFileSync(memPath, 'utf8'), sharedAfter);
  fs.appendFileSync(resolveProjectMemoryPath(alpha.id, memPath), '- Use ```bash blocks.\n');
  const fenced = await queue.handleSlashCommand({ ...event, options: { action: 'view' } } as never);
  assert.ok(!fenced.content!.includes('```') && fenced.content!.includes('`\u200b`\u200b`bash'));
  assert.ok(fs.readFileSync(resolveProjectMemoryPath(alpha.id, memPath), 'utf8').includes('```bash'), 'the saved note is unchanged');
});

test('A continued thread is told about notes saved since its session started, once', async (t) => {
  const dir = tmpDir(t);
  const store = new AssistantStore({ dbPath: path.join(dir, 'a.sqlite') });
  t.after(() => store.close());
  const memPath = path.join(dir, 'memory', 'MEMORY.md');
  const project = store.upsertProject({ name: 'alpha', discordChannelId: '600000000000000001', workdir: dir });
  store.upsertThread({ threadId: 't1', projectId: project.id });
  const file = resolveProjectMemoryPath(project.id, memPath);
  addProjectMemoryEntry('Alpha builds with make.', file);

  const runs: Array<{ contextBlock?: string; conversationId?: string }> = [];
  let failNext = false;
  const queue = new SingleFlightTaskQueue({
    store,
    workdirPolicy: { defaultRoot: dir, allowedRoots: [dir] },
    contextOptions: { personalMemoryPath: memPath },
    engine: {
      async executeTask(input: { contextBlock?: string; conversationId?: string }) {
        runs.push(input);
        if (failNext) { failNext = false; throw new Error('worker did not start'); }
        return {
          dryRun: false, runId: `run-${runs.length}`, workdir: dir, workerName: 'agy', mode: 'plan', isolation: 'none',
          routeDecision: { source: 'default', driver: 'agy', groupId: 'g', effectiveTier: 'medium' },
          fallbackUsed: false,
          stepOutcome: {
            outcome: 'auto_approved', runId: `run-${runs.length}`, summary: 'ok', reply: 'done', conversationId: 'conv-1',
            memoryProposals: runs.length === 1 ? ['Written by this session.'] : [],
          },
        };
      },
    } as never,
  });
  t.after(() => queue.stop());
  queue.start();
  const run = async (prompt: string) => {
    const task = store.enqueueTask({
      prompt, workdir: dir, mode: 'plan', isolationMode: 'none', harness: 'agy',
      source: 'discord:thread', requestedBy: 'discord:u1', channelId: project.discordChannelId, threadId: 't1',
    });
    queue.kick();
    const deadline = Date.now() + 5_000;
    while (!['completed', 'failed'].includes(store.getTask(task.id)!.status)) {
      assert.ok(Date.now() < deadline, `status: ${store.getTask(task.id)?.status}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    return runs.at(-1)!.contextBlock ?? '';
  };
  assert.match(await run('start'), /Alpha builds with make/);
  assert.equal(await run('continue'), '', 'no repeat of what it saw or wrote itself');
  assert.equal(runs[1]!.conversationId, 'conv-1');
  addProjectMemoryEntry('Another thread moved the port to 9100.', file);
  failNext = true;
  assert.match(await run('continue'), /port to 9100/);
  const retried = await run('continue');
  assert.match(retried, /Project Memory[\s\S]*port to 9100/, 'sent again when the run failed');
  assert.doesNotMatch(retried, /builds with make/);
  assert.equal(await run('continue'), '');
});

test('A note that helped is found again for requests worded differently', (t) => {
  const file = resolveProjectMemoryPath('proj_a', path.join(tmpDir(t), 'MEMORY.md'));
  addProjectMemoryEntry('Leaflet replaced Google Maps because of its price.', file);
  addProjectMemoryEntry('Receipts go to port 9100 on the counter.', file);
  for (let i = 0; i < 60; i += 1) addProjectMemoryEntry(`Topic${i} keeps setting ${i}: ${'z'.repeat(150)}`, file);
  assert.doesNotMatch(selectProjectNotes(file, 'bản đồ bị trắng')!, /Leaflet/);

  assert.equal(recordNoteUse(file, 'giúp mình sửa bản đồ trạm đo', ['- Leaflet replaced Google Maps…']), 1);
  assert.equal(recordNoteUse(file, 'giúp mình sửa hoá đơn in lệch', ['Receipts go to port 9100']), 1);
  assert.equal(recordNoteUse(file, 'giúp mình sửa cái khác', ['Topic', 'Topic1 keeps sett', 'nothing like this note']), 1, 'too short or unknown quotes are ignored');
  assert.match(selectProjectNotes(file, 'bản đồ bị trắng')!, /Leaflet/);
  assert.doesNotMatch(selectProjectNotes(file, 'bản đồ bị trắng')!, /Receipts/);
  assert.doesNotMatch(selectProjectNotes(file, 'giúp mình sửa')!, /Leaflet|Receipts/, 'chat filler teaches nothing');
});

test('Attachment blocks and short requests are not kept as what a note helped with', (t) => {
  const file = resolveProjectMemoryPath('proj_a', path.join(tmpDir(t), 'MEMORY.md'));
  addProjectMemoryEntry('Receipts go to port 9100 on the counter.', file);
  const usageFile = path.join(path.dirname(file), 'MEMORY.usage.json');
  const asks = () => Object.values<{ uses: number; asks: string[] }>(JSON.parse(fs.readFileSync(usageFile, 'utf8')).notes)[0]!;
  const quote = ['Receipts go to port 9100'];
  for (const block of ['VIDEOS', 'DISCORD_IMAGE_ATTACHMENTS', 'DISCORD_FILE_ATTACHMENTS', 'SKIPPED_DISCORD_ATTACHMENTS']) {
    recordNoteUse(file, `fix the crooked receipt print\n\n[${block}]\nThe user attached the following files.`, quote);
  }
  recordNoteUse(file, '[DISCORD_IMAGE_ATTACHMENTS]\nThe user attached the following files.', quote);
  recordNoteUse(file, 'Hãy xem và phân tích hình ảnh đính kèm.\n\n[DISCORD_IMAGE_ATTACHMENTS]\nThe user attached the following files.', quote);
  assert.deepEqual(asks(), { uses: 6, asks: ['fix the crooked receipt print'] });

  // Saved by an earlier version: cleaned when read back.
  const raw = JSON.parse(fs.readFileSync(usageFile, 'utf8'));
  Object.values<{ asks: string[] }>(raw.notes)[0]!.asks = ['look [DISCORD_IMAGE_ATTACHMENTS] The user attached', 'print the daily sales report [VIDEOS] The user shared'];
  fs.writeFileSync(usageFile, JSON.stringify(raw));
  recordNoteUse(file, 'ok', quote);
  assert.deepEqual(asks().asks, ['print the daily sales report']);
});

function tidyFixture(t: { after: (fn: () => void) => void }): { file: string; prompt: string; id: (text: string) => number } {
  const file = resolveProjectMemoryPath('proj_a', path.join(tmpDir(t), 'MEMORY.md'));
  const day = new Date(2026, 11, 31);
  addProjectMemoryEntry('[rule] Ask before deploying.', file, day);
  addProjectMemoryEntry('The map cache lives for 5 minutes.', file, new Date(2026, 10, 1));
  addProjectMemoryEntry('The map cache lives for 10 minutes since the API limit was raised.', file, day);
  addProjectMemoryEntry('Bring the demo on Friday.', file, day);
  for (let i = 0; i < 8; i += 1) addProjectMemoryEntry(`Topic${i} uses option ${i}.`, file, day);
  const prompt = buildTidyPrompt(file)!;
  const id = (text: string) => Number(new RegExp(`^(\\d+)\\. ${text}`, 'm').exec(prompt)![1]);
  return { file, prompt, id };
}

test('A tidy merges and retires notes, skips unsafe lines and can be undone', (t) => {
  const { file, prompt, id } = tidyFixture(t);
  const before = loadPersonalMemory(file)!.entries;
  assert.doesNotMatch(prompt, /Ask before deploying/, 'rules are not offered');
  recordNoteUse(file, 'which option does topic seven use', ['Topic7 uses option 7']);
  const res = applyTidy(file, prompt, [
    `MERGE ${id('The map cache lives for 5')},${id('The map cache lives for 10')}: The map cache lives for 10 minutes (was 5) since the API limit was raised.`,
    `- RETIRE ${id('Bring the demo')}: that day has passed`,
    `RETIRE ${id('Topic7')}: unused`,
    `MERGE ${id('Topic0')},${id('Topic1')}: Topics use option 42.`,
    `MERGE ${id('Topic2')},${id('Topic3')}: [rule] Topic2 and 3 use 2, 3.`,
    `MERGE ${id('Topic4')}: Topic4 is great.`,
    'RETIRE 99: no such note',
  ].join('\n'));
  assert.deepEqual(res, { merged: 2, retired: 1 });
  const after = loadPersonalMemory(file)!.entries;
  assert.equal(after.length, before.length - 2);
  assert.equal(after[1], 'The map cache lives for 10 minutes (was 5) since the API limit was raised. (2026-12-31)');
  assert.match(fs.readFileSync(path.join(path.dirname(file), 'MEMORY.retired.md'), 'utf8'), /Bring the demo on Friday/);

  addProjectMemoryEntry('Saved after the tidy.', file);
  removePersonalMemoryEntry('Topic5', file);
  assert.equal(undoTidy(file), 3);
  const restored = loadPersonalMemory(file)!.entries;
  assert.deepEqual(restored.slice(0, -1), before.filter((e) => !e.startsWith('Topic5')), 'original order, manual removal kept');
  assert.match(restored.at(-1)!, /Saved after the tidy/);
  assert.equal(undoTidy(file), null);
});

test('A tidy that would hide a helpful note is dropped whole', (t) => {
  const file = resolveProjectMemoryPath('proj_a', path.join(tmpDir(t), 'MEMORY.md'));
  addProjectMemoryEntry(`Zebra printer needs driver alpha. ${'p'.repeat(90)}`, file);
  addProjectMemoryEntry(`Zebra printer needs a fixed address. ${'q'.repeat(90)}`, file);
  for (let i = 0; i < 40; i += 1) addProjectMemoryEntry(`Topic${i} zebra setting ${i}: ${'z'.repeat(150)}`, file);
  recordNoteUse(file, 'the driver of the label printer fails', ['Zebra printer needs driver alpha']);
  const before = fs.readFileSync(file, 'utf8');
  const prompt = buildTidyPrompt(file)!;
  const res = applyTidy(file, prompt, 'MERGE 1,2: Device setup is manual.');
  assert.match(res.rejected ?? '', /Zebra printer needs driver alpha.*label printer/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(undoTidy(file), null);
  assert.equal(applyTidy(file, prompt, 'MERGE 1,2: Zebra printer needs driver alpha and a fixed address.').merged, 2);
});

test('New notes are counted until a tidy is due', (t) => {
  const file = resolveProjectMemoryPath('proj_a', path.join(tmpDir(t), 'MEMORY.md'));
  assert.equal(countNewNotes(file, 2, 3), false);
  assert.equal(countNewNotes(file, 1, 3), true);
  assert.equal(countNewNotes(file, 1, 3), false, 'counting starts again');
  assert.equal(countNewNotes(file, 100, 0), false, '0 turns it off');
});

test('The bot learns which notes helped and tidies a project by itself', async (t) => {
  const dir = tmpDir(t);
  const store = new AssistantStore({ dbPath: path.join(dir, 'a.sqlite') });
  t.after(() => store.close());
  const memPath = path.join(dir, 'memory', 'MEMORY.md');
  const project = store.upsertProject({ name: 'alpha', discordChannelId: '600000000000000001', workdir: dir });
  const file = resolveProjectMemoryPath(project.id, memPath);
  for (let i = 0; i < 8; i += 1) addProjectMemoryEntry(`Topic${i} uses option ${i}.`, file);

  const sent: string[] = [];
  const runs: Array<{ prompt: string; contextBlock?: string; mode?: string; allowEdits?: boolean; taskSource?: string }> = [];
  const queue = new SingleFlightTaskQueue({
    store,
    memoryTidyNotes: 2,
    workdirPolicy: { defaultWorkdir: dir, allowedRoots: [dir] },
    contextOptions: { personalMemoryPath: memPath },
    notifier: {
      async sendMessageToChannel(_id: string, payload: unknown) {
        sent.push(JSON.stringify(payload));
        return { messageId: `m${sent.length}` };
      },
      async editChannelMessage() {},
    } as never,
    engine: {
      async executeTask(input: (typeof runs)[number]) {
        runs.push(input);
        const tidy = input.taskSource === 'memory:tidy';
        const id = (text: string) => new RegExp(`^(\\d+)\\. ${text}`, 'm').exec(input.prompt)![1];
        return {
          dryRun: false, runId: `run-${runs.length}`, workdir: dir, workerName: 'mock', mode: 'plan', isolation: 'none',
          routeDecision: { source: 'default', driver: 'agy', groupId: 'g', effectiveTier: 'medium' },
          fallbackUsed: false,
          stepOutcome: {
            outcome: 'auto_approved', runId: `run-${runs.length}`, summary: 'ok',
            reply: tidy ? `MERGE ${id('Port is 80')},${id('Port 80 is')}: Port 80 serves the web page.` : 'done',
            ...(tidy ? {} : { usedNotes: ['Topic3 uses option 3'], memoryProposals: ['Port is 80 for web.', 'Port 80 is for the web page.'] }),
          },
        };
      },
    } as never,
  });
  t.after(() => queue.stop());
  queue.start();
  store.enqueueTask({
    prompt: 'open the web page please', workdir: dir, mode: 'plan', isolationMode: 'none', harness: 'auto',
    source: 'discord', requestedBy: 'discord:u1', channelId: project.discordChannelId,
  });
  queue.kick();
  const deadline = Date.now() + 5_000;
  while (!sent.some((m) => m.includes('untidy'))) {
    assert.ok(Date.now() < deadline, sent.join('\n'));
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(runs.length, 2, 'a tidy does not start another');
  assert.equal(runs[1]!.contextBlock, undefined);
  assert.equal(runs[1]!.allowEdits, false);
  assert.equal(sent.filter((m) => m.includes('Starting task')).length, 1, 'no progress card for the tidy');
  assert.equal(loadPersonalMemory(file)!.entries.length, 9);

  const event = {
    guildId: '400000000000000001', channelId: project.discordChannelId, userId: 'u1',
    interactionId: 'i', interactionToken: 't', applicationId: 'a', commandName: 'memory' as const,
  };
  const view = await queue.handleSlashCommand({ ...event, options: { action: 'view' } } as never);
  assert.match(view.content!, /1 mục đã giúp task/);
  const undo = await queue.handleSlashCommand({ ...event, subcommand: 'maintain', options: { action: 'untidy' } } as never);
  assert.match(undo.content!, /\*\*2\*\* ghi chú/);
  assert.equal(loadPersonalMemory(file)!.entries.length, 10);
});
