/**
 * Finds what a task changed in git repositories outside its own worktree: commits on any branch,
 * plus uncommitted files. Compares a snapshot taken before the task with the state after it.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../policy/redact.ts';
import { MAX_DIFF_CHARS, git as gitIn, gitOk as gitOkIn, isSensitive, lines } from './worktree-diff.ts';

const MAX_REPOS = 40;
const MAX_HASHED_BYTES = 5 * 1024 * 1024;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export interface RepoSnapshot extends RepoRef {
  atMs: number;
  /** Every commit a ref pointed at, so older history is never reported as new. */
  known: string[];
  /** Uncommitted file -> content fingerprint. */
  dirty: Map<string, string>;
}

export interface RepoChange {
  repo: string;
  name: string;
  diff: string;
  hidden: string[];
}

function realDir(dir: string): string | null {
  try {
    const real = fs.realpathSync(dir);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** A checkout, plus its git data when that is kept outside the folder. */
export interface RepoRef {
  repo: string;
  gitDir?: string;
}

const at = ({ repo, gitDir }: RepoRef, args: string[]): [string, string[]] =>
  [repo, gitDir ? [`--git-dir=${gitDir}`, `--work-tree=${repo}`, ...args] : args];
const git = (ref: RepoRef, args: string[]) => gitIn(...at(ref, args));
const gitOk = (ref: RepoRef, args: string[]) => gitOkIn(...at(ref, args));

/**
 * Repositories at the given folders and one level below them, and the one that contains `workdir`.
 * `name` may also keep its git data next to it, in `.git-name`.
 */
export function findRepos(workdir: string, roots: readonly string[]): RepoRef[] {
  const found = new Map<string, RepoRef>();
  const isDir = (dir: string) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;
  const add = (dir: string): boolean => {
    const own = path.join(dir, '.git');
    const beside = path.join(path.dirname(dir), `.git-${path.basename(dir)}`);
    if (fs.existsSync(own)) {
      // A `.git` file marks a linked worktree; those have their own review.
      if (isDir(own)) found.set(dir, { repo: dir });
      return true;
    }
    if (!isDir(beside) || !fs.existsSync(path.join(beside, 'HEAD'))) return false;
    found.set(dir, { repo: dir, gitDir: beside });
    return true;
  };
  const start = realDir(workdir);
  for (let dir = start; dir && !add(dir); dir = path.dirname(dir) === dir ? null : path.dirname(dir));
  for (const root of [start, ...roots.map(realDir)]) {
    if (!root) continue;
    add(root);
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory()) add(path.join(root, entry.name));
      }
    } catch {
      // Unreadable folder: nothing the task could have changed either.
    }
  }
  return [...found.values()].slice(0, MAX_REPOS);
}

function fingerprint(file: string): string {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) return `link:${fs.readlinkSync(file)}`;
    if (!stat.isFile() || stat.size > MAX_HASHED_BYTES) return `${stat.size}:${stat.mtimeMs}`;
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return 'missing';
  }
}

async function readDirty(ref: RepoRef): Promise<Map<string, string>> {
  const out = lines(await gitOk(ref, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all']));
  return new Map(out.map((entry) => entry.slice(3)).map((file) => [file, fingerprint(path.join(ref.repo, file))]));
}

async function snapshotRepo(ref: RepoRef): Promise<RepoSnapshot> {
  const atMs = Date.now();
  const head = (await git(ref, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim();
  const refs = (await gitOk(ref, ['for-each-ref', '--format=%(objectname)'])).split('\n').filter(Boolean);
  return { ...ref, atMs, known: [...new Set([...refs, ...(head ? [head] : [])])], dirty: await readDirty(ref) };
}

export async function snapshotRepos(repos: readonly RepoRef[]): Promise<RepoSnapshot[]> {
  const settled = await Promise.allSettled(repos.map(snapshotRepo));
  return settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
}

/** True when another account wrote the commit. Packed or missing objects tell nothing, so they are not. */
function isForeignCommit(ref: RepoRef, sha: string, ownUid: number | undefined): boolean {
  if (ownUid === undefined) return false;
  const file = path.join(ref.gitDir ?? path.join(ref.repo, '.git'), 'objects', sha.slice(0, 2), sha.slice(2));
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat !== undefined && stat.uid !== ownUid;
}

/**
 * `skipBranches` are reviewed on their own: worktree branches and those of tasks running alongside.
 * Agents run as this process's account, so commits another account made meanwhile are not theirs.
 */
export async function readRepoChange(
  before: RepoSnapshot,
  skipBranches: Pick<ReadonlySet<string>, 'has'>,
  ownUid: number | undefined = process.getuid?.(),
): Promise<RepoChange | null> {
  const { repo } = before;
  const hidden = new Set<string>();
  const parts: string[] = [];
  const visible = (files: string[]) => files.filter((f) => !isSensitive(f) || void hidden.add(f));
  const diffOf = async (range: string[], files: string[]) => {
    if (files.length > 0) {
      parts.push(await gitOk(before, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', ...range, '--', ...files]));
    }
  };

  const seen = [...before.known];
  const branches = (await gitOk(before, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']))
    .split('\n').filter((b) => b && !skipBranches.has(b));
  // The checked-out branch goes first; stacked branches then only add what is new on top.
  for (const ref of ['HEAD', ...branches.map((b) => `refs/heads/${b}`)]) {
    const tip = (await git(before, ['rev-parse', '--verify', '-q', ref])).stdout.trim();
    if (!tip || seen.includes(tip)) continue;
    // Commits that are new here but older than the task were fetched, not written by it.
    const since = Math.floor(before.atMs / 1000);
    const commits = (await gitOk(before, [
      'rev-list', '--reverse', '--topo-order', '--no-merges', `--since=${since}`, '--ignore-missing', tip, '--not', ...seen,
    ])).split('\n').filter((sha) => sha && !isForeignCommit(before, sha, ownUid));
    seen.push(tip);
    if (commits.length === 0) continue;
    const parent = (await git(before, ['rev-parse', '--verify', '-q', `${commits[0]}^`])).stdout.trim() || EMPTY_TREE;
    const files = lines(await gitOk(before, ['diff', '--no-renames', '--name-only', '-z', parent, tip, '--']));
    await diffOf([parent, tip], visible(files));
  }

  const dirty = [...await readDirty(before)].filter(([file, print]) => before.dirty.get(file) !== print).map(([file]) => file);
  if (dirty.length > 0) {
    const files = visible(dirty);
    const untracked = new Set(lines(await gitOk(before, ['ls-files', '--others', '--exclude-standard', '-z'])));
    const hasHead = (await git(before, ['rev-parse', '--verify', '-q', 'HEAD'])).code === 0;
    await diffOf([hasHead ? 'HEAD' : EMPTY_TREE], files.filter((f) => !untracked.has(f)));
    for (const file of files.filter((f) => untracked.has(f))) {
      if (parts.join('').length > MAX_DIFF_CHARS) break;
      // Exit code 1 only means "files differ" for --no-index.
      parts.push((await git(before, ['diff', '--no-ext-diff', '--no-textconv', '--no-index', '--', '/dev/null', file])).stdout);
    }
  }

  let diff = parts.join('');
  if (!diff.trim() && hidden.size === 0) return null;
  if (diff.length > MAX_DIFF_CHARS) diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n... (diff truncated)\n`;
  return { repo, name: path.basename(repo), diff: redactSecrets(diff), hidden: [...hidden] };
}
