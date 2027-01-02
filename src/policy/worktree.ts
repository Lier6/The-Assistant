import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './redact.ts';
import {
  WorkdirError,
  isPathInsideRoot,
  resolveContainedWorkdir,
  type WorkdirPolicy,
} from './workdir.ts';

export type IsolationMode = 'none' | 'worktree';

export type WorktreeErrorCode =
  | 'WORKTREE_CONFIG_INVALID'
  | 'WORKTREE_ROOT_UNSET'
  | 'WORKTREE_OUTSIDE_ALLOWLIST'
  | 'NOT_A_GIT_REPO'
  | 'GIT_UNBORN_HEAD'
  | 'REPO_CONTAINMENT_VIOLATION'
  | 'WORKTREE_QUOTA_EXCEEDED'
  | 'WORKTREE_BRANCH_CONFLICT'
  | 'WORKTREE_CREATE_FAILED'
  | 'WORKTREE_DIRTY_OR_UNMERGED'
  | 'WORKTREE_IN_USE'
  | 'WORKTREE_NOT_FOUND'
  | 'WORKTREE_REMOVE_FAILED';

export class WorktreeError extends Error {
  readonly code: WorktreeErrorCode;

  constructor(code: WorktreeErrorCode, message: string) {
    super(redactSecrets(message));
    this.name = 'WorktreeError';
    this.code = code;
  }
}

export interface WorktreePolicy {
  defaultIsolation: IsolationMode;
  worktreeRoot: string | null;
  maxActiveWorktrees: number;
  ttlHours: number;
}

export const DEFAULT_MAX_ACTIVE_WORKTREES = 8;
export const MAX_ALLOWED_ACTIVE_WORKTREES = 50;
export const DEFAULT_WORKTREE_TTL_HOURS = 72;
export const MAX_WORKTREE_TTL_HOURS = 24 * 365;

const PLACEHOLDER_RE = /^(REPLACE_WITH|YOUR_|<[^>]+>|changeme)/i;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const GIT_BRANCH_ALLOWED_RE = /^assistant\/[a-z0-9._/-]+$/;

function hasTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[/\\]+/).some((seg) => seg === '..');
}

