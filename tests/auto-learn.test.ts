import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { WorkerAdapter, WorkerTaskInput } from '../src/adapters/types.ts';
import type { CoreCliAdapter, CoreLearningRecordInput } from '../src/adapters/core-cli-adapter.ts';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { parsePanelCustomId } from '../src/discord/cards.ts';
import { resolveProjectMemoryPath } from '../src/context/index.ts';
import { AUTO_LEARN_IDLE_MS, buildLearnPrompt, listDueThreads, setAutoLearnEnabled, threadSignals } from '../src/orchestrator/auto-learn.ts';
import { TaskExecutionEngine } from '../src/orchestrator/execution-engine.ts';
import { TheAssistantOrchestrator } from '../src/orchestrator/orchestrator.ts';
import { listOwnerSignals } from '../src/orchestrator/self-improve.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { PolicyGate } from '../src/policy/policy-gate.ts';
import { loadWorkdirPolicy } from '../src/policy/workdir.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

const LESSONS = [
  { title: 'Checked lesson', content: 'A verified fact about retries that holds.', tags: ['x'], verified: true, scope: 'global' },
  { title: 'Guessed lesson', content: 'An unverified guess about retries.', tags: ['x'], verified: false, scope: 'global' },
];

function setup(t: { after: (fn: () => unknown) => void }, opts: { hang?: boolean; summary?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-learn-'));
  const store = new AssistantStore({ dbPath: path.join(dir, 'db.sqlite') });
  const memoryPath = path.join(dir, 'MEMORY.md');
  const userProfilePath = path.join(dir, 'USER.md');
  const project = store.upsertProject({ name: 'Demo', discordChannelId: 'ch', workdir: dir, defaultMode: 'turbo' });
  for (const threadId of ['thr-1', 'thr-2']) store.upsertThread({ threadId, projectId: project.id, title: threadId });

  const seen: WorkerTaskInput[] = [];
  const sent: Array<{ channelId: string; payload: any }> = [];
  const recorded: CoreLearningRecordInput[] = [];
  const archived: string[] = [];
  let proposals = ['Deploy bằng script release-tool, không merge tay'];
  let habits: string[] = [];
  const worker: WorkerAdapter = {
    name: 'agy',
    async execute(task) {
      seen.push(task);
      if (opts.hang && task.prompt.includes('owner_signals')) {
        await new Promise((_, reject) => task.signal!.addEventListener('abort', () => reject(new Error('aborted'))));
      }
      return {
        adapter: 'agy', exitCode: 0, durationMs: 1,
        handoff: {
          schemaVersion: 1, source: 'agy', status: 'ok', summary: opts.summary ?? 's', reply: 'r', touchedFiles: [], commands: [],
          actions: [], verifyStatus: 'SKIPPED', done: true, memoryProposals: proposals, habitProposals: habits, lessonProposals: LESSONS,
        },
      };
    },
  };
  const core = {
    async recordLearning(input: CoreLearningRecordInput) {
      recorded.push(input);
      return { ok: true, saved: true, status: 'created', entry: { id: `l_${recorded.length}` } };
    },
    async archiveLearning(id: string) {
      archived.push(id);
      return { ok: true };
    },
  } as unknown as CoreCliAdapter;
  const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: dir }, { requireDefaultWorkdir: true });
  const engine = new TaskExecutionEngine({
    store,
    orchestrator: new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
      coreAdapter: core,
      hitlNotifier: { async sendHandoffCard() { return { channelId: 'ch', messageId: 'm' }; } },
    }),
    adapterRegistry: new AdapterRegistry({ adapters: { agy: worker } }),
    workdirPolicy,
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
  });
  let now = Date.now() + 2 * AUTO_LEARN_IDLE_MS;
  const queue = new SingleFlightTaskQueue({
    store, engine, workdirPolicy, coreAdapter: core,
    nowFn: () => now,
    contextOptions: { personalMemoryPath: memoryPath, userProfilePath },
    notifier: {
      async sendHandoffCard() { return { channelId: 'ch', messageId: 'm' }; },
      async sendMessageToChannel(channelId: string, payload: unknown) {
        sent.push({ channelId, payload });
        return { channelId, messageId: `m${sent.length}` };
      },
      async editMessage() { return true; },
    },
  });
  queue.start();
  t.after(async () => {
    await queue.stop();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const task = (threadId: string, prompt = 'làm trang chủ') => store.enqueueTask({
    prompt, workdir: dir, source: 'discord:thread', requestedBy: 'u', channelId: 'ch', threadId,
  });
  /** A task of the thread the owner stopped. */
  const stopped = (threadId: string) => {
    const t1 = task(threadId);
    store.claimNextQueuedTask(t1.id);
    store.updateTaskStatus(t1.id, 'cancelled', { lastError: 'Stopped by Discord user 1.' });
  };
  const settle = () => new Promise((r) => setTimeout(r, 200));
  const learnTasks = () => store.listTasks(50).filter((x) => x.source === 'discord:learn');
  const notesFile = () => {
    const file = resolveProjectMemoryPath(project.id, memoryPath);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  return {
    dir, store, queue, project, seen, sent, recorded, archived, task, stopped, settle, learnTasks, notesFile,
    memoryPath, userProfilePath,
    now: () => now,
    advance: (ms: number) => { now += ms; },
    propose: (next: string[], nextHabits?: string[]) => {
      proposals = next;
      if (nextHabits) habits = nextHabits;
    },
  };
}

test('A rested thread with a signal is learned from once, saving only what is safe', async (t) => {
  const s = setup(t);
  s.propose(
    ['Deploy bằng script release-tool, không merge tay', '[global] Luôn trả lời ngắn gọn'],
    ['Thích trả lời tiếng Việt'],
  );
  s.stopped('thr-1');
  assert.equal(s.queue.runDueAutoLearn(), true);
  await s.settle();

  const [learn] = s.learnTasks();
  assert.equal(learn!.status, 'completed');
  assert.equal(learn!.requestedTier, 'low');
  assert.equal(learn!.threadId, 'thr-1');
  assert.equal(s.seen[0]!.untrustedInputs!.some((i) => i.label === 'owner_signals' && i.content.includes('owner_stopped')), true);
  assert.match(s.notesFile(), /release-tool/);
  assert.doesNotMatch(s.notesFile(), /ngắn gọn/);
  assert.equal(fs.existsSync(s.memoryPath), false);
  assert.equal(fs.existsSync(s.userProfilePath), false);
  // Only the verified lesson is saved; the guess, [global] note and habit wait on a card.
  assert.deepEqual(s.recorded.map((l) => [l.title, l.scope]), [['Checked lesson', 'global']]);
  assert.equal(s.sent.length, 2);
  assert.match(s.sent[0]!.payload.content, /đã lưu 1 ghi chú, 1 bài học/);
  const card = JSON.stringify(s.sent[1]!.payload);
  assert.match(card, /Guessed lesson\*\* \(📁 chỉ Demo\)/);
  assert.match(card, /Luôn trả lời ngắn gọn/);
  assert.match(card, /Thích trả lời tiếng Việt/);

  const status = await s.queue.handleSlashCommand({
    commandName: 'learn', options: { auto: 'status' }, guildId: 'g', channelId: 'thr-1', userId: 'u',
    interactionId: 'i', interactionToken: 't', applicationId: 'a',
  });
  assert.match(status.content, /✅ .*<#thr-1>: lưu 1 ghi chú, 1 bài học; 3 mục chờ duyệt/);

  // What was learned is not learned again.
  s.advance(2 * AUTO_LEARN_IDLE_MS);
  assert.equal(s.queue.runDueAutoLearn(), false);
  assert.deepEqual(threadSignals(s.store, 'thr-1', s.now()), []);
});

test('Nothing runs before the rest, without a signal, on a model switch or /compact, or when off', async (t) => {
  const s = setup(t);
  assert.equal(s.queue.runDueAutoLearn(), false);
  const other = s.task('thr-1');
  s.store.updateTaskStatus(other.id, 'completed');
  s.store.appendLog({ level: 'info', eventType: 'model_changed', message: 'thread thr-1 model=opus' });
  const compact = s.store.enqueueTask({ prompt: 'c', workdir: s.dir, source: 'discord:compact', requestedBy: 'u', threadId: 'thr-1' });
  s.store.updateTaskStatus(compact.id, 'completed');
  assert.equal(s.queue.runDueAutoLearn(), false);

  s.stopped('thr-1');
  assert.equal(listDueThreads(s.store, Date.now()).length, 0, 'not rested yet');
  assert.equal(listDueThreads(s.store, s.now()).length, 1);
  const waiting = s.task('thr-1');
  assert.equal(listDueThreads(s.store, s.now()).length, 0, 'a task is waiting');
  s.store.updateTaskStatus(waiting.id, 'completed');

  setAutoLearnEnabled(s.store, false);
  assert.equal(s.queue.runDueAutoLearn(), false);
  const status = await s.queue.handleSlashCommand({
    commandName: 'learn', options: { auto: 'on' }, guildId: 'g', channelId: 'thr-1', userId: 'u',
    interactionId: 'i', interactionToken: 't', applicationId: 'a',
  });
  assert.match(status.content, /\*\*bật\*\*.*0\/6/);
});

test('A signal belongs to its own thread, and /improve still counts all of them', async (t) => {
  const s = setup(t);
  const quiet = s.task('thr-1');
  s.store.updateTaskStatus(quiet.id, 'completed');
  s.stopped('thr-2');
  s.stopped('thr-2');
  assert.deepEqual(threadSignals(s.store, 'thr-1', s.now()), []);
  assert.deepEqual(listDueThreads(s.store, s.now()).map((x) => x.threadId), ['thr-2']);
  assert.equal(listOwnerSignals(s.store, 0)[0]!.count, 2);
});

test('At most six automatic runs a day', async (t) => {
  const s = setup(t);
  for (let i = 0; i < 6; i += 1) {
    const run = s.store.enqueueTask({ prompt: 'l', workdir: s.dir, source: 'discord:learn', requestedBy: 'auto', threadId: 'thr-2' });
    s.store.updateTaskStatus(run.id, 'completed');
  }
  await new Promise((r) => setTimeout(r, 5));
  s.stopped('thr-1');
  assert.equal(listDueThreads(s.store, s.now()).length, 1);
  assert.equal(s.queue.runDueAutoLearn(), false);
  s.advance(25 * AUTO_LEARN_IDLE_MS);
  assert.equal(s.queue.runDueAutoLearn(), true);
  await s.settle();
});

test('The owner’s task takes the place of an automatic run, and the signal stays', async (t) => {
  const s = setup(t, { hang: true });
  s.stopped('thr-1');
  assert.equal(s.queue.runDueAutoLearn(), true);
  await s.settle();
  s.queue.enqueueFromCommand({ prompt: 'việc của tôi', source: 'discord:thread', requestedBy: 'u', threadId: 'thr-2', channelId: 'ch' });
  await s.settle();
  assert.equal(s.learnTasks()[0]!.status, 'cancelled');
  assert.equal(s.store.listTasks(50).find((x) => x.prompt === 'việc của tôi')!.status, 'completed');
  assert.equal(threadSignals(s.store, 'thr-1', s.now()).length, 1);
});

test('Undo removes only what that run saved and is not a signal', async (t) => {
  const s = setup(t);
  s.stopped('thr-1');
  s.queue.runDueAutoLearn();
  await s.settle();
  await new Promise((r) => setTimeout(r, 5));
  s.propose(['Chạy test bằng node --test tests/*.test.ts']);
  s.stopped('thr-2');
  s.advance(2 * AUTO_LEARN_IDLE_MS);
  assert.equal(s.queue.runDueAutoLearn(), true);
  await s.settle();
  assert.match(s.notesFile(), /release-tool[\s\S]*node --test/);

  const first = s.sent.find((m) => m.channelId === 'thr-1' && m.payload.content)!;
  const { target } = parsePanelCustomId(first.payload.components[0].components[0].custom_id)!;
  const click = () => s.queue.handlePanelAction({ scope: 'learn', action: 'undo', target, channelId: 'thr-1', userId: 'u' } as any);
  const res = await click();
  assert.equal(res.accepted, true);
  assert.match(res.updatedCard!.content!, /gỡ 1 ghi chú, 1 bài học/);
  assert.doesNotMatch(s.notesFile(), /release-tool/);
  assert.match(s.notesFile(), /node --test/);
  assert.deepEqual(s.archived, ['l_1']);
  assert.equal((await click()).accepted, false);
  s.advance(2 * AUTO_LEARN_IDLE_MS);
  assert.equal(s.queue.runDueAutoLearn(), false);
});

test('History read by /learn starts after the last one and names each worker', async (t) => {
  const s = setup(t);
  const turn = (prompt: string) => {
    const task = s.task('thr-1', prompt);
    const run = s.store.createRun({ taskTitle: prompt, workerName: 'claude-code-cli' });
    s.store.attachTaskRun(task.id, run.id);
    s.store.updateTaskStatus(task.id, 'completed');
  };
  turn('lượt cũ đã học');
  await new Promise((r) => setTimeout(r, 5));
  const learned = s.store.enqueueTask({ prompt: 'l', workdir: s.dir, source: 'discord:learn', requestedBy: 'u', threadId: 'thr-1' });
  s.store.claimNextQueuedTask(learned.id);
  s.store.updateTaskStatus(learned.id, 'completed');
  await new Promise((r) => setTimeout(r, 5));
  turn('lượt mới');
  s.stopped('thr-1');
  s.queue.runDueAutoLearn();
  await s.settle();
  const history = s.seen[0]!.untrustedInputs!.find((i) => i.label === 'thread_history')!.content;
  assert.match(history, /lượt mới/);
  assert.doesNotMatch(history, /lượt cũ/);
  assert.match(history, /Assistant \(claude-code-cli\)/);
});

test('A run that would need approval is dropped quietly and tried again the next day', async (t) => {
  const s = setup(t, { summary: 'Rút được 1 ghi chú: chạy git push origin main rồi git reset --hard.' });
  s.stopped('thr-1');
  assert.equal(s.queue.runDueAutoLearn(), true);
  await s.settle();
  assert.equal(s.learnTasks()[0]!.status, 'failed');
  assert.deepEqual(s.store.listPendingHitl(), [], 'nothing holds the queue');
  const status = await s.queue.handleSlashCommand({
    commandName: 'learn', options: { auto: 'status' }, guildId: 'g', channelId: 'thr-1', userId: 'u',
    interactionId: 'i', interactionToken: 't', applicationId: 'a',
  });
  assert.match(status.content, /❌ .*<#thr-1>: Needs approval/);
  assert.deepEqual(s.sent, []);
  assert.equal(s.notesFile(), '');

  s.advance(2 * AUTO_LEARN_IDLE_MS);
  assert.equal(s.queue.runDueAutoLearn(), false);
  s.advance(24 * AUTO_LEARN_IDLE_MS);
  assert.equal(s.queue.runDueAutoLearn(), true);
  await s.settle();
});

test('Turns summed up by /compact are still learned from', async (t) => {
  const s = setup(t);
  const turn = s.task('thr-1', 'lượt trước khi nén');
  s.store.updateTaskStatus(turn.id, 'completed');
  s.stopped('thr-1');
  s.store.setThreadCompactSummary('thr-1', 'tóm tắt', new Date(Date.now() + 1000).toISOString());
  s.queue.runDueAutoLearn();
  await s.settle();
  const history = s.seen[0]!.untrustedInputs!.find((i) => i.label === 'thread_history');
  assert.match(history!.content, /lượt trước khi nén/);
});

test('buildLearnPrompt keeps the manual closing note and auto-specific guidance separate', () => {
  const manual = buildLearnPrompt('auth', false);
  const closing = 'Không sửa file, không tự ghi nhớ — hệ thống sẽ gửi thẻ duyệt lên Discord. Nếu không có gì mới đáng lưu, trả mảng rỗng và giải thích ngắn trong `reply`.';
  const focusIdx = manual.indexOf('Tập trung rút trích về: auth');
  const closingIdx = manual.indexOf(closing);
  assert.ok(focusIdx !== -1);
  assert.ok(closingIdx > focusIdx);
  assert.equal(manual.includes('owner_signals'), false);

  const auto = buildLearnPrompt('', true);
  assert.ok(auto.includes('owner_signals'));
  assert.ok(auto.includes('Không sửa file, không chạy lệnh.'));
  assert.equal(auto.includes('hệ thống sẽ gửi thẻ duyệt lên Discord'), false);
});
