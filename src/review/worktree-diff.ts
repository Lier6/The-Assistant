/** Git operations behind the review page. Sensitive files are never shown, staged or pushed. */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectPreExec } from '../policy/preexec-gate.ts';
import { redactSecrets } from '../policy/redact.ts';
import type { WorktreeRecord } from '../store/sqlite-store.ts';

/** Shown on the review page. */
export const MAX_DIFF_CHARS = 400_000;
/** Read for a review, which is split into parts. */
export const MAX_REVIEWED_DIFF_CHARS = 8_000_000;
const TRUNCATED = '\n... (diff truncated)\n';

export const clipDiff = (diff: string, max = MAX_DIFF_CHARS): string =>
  (diff.length > max ? `${diff.slice(0, max)}${TRUNCATED}` : diff);

export const isClipped = (diff: string): boolean => diff.endsWith(TRUNCATED);

export function run(bin: string, args: string[], cwd: string, env?: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 120_000, ...(env ? { env: { ...process.env, ...env } } : {}) }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export const git = (cwd: string, args: string[], env?: Record<string, string>) =>
  run('git', ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', ...args], cwd, env);

export async function gitOk(cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
  const res = await git(cwd, args, env);
  if (res.code !== 0) throw new Error(redactSecrets((res.stderr || res.stdout).trim().slice(0, 500)));
  return res.stdout;
}

export const isSensitive = (file: string) => inspectPreExec({ path: file }).length > 0;

export const lines = (out: string) => out.split('\0').filter(Boolean);

/** Diff of everything the worktree changed since its base: committed, staged, unstaged and untracked. */
export async function readWorktreeDiff(wt: WorktreeRecord, maxChars = MAX_DIFF_CHARS): Promise<{ diff: string; hidden: string[] }> {
  const cwd = wt.worktreePath;
  const tracked = lines(await gitOk(cwd, ['diff', '--no-renames', '--name-only', '-z', wt.baseSha, '--']));
  const untracked = lines(await gitOk(cwd, ['ls-files', '--others', '--exclude-standard', '-z']));
  const hidden = [...tracked, ...untracked].filter(isSensitive);
  let diff = '';
  const visible = tracked.filter((f) => !isSensitive(f));
  if (visible.length > 0) {
    diff = await gitOk(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', wt.baseSha, '--', ...visible]);
  }
  for (const file of untracked.filter((f) => !isSensitive(f))) {
    if (diff.length > maxChars) break;
    // Exit code 1 only means "files differ" for --no-index.
    diff += (await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-index', '--', '/dev/null', file])).stdout;
  }
  return { diff: redactSecrets(clipDiff(diff, maxChars)), hidden };
}

/** Uncommitted files that may be stored in git. */
async function changedFiles(cwd: string): Promise<string[]> {
  return [
    ...lines(await gitOk(cwd, ['diff', '--no-renames', '--name-only', '-z', 'HEAD', '--'])),
    ...lines(await gitOk(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])),
  ].filter((f) => !isSensitive(f));
}

/** Stores the current files as a git tree, uncommitted ones included, without touching the real index or any branch. */
export async function snapshotTree(cwd: string): Promise<string> {
  const changed = await changedFiles(cwd);
  return writeTree(cwd, 'HEAD', async (env) => {
    if (changed.length > 0) await gitOk(cwd, ['add', '-A', '--', ...changed], env);
  });
}

/** `tree` with `files` as they were in `older`, so that the next diff against it still holds their changes. */
export function keepOlderFiles(cwd: string, tree: string, older: string, files: readonly string[]): Promise<string> {
  return writeTree(cwd, tree, async (env) => {
    await gitOk(cwd, ['--literal-pathspecs', 'reset', '-q', older, '--', ...files], env);
  });
}

async function writeTree(cwd: string, start: string, change: (env: Record<string, string>) => Promise<void>): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-review-index-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
    await gitOk(cwd, ['read-tree', start], env);
    await change(env);
    return (await gitOk(cwd, ['write-tree'], env)).trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Diff between two snapshots; null when git no longer has the older one. */
export async function readTreeDiff(cwd: string, from: string, to: string): Promise<string | null> {
  if ((await git(cwd, ['cat-file', '-e', `${from}^{tree}`])).code !== 0) return null;
  const files = lines(await gitOk(cwd, ['diff', '--no-renames', '--name-only', '-z', from, to, '--'])).filter((f) => !isSensitive(f));
  if (files.length === 0) return '';
  return redactSecrets(await gitOk(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', from, to, '--', ...files]));
}

export async function commitWorktree(wt: WorktreeRecord): Promise<void> {
  const cwd = wt.worktreePath;
  const changed = await changedFiles(cwd);
  if (changed.length === 0) return;
  await gitOk(cwd, ['add', '-A', '--', ...changed]);
  await gitOk(cwd, ['commit', '-m', `Agent changes on ${wt.branchName}`]);
}

/** Refuse to publish history that ever contained a sensitive file. */
async function assertNoSensitiveHistory(wt: WorktreeRecord): Promise<void> {
  const touched = lines(await gitOk(wt.worktreePath, ['log', '--name-only', '--format=', '-z', `${wt.baseSha}..HEAD`]));
  const bad = touched.map((f) => f.trim()).filter((f) => f && isSensitive(f));
  if (bad.length > 0) throw new Error(`Sensitive file committed on this branch: ${bad[0]}`);
}

/** Merge into whatever branch the main checkout has, only when it is clean. */
export async function mergeWorktree(wt: WorktreeRecord): Promise<string> {
  await commitWorktree(wt);
  await assertNoSensitiveHistory(wt);
  const repo = wt.repoWorkdir;
  if ((await gitOk(repo, ['status', '--porcelain', '--untracked-files=no'])).trim()) {
    throw new Error('Main checkout has uncommitted changes; merge it by hand.');
  }
  const res = await git(repo, ['merge', '--no-ff', '--no-edit', wt.branchName]);
  if (res.code !== 0) {
    await git(repo, ['merge', '--abort']);
    throw new Error(redactSecrets(`Merge failed and was aborted: ${(res.stdout || res.stderr).trim().slice(0, 400)}`));
  }
  const branch = (await gitOk(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  return `Merged ${wt.branchName} into ${branch}.`;
}

/** Opens the PR, or updates it when the branch already has one. */
export async function createPullRequest(wt: WorktreeRecord): Promise<string> {
  await commitWorktree(wt);
  await assertNoSensitiveHistory(wt);
  await gitOk(wt.worktreePath, ['push', '-u', 'origin', wt.branchName]);
  const res = await run('gh', ['pr', 'create', '--fill', '--head', wt.branchName], wt.worktreePath);
  if (res.code === 0) return res.stdout.trim();
  const existing = /already exists:\s*(https:\/\/\S+\/pull\/\d+)/.exec(res.stderr);
  if (existing) return `Đã cập nhật PR ${existing[1]}`;
  throw new Error(redactSecrets((res.stderr || res.stdout).trim().slice(0, 500)));
}