function validatePositiveIntEnv(
  raw: string | undefined,
  envName: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const trimmed = raw?.trim();
  if (!trimmed) return defaultValue;
  if (!/^\d+$/.test(trimmed)) {
    throw new WorktreeError(
      'WORKTREE_CONFIG_INVALID',
      `${envName} must be an integer between ${min} and ${max}, got "${trimmed}".`,
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new WorktreeError(
      'WORKTREE_CONFIG_INVALID',
      `${envName} must be an integer between ${min} and ${max}, got "${trimmed}".`,
    );
  }
  return parsed;
}

function validateConfiguredWorktreeRoot(raw: string): string {
  if (raw.includes('\0')) {
    throw new WorktreeError(
      'WORKTREE_CONFIG_INVALID',
      'THE_ASSISTANT_WORKTREE_ROOT must not contain NUL bytes.',
    );
  }
  if (PLACEHOLDER_RE.test(raw)) {
    throw new WorktreeError(
      'WORKTREE_CONFIG_INVALID',
      'THE_ASSISTANT_WORKTREE_ROOT contains a placeholder value.',
    );
  }
  if (hasTraversalSegment(raw)) {
    throw new WorktreeError(
      'WORKTREE_OUTSIDE_ALLOWLIST',
      'THE_ASSISTANT_WORKTREE_ROOT must not contain parent traversal ("..") segments.',
    );
  }
  return raw;
}

function resolveAllowedRootRealPaths(workdirPolicy: WorkdirPolicy): string[] {
  if (!workdirPolicy.defaultWorkdir) {
    throw new WorktreeError(
      'WORKTREE_OUTSIDE_ALLOWLIST',
      'Missing required env: THE_ASSISTANT_WORKDIR (required to contain worktree root).',
    );
  }
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const entry of workdirPolicy.allowedRoots) {
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(path.resolve(entry));
    } catch (err) {
      throw new WorktreeError(
        'WORKTREE_OUTSIDE_ALLOWLIST',
        `Failed to resolve allowed root "${entry}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const stat = fs.statSync(realRoot);
    if (!stat.isDirectory()) {
      throw new WorktreeError(
        'WORKTREE_OUTSIDE_ALLOWLIST',
        `Configured allowed root is not a directory: ${entry}`,
      );
    }
    const key = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(realRoot);
    }
  }
  return roots;
}

function assertChainAndAncestorContained(
  rawTarget: string,
  workdirPolicy: WorkdirPolicy,
): { resolvedTarget: string; realRoots: string[] } {
  if (rawTarget.includes('\0')) {
    throw new WorktreeError(
      'WORKTREE_OUTSIDE_ALLOWLIST',
      'Worktree root must not contain NUL bytes.',
    );
  }
  if (hasTraversalSegment(rawTarget)) {
    throw new WorktreeError(
      'WORKTREE_OUTSIDE_ALLOWLIST',
      'Worktree root must not contain parent traversal ("..") segments.',
    );
  }

  const realRoots = resolveAllowedRootRealPaths(workdirPolicy);
  const defaultRootReal = fs.realpathSync(path.resolve(workdirPolicy.defaultWorkdir!));
  const resolvedTarget = path.isAbsolute(rawTarget)
    ? path.resolve(rawTarget)
    : path.resolve(defaultRootReal, rawTarget);

  // Walk upward to find nearest existing path and verify it is a directory inside allowedRoots.
  let current = resolvedTarget;
  let nearestExisting: string | null = null;
  for (;;) {
    let lstat: fs.Stats | null = null;
    try {
      lstat = fs.lstatSync(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
        continue;
      }
      throw new WorktreeError(
        'WORKTREE_CONFIG_INVALID',
        `Failed to inspect worktree path "${current}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Check symlink/junction on any existing segment immediately.
    let realCurrent: string;
    try {
      realCurrent = fs.realpathSync(current);
    } catch (err) {
      throw new WorktreeError(
        'WORKTREE_OUTSIDE_ALLOWLIST',
        `Worktree path segment could not be resolved (possible dangling symlink): ${current} (${err instanceof Error ? err.message : String(err)})`,
      );
    }

    if (nearestExisting === null) {
      if (!lstat.isDirectory() && !lstat.isSymbolicLink()) {
        throw new WorktreeError(
          'WORKTREE_CONFIG_INVALID',
          `Worktree root ancestor is not a directory: ${current}`,
        );
      }
      const realStat = fs.statSync(realCurrent);
      if (!realStat.isDirectory()) {
        throw new WorktreeError(
          'WORKTREE_CONFIG_INVALID',
          `Worktree root ancestor is not a directory: ${current}`,
        );
      }
      nearestExisting = realCurrent;
    }

    const contained = realRoots.some((rootReal) => isPathInsideRoot(realCurrent, rootReal));
    if (!contained) {
      throw new WorktreeError(
        'WORKTREE_OUTSIDE_ALLOWLIST',
        `Worktree root is outside allowed workdir roots: ${rawTarget}`,
      );
    }

    // Once we have verified the nearest existing ancestor is inside allowedRoots,
    // no existing child symlink can exist below it; stop walking.
    break;
  }

  if (nearestExisting === null) {
    throw new WorktreeError(
      'WORKTREE_OUTSIDE_ALLOWLIST',
      `Worktree root has no resolvable existing ancestor inside allowed roots: ${rawTarget}`,
    );
  }

  return { resolvedTarget, realRoots };
}

export function parseIsolationMode(
  raw: string | undefined,
  defaultValue: IsolationMode = 'none',
): IsolationMode {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return defaultValue;
  if (trimmed === 'none' || trimmed === 'worktree') {
    return trimmed;
  }
  throw new WorktreeError(
    'WORKTREE_CONFIG_INVALID',
    `Invalid isolation mode "${raw}". Allowed values: none, worktree.`,
  );
}

/**
 * Loads and validates opt-in git worktree isolation policy from environment variables.
 * Never throws when isolation defaults to "none" and THE_ASSISTANT_WORKTREE_ROOT is unset.
 */
export function loadWorktreePolicy(
  env: Record<string, string | undefined>,
  workdirPolicy?: WorkdirPolicy,
): WorktreePolicy {
  const defaultIsolation = parseIsolationMode(env.THE_ASSISTANT_ISOLATION_DEFAULT, 'none');
  const rawRoot = env.THE_ASSISTANT_WORKTREE_ROOT?.trim() ?? '';
  const worktreeRoot = rawRoot ? validateConfiguredWorktreeRoot(rawRoot) : null;
  const maxActiveWorktrees = validatePositiveIntEnv(
    env.THE_ASSISTANT_WORKTREE_MAX_ACTIVE,
    'THE_ASSISTANT_WORKTREE_MAX_ACTIVE',
    DEFAULT_MAX_ACTIVE_WORKTREES,
    1,
    MAX_ALLOWED_ACTIVE_WORKTREES,
  );
  const ttlHours = validatePositiveIntEnv(
    env.THE_ASSISTANT_WORKTREE_TTL_HOURS,
    'THE_ASSISTANT_WORKTREE_TTL_HOURS',
    DEFAULT_WORKTREE_TTL_HOURS,
    1,
    MAX_WORKTREE_TTL_HOURS,
  );

  if (defaultIsolation === 'worktree' && !worktreeRoot) {
    throw new WorktreeError(
      'WORKTREE_ROOT_UNSET',
      'THE_ASSISTANT_WORKTREE_ROOT must be set when THE_ASSISTANT_ISOLATION_DEFAULT=worktree.',
    );
  }

  if (worktreeRoot && workdirPolicy) {
    if (workdirPolicy.defaultWorkdir) {
      assertChainAndAncestorContained(worktreeRoot, workdirPolicy);
    } else if (defaultIsolation === 'worktree') {
      throw new WorktreeError(
        'WORKTREE_OUTSIDE_ALLOWLIST',
        'THE_ASSISTANT_WORKDIR must be configured when THE_ASSISTANT_ISOLATION_DEFAULT=worktree.',
      );
    }
  }

  return {
    defaultIsolation,
    worktreeRoot,
    maxActiveWorktrees,
    ttlHours,
  };
}

/**
 * Validates that worktreeRoot is strictly contained inside workdirPolicy.allowedRoots
 * (no traversal, no escaping symlinks/junctions), creates the directory if missing,
 * and post-verifies the real path via resolveContainedWorkdir.
 */
export function ensureContainedWorktreeRoot(
  worktreeRoot: string | null | undefined,
  workdirPolicy: WorkdirPolicy,
): string {
  const trimmed = worktreeRoot?.trim() ?? '';
  if (!trimmed) {
    throw new WorktreeError(
      'WORKTREE_ROOT_UNSET',
      'Missing required env: THE_ASSISTANT_WORKTREE_ROOT (required when isolation=worktree).',
    );
  }

  validateConfiguredWorktreeRoot(trimmed);
  const { resolvedTarget } = assertChainAndAncestorContained(trimmed, workdirPolicy);

  try {
    fs.mkdirSync(resolvedTarget, { recursive: true, mode: 0o750 });
  } catch (err) {
    throw new WorktreeError(
      'WORKTREE_CONFIG_INVALID',
      `Failed to create worktree root "${trimmed}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    return resolveContainedWorkdir(resolvedTarget, workdirPolicy);
  } catch (err) {
    if (err instanceof WorkdirError) {
      throw new WorktreeError('WORKTREE_OUTSIDE_ALLOWLIST', err.message);
    }
    throw err;
  }
}

export function sanitizeWorktreeSegment(
  raw: string,
  fallback: string,
  maxLen = 24,
): string {
  const safeFallback = fallback.trim().toLowerCase() || 'item';
  let slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');

  if (!slug) {
    slug = safeFallback;
  }
  if (WINDOWS_RESERVED_NAME_RE.test(slug)) {
    slug = `wt-${slug}`;
  }
  const limit = Number.isInteger(maxLen) && maxLen >= 4 ? maxLen : 24;
  if (slug.length > limit) {
    slug = slug.slice(0, limit).replace(/[._-]+$/g, '') || safeFallback;
  }
  if (WINDOWS_RESERVED_NAME_RE.test(slug)) {
    slug = `wt-${slug}`.slice(0, limit);
  }
  return slug;
}

export function validateGitBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (!trimmed || !GIT_BRANCH_ALLOWED_RE.test(trimmed)) {
    throw new WorktreeError(
      'WORKTREE_CONFIG_INVALID',
      `Invalid worktree branch name: "${trimmed}".`,
    );
  }
  if (
    trimmed.includes('..')
    || trimmed.includes('//')
    || trimmed.includes('@{')
    || trimmed.endsWith('/')
    || trimmed.endsWith('.')
    || trimmed.endsWith('.lock')
  ) {
    throw new WorktreeError(
      'WORKTREE_CONFIG_INVALID',
      `Unsafe git branch name: "${trimmed}".`,
    );
  }
  const parts = trimmed.split('/');
  if (parts.length !== 3 || parts.some((p) => !p || p.startsWith('-') || p.endsWith('.lock'))) {
    throw new WorktreeError(
      'WORKTREE_CONFIG_INVALID',
      `Worktree branch must match assistant/<project>/<scope>, got "${trimmed}".`,
    );
  }
  return trimmed;
}

export type WorktreeScopePrefix = 't' | 'task' | 'agy' | 'claude' | 'codex';

export function buildWorktreeBranchName(
  projectSlug: string,
  scopePrefix: WorktreeScopePrefix,
  scopeId: string,
): string {
  const safeProject = sanitizeWorktreeSegment(projectSlug, 'repo', 20);
  const safeScope = sanitizeWorktreeSegment(scopeId, 'run', 24);
  return validateGitBranchName(`assistant/${safeProject}/${scopePrefix}-${safeScope}`);
}

const WORKTREE_DONE_SCRIPT_RE = /(?:^|[\s/"'`])(?:deploy|merge|release)[\w.-]*\.sh(?=$|[\s"'`;&|])/i;
const WORKTREE_DONE_SCRIPT_TOKEN_RE = /(?:^|\/)(?:deploy|merge|release)[\w.-]*\.sh$/i;
const WORKTREE_DONE_GIT_RE = /\bgit\b[^\n]*\b(?:merge|cherry-pick|rebase|push)\b/;
const WORKTREE_DONE_SYSTEMCTL_RE = /\bsystemctl\s+(?:restart|reload)\b/;
const IGNORED_BRANCH_TOKENS = new Set([
  'main',
  'master',
  'HEAD',
  'FETCH_HEAD',
  'ORIG_HEAD',
  'origin/main',
  'origin/master',
]);
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--exec-path',
]);
const GIT_MERGE_VALUE_FLAGS = new Set([
  '-m',
  '-F',
  '-s',
  '-X',
  '-S',
  '--strategy',
  '--strategy-option',
  '--file',
  '--cleanup',
  '--mainline',
]);

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        current += command[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += ch + command[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '|') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      if (ch === '|' && command[i + 1] === '|') i += 1;
      continue;
    }
    if (ch === '&' && command[i + 1] === '&') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < segment.length) {
        current += segment[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      current += segment[i + 1]!;
      i += 1;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) tokens.push(current);
  return tokens;
}

function stripBranchToken(raw: string): string {
  const unquoted = raw.trim().replace(/^[`'"]+|[`'"]+$/g, '');
  return unquoted.startsWith('refs/heads/') ? unquoted.slice('refs/heads/'.length) : unquoted;
}

function isBranchCandidate(token: string): boolean {
  if (!token || IGNORED_BRANCH_TOKENS.has(token)) return false;
  if (token.startsWith('-') || token.startsWith('/')) return false;
  if (token.includes('=')) return false;
  return true;
}

export function isWorktreeDoneCommand(command: string): boolean {
  if (!command || !command.trim()) return false;
  return (
    WORKTREE_DONE_SCRIPT_RE.test(command)
    || WORKTREE_DONE_GIT_RE.test(command)
    || WORKTREE_DONE_SYSTEMCTL_RE.test(command)
  );
}

export function extractExplicitBranchTokens(command: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const clean = stripBranchToken(raw);
    if (!isBranchCandidate(clean) || seen.has(clean)) return;
    seen.add(clean);
    found.push(clean);
  };

  for (const segment of splitShellSegments(command)) {
    const tokens = tokenizeShellSegment(segment);
    if (tokens.length === 0) continue;

    const scriptIdx = tokens.findIndex((t) => WORKTREE_DONE_SCRIPT_TOKEN_RE.test(t));
    if (scriptIdx >= 0) {
      for (let i = scriptIdx + 1; i < tokens.length; i += 1) {
        const tok = tokens[i]!;
        if (tok === '--') continue;
        if (tok.startsWith('-')) continue;
        push(tok);
      }
      continue;
    }

    const gitIdx = tokens.findIndex((t) => t === 'git' || t.endsWith('/git'));
    if (gitIdx < 0) continue;
    let i = gitIdx + 1;
    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
        i += 2;
        continue;
      }
      if (tok.startsWith('-')) {
        i += 1;
        continue;
      }
      break;
    }
    const subcommand = tokens[i];
    if (subcommand !== 'merge' && subcommand !== 'cherry-pick') continue;
    for (let j = i + 1; j < tokens.length; j += 1) {
      const tok = tokens[j]!;
      if (GIT_MERGE_VALUE_FLAGS.has(tok)) {
        j += 1;
        continue;
      }
      if (tok.startsWith('-')) continue;
      push(tok);
    }
  }
  return found;
}

export function matchWorktreesForCommand<
  T extends { id: string; branchName: string; threadId: string | null },
>(
  command: string,
  activeWorktrees: readonly T[],
  channelId: string,
): T[] {
  const tokenSet = new Set<string>();
  for (const segment of splitShellSegments(command)) {
    for (const raw of tokenizeShellSegment(segment)) {
      const stripped = raw.trim().replace(/^[`'"]+|[`'"]+$/g, '');
      if (stripped) tokenSet.add(stripped);
      const branch = stripBranchToken(stripped);
      if (branch) tokenSet.add(branch);
    }
  }

  const matched: T[] = [];
  const seenIds = new Set<string>();
  for (const wt of activeWorktrees) {
    if (wt.branchName === 'main' || wt.branchName === 'master') continue;
    if (tokenSet.has(wt.branchName) || tokenSet.has(`refs/heads/${wt.branchName}`)) {
      if (!seenIds.has(wt.id)) {
        seenIds.add(wt.id);
        matched.push(wt);
      }
    }
  }
  if (matched.length > 0) return matched;
  if (extractExplicitBranchTokens(command).length > 0) return [];
  return activeWorktrees.filter((wt) => wt.threadId === channelId);
}
