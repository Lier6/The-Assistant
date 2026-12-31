/**
 * Checks a worktree before its branch is merged or pushed: no credential in any commit, the repository's own
 * tests pass, and tests were not loosened to get there. The result comes from git and the commands themselves,
 * never from what the agent reported.
 */
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../policy/redact.ts';
import type { WorktreeRecord } from '../store/sqlite-store.ts';
import { suggestChecks, type CheckCommand } from './ci-commands.ts';
import { runIsolated } from './isolated-run.ts';
import { commitWorktree, createPullRequest, git, gitOk, lines, mergeWorktree } from './worktree-diff.ts';

export interface DiffFinding {
  file: string;
  line: number;
  what: string;
}

export interface CheckResult extends CheckCommand {
  status: 'pass' | 'fail' | 'skipped';
  output: string;
}

export interface GateReport {
  sha: string;
  secrets: DiffFinding[];
  loosened: DiffFinding[];
  checks: CheckResult[];
}

const CREDENTIALS: ReadonlyArray<readonly [string, RegExp]> = [
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/],
  ['API key', /(?<![\w-])sk-[A-Za-z0-9_-]{20,}/],
  ['AWS key', /(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}/],
  ['GitLab token', /\bglpat-[A-Za-z0-9_-]{20,}/],
  ['Slack token', /\bxox[baprs]-[0-9A-Za-z-]{10,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['Telegram bot token', /(?<!\d)\d{8,10}:AA[0-9A-Za-z_-]{30,}/],
  ['Discord bot token', /\b[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/],
  ['xAI/Groq key', /\b(?:xai-|gsk_)[A-Za-z0-9]{30,}/],
];
/** The marker gitleaks and detect-secrets use for a made-up value, such as a test fixture. */
const ALLOWED_RE = /gitleaks:allow|pragma: allowlist secret/;

const TEST_FILE_RE = /(^|\/)(tests?|__tests__|spec)\/|(^|\/)test_[^/]+\.py$|_test\.(py|go)$|\.(test|spec)\.[cm]?[jt]sx?$/;
const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs)$/;
const TEST_DEF_RE = /^\s*(?:(?:async\s+)?def test_\w+|(?:it|test)(?:\.\w+)?\(\s*['"`]|func Test\w+\(|#\[test\]|@Test\b)/;
const SKIP_RE = /@pytest\.mark\.(?:skip|xfail)|pytest\.skip\(|@?unittest\.skip|\b(?:it|test|describe)\.(?:skip|only|todo)\(|\bx(?:it|describe)\(|\{\s*(?:skip|only|todo):\s*(?:true|['"`])|\bt\.Skip\(|#\[ignore|@(?:Disabled|Ignore)\b/;
const LINT_OFF_RE = /\/\*\s*eslint-disable\s*\*\/|@ts-nocheck|#\s*(?:ruff|flake8):\s*noqa\s*$|#\s*pylint:\s*skip-file/;
const COVERAGE_RE = /fail[_-]under|coverageThreshold|min(?:imum)?_coverage/i;
/** A tool that is missing here says nothing about the change. */
const NO_TOOL_RE = /command not found|No module named '?(?:pytest|unittest2|tox|nox)'?\s*$/m;
const NO_PACKAGE_RE = /command not found|sh: \d+: \S+: not found|Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND/;
const MAX_FINDINGS = 20;
const MAX_CHECK_OUTPUT = 6000;

interface DiffLine {
  file: string;
  line: number;
  added: boolean;
  text: string;
}

/** Changed lines of a unified diff. Only text inside a hunk counts, so a line such as `--- x` is not taken for a header. */
export function* changedLines(diff: string): Generator<DiffLine> {
  let file = '';
  let oldLeft = 0;
  let newLeft = 0;
  let line = 0;
  for (const text of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      const kind = text[0];
      if (kind === '\\') continue;
      if (kind === '+') {
        yield { file, line, added: true, text: text.slice(1) };
        newLeft -= 1;
        line += 1;
      } else if (kind === '-') {
        yield { file, line, added: false, text: text.slice(1) };
        oldLeft -= 1;
      } else {
        oldLeft -= 1;
        newLeft -= 1;
        line += 1;
      }
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      line = Number(hunk[2]);
      newLeft = Number(hunk[3] ?? 1);
    } else if (text.startsWith('diff --git ')) {
      file = text.slice(text.lastIndexOf(' b/') + 3);
    }
  }
}

/** Added lines that hold a credential. The value itself is never returned. */
export function findSecrets(diff: string): DiffFinding[] {
  const found: DiffFinding[] = [];
  for (const { file, line, added, text } of changedLines(diff)) {
    if (!added || ALLOWED_RE.test(text)) continue;
    const kind = CREDENTIALS.find(([, re]) => re.test(text))?.[0];
    if (kind && !found.some((f) => f.file === file && f.line === line)) found.push({ file, line, what: kind });
    if (found.length >= MAX_FINDINGS) break;
  }
  return found;
}

/** Changes that can turn tests green without fixing anything. They may be right, so a person decides. */
export function findLoosenedChecks(diff: string): DiffFinding[] {
  const found: DiffFinding[] = [];
  const add = (file: string, line: number, what: string) => {
    if (!found.some((f) => f.file === file && f.what === what)) found.push({ file, line, what });
  };
  const files = [...diff.matchAll(/^diff --git .* b\/(.+)\n(deleted file mode)?/gm)].map((m) => ({ file: m[1]!, deleted: Boolean(m[2]) }));
  for (const { file } of files) if (file.startsWith('.github/workflows/')) add(file, 0, 'sửa workflow CI');
  const defs = new Map<string, number>();
  let balance = 0;
  for (const { file, line, added, text } of changedLines(diff)) {
    if (TEST_FILE_RE.test(file)) {
      if (TEST_DEF_RE.test(text)) {
        balance += added ? 1 : -1;
        defs.set(file, (defs.get(file) ?? 0) + (added ? 1 : -1));
      }
      if (added && SKIP_RE.test(text)) add(file, line, 'bỏ qua hoặc chỉ chạy một phần test');
    } else if (added && CODE_FILE_RE.test(file) && LINT_OFF_RE.test(text) && !/['"`].*(?:eslint-disable|ts-nocheck)/.test(text)) {
      add(file, line, 'tắt lint/kiểm kiểu cả file');
    }
    if (COVERAGE_RE.test(text) && /\.(?:toml|cfg|ini|json|ya?ml)$|(^|\/)[\w.]*(?:config|coveragerc)[\w.]*$/.test(file)) {
      add(file, line, 'đổi ngưỡng coverage');
    }
  }
  // Tests moved to another file balance out; only a net loss is worth a look.
  if (balance < 0) for (const [file, n] of defs) if (n < 0) add(file, 0, `bớt ${-n} test`);
  for (const { file, deleted } of files) {
    if (deleted && TEST_FILE_RE.test(file) && !defs.has(file)) add(file, 0, 'xoá file test');
  }
  return found.slice(0, MAX_FINDINGS);
}

/** True when the failure comes from this machine: a missing tool, or packages that were never installed here. */
function cannotRunHere(cwd: string, code: number | null, output: string): boolean {
  if (code === 126 || code === 127 || NO_TOOL_RE.test(output)) return true;
  if (!NO_PACKAGE_RE.test(output) || fs.existsSync(path.join(cwd, 'node_modules'))) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as Record<string, object | undefined>;
    return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length > 0;
  } catch {
    return false;
  }
}

/** Runs the commands one after another within one time budget and stops at the first real failure. */
export async function runChecks(
  cwd: string,
  commands: readonly CheckCommand[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CheckResult[]> {
  const deadline = Date.now() + timeoutMs;
  const results: CheckResult[] = [];
  for (const command of commands) {
    const windows = process.platform === 'win32';
    const run = await runIsolated(windows ? command.run : 'bash', windows ? [] : ['-e', '-o', 'pipefail', '-c', command.run], {
      cwd, timeoutMs: Math.max(1, deadline - Date.now()), shell: windows, env: { CI: 'true', GIT_TERMINAL_PROMPT: '0' },
      ...(signal ? { signal } : {}),
    });
    const status = run.code === 0 && !run.stopped
      ? 'pass'
      : !run.stopped && cannotRunHere(cwd, run.code, run.output) ? 'skipped' : 'fail';
    const output = `${run.output.replace(/\x1b\[[0-9;]*m/g, '').trim()}${run.stopped ? `\n[${run.stopped}]` : ''}`;
    results.push({ ...command, status, output: redactSecrets(output).slice(-MAX_CHECK_OUTPUT) });
    if (status === 'fail') break;
  }
  return results;
}

async function untidy(cwd: string): Promise<Map<string, string>> {
  const out = lines(await gitOk(cwd, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all']));
  return new Map(out.map((entry) => [entry.slice(3), entry.slice(0, 2)]));
}

/** Puts back what the checks wrote, so build output never lands in a later commit. Files that were there before stay. */
async function removeLeftovers(cwd: string, before: ReadonlyMap<string, string>): Promise<void> {
  const fresh = [...await untidy(cwd)].filter(([file]) => !before.has(file));
  for (const [file] of fresh.filter(([, state]) => state === '??')) fs.rmSync(path.join(cwd, file), { force: true });
  const edited = fresh.filter(([, state]) => state !== '??').map(([file]) => `:(literal)${file}`);
  if (edited.length > 0) await gitOk(cwd, ['checkout', 'HEAD', '--', ...edited]);
}

export async function inspectBranch(
  wt: Pick<WorktreeRecord, 'worktreePath' | 'baseSha'>,
  opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<GateReport> {
  const cwd = wt.worktreePath;
  const sha = (await gitOk(cwd, ['rev-parse', 'HEAD'])).trim();
  const diffArgs = ['--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '-U0'];
  // Every commit: a credential removed later is still in the history that gets pushed.
  const history = await git(cwd, ['log', '-p', '--format=', ...diffArgs, `${wt.baseSha}..${sha}`]);
  const diff = await git(cwd, ['diff', ...diffArgs, wt.baseSha, sha, '--']);
  if (history.code !== 0 || diff.code !== 0) {
    throw new Error('Không đọc được toàn bộ thay đổi (có thể diff quá lớn) nên chưa soát được secret. Hãy tự kiểm tra rồi merge bằng tay.');
  }
  const report: GateReport = { sha, secrets: findSecrets(history.stdout), loosened: findLoosenedChecks(diff.stdout), checks: [] };
  if (report.secrets.length > 0 || opts.timeoutMs <= 0 || !diff.stdout.trim()) return report;
  const before = await untidy(cwd);
  try {
    report.checks = await runChecks(cwd, suggestChecks(cwd), opts.timeoutMs, opts.signal);
  } finally {
    await removeLeftovers(cwd, before);
  }
  if ((await gitOk(cwd, ['rev-parse', 'HEAD'])).trim() !== sha) throw new Error('Nhánh đổi trong lúc kiểm tra. Hãy thử lại.');
  return report;
}

const place = (f: DiffFinding) => `${f.file}${f.line ? `:${f.line}` : ''} (${f.what})`;
export const failedCheck = (report: GateReport) => report.checks.find((c) => c.status === 'fail');

export function summarizeGate(report: GateReport): string {
  const failed = failedCheck(report);
  const count = (status: CheckResult['status']) => report.checks.filter((c) => c.status === status);
  return [
    ...(report.secrets.length > 0
      ? [`Có secret trong commit: ${report.secrets.slice(0, 5).map(place).join(', ')}. Hãy xoá khỏi lịch sử nhánh và đổi khoá đó; giá trị giả thì thêm ghi chú "gitleaks:allow" cùng dòng.`]
      : []),
    ...(failed ? [`Kiểm tra hỏng: ${failed.name}\n${failed.output.slice(-700)}`] : []),
    ...(report.loosened.length > 0 ? [`Test/CI bị nới lỏng: ${report.loosened.slice(0, 5).map(place).join(', ')}.`] : []),
    ...(count('pass').length > 0 ? [`Đạt: ${count('pass').map((c) => c.name).join(', ')}.`] : []),
    ...(count('skipped').length > 0 ? [`Không chạy được trên máy này: ${count('skipped').map((c) => c.name).join(', ')}.`] : []),
  ].join('\n');
}

export interface PublishOutcome {
  done: boolean;
  message: string;
  /** Pressing again with `force` goes ahead. Never offered for a credential. */
  canForce?: boolean;
  /** Set when the checks ran for this call. */
  report?: GateReport;
}

/** Commits, checks, then merges or opens the PR. One instance per server: it remembers what was already checked. */
export class PublishGate {
  private readonly timeoutMs: number;
  private readonly seen = new Map<string, GateReport>();

  constructor(timeoutMs: number) {
    this.timeoutMs = timeoutMs;
  }

  async publish(wt: WorktreeRecord, action: 'merge' | 'pr', force = false): Promise<PublishOutcome> {
    await commitWorktree(wt);
    const sha = (await gitOk(wt.worktreePath, ['rev-parse', 'HEAD'])).trim();
    const known = this.seen.get(wt.id);
    // `force` answers the report the person saw, so it must be about this very commit.
    const reuse = known?.sha === sha && (force || !failedCheck(known));
    const report = reuse ? known : await inspectBranch(wt, { timeoutMs: this.timeoutMs });
    this.seen.set(wt.id, report);
    if (this.seen.size > 200) this.seen.delete(this.seen.keys().next().value!);
    const fresh = reuse ? {} : { report };
    const summary = summarizeGate(report);
    if (report.secrets.length > 0) return { done: false, message: summary, ...fresh };
    // A PR still gets read before it is merged, so there loosened tests are only pointed out.
    const stop = failedCheck(report) || (action === 'merge' && report.loosened.length > 0);
    if (stop && !(force && reuse)) return { done: false, canForce: true, message: summary, ...fresh };
    const result = action === 'merge' ? await mergeWorktree(wt) : await createPullRequest(wt);
    return { done: true, message: summary ? `${result}\n${summary}` : result, ...fresh };
  }
}
