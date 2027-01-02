/**
 * The bot improving its own code: finds the problems it logged and what the owner had to do by hand,
 * has a worker fix one in a worktree, and checks the result itself. It never merges or deploys; the owner does.
 */
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../policy/redact.ts';
import type { WorkdirPolicy } from '../policy/workdir.ts';
import { runIsolated } from '../review/isolated-run.ts';
import { commitWorktree, git, gitOk, lines } from '../review/worktree-diff.ts';
import type { AssistantStore, WorktreeRecord } from '../store/sqlite-store.ts';

export const SELF_IMPROVE_SOURCE = 'self:improve';
const STATE_KEY = 'self_improve';
const DAY_MS = 24 * 60 * 60_000;
export const LOOK_BACK_DAYS = 14;
export const SELF_IMPROVE_EVERY_DAYS = 7;
/** Below this many repeats a problem is not worth a scheduled run. */
const MIN_REPEATS = 3;
const MAX_PROBLEMS = 15;
const MAX_OWNER_SIGNALS = 10;
const MAX_EXAMPLES = 3;
const MAX_EXAMPLE_CHARS = 200;
const TEST_TIMEOUT_MS = 20 * 60_000;

/** Caused by people, other machines or the network, not by this code. */
const NOT_OURS = new Set([
  'task_stop_requested', 'daemon_paused', 'fleet.node_offline', 'discord_ws_error', 'discord_ws_closed',
  'discord_ws_invalid_session', 'discord_ws_fatal', 'discord_heartbeat_timeout', 'discord_slash_wrong_channel',
  'verify_failed_no_hitl', // counted in listOwnerSignals, with the request it happened on
]);

/** Approval, containment and release code: a change here is never offered for deployment. */
const GUARDED = [
  /^src\/policy\//,
  /^src\/orchestrator\/(self-improve|hitl-scheduler|reviewer)\.ts$/,
  /^deploy\//,
  /^\.github\//,
  /^package(-lock)?\.json$/,
  /(^|\/)AGENTS\.md$/,
];
const GUARD_CALLS_RE = /redactSecrets|inspectPreExec|gatedWorkerEnv|checkSelfChange|resolveContainedWorkdir|allowedUserIds|hitl/i;

export interface Problem {
  signature: string;
  count: number;
  lastAt: string;
  /** The newest cases, for problems whose signature alone does not show what went wrong. */
  examples?: string[];
}

export interface SelfChange {
  at: string;
  branch: string;
  sha: string;
  /** Signature of the problem it was meant to fix, when it named one. */
  target: string | null;
  /** How often that problem happened in the look-back days before the change. */
  before: number;
  ready: boolean;
  summary: string;
}

export interface SelfImproveState {
  /** Channel for scheduled runs; null when they are off. */
  autoChannelId: string | null;
  lastRunAt: string | null;
  changes: SelfChange[];
}

export function loadSelfImproveState(store: AssistantStore): SelfImproveState {
  try {
    const raw = JSON.parse(store.getDaemonState(STATE_KEY) ?? '{}') as Partial<SelfImproveState>;
    return { autoChannelId: raw.autoChannelId ?? null, lastRunAt: raw.lastRunAt ?? null, changes: raw.changes ?? [] };
  } catch {
    return { autoChannelId: null, lastRunAt: null, changes: [] };
  }
}

export function saveSelfImproveState(store: AssistantStore, state: SelfImproveState): void {
  store.setDaemonState(STATE_KEY, JSON.stringify({ ...state, changes: state.changes.slice(-20) }));
}

/** The git checkout this bot is built from, looked for in the folders it may work in. */
export function findSelfRepo(
  store: AssistantStore,
  policy: WorkdirPolicy,
  packageName: string = ownPackageName(),
): string | null {
  const dirs = [policy.defaultWorkdir, ...policy.allowedRoots, ...store.listProjects(100).map((p) => p.workdir)];
  for (const dir of new Set(dirs.flatMap((d) => (d ? [d, path.join(d, packageName)] : [])))) {
    try {
      if (!fs.existsSync(path.join(dir, '.git'))) continue;
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name?: unknown };
      if (pkg.name === packageName) return dir;
    } catch {
      // Not a readable package: keep looking.
    }
  }
  return null;
}

