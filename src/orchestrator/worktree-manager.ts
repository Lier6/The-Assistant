import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildSanitizedSubprocessEnv } from '../adapters/types.ts';
import { redactSecrets } from '../policy/redact.ts';
import {
  WorkdirError,
  isPathInsideRoot,
  resolveContainedWorkdir,
  type WorkdirPolicy,
} from '../policy/workdir.ts';
import {
  WorktreeError,
  buildWorktreeBranchName,
  ensureContainedWorktreeRoot,
  sanitizeWorktreeSegment,
  type WorktreePolicy,
} from '../policy/worktree.ts';
import type { AssistantStore, WorktreeRecord } from '../store/sqlite-store.ts';

/** A worktree must be unused this long before a full quota may reclaim it. */
const RECLAIM_MIN_IDLE_MS = 3_600_000;

/** Directory names createOrReuseWorktree gives: <scope>-<id>-<4 hex digits>. */
const BOT_WORKTREE_DIR = /^(?:t|task|agy|claude|codex)-.+-[0-9a-f]{4}$/;

export interface WorktreeSurvey {
  /** Counts toward the quota. */
  managedCount: number;
  /** Bot-made worktrees on disk without an active DB record; included in managedCount. */
  lostPaths: string[];
  /** Worktrees that could not be registered (not a linked worktree, detached, unreadable); not in managedCount. */
  externalCount: number;
}

export interface ValidatedGitRepo {
  repoWorkdir: string;
  repoTopLevel: string;
  gitCommonDir: string;
  baseRef: string | null;
  baseSha: string;
  relSubdir: string;
}

export interface PreparedWorktree {
  worktreeId: string;
  repoTopLevel: string;
  worktreePath: string;
  effectiveCwd: string;
  branch: string;
  baseRef: string | null;
  baseSha: string;
  reused: boolean;
}

export interface WorktreeSummary {
  worktreeId: string;
  branch: string;
  worktreePath: string;
  effectiveCwd: string;
  repoTopLevel: string;
  baseSha: string;
  baseRef: string | null;
  headSha: string;
  aheadCommits: number;
  dirty: boolean;
  stagedCount: number;
  modifiedCount: number;
  untrackedCount: number;
  diffStat: string;
  reused: boolean;
}

export interface WorktreeRemoveOptions {
  target: string;
  force?: boolean;
  deleteBranch?: boolean;
}

export interface WorktreeRemoveResult {
  id: string;
  branch: string;
  worktreePath: string;
  branchDeleted: boolean;
}

export interface WorktreeCleanupOptions {
  allClean?: boolean;
  ttlHours?: number;
  force?: boolean;
  deleteBranch?: boolean;
  /** Default true. False leaves git's list alone: prune also forgets worktrees this process cannot see. */
  prune?: boolean;
}

export type WorktreeState = 'running' | 'dirty' | 'unmerged' | 'done' | 'error';

export interface WorktreeStatusEntry {
  record: WorktreeRecord;
  state: WorktreeState;
  /** Uncommitted and untracked paths, from `git status`. */
  changedFiles: number;
  /** Commits on the branch that the base branch does not have. */
  unmergedCommits: number;
  /** True when HEAD is detached (not on any branch). */
  detachedHead?: boolean;
  /** Name of the checked-out branch when HEAD is on a different branch than `record.branchName`. */
  switchedBranch?: string | null;
  /** True when HEAD itself is already merged into the base ref. */
  headMerged?: boolean;
  /** True when non-shared ignored local files (e.g. `.env`) exist in the worktree. */
  hasIgnoredFiles?: boolean;
}

export interface WorktreeCleanupResult {
  removed: WorktreeRemoveResult[];
  skippedInUse: Array<{ id: string; branch: string; reason: string }>;
  skippedDirtyOrUnmerged: Array<{
    id: string;
    branch: string;
    dirty: boolean;
    aheadCommits: number;
    reason: string;
  }>;
  skippedNotExpired: Array<{ id: string; branch: string; lastUsedAt: string }>;
  prunedRepos: string[];
  errors: Array<{ id?: string; repo?: string; error: string }>;
}

export interface WorktreePruneResult {
  prunedRepos: string[];
  orphanedMarked: number;
  errors: Array<{ repo: string; error: string }>;
}

export interface WorktreeManagerOptions {
  /** Top-level names to symlink from the main checkout into new worktrees. */
  linkPaths?: readonly string[];
  /** Ignored dir/file names or relative paths treated as disposable (`.env*` is always refused). */
  disposableIgnoredPaths?: readonly string[];
  store: AssistantStore;
  workdirPolicy: WorkdirPolicy;
  worktreePolicy: WorktreePolicy;
  gitBin?: string;
  nowFn?: () => number;
  onLog?: (level: 'info' | 'warn' | 'error', eventType: string, message: string) => void;
}

interface GitExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_UNTRACKED_PREVIEW = 5;
const MAX_DIFF_STAT_CHARS = 1200;
const STATUS_CONCURRENCY = 4;
/** Directory entries scanned for `.env*` inside a collapsed disposable folder. */
const MAX_ENV_SCAN_ENTRIES = 20_000;
/** Paths stat'ed for one confirm token; beyond this the token cannot be trusted. */
const MAX_FINGERPRINT_STATS = 5_000;
const WINDOWS_REMOVE_RETRIES = 2;
const WINDOWS_REMOVE_BACKOFF_MS = 250;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function realPathKey(p: string): string {
  try {
    return normalizePathKey(fs.realpathSync(p));
  } catch {
    return normalizePathKey(p);
  }
}

function isInsideAnyAllowedRoot(realPath: string, workdirPolicy: WorkdirPolicy): boolean {
  for (const entry of workdirPolicy.allowedRoots) {
    try {
      const rootReal = fs.realpathSync(path.resolve(entry));
      if (isPathInsideRoot(realPath, rootReal)) {
        return true;
      }
    } catch {
      // Skip unresolvable root entry here (fail-closed if none match).
    }
  }
  return false;
}

function parsePorcelainStatus(output: string): {
  stagedCount: number;
  modifiedCount: number;
  untrackedCount: number;
  untrackedFiles: string[];
  dirty: boolean;
} {
  let stagedCount = 0;
  let modifiedCount = 0;
  let untrackedCount = 0;
  const untrackedFiles: string[] = [];

  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 3) continue;
    const x = rawLine[0];
    const y = rawLine[1];
    if (x === '!' && y === '!') continue;
    const filePart = rawLine.slice(3).trim();
    if (x === '?' && y === '?') {
      untrackedCount += 1;
      if (untrackedFiles.length < MAX_UNTRACKED_PREVIEW && filePart) {
        untrackedFiles.push(filePart);
      }
      continue;
    }
    if (x !== ' ' && x !== '?') {
      stagedCount += 1;
    }
    if (y !== ' ' && y !== '?') {
      modifiedCount += 1;
    }
  }

  return {
    stagedCount,
    modifiedCount,
    untrackedCount,
    untrackedFiles,
    dirty: stagedCount > 0 || modifiedCount > 0 || untrackedCount > 0,
  };
}

function truncateDiffStat(text: string): string {
  const redacted = redactSecrets(text.trim());
  if (redacted.length <= MAX_DIFF_STAT_CHARS) return redacted;
  return `${redacted.slice(0, MAX_DIFF_STAT_CHARS - 3)}...`;
}

function formatCombinedDiffStat(parts: {
  uncommittedDiffStat: string;
  committedDiffStat: string;
  aheadCommits: number;
  untrackedFiles: string[];
  untrackedCount: number;
}): string {
  const sections: string[] = [];
  if (parts.committedDiffStat.trim()) {
    sections.push(`Committed vs base (${parts.aheadCommits}):\n${parts.committedDiffStat.trim()}`);
  }
  if (parts.uncommittedDiffStat.trim()) {
    sections.push(`Uncommitted:\n${parts.uncommittedDiffStat.trim()}`);
  }
  if (parts.untrackedCount > 0) {
    const extra = parts.untrackedCount > parts.untrackedFiles.length
      ? `\n... (+${parts.untrackedCount - parts.untrackedFiles.length} more)`
      : '';
    sections.push(
      `Untracked (${parts.untrackedCount}):\n${parts.untrackedFiles.map((f) => `?? ${f}`).join('\n')}${extra}`,
    );
  }
  if (sections.length === 0) {
    return 'No local diff.';
  }
  return truncateDiffStat(sections.join('\n\n'));
}

