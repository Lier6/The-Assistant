/** Git operations behind the review page. Sensitive files are never shown, staged or pushed. */
import { execFile } from 'node:child_process';
import { inspectPreExec } from '../policy/preexec-gate.ts';
import { redactSecrets } from '../policy/redact.ts';
import type { WorktreeRecord } from '../store/sqlite-store.ts';

export const MAX_DIFF_CHARS = 400_000;

export function run(bin: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export const git = (cwd: string, args: string[]) =>
  run('git', ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', ...args], cwd);

export async function gitOk(cwd: string, args: string[]): Promise<string> {
  const res = await git(cwd, args);
  if (res.code !== 0) throw new Error(redactSecrets((res.stderr || res.stdout).trim().slice(0, 500)));
  return res.stdout;
}

export const isSensitive = (file: string) => inspectPreExec({ path: file }).length > 0;

export const lines = (out: string) => out.split('\0').filter(Boolean);

/** Diff of everything the worktree changed since its base: committed, staged, unstaged and untracked. */
export async function readWorktreeDiff(wt: WorktreeRecord): Promise<{ diff: string; hidden: string[] }> {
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
    if (diff.length > MAX_DIFF_CHARS) break;
    // Exit code 1 only means "files differ" for --no-index.
    diff += (await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-index', '--', '/dev/null', file])).stdout;
  }
  if (diff.length > MAX_DIFF_CHARS) diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n... (diff truncated)\n`;
  return { diff: redactSecrets(diff), hidden };
}

export async function commitWorktree(wt: WorktreeRecord): Promise<void> {
  const cwd = wt.worktreePath;
  const changed = [
    ...lines(await gitOk(cwd, ['diff', '--no-renames', '--name-only', '-z', 'HEAD', '--'])),
    ...lines(await gitOk(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])),
  ].filter((f) => !isSensitive(f));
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
