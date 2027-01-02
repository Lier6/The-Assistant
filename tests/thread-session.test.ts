import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import { AdapterError } from '../src/adapters/types.ts';
import { addProjectMemoryEntry, resolveProjectMemoryPath } from '../src/context/index.ts';
import { TaskExecutionEngine } from '../src/orchestrator/execution-engine.ts';
import { TheAssistantOrchestrator } from '../src/orchestrator/orchestrator.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/task-queue.ts';
import { PolicyGate, loadWorkdirPolicy } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

type Cli = 'agy' | 'claude';
interface Call { cli: Cli; resume: string | null; soul: boolean; lesson: boolean; history: boolean; note: boolean }

/** A thread whose turns the fake router sends to the CLI each turn names. */
function setup(t: { after: (fn: () => Promise<void> | void) => void }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'thread-session-')));
  const store = new AssistantStore({ dbPath: ':memory:' });
  const soulPath = path.join(dir, 'SOUL.md');
  const personalMemoryPath = path.join(dir, 'MEMORY.md');
  fs.writeFileSync(soulPath, 'SOUL_MARK');
  const calls: Call[] = [];
  const gone = new Set<string>();
  let contextLookups = 0;
  let next: Cli = 'agy';
  let sessions = 0;
  const adapter = (cli: Cli, name: string) => ({
    name,
    async execute(task: { prompt: string; conversationId?: string; contextBlock?: string; untrustedInputs?: Array<{ label: string }> }) {
      // A restarted step reaches the adapter before its prompt is wrapped.
      const seen = `${task.prompt}\n${task.contextBlock ?? ''}\n${(task.untrustedInputs ?? []).map((i) => i.label).join()}`;
      calls.push({
        cli,
        resume: task.conversationId ?? null,
        soul: seen.includes('SOUL_MARK'),
        lesson: seen.includes('LESSON_MARK'),
        history: seen.includes('thread_history'),
        note: seen.includes('NOTE_MARK'),
      });
      if (task.conversationId && gone.has(task.conversationId)) {
        // As the real CLI reports it: with usage, all zeros.
        const err = new AdapterError('CLI_FAILED', `Claude Code CLI failed (exit=1): No conversation found with session ID: ${task.conversationId}`, 1);
        err.usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0 };
        throw err;
      }
      return {
        adapter: name, exitCode: 0, durationMs: 1, conversationId: task.conversationId ?? `${cli}-${(sessions += 1)}`,
        handoff: { summary: 'ok', reply: 'done', status: 'ok', verifyStatus: 'SKIPPED', touchedFiles: [], commands: [], actions: [] },
      };
    },
  });
  const route = (tier: string) => ({
    ok: true, groupId: next, provider: `${next}-cli`, modelId: next === 'claude' ? 'sonnet' : 'gemini-x', effectiveTier: tier,
  });
  const coreAdapter = {
    route: async (tier: string) => route(tier),
    routeAuto: async () => ({ ...route('medium'), classification: { recommendedTier: 'medium', confidence: 0.9 } }),
    fetchHandoff: async (req: { rootDir?: string }) => {
      contextLookups += 1;
      return { ok: true, compactText: 'x', memory: { hits: req.rootDir ? [] : [{ title: 'LESSON_MARK', filePath: '/x.md' }] } };
    },
  };
  const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: dir });
  const engine = new TaskExecutionEngine({
    store, coreAdapter, workdirPolicy, skipBinaryExistsCheck: true, agyCliBin: 'agy', defaultIsolation: 'none',
    orchestrator: new TheAssistantOrchestrator({
      store, policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
      hitlNotifier: { async sendHandoffCard() { return { messageId: 'm', channelId: 'c' }; } }, logDir: path.join(dir, 'logs'),
    }),
    adapterRegistry: new AdapterRegistry({
      agyOptions: { enabled: true }, claudeOptions: { enabled: true },
      adapters: { agy: adapter('agy', 'agy-cli'), 'claude-cli': adapter('claude', 'claude-code-cli') },
    } as never),
  } as never);
  const queue = new SingleFlightTaskQueue({
    store, engine, workdirPolicy, defaultIsolation: 'none', coreAdapter, contextOptions: { soulPath, personalMemoryPath },
  } as never);
  const project = store.upsertProject({ name: 'demo', discordChannelId: '158000000000000001', workdir: dir, defaultMode: 'plan' } as never);
  store.upsertThread({ threadId: 't1', projectId: project.id, title: 'x' } as never);
  queue.start();
  t.after(async () => {
    await queue.stop();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const turn = async (cli: Cli, pin: { harness?: Cli; preferredModel?: string } = {}): Promise<Call[]> => {
    next = cli;
    const from = calls.length;
    const task = store.enqueueTask({
      prompt: 'sửa lỗi A', workdir: dir, mode: 'plan', isolationMode: 'none', requestedTier: 'auto', ...pin,
      source: 'discord:thread', requestedBy: 'u', channelId: project.discordChannelId, threadId: 't1',
    } as never);
    queue.kick();
    const deadline = Date.now() + 10_000;
    while (!['completed', 'failed'].includes(store.getTask(task.id)!.status)) {
      assert.ok(Date.now() < deadline);
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(store.getTask(task.id)!.status, 'completed', store.getTask(task.id)!.lastError ?? '');
    await queue.waitForIdle();
    return calls.slice(from);
  };
  const addNote = (text: string) => addProjectMemoryEntry(text, resolveProjectMemoryPath(project.id, personalMemoryPath));
  return { store, turn, gone, addNote, lookups: () => contextLookups };
}

const FRESH = { resume: null, soul: true, lesson: true };
const RESUMED = { soul: false, lesson: false, history: false };

test('A thread keeps its session when the router picks a CLI other than the default', async (t) => {
  const { turn, lookups } = setup(t);
  assert.deepEqual(await turn('claude'), [{ cli: 'claude', ...FRESH, history: false, note: false }]);
  const before = lookups();
  assert.deepEqual(await turn('claude'), [{ cli: 'claude', resume: 'claude-1', ...RESUMED, note: false }]);
  assert.equal(lookups(), before, 'a resumed session needs no context from Core');
});

test('A thread keeps its session when a model is pinned for one turn only', async (t) => {
  const { turn } = setup(t);
  await turn('claude', { harness: 'claude', preferredModel: 'sonnet' });
  assert.equal((await turn('claude'))[0]!.resume, 'claude-1');
  assert.equal((await turn('claude', { harness: 'claude', preferredModel: 'sonnet' }))[0]!.resume, 'claude-1');
});

test('Moving to another CLI brings everything along, and moving back resumes', async (t) => {
  const { turn, addNote } = setup(t);
  await turn('agy');
  addNote('NOTE_MARK: port 9100.');
  assert.deepEqual(await turn('claude'), [{ cli: 'claude', ...FRESH, history: true, note: true }]);
  // agy has not seen the Claude turn, nor the note, which only Claude was given.
  assert.deepEqual(await turn('agy'), [{ cli: 'agy', resume: 'agy-1', soul: false, lesson: false, history: true, note: true }]);
  assert.deepEqual(await turn('agy'), [{ cli: 'agy', resume: 'agy-1', ...RESUMED, note: false }]);
});

test('A session that no longer exists is replaced within the same turn', async (t) => {
  const { store, turn, gone } = setup(t);
  await turn('claude');
  gone.add('claude-1');
  const [lost, restarted, ...rest] = await turn('claude');
  assert.equal(lost!.resume, 'claude-1');
  assert.deepEqual(restarted, { cli: 'claude', ...FRESH, history: true, note: false });
  assert.deepEqual(rest, []);
  assert.equal(store.getThreadConversationId('t1', 'claude'), 'claude-2');
});