export class WorktreeManager {
  private readonly store: AssistantStore;
  private readonly workdirPolicy: WorkdirPolicy;
  readonly policy: WorktreePolicy;
  private readonly gitBin: string;
  private readonly nowFn: () => number;
  private readonly onLog: NonNullable<WorktreeManagerOptions['onLog']>;

  private readonly linkPaths: readonly string[];
  private readonly disposableIgnoredPaths: readonly string[];

  constructor(options: WorktreeManagerOptions) {
    this.linkPaths = options.linkPaths ?? [];
    this.disposableIgnoredPaths = (options.disposableIgnoredPaths ?? [])
      .map((s) => s.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
      .filter((s) => {
        if (!s || s === '.git') return false;
        const segments = s.split('/');
        return segments.every((seg) => seg && seg !== '.' && seg !== '..' && !seg.startsWith('.env'));
      });
    this.store = options.store;
    this.workdirPolicy = options.workdirPolicy;
    this.policy = options.worktreePolicy;
    this.gitBin = options.gitBin?.trim() || 'git';
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onLog = options.onLog ?? (() => {});
  }

  private buildGitEnv(): NodeJS.ProcessEnv {
    return {
      ...buildSanitizedSubprocessEnv(process.env),
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    };
  }

  private runGit(args: readonly string[], cwd?: string): Promise<GitExecResult> {
    const finalArgs = process.platform === 'win32'
      ? ['-c', 'core.longpaths=true', ...args]
      : [...args];
    // Worktrees made by another account of this machine: git refuses them unless named. Only for
    // paths under the worktree root; validateRepo still checks that their repository is allowed.
    const target = args[0] === '-C' ? args[1] : undefined;
    if (target && this.policy.worktreeRoot && isPathInsideRoot(realPathKey(target), realPathKey(this.policy.worktreeRoot))) {
      finalArgs.unshift('-c', `safe.directory=${target}`);
    }
    return new Promise((resolve) => {
      execFile(
        this.gitBin,
        finalArgs,
        {
          cwd,
          shell: false,
          timeout: DEFAULT_GIT_TIMEOUT_MS,
          maxBuffer: DEFAULT_GIT_MAX_BUFFER,
          env: this.buildGitEnv(),
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const outText = typeof stdout === 'string' ? stdout : String(stdout ?? '');
          const errText = typeof stderr === 'string' ? stderr : String(stderr ?? '');
          if (!err) {
            resolve({ exitCode: 0, stdout: outText, stderr: errText });
            return;
          }
          const execErr = err as NodeJS.ErrnoException & { code?: number | string };
          const exitCode = typeof execErr.code === 'number' ? execErr.code : 1;
          const fallbackErr = errText || err.message || 'git command failed';
          resolve({ exitCode, stdout: outText, stderr: fallbackErr });
        },
      );
    });
  }

  get hasWorktreeRoot(): boolean {
    return Boolean(this.policy.worktreeRoot);
  }

  async validateRepo(repoWorkdir: string): Promise<ValidatedGitRepo> {
    let realWorkdir: string;
    try {
      realWorkdir = resolveContainedWorkdir(repoWorkdir, this.workdirPolicy);
    } catch (err) {
      if (err instanceof WorkdirError) {
        throw new WorktreeError('REPO_CONTAINMENT_VIOLATION', err.message);
      }
      throw err;
    }

    const probe = await this.runGit([
      '-C',
      realWorkdir,
      'rev-parse',
      '--is-inside-work-tree',
      '--is-bare-repository',
      '--show-toplevel',
      '--git-common-dir',
    ]);

    if (probe.exitCode !== 0) {
      const detail = redactSecrets((probe.stderr || probe.stdout).trim().slice(0, 300));
      if (/dubious ownership/i.test(detail)) {
        throw new WorktreeError(
          'NOT_A_GIT_REPO',
          `Git rejected repository ownership for "${realWorkdir}" (configure git safe.directory or align owner): ${detail}`,
        );
      }
      throw new WorktreeError(
        'NOT_A_GIT_REPO',
        `Directory is not a valid git repository: ${realWorkdir}${detail ? ` (${detail})` : ''}`,
      );
    }

    const lines = probe.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length < 4) {
      throw new WorktreeError(
        'NOT_A_GIT_REPO',
        `Unexpected git rev-parse output for directory: ${realWorkdir}`,
      );
    }

    const [isInsideWorkTree, isBare, rawTopLevel, rawCommonDir] = lines;
    if (isInsideWorkTree !== 'true' || isBare === 'true') {
      throw new WorktreeError(
        'NOT_A_GIT_REPO',
        `Directory must be inside a non-bare git work tree: ${realWorkdir}`,
      );
    }

    let realTopLevel: string;
    let realCommonDir: string;
    try {
      realTopLevel = fs.realpathSync(path.resolve(rawTopLevel));
      realCommonDir = fs.realpathSync(
        path.isAbsolute(rawCommonDir)
          ? path.resolve(rawCommonDir)
          : path.resolve(realWorkdir, rawCommonDir),
      );
    } catch (err) {
      throw new WorktreeError(
        'REPO_CONTAINMENT_VIOLATION',
        `Failed to resolve git repository boundaries: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!isInsideAnyAllowedRoot(realTopLevel, this.workdirPolicy)) {
      throw new WorktreeError(
        'REPO_CONTAINMENT_VIOLATION',
        `Git repository top-level is outside allowed roots: ${realTopLevel}`,
      );
    }
    if (!isInsideAnyAllowedRoot(realCommonDir, this.workdirPolicy)) {
      throw new WorktreeError(
        'REPO_CONTAINMENT_VIOLATION',
        `Git common dir is outside allowed roots: ${realCommonDir}`,
      );
    }

    const headRes = await this.runGit(['-C', realTopLevel, 'rev-parse', '--verify', 'HEAD']);
    if (headRes.exitCode !== 0) {
      throw new WorktreeError(
        'GIT_UNBORN_HEAD',
        `Git repository has no commits yet (unborn HEAD): ${realTopLevel}`,
      );
    }
    const baseSha = headRes.stdout.trim();

    const symRefRes = await this.runGit(['-C', realTopLevel, 'symbolic-ref', '--short', '-q', 'HEAD']);
    const baseRef = symRefRes.exitCode === 0 ? symRefRes.stdout.trim() || null : null;

    const relSubdir = path.relative(realTopLevel, realWorkdir);
    return {
      repoWorkdir: realWorkdir,
      repoTopLevel: realTopLevel,
      gitCommonDir: realCommonDir,
      baseRef,
      baseSha,
      relSubdir: relSubdir && !relSubdir.startsWith('..') && !path.isAbsolute(relSubdir) ? relSubdir : '',
    };
  }

  /**
   * What the quota counts: active DB records plus bot-made directories that lost their record.
   * Worktrees made by hand or by other tools never count, so they cannot block a task.
   */
  surveyWorktrees(): WorktreeSurvey {
    const active = new Set(
      this.store.listWorktrees({ status: 'active', limit: 1000 }).map((rec) => realPathKey(rec.worktreePath)),
    );
    const unknown = this.scanWorktreeDirs().filter((dir) => !active.has(realPathKey(dir)));
    const lostPaths = unknown.filter((dir) => this.isBotMadeDir(dir));
    return {
      managedCount: this.store.countActiveWorktrees() + lostPaths.length,
      lostPaths,
      externalCount: unknown.length - lostPaths.length,
    };
  }

  private isBotMadeDir(dir: string): boolean {
    return BOT_WORKTREE_DIR.test(path.basename(dir));
  }

  /** Every git checkout one or two levels below the worktree root. */
  private scanWorktreeDirs(): string[] {
    const found: string[] = [];
    const root = this.policy.worktreeRoot;
    const subdirs = (dir: string): string[] => {
      try {
        return fs.readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
          .map((entry) => path.join(dir, entry.name));
      } catch {
        return []; // Not created yet or unreadable; the DB count still applies.
      }
    };
    const isWorktree = (dir: string): boolean => fs.existsSync(path.join(dir, '.git'));

    for (const dir of root ? subdirs(root) : []) {
      if (isWorktree(dir)) found.push(dir);
      else found.push(...subdirs(dir).filter(isWorktree));
    }
    return found;
  }

  /**
   * Registers every worktree under the root, whoever made it, so the bot can list, protect and
   * remove it like its own. Shares the creation queue: a scan must not see a half-made worktree.
   */
  adoptWorktrees(): Promise<void> {
    const next = this.prepareChain.then(async () => {
      for (const rec of this.store.listWorktrees({ status: 'active', limit: 1000 })) {
        if (rec.external && !fs.existsSync(rec.worktreePath)) this.store.updateWorktree(rec.id, { status: 'orphaned' });
      }
      const known = new Map(
        this.store.listWorktrees({ status: 'active', limit: 1000 }).map((rec) => [realPathKey(rec.worktreePath), rec]),
      );
      for (const dir of this.scanWorktreeDirs()) {
        const record = known.get(realPathKey(dir));
        if (record && !record.external) continue;
        try {
          const adopted = await this.adoptWorktree(dir);
          if (adopted && !record) {
            this.onLog('info', 'worktree_adopted', `Registered worktree ${adopted.id} (branch=${adopted.branchName}, path=${redactSecrets(adopted.worktreePath)}).`);
          }
        } catch (err) {
          this.onLog('warn', 'worktree_adopt_failed', redactSecrets(`${dir}: ${err instanceof Error ? err.message : String(err)}`));
        }
      }
    });
    this.prepareChain = next.catch(() => {});
    return next;
  }

  /** Returns null for what the bot cannot manage safely: a full clone, a detached HEAD, or no main branch. */
  private async adoptWorktree(dir: string): Promise<WorktreeRecord | null> {
    const repo = await this.validateRepo(dir);
    if (!repo.baseRef || normalizePathKey(repo.repoTopLevel) !== realPathKey(dir)) return null;
    const gitDirRes = await this.runGit(['-C', repo.repoTopLevel, 'rev-parse', '--absolute-git-dir']);
    if (gitDirRes.exitCode !== 0) return null;
    const gitDir = fs.realpathSync(gitDirRes.stdout.trim());
    if (gitDir === repo.gitCommonDir) return null;

    let baseSha = '';
    for (const base of ['refs/heads/main', 'refs/heads/master']) {
      const res = await this.runGit(['-C', repo.repoTopLevel, 'merge-base', 'HEAD', base]);
      if (res.exitCode === 0) baseSha = res.stdout.trim();
      if (baseSha) break;
    }
    if (!baseSha) return null;

    const repoWorkdir = path.basename(repo.gitCommonDir) === '.git' ? path.dirname(repo.gitCommonDir) : repo.gitCommonDir;
    const project = this.store.listProjects(200).find((proj) => realPathKey(proj.workdir) === normalizePathKey(repoWorkdir));
    // The name an agent is told to use when its workdir holds several repositories.
    const taskId = /-(task_[0-9a-f]+)$/.exec(path.basename(dir))?.[1];
    // Commits and checkouts move these; uncommitted work protects the worktree by itself.
    const lastUsedMs = Math.max(...[path.join(repo.repoTopLevel, '.git'), path.join(gitDir, 'HEAD'), path.join(gitDir, 'logs', 'HEAD')]
      .map((file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0));
    return this.store.adoptWorktree({
      projectId: project?.id ?? null,
      taskQueueId: taskId && this.store.getTask(taskId) ? taskId : null,
      repoWorkdir,
      worktreePath: repo.repoTopLevel,
      branchName: repo.baseRef,
      baseSha,
      external: !this.isBotMadeDir(dir),
      lastUsedAt: new Date(lastUsedMs).toISOString(),
    });
  }

  /** Periodic upkeep: register new worktrees, then remove finished ones unused for the TTL. */
  async sweepWorktrees(): Promise<WorktreeCleanupResult> {
    await this.adoptWorktrees();
    return this.cleanupWorktrees({ force: false, prune: false });
  }

  private async verifyReusedWorktree(
    existing: WorktreeRecord,
    worktreeRootReal: string,
    repo: ValidatedGitRepo,
  ): Promise<string | null> {
    if (!fs.existsSync(existing.worktreePath)) {
      return null;
    }

    let realExisting: string;
    try {
      realExisting = resolveContainedWorkdir(existing.worktreePath, this.workdirPolicy);
    } catch (err) {
      throw new WorktreeError(
        'WORKTREE_OUTSIDE_ALLOWLIST',
        `Existing worktree escaped allowlist: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!isPathInsideRoot(realExisting, worktreeRootReal)) {
      throw new WorktreeError(
        'WORKTREE_OUTSIDE_ALLOWLIST',
        `Existing worktree path is outside configured worktree root: ${existing.worktreePath}`,
      );
    }

    const commonRes = await this.runGit(['-C', realExisting, 'rev-parse', '--git-common-dir']);
    if (commonRes.exitCode !== 0) {
      return null;
    }

    let existingCommonReal: string;
    try {
      const rawCommon = commonRes.stdout.trim();
      existingCommonReal = fs.realpathSync(
        path.isAbsolute(rawCommon)
          ? path.resolve(rawCommon)
          : path.resolve(realExisting, rawCommon),
      );
    } catch {
      return null;
    }

    if (normalizePathKey(existingCommonReal) !== normalizePathKey(repo.gitCommonDir)) {
      throw new WorktreeError(
        'REPO_CONTAINMENT_VIOLATION',
        `Existing worktree "${existing.id}" does not belong to repository "${repo.repoTopLevel}".`,
      );
    }

    return realExisting;
  }

  private prepareChain: Promise<unknown> = Promise.resolve();

  /** Serialized so parallel tasks cannot race the quota check or `git worktree add`. */
  prepareWorktree(input: Parameters<WorktreeManager['createOrReuseWorktree']>[0]): Promise<PreparedWorktree> {
    const next = this.prepareChain.then(async () => {
      const prepared = await this.createOrReuseWorktree(input);
      if (!input.dryRun && !prepared.reused) await this.linkSharedPaths(prepared);
      return prepared;
    });
    this.prepareChain = next.catch(() => {});
    return next;
  }

  /** Symlink heavy untracked folders (node_modules, caches) from the main checkout. */
  private async linkSharedPaths(prepared: PreparedWorktree): Promise<void> {
    if (this.linkPaths.length === 0) return;
    const common = await this.runGit(['-C', prepared.repoTopLevel, 'rev-parse', '--git-common-dir']);
    const excludeFile = path.resolve(prepared.repoTopLevel, common.stdout.trim(), 'info', 'exclude');
    for (const name of this.linkPaths) {
      const source = path.join(prepared.repoTopLevel, name);
      const target = path.join(prepared.worktreePath, name);
      if (!fs.existsSync(source) || fs.existsSync(target)) continue;
      try {
        fs.symlinkSync(source, target, fs.statSync(source).isDirectory() ? 'junction' : 'file');
        // `node_modules/` in .gitignore does not match a symlink, so exclude the exact name.
        const current = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
        if (!current.split('\n').includes(`/${name}`)) {
          fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
          fs.appendFileSync(excludeFile, `${current && !current.endsWith('\n') ? '\n' : ''}/${name}\n`);
        }
      } catch (err) {
        this.onLog('warn', 'worktree_link_failed', redactSecrets(err instanceof Error ? err.message : String(err)));
      }
    }
  }

  async createOrReuseWorktree(input: {
    repoWorkdir: string;
    projectId?: string | null;
    projectName?: string | null;
    threadId?: string | null;
    taskId?: string | null;
    harness?: 'agy' | 'claude' | 'codex' | null;
    perHarnessWorktree?: boolean;
    dryRun?: boolean;
  }): Promise<PreparedWorktree> {
    const worktreeRootReal = ensureContainedWorktreeRoot(
      this.policy.worktreeRoot,
      this.workdirPolicy,
    );
    const repo = await this.validateRepo(input.repoWorkdir);

    // 1. Thread-scoped reuse (1 shared worktree per thread/forum post unless perHarnessWorktree=true).
    const existingTaskQueueId = input.taskId?.trim() && this.store.getTask(input.taskId.trim())
      ? input.taskId.trim()
      : null;
    if (input.threadId?.trim() && !input.perHarnessWorktree) {
      const existing = this.store.getActiveWorktreeForThread(input.threadId.trim(), input.projectId);
      if (existing) {
        const realExisting = await this.verifyReusedWorktree(existing, worktreeRootReal, repo);
        if (realExisting) {
          const effectiveCwd = repo.relSubdir
            ? this.resolveSubdirContained(realExisting, repo.relSubdir)
            : realExisting;
          if (!input.dryRun) {
            this.store.updateWorktree(existing.id, {
              ...(existingTaskQueueId ? { taskQueueId: existingTaskQueueId } : {}),
              ...(input.harness ? { harness: input.harness } : {}),
              lastUsedAt: new Date(this.nowFn()).toISOString(),
            });
          }
          return {
            worktreeId: existing.id,
            repoTopLevel: repo.repoTopLevel,
            worktreePath: realExisting,
            effectiveCwd,
            branch: existing.branchName,
            baseRef: existing.baseRef,
            baseSha: existing.baseSha,
            reused: true,
          };
        }

        // Directory disappeared externally; mark orphaned so status reflects reality.
        if (!input.dryRun) {
          this.store.updateWorktree(existing.id, { status: 'orphaned' });
          this.onLog(
            'warn',
            'worktree_orphaned_detected',
            `Active worktree ${existing.id} (${existing.branchName}) missing on disk; marked orphaned.`,
          );
        }
      }
    }

    // 2. Hard quota check on the worktrees this bot made, whether or not the DB still knows them.
    let activeCount = this.surveyWorktrees().managedCount;
    if (activeCount >= this.policy.maxActiveWorktrees && !input.dryRun) {
      activeCount = await this.reclaimFinishedWorktrees(activeCount);
    }
    if (activeCount >= this.policy.maxActiveWorktrees) {
      throw new WorktreeError(
        'WORKTREE_QUOTA_EXCEEDED',
        `Active worktree limit reached (${activeCount}/${this.policy.maxActiveWorktrees}). None could be freed automatically: each one is in use, was used in the last hour, or holds unsaved or unmerged work. Run /worktree action:list, merge or save what you need, then /worktree action:remove target:<id>.`,
      );
    }

    // 3. Deterministic branch name & short directory path (Windows MAX_PATH safe).
    const projectSlug = sanitizeWorktreeSegment(
      input.projectName || path.basename(repo.repoTopLevel),
      'repo',
      20,
    );
    const scopePrefix: 't' | 'task' | 'agy' | 'claude' | 'codex' =
      input.perHarnessWorktree && input.harness
        ? input.harness
        : input.threadId?.trim()
          ? 't'
          : 'task';
    const rawScope = input.perHarnessWorktree
      ? (input.taskId?.trim() || input.threadId?.trim() || crypto.randomBytes(6).toString('hex'))
      : (input.threadId?.trim() || input.taskId?.trim() || crypto.randomBytes(6).toString('hex'));
    const branch = buildWorktreeBranchName(projectSlug, scopePrefix, rawScope);

    const shortScope = sanitizeWorktreeSegment(rawScope, 'run', 16);
    const suffix = crypto.randomBytes(2).toString('hex');
    const projectParentDir = path.join(worktreeRootReal, projectSlug);
    const targetPath = path.join(projectParentDir, `${scopePrefix}-${shortScope}-${suffix}`);

    // Block escaping symlink/junction at projectParentDir.
    if (fs.existsSync(projectParentDir)) {
      let realParent: string;
      try {
        const lstat = fs.lstatSync(projectParentDir);
        if (lstat.isSymbolicLink()) {
          realParent = fs.realpathSync(projectParentDir);
          if (!isPathInsideRoot(realParent, worktreeRootReal)) {
            throw new WorktreeError(
              'WORKTREE_OUTSIDE_ALLOWLIST',
              `Project worktree directory symlink escapes worktree root: ${projectParentDir}`,
            );
          }
        } else {
          realParent = fs.realpathSync(projectParentDir);
          if (!isPathInsideRoot(realParent, worktreeRootReal)) {
            throw new WorktreeError(
              'WORKTREE_OUTSIDE_ALLOWLIST',
              `Project worktree directory is outside worktree root: ${projectParentDir}`,
            );
          }
        }
      } catch (err) {
        if (err instanceof WorktreeError) throw err;
        throw new WorktreeError(
          'WORKTREE_OUTSIDE_ALLOWLIST',
          `Failed validating project worktree directory: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // A branch this thread left behind (removed but kept, or directory lost) is picked up again.
    // Never pick an older cleaned record while a live active record still holds the branch.
    const branchRecords = this.store.listWorktreesByBranch(repo.repoTopLevel, branch);
    const hasLiveActiveOnBranch = branchRecords.some((rec) => rec.status === 'active' && fs.existsSync(rec.worktreePath));
    const lostActiveOnBranch = branchRecords.filter((rec) => rec.status === 'active' && !fs.existsSync(rec.worktreePath));
    const previous = hasLiveActiveOnBranch
      ? undefined
      // A dry run does not mark a lost directory orphaned, so also accept one that is gone.
      : branchRecords.find((rec) => rec.status !== 'active' || !fs.existsSync(rec.worktreePath));

    // Fail-closed if branch already exists without such a record.
    const refCheck = await this.runGit([
      '-C',
      repo.repoTopLevel,
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`,
    ]);
    const resumed = refCheck.exitCode === 0 ? previous : undefined;
    if (refCheck.exitCode === 0 && !resumed) {
      throw new WorktreeError(
        'WORKTREE_BRANCH_CONFLICT',
        `Branch "${branch}" already exists in repository "${repo.repoTopLevel}".`,
      );
    }

    if (input.dryRun) {
      return {
        worktreeId: 'dry-run',
        repoTopLevel: repo.repoTopLevel,
        worktreePath: targetPath,
        effectiveCwd: repo.relSubdir ? path.join(targetPath, repo.relSubdir) : targetPath,
        branch,
        baseRef: resumed ? resumed.baseRef : repo.baseRef,
        baseSha: resumed ? resumed.baseSha : repo.baseSha,
        reused: false,
      };
    }

    // Mark lost active records orphaned so perHarnessWorktree cannot leave duplicate active rows.
    for (const lost of lostActiveOnBranch) {
      this.store.updateWorktree(lost.id, { status: 'orphaned' });
      this.onLog(
        'warn',
        'worktree_orphaned_detected',
        `Active worktree ${lost.id} (${lost.branchName}) missing on disk; marked orphaned.`,
      );
    }

    try {
      fs.mkdirSync(projectParentDir, { recursive: true, mode: 0o750 });
      const realParent = resolveContainedWorkdir(projectParentDir, this.workdirPolicy);
      if (!isPathInsideRoot(realParent, worktreeRootReal)) {
        throw new WorktreeError(
          'WORKTREE_OUTSIDE_ALLOWLIST',
          `Project worktree parent escaped worktree root: ${projectParentDir}`,
        );
      }
    } catch (err) {
      if (err instanceof WorktreeError) throw err;
      throw new WorktreeError(
        'WORKTREE_CREATE_FAILED',
        `Failed creating project worktree directory: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // A directory deleted by hand stays registered in git and would block the branch.
    // Drop only this branch's own lost entries; `prune` would also forget unrelated worktrees.
    if (resumed) {
      for (const rec of branchRecords) {
        if (fs.existsSync(rec.worktreePath)) continue;
        await this.runGit(['-C', repo.repoTopLevel, 'worktree', 'remove', '--force', '--', rec.worktreePath]);
      }
    }

    const addRes = await this.runGit([
      '-C',
      repo.repoTopLevel,
      'worktree',
      'add',
      ...(resumed ? ['--', targetPath, branch] : ['-b', branch, '--', targetPath, repo.baseSha]),
    ]);
    if (addRes.exitCode !== 0) {
      const detail = redactSecrets((addRes.stderr || addRes.stdout).trim().slice(0, 400));
      throw new WorktreeError(
        'WORKTREE_CREATE_FAILED',
        `Failed to create git worktree (${branch}): ${detail}`,
      );
    }

    let realWorktreePath: string;
    try {
      realWorktreePath = resolveContainedWorkdir(targetPath, this.workdirPolicy);
      if (!isPathInsideRoot(realWorktreePath, worktreeRootReal)) {
        throw new WorktreeError(
          'WORKTREE_OUTSIDE_ALLOWLIST',
          `Created worktree escaped worktree root: ${targetPath}`,
        );
      }
    } catch (err) {
      if (err instanceof WorktreeError) throw err;
      throw new WorktreeError(
        'WORKTREE_OUTSIDE_ALLOWLIST',
        `Created worktree failed containment verification: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const effectiveCwd = repo.relSubdir
      ? this.resolveSubdirContained(realWorktreePath, repo.relSubdir)
      : realWorktreePath;

    const record = this.store.createWorktree({
      projectId: input.projectId ?? null,
      threadId: input.threadId ?? null,
      taskQueueId: existingTaskQueueId,
      repoWorkdir: repo.repoTopLevel,
      worktreePath: realWorktreePath,
      branchName: branch,
      baseRef: resumed ? resumed.baseRef : repo.baseRef,
      baseSha: resumed ? resumed.baseSha : repo.baseSha,
      status: 'active',
      harness: input.harness ?? null,
      lastUsedAt: new Date(this.nowFn()).toISOString(),
    });

    this.onLog(
      'info',
      'worktree_created',
      `Created worktree ${record.id} (branch=${record.branchName}, path=${redactSecrets(record.worktreePath)}).`,
    );

    return {
      worktreeId: record.id,
      repoTopLevel: repo.repoTopLevel,
      worktreePath: realWorktreePath,
      effectiveCwd,
      branch: record.branchName,
      baseRef: record.baseRef,
      baseSha: record.baseSha,
      reused: false,
    };
  }

  private resolveSubdirContained(realWorktreePath: string, relSubdir: string): string {
    const candidate = path.join(realWorktreePath, relSubdir);
    try {
      const realSubdir = resolveContainedWorkdir(candidate, this.workdirPolicy);
      if (!isPathInsideRoot(realSubdir, realWorktreePath)) {
        throw new WorktreeError(
          'WORKTREE_OUTSIDE_ALLOWLIST',
          `Worktree subdirectory escaped worktree boundary: ${relSubdir}`,
        );
      }
      return realSubdir;
    } catch (err) {
      if (err instanceof WorktreeError) throw err;
      if (err instanceof WorkdirError) {
        throw new WorktreeError('WORKTREE_OUTSIDE_ALLOWLIST', err.message);
      }
      throw err;
    }
  }

  private async inspectRecordInternal(record: WorktreeRecord, reused = false): Promise<WorktreeSummary> {
    let realPath: string;
    try {
      realPath = resolveContainedWorkdir(record.worktreePath, this.workdirPolicy);
    } catch (err) {
      throw new WorktreeError(
        'WORKTREE_OUTSIDE_ALLOWLIST',
        `Worktree path failed containment check during inspect: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const worktreeRootReal = ensureContainedWorktreeRoot(
      this.policy.worktreeRoot,
      this.workdirPolicy,
    );
    if (!isPathInsideRoot(realPath, worktreeRootReal)) {
      throw new WorktreeError(
        'WORKTREE_OUTSIDE_ALLOWLIST',
        `Worktree path is outside configured worktree root: ${record.worktreePath}`,
      );
    }

    const [branchRes, headRes, aheadRes, statusRes, uncommittedDiffRes] = await Promise.all([
      this.runGit(['-C', realPath, 'rev-parse', '--abbrev-ref', 'HEAD']),
      this.runGit(['-C', realPath, 'rev-parse', '--short', 'HEAD']),
      this.runGit(['-C', realPath, 'rev-list', '--count', `${record.baseSha}..HEAD`]),
      this.runGit(['-C', realPath, 'status', '--porcelain=v1', '--untracked-files=normal']),
      this.runGit(['-C', realPath, 'diff', '--stat', 'HEAD']),
    ]);

    const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() || record.branchName : record.branchName;
    const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : record.baseSha.slice(0, 7);
    const parsedAhead = aheadRes.exitCode === 0 ? Number(aheadRes.stdout.trim()) : 0;
    const aheadCommits = Number.isFinite(parsedAhead) && parsedAhead >= 0 ? Math.floor(parsedAhead) : 0;
    const status = parsePorcelainStatus(statusRes.exitCode === 0 ? statusRes.stdout : '');

    let committedDiffStat = '';
    if (aheadCommits > 0) {
      const committedRes = await this.runGit(['-C', realPath, 'diff', '--stat', `${record.baseSha}...HEAD`]);
      if (committedRes.exitCode === 0) {
        committedDiffStat = committedRes.stdout;
      }
    }

    const diffStat = formatCombinedDiffStat({
      uncommittedDiffStat: uncommittedDiffRes.exitCode === 0 ? uncommittedDiffRes.stdout : '',
      committedDiffStat,
      aheadCommits,
      untrackedFiles: status.untrackedFiles,
      untrackedCount: status.untrackedCount,
    });

    this.store.updateWorktree(record.id, {
      isDirty: status.dirty,
      aheadCommits,
      lastDiffStat: diffStat,
    });

    return {
      worktreeId: record.id,
      branch,
      worktreePath: realPath,
      effectiveCwd: realPath,
      repoTopLevel: record.repoWorkdir,
      baseSha: record.baseSha,
      baseRef: record.baseRef,
      headSha,
      aheadCommits,
      dirty: status.dirty,
      stagedCount: status.stagedCount,
      modifiedCount: status.modifiedCount,
      untrackedCount: status.untrackedCount,
      diffStat,
      reused,
    };
  }

  async inspectWorktree(idOrBranchOrThread: string, reused = false): Promise<WorktreeSummary> {
    const record = this.store.findWorktreeByIdentifier(idOrBranchOrThread);
    if (!record) {
      throw new WorktreeError(
        'WORKTREE_NOT_FOUND',
        `Worktree not found: ${idOrBranchOrThread}`,
      );
    }
    return this.inspectRecordInternal(record, reused);
  }

  /** Merged into the branch the worktree started from, or into main/master where the work usually ends up. */
  private async isMergedIntoBase(
    repoOrWorktreePath: string,
    branchOrSha: string,
    baseRef: string | null,
    baseSha: string,
    aheadCommits: number,
  ): Promise<boolean> {
    if (aheadCommits === 0) return true;
    for (const target of [baseRef || baseSha, 'refs/heads/main', 'refs/heads/master']) {
      // A missing branch is an error exit, so it never counts as merged.
      const res = await this.runGit([
        '-C',
        repoOrWorktreePath,
        'merge-base',
        '--is-ancestor',
        branchOrSha,
        target,
      ]);
      if (res.exitCode === 0) return true;
    }
    return false;
  }

  /**
   * Check whether HEAD (and the recorded branch when HEAD is detached/switched) is merged
   * into the base ref. Prevents detached-HEAD commits from looking `done`.
   */
  private isDisposableIgnoredPath(worktreePath: string, relPath: string): boolean {
    const clean = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!clean) return false;
    // A shared path is only disposable while it is still our symlink, not a real file written over it.
    if (this.linkPaths.includes(clean)) {
      try {
        if (fs.lstatSync(path.join(worktreePath, clean)).isSymbolicLink()) return true;
      } catch {
        return false;
      }
    }
    const segments = clean.split('/').filter(Boolean);
    // Rebuilt on demand: installed packages, Python bytecode, and the Core's index of its Markdown memory.
    if (segments.includes('node_modules') || segments.at(-1) === '__pycache__') return true;
    if (/^data\/memory\/index\.sqlite(?:-shm|-wal)?$/.test(clean)) return true;
    if (segments.some((segment) => segment.startsWith('.env'))) return false;
    const configured = this.disposableIgnoredPaths.some((entry) => (entry.includes('/')
      ? clean === entry || clean.startsWith(`${entry}/`)
      : segments.includes(entry)));
    // Git collapses an ignored folder into one line, so look inside it for `.env*`.
    return configured && !this.mayHoldEnvFile(path.join(worktreePath, clean));
  }

  /** True when a directory holds a `.env*` entry, or cannot be searched completely. */
  private mayHoldEnvFile(target: string): boolean {
    const queue = [target];
    let seen = 0;
    try {
      if (!fs.lstatSync(target).isDirectory()) return false;
      for (let i = 0; i < queue.length; i += 1) {
        for (const child of fs.readdirSync(queue[i], { withFileTypes: true })) {
          if (child.name === 'node_modules') continue;
          seen += 1;
          if (seen > MAX_ENV_SCAN_ENTRIES || child.name.startsWith('.env')) return true;
          if (child.isDirectory()) queue.push(path.join(queue[i], child.name));
        }
      }
    } catch {
      return true;
    }
    return false;
  }

  /** True when the worktree has been idle long enough for automatic or one-click cleanup. */
  isWorktreeIdle(record: WorktreeRecord): boolean {
    const lastUsedMs = Date.parse(record.lastUsedAt);
    return !Number.isFinite(lastUsedMs) || this.nowFn() - lastUsedMs >= RECLAIM_MIN_IDLE_MS;
  }

  private parsePorcelainZStatus(worktreePath: string, output: string): {
    nonIgnoredEntries: Array<{ code: string; relPath: string; origPath: string }>;
    ignoredLocalPaths: string[];
  } {
    const nonIgnoredEntries: Array<{ code: string; relPath: string; origPath: string }> = [];
    const ignoredLocalPaths: string[] = [];
    const tokens = output.split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok || tok.length < 4) continue;
      const code = tok.slice(0, 2);
      const relPath = tok.slice(3);
      const origPath = (code[0] === 'R' || code[0] === 'C') ? (tokens[++i] ?? '') : '';
      if (code === '!!') {
        if (!this.isDisposableIgnoredPath(worktreePath, relPath)) {
          ignoredLocalPaths.push(relPath);
        }
      } else {
        nonIgnoredEntries.push({ code, relPath, origPath });
      }
    }
    return { nonIgnoredEntries, ignoredLocalPaths };
  }

  /**
   * Lists every untracked file. A tree too large for git's output buffer falls back to
   * collapsed folders, so it stays readable and removable.
   */
  private async runLocalStatus(worktreePath: string): Promise<GitExecResult> {
    const args = ['-C', worktreePath, 'status', '--porcelain=v1', '--untracked-files=normal', '-z', '--ignored=matching'];
    const full = await this.runGit([...args, '-uall']);
    return full.exitCode === 0 ? full : this.runGit(args);
  }

  private async readLocalFileFlags(worktreePath: string): Promise<{
    ok: boolean;
    hasIgnoredFiles: boolean;
    hasAnyLocalFiles: boolean;
  }> {
    const res = await this.runGit(['-C', worktreePath, 'status', '--porcelain=v1', '--untracked-files=normal', '-z', '--ignored=matching']);
    if (res.exitCode !== 0) {
      return { ok: false, hasIgnoredFiles: true, hasAnyLocalFiles: true };
    }
    const { nonIgnoredEntries, ignoredLocalPaths } = this.parsePorcelainZStatus(worktreePath, res.stdout);
    const hasIgnoredFiles = ignoredLocalPaths.length > 0;
    return {
      ok: true,
      hasIgnoredFiles,
      hasAnyLocalFiles: nonIgnoredEntries.length > 0 || hasIgnoredFiles,
    };
  }

  private async checkWorktreeMergeState(
    realPath: string,
    record: WorktreeRecord,
    aheadCommits: number,
  ): Promise<{
    merged: boolean;
    headMerged: boolean;
    detachedHead: boolean;
    switchedBranch: string | null;
    unmergedCommits: number;
  }> {
    const symRefRes = await this.runGit(['-C', realPath, 'symbolic-ref', '--short', '-q', 'HEAD']);
    const headBranch = symRefRes.exitCode === 0 ? symRefRes.stdout.trim() || null : null;
    const detachedHead = headBranch === null;
    const switchedBranch = headBranch !== null && headBranch !== record.branchName ? headBranch : null;
    const headMismatch = detachedHead || switchedBranch !== null;

    // Always pass -1 so `merge-base --is-ancestor HEAD` runs even if `rev-list` failed with aheadCommits=0.
    const headMerged = await this.isMergedIntoBase(
      realPath,
      'HEAD',
      record.baseRef,
      record.baseSha,
      -1,
    );
    if (!headMerged) {
      return {
        merged: false,
        headMerged: false,
        detachedHead,
        switchedBranch,
        unmergedCommits: Math.max(aheadCommits, 1),
      };
    }

    if (headMismatch) {
      const branchRef = `refs/heads/${record.branchName}`;
      const branchAheadRes = await this.runGit([
        '-C',
        record.repoWorkdir,
        'rev-list',
        '--count',
        `${record.baseSha}..${branchRef}`,
      ]);
      if (branchAheadRes.exitCode !== 0) {
        // Fail closed unless the recorded branch genuinely does not exist.
        const refCheck = await this.runGit([
          '-C',
          record.repoWorkdir,
          'show-ref',
          '--verify',
          '--quiet',
          branchRef,
        ]);
        const refMissing = refCheck.exitCode === 1 && !refCheck.stderr.trim();
        if (!refMissing) {
          return {
            merged: false,
            headMerged: true,
            detachedHead,
            switchedBranch,
            unmergedCommits: 1,
          };
        }
      } else {
        const rawAhead = branchAheadRes.stdout.trim();
        const branchAhead = rawAhead ? Number(rawAhead) : NaN;
        if (!Number.isFinite(branchAhead) || branchAhead < 0) {
          return {
            merged: false,
            headMerged: true,
            detachedHead,
            switchedBranch,
            unmergedCommits: 1,
          };
        }
        if (branchAhead > 0) {
          const branchMerged = await this.isMergedIntoBase(
            record.repoWorkdir,
            branchRef,
            record.baseRef,
            record.baseSha,
            branchAhead,
          );
          if (!branchMerged) {
            return {
              merged: false,
              headMerged: true,
              detachedHead,
              switchedBranch,
              unmergedCommits: branchAhead,
            };
          }
        }
      }
    }

    return {
      merged: true,
      headMerged: true,
      detachedHead,
      switchedBranch,
      unmergedCommits: 0,
    };
  }

  /**
   * Computes a short content-sensitive fingerprint for the panel confirmation token so a stale
   * confirm button cannot remove newly added, modified, ignored, or amended work.
   * Returns `null` (fail-closed) if git state or worktree path cannot be verified cleanly.
   */
  async computeConfirmFingerprint(record: WorktreeRecord, entry?: WorktreeStatusEntry): Promise<string | null> {
    const effective = entry ?? await this.readStatus(record);
    const hash = crypto.createHash('sha256');
    const feed = (value: string): void => {
      hash.update(value);
      hash.update('\0');
    };
    feed(record.id);
    feed(effective.state);
    feed(effective.detachedHead ? 'd' : effective.switchedBranch ? 's' : 'b');
    feed(effective.switchedBranch ?? '');
    feed(effective.headMerged ? '1' : '0');
    feed(String(effective.changedFiles));
    feed(String(effective.unmergedCommits));
    feed(effective.hasIgnoredFiles ? '1' : '0');

    const branchRef = `refs/heads/${record.branchName}`;
    const branchRefRes = await this.runGit([
      '-C',
      record.repoWorkdir,
      'rev-parse',
      '--verify',
      '-q',
      branchRef,
    ]);
    if (branchRefRes.exitCode === 0) {
      feed(branchRefRes.stdout.trim());
    } else {
      const refCheck = await this.runGit([
        '-C',
        record.repoWorkdir,
        'show-ref',
        '--verify',
        '--quiet',
        branchRef,
      ]);
      const refMissing = refCheck.exitCode === 1 && !refCheck.stderr.trim();
      if (!refMissing) return null;
      feed('MISSING');
    }

    if (effective.state === 'error') {
      // Only allow 2-click panel cleanup when the directory is genuinely gone; otherwise fail closed.
      if (fs.existsSync(record.worktreePath)) return null;
      feed('error:missing');
      return hash.digest('hex').slice(0, 16);
    }

    let statCalls = 0;
    let hashedFiles = 0;
    let hashedBytes = 0;
    // Anything left unseen could change without changing the token, so no token is issued then.
    let incomplete = false;
    const MAX_HASHED_FILES = 64;
    const MAX_HASHED_BYTES = 1_048_576;
    const MAX_SINGLE_FILE_BYTES = 262_144n;

    const hashPathContent = (rootPath: string): void => {
      const queue = [rootPath];
      for (let i = 0; i < queue.length && !incomplete; i += 1) {
        const current = queue[i];
        if (statCalls >= MAX_FINGERPRINT_STATS) {
          incomplete = true;
          return;
        }
        statCalls += 1;
        feed(path.relative(rootPath, current));
        try {
          const st = fs.lstatSync(current, { bigint: true });
          if (st.isSymbolicLink()) {
            feed(`L:${fs.readlinkSync(current)}`);
          } else if (st.isDirectory()) {
            feed(`D:${st.mtimeNs}`);
            for (const name of fs.readdirSync(current).sort()) {
              if (name !== 'node_modules') queue.push(path.join(current, name));
            }
          } else if (st.isFile()) {
            feed(`F:${st.size}:${st.mtimeNs}:${st.ino}`);
            if (hashedFiles < MAX_HASHED_FILES && hashedBytes < MAX_HASHED_BYTES && st.size <= MAX_SINGLE_FILE_BYTES) {
              const buf = fs.readFileSync(current);
              hashedFiles += 1;
              hashedBytes += buf.length;
              hash.update(buf);
              hash.update('\0');
            }
          } else {
            feed(`O:${st.mode}:${st.mtimeNs}`);
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') feed('MISSING');
          else incomplete = true;
        }
      }
    };

    try {
      const realPath = resolveContainedWorkdir(record.worktreePath, this.workdirPolicy);
      const [headRes, symRefRes, statusRes] = await Promise.all([
        this.runGit(['-C', realPath, 'rev-parse', 'HEAD']),
        this.runGit(['-C', realPath, 'symbolic-ref', '--short', '-q', 'HEAD']),
        this.runLocalStatus(realPath),
      ]);
      if (headRes.exitCode !== 0 || statusRes.exitCode !== 0) {
        return null;
      }
      feed(headRes.stdout.trim());
      feed(symRefRes.exitCode === 0 ? symRefRes.stdout.trim() : 'DETACHED');

      const { nonIgnoredEntries, ignoredLocalPaths } = this.parsePorcelainZStatus(realPath, statusRes.stdout);
      for (const item of nonIgnoredEntries) {
        feed(item.code);
        feed(item.relPath);
        if (item.origPath) feed(item.origPath);
        hashPathContent(path.join(realPath, item.relPath));
      }
      for (const relPath of ignoredLocalPaths) {
        feed('!!');
        feed(relPath);
        hashPathContent(path.join(realPath, relPath));
      }
    } catch {
      return null;
    }
    if (incomplete) return null;

    return hash.digest('hex').slice(0, 16);
  }

  /** Live git state of every active worktree. The DB flags are only as fresh as the last run. */
  async listStatuses(limit = 200): Promise<WorktreeStatusEntry[]> {
    const records = this.store.listWorktrees({ status: 'active', limit });
    const entries: WorktreeStatusEntry[] = new Array(records.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < records.length) {
        const index = next++;
        entries[index] = await this.readStatus(records[index]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(STATUS_CONCURRENCY, records.length) }, worker));
    return entries;
  }

  async readStatus(record: WorktreeRecord): Promise<WorktreeStatusEntry> {
    const entry: WorktreeStatusEntry = { record, state: 'error', changedFiles: 0, unmergedCommits: 0 };
    const running = this.store.hasActiveTaskUsingWorktree(record.id);
    try {
      const realPath = resolveContainedWorkdir(record.worktreePath, this.workdirPolicy);
      const root = ensureContainedWorktreeRoot(this.policy.worktreeRoot, this.workdirPolicy);
      if (isPathInsideRoot(realPath, root)) {
        const [statusRes, aheadRes] = await Promise.all([
          this.runLocalStatus(realPath),
          this.runGit(['-C', realPath, 'rev-list', '--count', `${record.baseSha}..HEAD`]),
        ]);
        if (statusRes.exitCode === 0 && aheadRes.exitCode === 0) {
          const { nonIgnoredEntries, ignoredLocalPaths } = this.parsePorcelainZStatus(realPath, statusRes.stdout);
          const ahead = Number(aheadRes.stdout.trim()) || 0;
          entry.changedFiles = nonIgnoredEntries.length;
          entry.hasIgnoredFiles = ignoredLocalPaths.length > 0;
          const mergeState = await this.checkWorktreeMergeState(realPath, record, ahead);
          entry.detachedHead = mergeState.detachedHead;
          entry.switchedBranch = mergeState.switchedBranch;
          entry.headMerged = mergeState.headMerged;
          entry.unmergedCommits = mergeState.unmergedCommits;
          entry.state = nonIgnoredEntries.length > 0 ? 'dirty' : mergeState.merged ? 'done' : 'unmerged';
        }
      }
    } catch {
      // Missing or escaped directory: stays `error`, never treated as clean.
    }
    if (running) entry.state = 'running';
    return entry;
  }

  private async runWorktreeRemoveWithRetry(
    repoTopLevel: string,
    targetPath: string,
    force: boolean,
  ): Promise<GitExecResult> {
    const args = ['-C', repoTopLevel, 'worktree', 'remove'];
    if (force) args.push('--force');
    args.push('--', targetPath);

    let lastRes = await this.runGit(args);
    if (lastRes.exitCode === 0) return lastRes;

    const maxRetries = process.platform === 'win32' ? WINDOWS_REMOVE_RETRIES : 0;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const combined = `${lastRes.stderr}\n${lastRes.stdout}`;
      if (!/(EBUSY|EPERM|Permission denied|used by another process|Directory not empty)/i.test(combined)) {
        break;
      }
      await sleepMs(WINDOWS_REMOVE_BACKOFF_MS);
      lastRes = await this.runGit(args);
      if (lastRes.exitCode === 0) return lastRes;
    }
    return lastRes;
  }

  async removeWorktree(opts: WorktreeRemoveOptions): Promise<WorktreeRemoveResult> {
    const record = this.store.findWorktreeByIdentifier(opts.target);
    if (!record) {
      throw new WorktreeError('WORKTREE_NOT_FOUND', `Worktree not found: ${opts.target}`);
    }

    if (this.store.hasActiveTaskUsingWorktree(record.id)) {
      throw new WorktreeError(
        'WORKTREE_IN_USE',
        `Cannot remove worktree "${record.id}" while a task is running or waiting for HITL.`,
      );
    }

    const worktreeRootReal = ensureContainedWorktreeRoot(
      this.policy.worktreeRoot,
      this.workdirPolicy,
    );
    const resolvedRecordPath = path.resolve(record.worktreePath);
    if (!isPathInsideRoot(resolvedRecordPath, worktreeRootReal)) {
      throw new WorktreeError(
        'WORKTREE_OUTSIDE_ALLOWLIST',
        `Refusing to remove worktree outside configured worktree root: ${record.worktreePath}`,
      );
    }

    let dirty = false;
    let aheadCommits = 0;
    let merged = true;
    const existsOnDisk = fs.existsSync(resolvedRecordPath);

    if (existsOnDisk) {
      const [summary, localFlags] = await Promise.all([
        this.inspectRecordInternal(record, false),
        this.readLocalFileFlags(record.worktreePath),
      ]);
      dirty = summary.dirty;
      const hasIgnoredLocal = !localFlags.ok || localFlags.hasIgnoredFiles;
      const mergeState = await this.checkWorktreeMergeState(
        summary.worktreePath,
        record,
        summary.aheadCommits,
      );
      merged = mergeState.merged;
      aheadCommits = mergeState.merged ? summary.aheadCommits : mergeState.unmergedCommits;

      if ((dirty || hasIgnoredLocal || !merged) && !opts.force) {
        const reasons: string[] = [];
        if (dirty) {
          reasons.push(
            `dirty working tree (staged=${summary.stagedCount}, modified=${summary.modifiedCount}, untracked=${summary.untrackedCount})`,
          );
        }
        if (hasIgnoredLocal) {
          reasons.push(
            localFlags.ok
              ? 'ignored local files (such as `.env`)'
              : 'could not verify ignored local files (such as `.env`)',
          );
        }
        if (!merged) {
          if (mergeState.detachedHead && !mergeState.headMerged) {
            reasons.push(
              `${mergeState.unmergedCommits} unmerged local commit(s) on detached HEAD (commits not on any branch may be lost; expected branch ${record.branchName})`,
            );
          } else if (mergeState.switchedBranch && !mergeState.headMerged) {
            reasons.push(
              `${mergeState.unmergedCommits} unmerged local commit(s) on branch ${mergeState.switchedBranch} (expected branch ${record.branchName})`,
            );
          } else {
            reasons.push(`${mergeState.unmergedCommits} unmerged local commit(s) on ${record.branchName}`);
          }
        }
        throw new WorktreeError(
          'WORKTREE_DIRTY_OR_UNMERGED',
          `Refusing to remove worktree "${record.id}" without confirmation: ${reasons.join('; ')}.`,
        );
      }

      const removeRes = await this.runWorktreeRemoveWithRetry(
        record.repoWorkdir,
        summary.worktreePath,
        Boolean(opts.force),
      );
      if (removeRes.exitCode !== 0) {
        const detail = redactSecrets((removeRes.stderr || removeRes.stdout).trim().slice(0, 400));
        throw new WorktreeError(
          'WORKTREE_REMOVE_FAILED',
          `git worktree remove failed for "${record.id}": ${detail}`,
        );
      }
    }

    // Drop only this entry: `prune` would also forget worktrees this process cannot see (private /tmp, /home).
    if (!existsOnDisk) {
      await this.runGit(['-C', record.repoWorkdir, 'worktree', 'remove', '--force', '--', resolvedRecordPath]);
    }

    // Approved safety default: keep local branch on forced removal of dirty/unmerged worktree
    // unless deleteBranch=true is explicitly requested.
    let branchDeleted = false;
    const isCleanAndMerged = !dirty && merged;
    if (isCleanAndMerged) {
      const delRes = await this.runGit(['-C', record.repoWorkdir, 'branch', '-d', record.branchName]);
      branchDeleted = delRes.exitCode === 0;
    } else if (opts.force && opts.deleteBranch) {
      const delRes = await this.runGit(['-C', record.repoWorkdir, 'branch', '-D', record.branchName]);
      branchDeleted = delRes.exitCode === 0;
    }

    const cleanedAt = new Date(this.nowFn()).toISOString();
    this.store.updateWorktree(record.id, {
      status: 'cleaned',
      cleanedAt,
      isDirty: dirty,
      aheadCommits,
    });

    this.onLog(
      'info',
      'worktree_removed',
      `Removed worktree ${record.id} (branch=${record.branchName}, branchDeleted=${String(branchDeleted)}, forced=${String(Boolean(opts.force))}).`,
    );

    return {
      id: record.id,
      branch: record.branchName,
      worktreePath: resolvedRecordPath,
      branchDeleted,
    };
  }

  /**
   * Free slots when the quota is full, oldest first, stopping as soon as one is available.
   * Only touches worktrees with nothing to lose: idle, no uncommitted, untracked or ignored
   * files, and every commit already in the base branch. Never forces a removal.
   */
  private async reclaimFinishedWorktrees(initialCount: number): Promise<number> {
    let activeCount = initialCount;
    const candidates = this.store
      .listWorktrees({ status: 'active', limit: 200 })
      // The idle window also covers worktrees just prepared for a task that is not marked running yet.
      // External worktrees do not count, so removing one frees nothing.
      .filter((rec) => !rec.external && this.isWorktreeIdle(rec))
      .sort((a, b) => Date.parse(a.lastUsedAt) - Date.parse(b.lastUsedAt));

    for (const rec of candidates) {
      if (activeCount < this.policy.maxActiveWorktrees) break;
      if (this.store.hasActiveTaskUsingWorktree(rec.id)) continue;
      try {
        if (fs.existsSync(rec.worktreePath) && !(await this.hasNoLocalFiles(rec.worktreePath))) continue;
        await this.removeWorktree({ target: rec.id, force: false });
      } catch (err) {
        if (!(err instanceof WorktreeError && err.code === 'WORKTREE_DIRTY_OR_UNMERGED')) {
          this.onLog(
            'warn',
            'worktree_reclaim_failed',
            redactSecrets(`${rec.id}: ${err instanceof Error ? err.message : String(err)}`),
          );
        }
        continue;
      }
      activeCount = this.surveyWorktrees().managedCount;
    }
    return activeCount;
  }

  /** `git worktree remove` silently deletes ignored files, so they count as local work here. */
  async hasNoLocalFiles(worktreePath: string): Promise<boolean> {
    const flags = await this.readLocalFileFlags(worktreePath);
    return flags.ok && !flags.hasAnyLocalFiles;
  }

  async cleanupWorktrees(opts: WorktreeCleanupOptions = {}): Promise<WorktreeCleanupResult> {
    const ttlHours = opts.ttlHours ?? this.policy.ttlHours;
    const ttlMs = ttlHours * 3_600_000;
    const nowMs = this.nowFn();
    const active = this.store.listWorktrees({ status: 'active', limit: 200 });

    const result: WorktreeCleanupResult = {
      removed: [],
      skippedInUse: [],
      skippedDirtyOrUnmerged: [],
      skippedNotExpired: [],
      prunedRepos: [],
      errors: [],
    };
    const reposToPrune = new Set<string>();

    for (const rec of active) {
      reposToPrune.add(rec.repoWorkdir);

      if (this.store.hasActiveTaskUsingWorktree(rec.id)) {
        result.skippedInUse.push({
          id: rec.id,
          branch: rec.branchName,
          reason: 'Task is running or waiting for HITL.',
        });
        continue;
      }

      const existsOnDisk = fs.existsSync(rec.worktreePath);
      if (!existsOnDisk) {
        if (opts.allClean) {
          // Missing directories show as `error` in the panel, so "clean up finished" keeps them.
          result.errors.push({ id: rec.id, error: 'Worktree directory is missing on disk; kept.' });
          continue;
        }
        try {
          const removed = await this.removeWorktree({ target: rec.id, force: false });
          result.removed.push(removed);
        } catch (err) {
          result.errors.push({
            id: rec.id,
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
          });
        }
        continue;
      }

      const lastUsedMs = Date.parse(rec.lastUsedAt);
      const isExpired = !Number.isFinite(lastUsedMs) || (nowMs - lastUsedMs) >= ttlMs;
      // `allClean` ignores the TTL but not the idle window: a task may be about to start there.
      const isIdle = this.isWorktreeIdle(rec);
      if (opts.allClean ? !isIdle : !isExpired) {
        result.skippedNotExpired.push({
          id: rec.id,
          branch: rec.branchName,
          lastUsedAt: rec.lastUsedAt,
        });
        continue;
      }

      try {
        // Ignored files (`.env`, outputs) vanish with the directory, so only force may drop them.
        if (!opts.force && !(await this.hasNoLocalFiles(rec.worktreePath))) {
          const status = await this.readStatus(rec);
          if (status.state === 'error') {
            result.errors.push({ id: rec.id, error: 'Git could not read this worktree; kept.' });
            continue;
          }
          result.skippedDirtyOrUnmerged.push({
            id: rec.id,
            branch: rec.branchName,
            dirty: status.state !== 'unmerged',
            aheadCommits: status.unmergedCommits,
            reason: status.state === 'unmerged'
              ? `${status.unmergedCommits} unmerged local commit(s) on ${rec.branchName}`
              : 'Has local files (uncommitted, untracked or ignored).',
          });
          continue;
        }
        const removed = await this.removeWorktree({
          target: rec.id,
          force: opts.force,
          deleteBranch: opts.deleteBranch,
        });
        result.removed.push(removed);
      } catch (err) {
        if (err instanceof WorktreeError && err.code === 'WORKTREE_DIRTY_OR_UNMERGED') {
          const latest = this.store.getWorktree(rec.id);
          result.skippedDirtyOrUnmerged.push({
            id: rec.id,
            branch: rec.branchName,
            dirty: latest?.isDirty ?? true,
            aheadCommits: latest?.aheadCommits ?? 0,
            reason: err.message,
          });
        } else if (err instanceof WorktreeError && err.code === 'WORKTREE_IN_USE') {
          result.skippedInUse.push({
            id: rec.id,
            branch: rec.branchName,
            reason: err.message,
          });
        } else {
          result.errors.push({
            id: rec.id,
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
          });
        }
      }
    }

    for (const repo of opts.prune === false ? [] : reposToPrune) {
      const pruneRes = await this.runGit(['-C', repo, 'worktree', 'prune']);
      if (pruneRes.exitCode === 0) {
        result.prunedRepos.push(repo);
      } else {
        result.errors.push({
          repo,
          error: redactSecrets((pruneRes.stderr || pruneRes.stdout).trim().slice(0, 300)),
        });
      }
    }

    return result;
  }

  async pruneWorktrees(): Promise<WorktreePruneResult> {
    const active = this.store.listWorktrees({ status: 'active', limit: 200 });
    const all = this.store.listWorktrees({ status: 'all', limit: 200 });
    const repos = new Set<string>(all.map((w) => w.repoWorkdir));
    for (const proj of this.store.listProjects(100)) {
      repos.add(proj.workdir);
    }

    let orphanedMarked = 0;
    for (const rec of active) {
      if (!fs.existsSync(rec.worktreePath) && !this.store.hasActiveTaskUsingWorktree(rec.id)) {
        this.store.updateWorktree(rec.id, { status: 'orphaned' });
        orphanedMarked += 1;
      }
    }

    const prunedRepos: string[] = [];
    const errors: Array<{ repo: string; error: string }> = [];
    for (const repo of repos) {
      if (!fs.existsSync(repo)) continue;
      const res = await this.runGit(['-C', repo, 'worktree', 'prune']);
      if (res.exitCode === 0) {
        prunedRepos.push(repo);
      } else {
        errors.push({
          repo,
          error: redactSecrets((res.stderr || res.stdout).trim().slice(0, 200)),
        });
      }
    }

    return { prunedRepos, orphanedMarked, errors };
  }
}