function ownPackageName(): string {
  const file = path.join(import.meta.dirname, '..', '..', 'package.json');
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { name: string }).name;
}

/** Same problem, same text: drops ids, numbers and quoted payloads that differ each time. */
function problemSignature(eventType: string, message: string): string {
  const text = message
    .replace(/\s+/g, ' ')
    .replace(/\b[a-z]+_[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\b[0-9a-f]{12,}\b/gi, '<id>')
    .replace(/\d+/g, 'N')
    .trim()
    .slice(0, 180);
  return `${eventType}: ${text}`;
}

export function listProblems(store: AssistantStore, sinceMs: number): Problem[] {
  const found = new Map<string, Problem>();
  for (const log of store.listProblemLogs(new Date(sinceMs).toISOString())) {
    if (NOT_OURS.has(log.eventType)) continue;
    const signature = problemSignature(log.eventType, log.message);
    const known = found.get(signature);
    if (known) {
      known.count += 1;
      if (log.createdAt > known.lastAt) known.lastAt = log.createdAt;
    } else {
      found.set(signature, { signature, count: 1, lastAt: log.createdAt });
    }
  }
  return mostFrequent(found);
}

function mostFrequent(found: Map<string, Problem>): Problem[] {
  return [...found.values()].sort((a, b) => b.count - a.count || b.lastAt.localeCompare(a.lastAt));
}

export interface OwnerEvent {
  kind: 'compacted' | 'stopped' | 'review_failed' | 'tests_failed' | 'undid' | 'checks_held';
  signature: string;
  at: string;
  /** Null when it cannot be traced to a thread. */
  threadId: string | null;
  /** Source of the task it happened on. */
  source?: string;
  example?: string;
}

/**
 * What the owner had to do or put up with although nothing was logged as an error: stopping a task,
 * compacting a thread, undoing an edit, failed tests, reviews and checks before a merge. Picking the
 * model is left out: alternating models to check each other's work is a way of working, not a problem.
 */
export function listOwnerEvents(store: AssistantStore, sinceMs: number): OwnerEvent[] {
  const since = new Date(sinceMs).toISOString();
  const tasks = store.listTasksSince(since);
  const byRun = new Map(tasks.flatMap((task) => (task.runId ? [[task.runId, task] as const] : [])));
  const events: OwnerEvent[] = [];
  const add = (
    kind: OwnerEvent['kind'],
    signature: string,
    at: string,
    task: { threadId: string | null; source: string } | null | undefined,
    example?: string,
  ): void => {
    events.push({
      kind, signature, at, threadId: task?.threadId ?? null,
      ...(task ? { source: task.source } : {}),
      ...(example ? { example: redactSecrets(example).replace(/\s+/g, ' ').trim().slice(0, MAX_EXAMPLE_CHARS) } : {}),
    });
  };
  // A log may be newer than the window while its task is older.
  const taskOfRun = (runId: string) => byRun.get(runId) ?? (runId ? store.getTaskByRunId(runId) : null);

  for (const task of tasks) {
    if (task.source === 'discord:compact') {
      add('compacted', 'owner_compacted: bạn tự nén thread (/compact)', task.createdAt, task);
    } else if (task.status === 'cancelled' && task.startedAt && task.lastError?.startsWith('Stopped by Discord user')) {
      const at = task.finishedAt ?? task.updatedAt;
      const minutes = Math.max(0, Math.round((Date.parse(at) - Date.parse(task.startedAt)) / 60_000));
      add('stopped', 'owner_stopped: bạn bấm Stop khi task đang chạy', at, task, `after ${minutes} min: ${task.prompt}`);
    }
  }
  for (const log of store.listLogsByType(['auto_review_done', 'verify_failed_no_hitl'], since)) {
    if (log.eventType === 'auto_review_done') {
      if (!log.message.includes('verdict=FAIL')) continue;
      const runId = /\brun=(\S+)/.exec(log.message)?.[1] ?? '';
      const finding = byRun.get(runId)?.review?.split('\n').find((line) => line.includes('[Chặn]'));
      add('review_failed', 'review_failed: auto-review không đạt', log.createdAt, taskOfRun(runId), finding);
    } else {
      const task = taskOfRun(log.runId ?? '');
      add('tests_failed', 'tests_failed: task xong nhưng test hỏng', log.createdAt, task, byRun.get(log.runId ?? '')?.prompt);
    }
  }
  for (const log of store.listLogsByType(['checkpoint_undo'], since)) {
    const id = /\bcp_[0-9a-f]+/.exec(log.message)?.[0];
    const raw = id && store.getDaemonState(`checkpoint:${id}`);
    const taskId = raw ? (JSON.parse(raw) as { taskId?: string }).taskId : undefined;
    const task = taskId ? store.getTask(taskId) : null;
    add('undid', 'owner_undid: bạn bấm Hoàn tác phần bot vừa sửa', log.createdAt, task, task?.prompt);
  }
  for (const log of store.listLogsByType(['review_merge_held', 'review_pr_held'], since)) {
    const id = /worktree (\S+) stopped/.exec(log.message)?.[1];
    const wt = id ? store.getWorktree(id) : null;
    add('checks_held', 'checks_failed: bị dừng ở bước kiểm tra trước khi merge/PR', log.createdAt,
      wt ? { threadId: wt.threadId, source: 'review' } : null);
  }
  return events;
}

/** The owner's events grouped by kind, most frequent first. */
export function listOwnerSignals(store: AssistantStore, sinceMs: number): Problem[] {
  const found = new Map<string, Problem>();
  for (const { signature, at, example } of listOwnerEvents(store, sinceMs)) {
    const item = found.get(signature) ?? { signature, count: 0, lastAt: at, examples: [] };
    item.count += 1;
    if (at > item.lastAt) item.lastAt = at;
    if (example && item.examples!.length < MAX_EXAMPLES) item.examples!.push(example);
    found.set(signature, item);
  }
  return mostFrequent(found);
}

/** When the change reached the branch the checkout is on, or null while it has not. */
async function mergedAt(repo: string, sha: string): Promise<string | null> {
  if ((await git(repo, ['merge-base', '--is-ancestor', sha, 'HEAD'])).code !== 0) return null;
  const merges = await git(repo, ['log', '--ancestry-path', '--merges', '--reverse', '--format=%cI', `${sha}..HEAD`]);
  const first = merges.stdout.split('\n')[0]?.trim();
  return first || (await git(repo, ['show', '-s', '--format=%cI', sha])).stdout.trim() || null;
}

/** One line per earlier change with what it did to the problem it targeted. */
export async function describeChanges(store: AssistantStore, repo: string, nowMs: number): Promise<string[]> {
  const out: string[] = [];
  for (const change of loadSelfImproveState(store).changes) {
    const merged = await mergedAt(repo, change.sha);
    let effect = change.ready ? 'chưa merge' : 'chưa đạt kiểm tra, chưa merge';
    if (merged) {
      // Git keeps whole seconds; the rest of that second is still the old code.
      const mergedMs = Date.parse(merged) + 1000;
      const days = Math.max(0, (nowMs - mergedMs) / DAY_MS).toFixed(1);
      const after = [...listProblems(store, mergedMs), ...listOwnerSignals(store, mergedMs)]
        .find((p) => p.signature === change.target)?.count ?? 0;
      effect = change.target
        ? `đã merge; việc này: ${change.before} lần trong ${LOOK_BACK_DAYS} ngày trước khi sửa, ${after} lần trong ${days} ngày sau khi merge`
        : 'đã merge';
    }
    out.push(`${change.at.slice(0, 10)} \`${change.branch}\`: ${change.summary} (${effect})`);
  }
  return out;
}

/** Whether a scheduled run is due and worth its cost. */
export async function isSelfImproveDue(store: AssistantStore, repo: string, nowMs: number): Promise<boolean> {
  const state = loadSelfImproveState(store);
  if (!state.autoChannelId) return false;
  if (state.lastRunAt && nowMs - Date.parse(state.lastRunAt) < SELF_IMPROVE_EVERY_DAYS * DAY_MS) return false;
  const last = state.changes.at(-1);
  // One change waits for the owner at a time, for two weeks at most.
  if (last?.ready && nowMs - Date.parse(last.at) < LOOK_BACK_DAYS * DAY_MS && !(await mergedAt(repo, last.sha))) return false;
  const since = nowMs - LOOK_BACK_DAYS * DAY_MS;
  return [listProblems(store, since)[0], listOwnerSignals(store, since)[0]].some((p) => (p?.count ?? 0) >= MIN_REPEATS);
}

export function buildSelfImprovePrompt(focus: string): string {
  return [
    'You are improving the source code of the bot that runs you. This checkout is its repository.',
    focus
      ? `The owner asks for this improvement: ${focus}`
      : 'Pick the ONE problem from the "own_problems" data that costs the owner most and that this code can fix. Skip problems caused by settings, quota or the network, and ones already fixed in the code or in "earlier_changes". An earlier change that did not reduce its problem needs another cause, not the same fix again.',
    'The owner_*, review_failed, tests_failed and checks_failed problems are not errors: they count what the owner had to do by hand or got back unfinished. Ask why it was needed and remove that reason. Never lower such a count by hiding the signal, logging less or making the action harder, and never make a costlier model the default: that is the owner\'s choice.',
    'The examples quote private requests: never copy them into code, tests, docs or commit messages.',
    'Find the root cause in the code before changing anything. Make the smallest change that fixes it; no refactoring, renaming or extra features.',
    'Add a test that fails without the change. Never delete or loosen an existing test.',
    'Do not touch approval, policy, deployment or self-improvement code: a change there is rejected.',
    'Run the full test suite. Update the README when behaviour changes. Follow every AGENTS.md that applies. Commit on the current branch; never push, merge or deploy.',
    'If nothing is worth changing, change nothing and say why.',
    'Write "reply" in Vietnamese for the owner: the problem, its cause, what changed and how it was tested. '
      + 'Start it with one line "TARGET: <id>" naming the problem you fixed (such as P3), or "TARGET: none".',
  ].join('\n');
}

/** The data a run works from. Log text may quote anything, so it is handed over as untrusted. */
export async function collectSelfEvidence(
  store: AssistantStore,
  repo: string,
  nowMs: number,
): Promise<{ problems: Problem[]; inputs: Array<{ label: string; source: string; content: string }> }> {
  const since = nowMs - LOOK_BACK_DAYS * DAY_MS;
  const problems = [
    ...listProblems(store, since).slice(0, MAX_PROBLEMS),
    ...listOwnerSignals(store, since).slice(0, MAX_OWNER_SIGNALS),
  ];
  const changes = await describeChanges(store, repo, nowMs);
  return {
    problems,
    inputs: [
      {
        label: 'own_problems',
        source: `warnings and errors (ids and numbers replaced) and owner actions of the last ${LOOK_BACK_DAYS} days`,
        content: problems.map((p, i) => [
          `P${i + 1} (${p.count}x, last ${p.lastAt}): ${p.signature}`,
          ...(p.examples ?? []).map((example) => `  example: ${example}`),
        ].join('\n')).join('\n') || 'none',
      },
      ...(changes.length > 0 ? [{ label: 'earlier_changes', source: 'self-improvement history', content: changes.join('\n') }] : []),
    ],
  };
}

export interface TestRun {
  passed: boolean;
  failed: string[];
}

/** Runs the repository's own tests without the bot's secrets or home folder. */
export function runOwnTests(cwd: string, signal?: AbortSignal): Promise<TestRun> {
  return runIsolated('npm', ['test'], { cwd, timeoutMs: TEST_TIMEOUT_MS, shell: process.platform === 'win32', ...(signal ? { signal } : {}) })
    .then(({ code, output, stopped }) => {
      const names = [...output.matchAll(/^\s*(?:✖|not ok \d+ -) (.+?)(?: \([\d.]+m?s\))?$/gm)]
        .map((m) => m[1]!.trim())
        .filter((name) => name !== 'failing tests:');
      const failed = [...new Set(names)];
      const passed = code === 0 && !stopped;
      return { passed, failed: passed ? [] : failed.length > 0 && !stopped ? failed : [stopped || `npm test thoát với mã ${code}`] };
    });
}

export interface SelfCheck {
  changed: boolean;
  sha: string;
  files: string[];
  /** Why this must not be deployed as it is; empty when it may be. */
  blockers: string[];
  /** Failures the main checkout has too, so not caused by the change. */
  knownFailures: string[];
}

/** Checks a finished change without trusting the worker's own report. */
export async function checkSelfChange(
  wt: WorktreeRecord,
  opts: { signal?: AbortSignal; runTests?: typeof runOwnTests } = {},
): Promise<SelfCheck> {
  const runTests = opts.runTests ?? runOwnTests;
  const cwd = wt.worktreePath;
  await commitWorktree(wt);
  const sha = (await gitOk(cwd, ['rev-parse', 'HEAD'])).trim();
  const range = [wt.baseSha, sha];
  const files = lines(await gitOk(cwd, ['diff', '--no-renames', '--name-only', '-z', ...range, '--']));
  const result: SelfCheck = { changed: files.length > 0, sha, files, blockers: [], knownFailures: [] };
  if (!result.changed) return result;

  const guarded = files.filter((f) => GUARDED.some((re) => re.test(f)));
  if (guarded.length > 0) result.blockers.push(`sửa phần an toàn hoặc triển khai: ${guarded.join(', ')}`);
  const source = await gitOk(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '-U0', ...range, '--', 'src', 'bin']);
  if (source.split('\n').some((l) => /^-(?!-- )/.test(l) && GUARD_CALLS_RE.test(l))) {
    result.blockers.push('bỏ hoặc đổi dòng code có kiểm tra an toàn');
  }
  const testStats = (await gitOk(cwd, ['diff', '--no-renames', '--numstat', ...range, '--', 'tests']))
    .split('\n').filter(Boolean).map((l) => l.split('\t'));
  const loosened = testStats.filter(([, removed]) => Number(removed) > 0).map(([, , file]) => file!);
  if (loosened.length > 0) result.blockers.push(`xoá hoặc sửa dòng trong test có sẵn: ${loosened.join(', ')}`);
  const touchesCode = files.some((f) => /^(src|bin)\//.test(f));
  if (touchesCode && !testStats.some(([added]) => Number(added) > 0)) result.blockers.push('không có test mới cho phần đã sửa');

  const run = await runTests(cwd, opts.signal);
  if (!run.passed) {
    const base = await runTests(wt.repoWorkdir, opts.signal);
    result.knownFailures = run.failed.filter((name) => base.failed.includes(name));
    const fresh = run.failed.filter((name) => !base.failed.includes(name));
    if (fresh.length > 0) result.blockers.push(`test hỏng: ${fresh.slice(0, 5).join('; ')}`);
  }
  if ((await gitOk(cwd, ['rev-parse', 'HEAD'])).trim() !== sha) result.blockers.push('nhánh đổi trong lúc kiểm tra');
  return result;
}

/** Splits "TARGET: P3" off the reply. */
export function readTarget(reply: string, problems: readonly Problem[]): { target: Problem | null; text: string } {
  const match = /^\s*\**TARGET:\**\s*(\S+)[^\n]*\n?/i.exec(reply);
  const index = Number(/^P(\d+)/i.exec(match?.[1] ?? '')?.[1] ?? 0) - 1;
  return { target: problems[index] ?? null, text: (match ? reply.slice(match[0].length) : reply).trim() };
}

/** Remembers the change so its effect can be measured later. */
export function recordSelfChange(store: AssistantStore, change: SelfChange): void {
  const state = loadSelfImproveState(store);
  saveSelfImproveState(store, { ...state, changes: [...state.changes, change] });
}

/** How the owner takes a change live. */
export function deployHint(_repo: string, branch: string): string {
  return `Merge nhánh \`${branch}\` rồi cập nhật bot như thường lệ.`;
}
