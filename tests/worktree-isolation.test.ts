import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AdapterRegistry } from '../src/adapters/registry.ts';
import type { WorkerAdapter, WorkerExecutionResult, WorkerTaskInput } from '../src/adapters/types.ts';
import {
  buildHandoffCardPayload,
  buildTaskProgressFinishedPayload,
  buildWorktreeDetailPayload,
  buildWorktreeListPayload,
} from '../src/discord/cards.ts';
import { SLASH_COMMAND_DEFINITIONS, SLASH_COMMAND_NAMES } from '../src/discord/commands.ts';
import {
  TheAssistantOrchestrator,
  SingleFlightTaskQueue,
  TaskExecutionEngine,
  WorktreeManager,
  wrapWorkerPrompt,
} from '../src/orchestrator/index.ts';
import {
  PolicyGate,
  WorktreeError,
  buildWorktreeBranchName,
  ensureContainedWorktreeRoot,
  loadWorkdirPolicy,
  loadWorktreePolicy,
  sanitizeWorktreeSegment,
} from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/sqlite-store.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runGitSync(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    },
  }).trim();
}

function initGitRepo(repoDir: string, options: { withCommit?: boolean } = {}): string {
  fs.mkdirSync(repoDir, { recursive: true });
  runGitSync(['init', '-b', 'main'], repoDir);
  runGitSync(['config', 'user.name', 'Test Bot'], repoDir);
  runGitSync(['config', 'user.email', 'test@example.invalid'], repoDir);
  runGitSync(['config', 'core.autocrlf', 'false'], repoDir);
  if (options.withCommit === false) {
    return '';
  }
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Sample Repo\n', 'utf8');
  fs.mkdirSync(path.join(repoDir, 'packages', 'app'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'packages', 'app', 'index.ts'), 'export const v = 1;\n', 'utf8');
  runGitSync(['add', '.'], repoDir);
  runGitSync(['commit', '-m', 'chore: initial commit'], repoDir);
  return runGitSync(['rev-parse', 'HEAD'], repoDir);
}

function safeRm(dir: string, links: string[] = []): void {
  for (const link of links) {
    try {
      fs.unlinkSync(link);
    } catch {
      // Ignore if absent.
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

test('worktree policy defaults, validation, containment, and Windows/POSIX escaping symlink blocks', () => {
  const base = makeTempDir('ca-wt-policy-');
  const root = path.join(base, 'workspaces');
  const outside = path.join(base, 'outside');
  const escapeLink = path.join(root, 'wt-escape');

  try {
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: root }, { requireDefaultWorkdir: true });

    // Default isolation=none works without WORKTREE_ROOT.
    const defaultPolicy = loadWorktreePolicy({}, workdirPolicy);
    assert.equal(defaultPolicy.defaultIsolation, 'none');
    assert.equal(defaultPolicy.worktreeRoot, null);
    assert.equal(defaultPolicy.maxActiveWorktrees, 8);
    assert.equal(defaultPolicy.ttlHours, 72);

    // Invalid env values fail closed.
    assert.throws(
      () => loadWorktreePolicy({ THE_ASSISTANT_ISOLATION_DEFAULT: 'docker' }, workdirPolicy),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_CONFIG_INVALID',
    );
    assert.throws(
      () => loadWorktreePolicy({ THE_ASSISTANT_ISOLATION_DEFAULT: 'worktree' }, workdirPolicy),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_ROOT_UNSET',
    );
    assert.throws(
      () => loadWorktreePolicy({ THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '0' }, workdirPolicy),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_CONFIG_INVALID',
    );
    assert.throws(
      () => loadWorktreePolicy({ THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '999' }, workdirPolicy),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_CONFIG_INVALID',
    );
    assert.throws(
      () => loadWorktreePolicy({ THE_ASSISTANT_WORKTREE_TTL_HOURS: 'abc' }, workdirPolicy),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_CONFIG_INVALID',
    );
    assert.throws(
      () => loadWorktreePolicy({ THE_ASSISTANT_WORKTREE_ROOT: 'wt/../outside' }, workdirPolicy),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_OUTSIDE_ALLOWLIST',
    );
    assert.throws(
      () => loadWorktreePolicy({ THE_ASSISTANT_WORKTREE_ROOT: outside }, workdirPolicy),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_OUTSIDE_ALLOWLIST',
    );
    assert.throws(
      () => loadWorktreePolicy({ THE_ASSISTANT_WORKTREE_ROOT: 'REPLACE_WITH_PATH' }, workdirPolicy),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_CONFIG_INVALID',
    );

    // Escaping symlink / NTFS junction blocked.
    fs.symlinkSync(outside, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () => ensureContainedWorktreeRoot(path.join(escapeLink, 'sub'), workdirPolicy),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_OUTSIDE_ALLOWLIST',
    );

    // Valid nested root is created and realpath-verified.
    const validRoot = path.join(root, '.worktrees');
    const ensured = ensureContainedWorktreeRoot(validRoot, workdirPolicy);
    assert.equal(ensured, fs.realpathSync(validRoot));
    assert.ok(fs.statSync(ensured).isDirectory());

    // Windows reserved names sanitized safely.
    assert.equal(sanitizeWorktreeSegment('CON', 'repo'), 'wt-con');
    assert.equal(sanitizeWorktreeSegment('nul', 'repo'), 'wt-nul');
    assert.match(buildWorktreeBranchName('My App!', 't', '12345'), /^assistant\/my-app\/t-12345$/);
  } finally {
    safeRm(base, [escapeLink]);
  }
});

test('WorktreeManager fails closed on non-git dir, unborn HEAD, and parent repo outside allowedRoots', async () => {
  const base = makeTempDir('ca-wt-failclosed-');
  const allowed = path.join(base, 'allowed');
  const wtRoot = path.join(allowed, '.worktrees');
  const nonGitDir = path.join(allowed, 'not-git');
  const unbornDir = path.join(allowed, 'unborn-repo');
  const outsideRepo = path.join(base, 'outside-repo');
  const escapeSubdir = path.join(allowed, 'linked-sub');
  const store = new AssistantStore({ dbPath: ':memory:' });

  try {
    fs.mkdirSync(nonGitDir, { recursive: true });
    initGitRepo(unbornDir, { withCommit: false });
    initGitRepo(outsideRepo, { withCommit: true });
    fs.mkdirSync(path.join(outsideRepo, 'sub'), { recursive: true });
    fs.symlinkSync(
      path.join(outsideRepo, 'sub'),
      escapeSubdir,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    // Create a contained repo wrapper whose top-level IS allowed but symlinked subdir test covers REPO_CONTAINMENT_VIOLATION.
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: allowed }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: wtRoot, THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '4' },
      workdirPolicy,
    );
    const manager = new WorktreeManager({ store, workdirPolicy, worktreePolicy });

    await assert.rejects(
      () => manager.prepareWorktree({ repoWorkdir: nonGitDir, taskId: 't1' }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'NOT_A_GIT_REPO',
    );
    await assert.rejects(
      () => manager.prepareWorktree({ repoWorkdir: unbornDir, taskId: 't2' }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'GIT_UNBORN_HEAD',
    );

    // Repo inside outsideRepo whose child dir is allowlisted as extra root -> top-level is outside allowedRoots.
    const narrowPolicy = loadWorkdirPolicy(
      { THE_ASSISTANT_WORKDIR: allowed, THE_ASSISTANT_ALLOWED_WORKDIRS: path.join(outsideRepo, 'sub') },
      { requireDefaultWorkdir: true },
    );
    const narrowWtPolicy = loadWorktreePolicy({ THE_ASSISTANT_WORKTREE_ROOT: wtRoot }, narrowPolicy);
    const narrowManager = new WorktreeManager({ store, workdirPolicy: narrowPolicy, worktreePolicy: narrowWtPolicy });
    await assert.rejects(
      () => narrowManager.prepareWorktree({ repoWorkdir: path.join(outsideRepo, 'sub'), taskId: 't3' }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'REPO_CONTAINMENT_VIOLATION',
    );

    assert.equal(store.countActiveWorktrees(), 0);
  } finally {
    store.close();
    safeRm(base, [escapeSubdir]);
  }
});

test('WorktreeManager creates worktree, reuses per thread, handles monorepo subdir, and enforces quota incl. orphans', async () => {
  const base = makeTempDir('ca-wt-lifecycle-');
  const workspaces = path.join(base, 'workspaces');
  const wtRoot = path.join(workspaces, '.worktrees');
  const repoDir = path.join(workspaces, 'my-monorepo');
  const store = new AssistantStore({ dbPath: ':memory:' });

  try {
    initGitRepo(repoDir, { withCommit: true });
    const proj = store.upsertProject({
      name: 'My App',
      discordChannelId: '100000000000000001',
      workdir: repoDir,
      isolationMode: 'worktree',
    });
    store.upsertThread({
      threadId: '200000000000000001',
      projectId: proj.id,
      title: 'Feature thread',
    });

    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: wtRoot, THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '2' },
      workdirPolicy,
    );
    const manager = new WorktreeManager({ store, workdirPolicy, worktreePolicy });

    // Monorepo subdir preserved in effectiveCwd.
    const wt1 = await manager.prepareWorktree({
      repoWorkdir: path.join(repoDir, 'packages', 'app'),
      projectId: proj.id,
      projectName: proj.name,
      threadId: '200000000000000001',
      taskId: 'task_1',
    });
    assert.equal(wt1.reused, false);
    assert.equal(wt1.branch, 'assistant/my-app/t-200000000000000001');
    assert.ok(wt1.effectiveCwd.endsWith(path.join('packages', 'app')));
    assert.ok(fs.existsSync(path.join(wt1.effectiveCwd, 'index.ts')));

    // Follow-up in same thread reuses the exact same worktree and branch.
    const wt1Again = await manager.prepareWorktree({
      repoWorkdir: path.join(repoDir, 'packages', 'app'),
      projectId: proj.id,
      projectName: proj.name,
      threadId: '200000000000000001',
      taskId: 'task_2',
    });
    assert.equal(wt1Again.reused, true);
    assert.equal(wt1Again.worktreeId, wt1.worktreeId);
    assert.equal(wt1Again.worktreePath, wt1.worktreePath);

    // Plant an orphan worktree directory directly on disk under wtRoot (not in SQLite).
    const orphanDir = path.join(wtRoot, 'orphan-proj', 'task-orphan-ab12');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, '.git'), 'gitdir: /nonexistent\n', 'utf8');

    // Worktrees made outside the bot, one or two levels deep, never use up the quota.
    for (const dir of [['by-hand'], ['review-stop', 'my-monorepo'], ['my-app', 't-123-wt']]) {
      const external = path.join(wtRoot, ...dir);
      fs.mkdirSync(external, { recursive: true });
      fs.writeFileSync(path.join(external, '.git'), 'gitdir: /nonexistent\n', 'utf8');
    }
    const survey = manager.surveyWorktrees();
    assert.deepEqual(survey, { managedCount: 2, lostPaths: [orphanDir], externalCount: 3 });
    const listed = buildWorktreeListPayload({ items: [], max: 2, ...survey }).content ?? '';
    assert.match(listed, /\(1\/2\)/);
    assert.ok(listed.includes(orphanDir));
    assert.match(listed, /3 worktree bot không quản lý được/);

    // Quota=2 is now full (1 DB active + 1 orphan dir on disk).
    await assert.rejects(
      () => manager.prepareWorktree({
        repoWorkdir: repoDir,
        projectId: proj.id,
        projectName: proj.name,
        taskId: 'task_overflow',
      }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_QUOTA_EXCEEDED',
    );

    // Without the orphan a slot is free, although three external worktrees are still there.
    fs.rmSync(orphanDir, { recursive: true });
    const wt2 = await manager.prepareWorktree({ repoWorkdir: repoDir, projectId: proj.id, projectName: proj.name, taskId: 'task_fits' });
    assert.equal(wt2.reused, false);
    // Proves the name pattern matches what the bot really creates.
    store.updateWorktree(wt2.worktreeId, { status: 'cleaned' });
    assert.deepEqual(manager.surveyWorktrees().lostPaths, [wt2.worktreePath]);
  } finally {
    store.close();
    safeRm(base);
  }
});

test('inspectWorktree summarizes dirty/untracked/committed diff stat, redacts secrets, and populates Discord cards', async () => {
  const base = makeTempDir('ca-wt-diff-');
  const workspaces = path.join(base, 'workspaces');
  const wtRoot = path.join(workspaces, '.worktrees');
  const repoDir = path.join(workspaces, 'secret-repo');
  const store = new AssistantStore({ dbPath: ':memory:' });

  try {
    initGitRepo(repoDir, { withCommit: true });
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: wtRoot, THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '4' },
      workdirPolicy,
    );
    const manager = new WorktreeManager({ store, workdirPolicy, worktreePolicy });

    const wt = await manager.prepareWorktree({
      repoWorkdir: repoDir,
      projectName: 'shop',
      taskId: 'task_diff1',
    });

    // Make a local commit + an uncommitted edit + an untracked file whose name contains secret-like KV.
    fs.writeFileSync(path.join(wt.worktreePath, 'README.md'), '# Updated\nLine 2\n', 'utf8');
    runGitSync(['add', 'README.md'], wt.worktreePath);
    runGitSync(['commit', '-m', 'feat: update readme'], wt.worktreePath);
    fs.writeFileSync(path.join(wt.worktreePath, 'packages', 'app', 'index.ts'), 'export const v = 2;\n', 'utf8');
    fs.writeFileSync(path.join(wt.worktreePath, 'API_KEY=supersecretvalue123.txt'), 'dummy\n', 'utf8');

    const summary = await manager.inspectWorktree(wt.worktreeId);
    assert.equal(summary.branch, wt.branch);
    assert.equal(summary.aheadCommits, 1);
    assert.equal(summary.dirty, true);
    assert.equal(summary.modifiedCount, 1);
    assert.equal(summary.untrackedCount, 1);
    assert.match(summary.diffStat, /Committed vs base \(1\):/);
    assert.match(summary.diffStat, /Uncommitted:/);
    assert.match(summary.diffStat, /Untracked \(1\):/);
    assert.ok(!summary.diffStat.includes('supersecretvalue123'), 'Secret must be redacted from diffStat');

    // Discord finished card & HITL card show worktree branch + redacted diff stat.
    const finishedCard = buildTaskProgressFinishedPayload({
      taskId: 'task_diff1',
      title: 'Update app',
      status: 'completed',
      summary: 'Done.',
      worktree: {
        branch: summary.branch,
        aheadCommits: summary.aheadCommits,
        dirty: summary.dirty,
        untrackedCount: summary.untrackedCount,
        diffStat: summary.diffStat,
      },
    });
    const finishedFields = finishedCard.embeds[0].fields;
    assert.ok(finishedFields.some((f) => f.name === 'Worktree Branch' && f.value.includes(wt.branch)));
    assert.ok(finishedFields.some((f) => f.name === 'Diff (--stat)' && f.value.includes('README.md')));

    const hitlCard = buildHandoffCardPayload({
      hitlId: 'hitl_1',
      runId: 'run_1',
      taskTitle: 'Risky task',
      riskLevel: 'HIGH',
      summary: 'Needs review',
      reasons: ['GIT_DANGEROUS_OP'],
      consecutiveErrors: 0,
      verifyStatus: 'PASS',
      worktree: {
        branch: summary.branch,
        aheadCommits: summary.aheadCommits,
        dirty: summary.dirty,
        untrackedCount: summary.untrackedCount,
        diffStat: summary.diffStat,
      },
    });
    assert.ok(hitlCard.embeds[0].fields.some((f) => f.name === 'Worktree Branch' && f.value.includes(wt.branch)));

    // Prompt envelope includes trusted worktree instructions.
    const wrapped = wrapWorkerPrompt({
      runId: 'run_1',
      taskInstruction: 'Inspect changes',
      allowedMode: 'turbo',
      worktreeBranch: wt.branch,
    });
    assert.match(wrapped, /Worktree Isolation: ACTIVE/);
    assert.ok(wrapped.includes(wt.branch));
  } finally {
    store.close();
    safeRm(base);
  }
});

test('PolicyGate keeps blocking git push, merge main, reset --hard, and git worktree remove/prune', () => {
  const gate = new PolicyGate({ maxConsecutiveErrors: 2 });
  for (const cmd of [
    'git push origin assistant/app/t-1',
    'git merge main',
    'git reset --hard HEAD~1',
    'git worktree remove /tmp/wt',
    'git worktree prune',
  ]) {
    const res = gate.evaluate({
      consecutiveErrors: 0,
      handoff: {
        schemaVersion: 1,
        source: 'agy',
        status: 'ok',
        summary: 'Ran git op',
        touchedFiles: [],
        commands: [cmd],
        actions: [],
        verifyStatus: 'PASS',
      },
    });
    assert.equal(res.riskLevel, 'HIGH', `Expected HIGH risk for "${cmd}"`);
    assert.equal(res.decision, 'HITL_REQUIRED', `Expected HITL_REQUIRED for "${cmd}"`);
    assert.ok(res.matchedRules.includes('GIT_DANGEROUS_OP'));
  }
});

test('Safe cleanup & removal protect in-use, dirty, and unmerged worktrees; force keeps branch by default', async () => {
  const base = makeTempDir('ca-wt-cleanup-');
  const workspaces = path.join(base, 'workspaces');
  const wtRoot = path.join(workspaces, '.worktrees');
  const repoDir = path.join(workspaces, 'cleanup-repo');
  const store = new AssistantStore({ dbPath: ':memory:' });
  let fakeNow = Date.parse('2026-12-23T00:00:00.000Z');

  try {
    initGitRepo(repoDir, { withCommit: true });
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      {
        THE_ASSISTANT_WORKTREE_ROOT: wtRoot,
        THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '6',
        THE_ASSISTANT_WORKTREE_TTL_HOURS: '24',
      },
      workdirPolicy,
    );
    const manager = new WorktreeManager({
      store,
      workdirPolicy,
      worktreePolicy,
      nowFn: () => fakeNow,
    });

    // 1. Clean expired worktree -> should be removed AND branch deleted.
    const wtClean = await manager.prepareWorktree({ repoWorkdir: repoDir, taskId: 'clean1' });
    // 2. Dirty expired worktree -> skipped by cleanup; force removes dir but keeps branch by default.
    const wtDirty = await manager.prepareWorktree({ repoWorkdir: repoDir, taskId: 'dirty1' });
    fs.writeFileSync(path.join(wtDirty.worktreePath, 'untracked.txt'), 'wip\n', 'utf8');
    // 3. Clean working tree WITH unmerged local commit -> still protected from cleanup & non-force remove!
    const wtAhead = await manager.prepareWorktree({ repoWorkdir: repoDir, taskId: 'ahead1' });
    fs.writeFileSync(path.join(wtAhead.worktreePath, 'README.md'), '# Unmerged commit\n', 'utf8');
    runGitSync(['add', 'README.md'], wtAhead.worktreePath);
    runGitSync(['commit', '-m', 'feat: local unmerged'], wtAhead.worktreePath);
    // 4. In-use worktree (running task) -> always protected even with force!
    const wtInUse = await manager.prepareWorktree({ repoWorkdir: repoDir, taskId: 'inuse1' });
    const runningTask = store.enqueueTask({
      prompt: 'Busy task',
      workdir: repoDir,
      source: 'test',
      requestedBy: 'u1',
      worktreeId: wtInUse.worktreeId,
    });
    store.claimNextQueuedTask(runningTask.id);

    // Advance clock past TTL (48h > 24h).
    fakeNow += 48 * 3_600_000;

    // Non-force remove rejects in-use, dirty, and unmerged.
    await assert.rejects(
      () => manager.removeWorktree({ target: wtInUse.worktreeId, force: true }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_IN_USE',
    );
    await assert.rejects(
      () => manager.removeWorktree({ target: wtDirty.worktreeId, force: false }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_DIRTY_OR_UNMERGED',
    );
    await assert.rejects(
      () => manager.removeWorktree({ target: wtAhead.worktreeId, force: false }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_DIRTY_OR_UNMERGED',
    );

    const cleanup = await manager.cleanupWorktrees({ force: false });
    assert.equal(cleanup.removed.length, 1);
    assert.equal(cleanup.removed[0].id, wtClean.worktreeId);
    assert.equal(cleanup.removed[0].branchDeleted, true);
    assert.equal(cleanup.skippedInUse.length, 1);
    assert.equal(cleanup.skippedInUse[0].id, wtInUse.worktreeId);
    assert.equal(cleanup.skippedDirtyOrUnmerged.length, 2);

    // Force-remove dirty worktree WITHOUT deleteBranch -> removes directory, keeps local branch!
    const forcedDirty = await manager.removeWorktree({ target: wtDirty.worktreeId, force: true });
    assert.equal(forcedDirty.branchDeleted, false);
    assert.equal(fs.existsSync(wtDirty.worktreePath), false);
    const dirtyBranchCheck = spawnSync('git', ['-C', repoDir, 'show-ref', '--verify', `refs/heads/${wtDirty.branch}`], {
      windowsHide: true,
    });
    assert.equal(dirtyBranchCheck.status, 0, 'Local branch must be kept by default on force-remove');

    // Force-remove unmerged worktree WITH deleteBranch: true -> removes directory AND deletes branch.
    const forcedAhead = await manager.removeWorktree({
      target: wtAhead.worktreeId,
      force: true,
      deleteBranch: true,
    });
    assert.equal(forcedAhead.branchDeleted, true);
    const aheadBranchCheck = spawnSync('git', ['-C', repoDir, 'show-ref', '--verify', `refs/heads/${wtAhead.branch}`], {
      windowsHide: true,
    });
    assert.notEqual(aheadBranchCheck.status, 0, 'Local branch must be deleted when deleteBranch=true');

    // Prune detects externally deleted worktree directory.
    store.updateTaskStatus(runningTask.id, 'completed');
    fs.rmSync(wtInUse.worktreePath, { recursive: true, force: true });
    const pruned = await manager.pruneWorktrees();
    assert.equal(pruned.orphanedMarked, 1);
    assert.equal(store.getWorktree(wtInUse.worktreeId)?.status, 'orphaned');
  } finally {
    store.close();
    safeRm(base);
  }
});

test('A full quota reclaims only idle worktrees with nothing to lose, oldest first', async () => {
  const base = makeTempDir('ta-wt-reclaim-');
  const workspaces = path.join(base, 'workspaces');
  const wtRoot = path.join(workspaces, '.worktrees');
  const repoDir = path.join(workspaces, 'repo');
  const store = new AssistantStore({ dbPath: ':memory:' });
  let fakeNow = Date.UTC(2026, 11, 29, 0, 0, 0);

  try {
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, '.gitignore'), 'out/\n.env\n', 'utf8');
    runGitSync(['add', '.gitignore'], repoDir);
    runGitSync(['commit', '-m', 'chore: ignore'], repoDir);
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: wtRoot, THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '7' },
      workdirPolicy,
    );
    const manager = new WorktreeManager({ store, workdirPolicy, worktreePolicy, nowFn: () => fakeNow });
    const add = async (taskId: string) => {
      fakeNow += 60_000;
      return manager.prepareWorktree({ repoWorkdir: repoDir, taskId });
    };
    const isActive = (wt: { worktreeId: string; worktreePath: string }) =>
      store.getWorktree(wt.worktreeId)?.status === 'active' && fs.existsSync(wt.worktreePath);

    const inUse = await add('inuse');
    const running = store.enqueueTask({
      prompt: 'Busy', workdir: repoDir, source: 'test', requestedBy: 'u1', worktreeId: inUse.worktreeId,
    });
    store.claimNextQueuedTask(running.id);
    const dirty = await add('dirty');
    fs.writeFileSync(path.join(dirty.worktreePath, 'README.md'), 'wip\n', 'utf8');
    const ignored = await add('ignored');
    fs.writeFileSync(path.join(ignored.worktreePath, '.env'), 'KEEP=1\n', 'utf8');
    const unmerged = await add('unmerged');
    fs.writeFileSync(path.join(unmerged.worktreePath, 'a.txt'), 'a\n', 'utf8');
    runGitSync(['add', '.'], unmerged.worktreePath);
    runGitSync(['commit', '-m', 'feat: unmerged'], unmerged.worktreePath);
    const merged = await add('merged');
    fs.writeFileSync(path.join(merged.worktreePath, 'b.txt'), 'b\n', 'utf8');
    runGitSync(['add', '.'], merged.worktreePath);
    runGitSync(['commit', '-m', 'feat: merged'], merged.worktreePath);
    runGitSync(['merge', '--ff-only', merged.branch], repoDir);
    const clean = await add('clean');
    const broken = await add('broken');
    fs.writeFileSync(path.join(broken.worktreePath, '.git'), 'gitdir: /nonexistent\n', 'utf8');
    const kept = [inUse, dirty, ignored, unmerged, broken];

    // Everything was used within the last hour: nothing may be reclaimed yet.
    await assert.rejects(
      () => add('too-early'),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_QUOTA_EXCEEDED' && !/action:cleanup/.test(err.message),
    );
    assert.ok([...kept, merged, clean].every(isActive));

    // One slot is needed, so only the oldest finished worktree goes.
    fakeNow += 2 * 3_600_000;
    const first = await add('new1');
    assert.equal(isActive(merged), false);
    assert.equal(runGitSync(['branch', '--list', merged.branch], repoDir), '');
    assert.ok([...kept, clean, first].every(isActive));

    const second = await add('new2');
    assert.equal(isActive(clean), false);

    // Only worktrees with something to lose (or fresh ones) remain: refuse and keep them all.
    await assert.rejects(
      () => add('new3'),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_QUOTA_EXCEEDED',
    );
    assert.ok([...kept, first, second].every(isActive));
    assert.equal(fs.readFileSync(path.join(ignored.worktreePath, '.env'), 'utf8'), 'KEEP=1\n');
  } finally {
    store.close();
    safeRm(base);
  }
});

test('listStatuses reads live git state, bulk cleanup keeps local files, and a kept branch is resumed', async () => {
  const base = makeTempDir('ca-wt-status-');
  const workspaces = path.join(base, 'workspaces');
  const repoDir = path.join(workspaces, 'repo');
  const store = new AssistantStore({ dbPath: ':memory:' });
  let fakeNow = Date.UTC(2026, 11, 29, 0, 0, 0);

  try {
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, '.gitignore'), '.env\n', 'utf8');
    runGitSync(['add', '.gitignore'], repoDir);
    runGitSync(['commit', '-m', 'chore: ignore'], repoDir);
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: path.join(workspaces, '.worktrees') },
      workdirPolicy,
    );
    const manager = new WorktreeManager({ store, workdirPolicy, worktreePolicy, nowFn: () => fakeNow });
    const proj = store.upsertProject({ name: 'repo', discordChannelId: '100000000000000001', workdir: repoDir });
    const add = (threadId: string) => {
      store.upsertThread({ threadId, projectId: proj.id, title: 'Status thread' });
      return manager.prepareWorktree({ repoWorkdir: repoDir, projectId: proj.id, projectName: 'repo', threadId });
    };
    const commit = (cwd: string, file: string) => {
      fs.writeFileSync(path.join(cwd, file), 'x\n', 'utf8');
      runGitSync(['add', file], cwd);
      runGitSync(['commit', '-m', `feat: ${file}`], cwd);
    };

    const done = await add('500000000000000001');
    commit(done.worktreePath, 'merged.txt');
    runGitSync(['merge', '--ff-only', done.branch], repoDir);
    const ignored = await add('500000000000000002');
    fs.writeFileSync(path.join(ignored.worktreePath, '.env'), 'KEEP=1\n', 'utf8');
    const unmerged = await add('500000000000000003');
    commit(unmerged.worktreePath, 'wip.txt');

    const states = new Map((await manager.listStatuses()).map((e) => [e.record.id, e]));
    assert.equal(states.get(done.worktreeId)?.state, 'done');
    assert.equal(states.get(done.worktreeId)?.unmergedCommits, 0);
    assert.equal(states.get(unmerged.worktreeId)?.state, 'unmerged');
    assert.equal(states.get(unmerged.worktreeId)?.unmergedCommits, 1);

    // allClean still leaves recently used worktrees alone.
    assert.equal((await manager.cleanupWorktrees({ allClean: true })).removed.length, 0);
    fakeNow += 2 * 3_600_000;
    const cleanup = await manager.cleanupWorktrees({ allClean: true });
    assert.deepEqual(cleanup.removed.map((r) => r.id), [done.worktreeId]);
    assert.equal(fs.readFileSync(path.join(ignored.worktreePath, '.env'), 'utf8'), 'KEEP=1\n');

    // Kept branch (forced removal) and a hand-deleted directory both resume on the same branch.
    await manager.removeWorktree({ target: unmerged.worktreeId, force: true });
    const resumed = await add('500000000000000003');
    assert.equal(resumed.branch, unmerged.branch);
    assert.equal(resumed.baseSha, unmerged.baseSha);
    assert.equal(fs.existsSync(path.join(resumed.worktreePath, 'wip.txt')), true);

    fs.rmSync(resumed.worktreePath, { recursive: true, force: true });
    const again = await add('500000000000000003');
    assert.equal(again.branch, unmerged.branch);
    assert.equal(fs.existsSync(path.join(again.worktreePath, 'wip.txt')), true);

    // A branch nobody recorded is still a conflict.
    const foreign = buildWorktreeBranchName('repo', 't', '500000000000000004');
    runGitSync(['branch', foreign], repoDir);
    await assert.rejects(
      () => add('500000000000000004'),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_BRANCH_CONFLICT',
    );
  } finally {
    store.close();
    safeRm(base);
  }
});

test('End-to-end TaskQueue + /bind + /mode + /worktree + idempotent SQLite migration from pre-worktree schema', async () => {
  const base = makeTempDir('ca-wt-e2e-');
  const dbPath = path.join(base, 'legacy.sqlite');
  const workspaces = path.join(base, 'workspaces');
  const wtRoot = path.join(workspaces, '.worktrees');
  const repoDir = path.join(workspaces, 'demo-proj');

  try {
    initGitRepo(repoDir, { withCommit: true });

    // Create a legacy DB missing projects.isolation_mode, task_queue worktree cols, and worktrees table.
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        discord_channel_id TEXT NOT NULL UNIQUE,
        workdir TEXT NOT NULL,
        busy_input_mode TEXT NOT NULL DEFAULT 'queue' CHECK (busy_input_mode IN ('queue', 'steer')),
        default_mode TEXT NOT NULL DEFAULT 'turbo' CHECK (default_mode IN ('plan', 'accept-edits', 'turbo')),
        default_tier TEXT NOT NULL DEFAULT 'medium' CHECK (default_tier IN ('auto', 'fast', 'low', 'medium', 'high')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE task_queue (
        id TEXT PRIMARY KEY,
        run_id TEXT,
        prompt TEXT NOT NULL,
        workdir TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'plan',
        source TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        status TEXT NOT NULL,
        result_summary TEXT,
        last_error TEXT,
        thread_id TEXT,
        channel_id TEXT,
        conversation_id TEXT,
        progress_message_id TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL
      );
    `);
    rawDb.prepare(`
      INSERT INTO projects (id, name, discord_channel_id, workdir, busy_input_mode, default_mode, default_tier, created_at, updated_at)
      VALUES ('proj_legacy', 'Legacy', '300000000000000001', ?, 'queue', 'turbo', 'medium', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
    `).run(repoDir);
    rawDb.close();

    // Open with AssistantStore -> idempotent migration upgrades cleanly.
    const store = new AssistantStore({ dbPath });
    const legacyProj = store.getProject('proj_legacy');
    assert.ok(legacyProj);
    assert.equal(legacyProj.isolationMode, 'none');

    // Verify slash command definition includes /worktree and isolation options.
    assert.ok(SLASH_COMMAND_NAMES.includes('worktree'));
    const projectDef = SLASH_COMMAND_DEFINITIONS.find((c) => c.name === 'project');
    const bindDef = projectDef?.options?.find((o) => o.name === 'bind' && o.type === 1);
    const configDef = projectDef?.options?.find((o) => o.name === 'config' && o.type === 1);
    const runDef = SLASH_COMMAND_DEFINITIONS.find((c) => c.name === 'run');
    assert.ok(bindDef?.options?.some((o) => o.name === 'isolation'));
    assert.ok(configDef?.options?.some((o) => o.name === 'isolation'));
    assert.ok(runDef?.options?.some((o) => o.name === 'isolation'));

    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: wtRoot, THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '4' },
      workdirPolicy,
    );
    const worktreeManager = new WorktreeManager({ store, workdirPolicy, worktreePolicy });

    const seenCwds: string[] = [];
    const seenPrompts: string[] = [];
    const fakeWorker: WorkerAdapter = {
      name: 'agy',
      async execute(task: WorkerTaskInput): Promise<WorkerExecutionResult> {
        seenCwds.push(task.cwd ?? '');
        seenPrompts.push(task.prompt);
        // Write a change inside the isolated worktree (NOT the original repo!).
        fs.writeFileSync(path.join(task.cwd!, 'worker-change.txt'), 'isolated edit\n', 'utf8');
        return {
          adapter: 'agy',
          exitCode: 0,
          durationMs: 5,
          handoff: {
            schemaVersion: 1,
            source: 'agy',
            status: 'ok',
            summary: 'Edited file in worktree',
            reply: 'Done inside worktree.',
            touchedFiles: ['worker-change.txt'],
            commands: [],
            actions: [],
            verifyStatus: 'PASS',
          },
        };
      },
    };

    const editedCards: Array<Record<string, unknown>> = [];
    const notifier = {
      async sendMessageToChannel(channelId: string) {
        return { channelId, messageId: `msg_${editedCards.length + 1}` };
      },
      async editChannelMessage(_channelId: string, _messageId: string, payload: unknown) {
        editedCards.push(payload as Record<string, unknown>);
        return true;
      },
      async createThreadFromMessage(channelId: string) {
        return { threadId: '400000000000000001', parentId: channelId, name: 'Worktree Thread' };
      },
    };

    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
      hitlNotifier: {
        async sendHandoffCard() {
          return { channelId: '300000000000000001', messageId: 'hitl_msg_1' };
        },
      },
    });
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: new AdapterRegistry({ adapters: { agy: fakeWorker } }),
      workdirPolicy,
      worktreeManager,
      defaultIsolation: 'none',
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      workdirPolicy,
      worktreeManager,
      defaultIsolation: 'none',
      notifier,
      progressEditThrottleMs: 0,
    });

    queue.start();
    try {
      // Switch legacy project to worktree isolation via /mode isolation:worktree.
      const modeRes = await queue.handleSlashCommand({
        commandName: 'mode',
        options: { isolation: 'worktree' },
        guildId: 'g1',
        channelId: '300000000000000001',
        userId: 'u1',
        interactionId: 'i1',
        interactionToken: 'tok1',
        applicationId: 'app1',
      });
      assert.match(modeRes.content, /isolation=`worktree`/);

      // Post in bound channel -> creates thread + isolated worktree.
      await queue.handleMessageCreate({
        messageId: 'm1',
        channelId: '300000000000000001',
        authorId: 'u1',
        content: 'Create worker-change.txt',
      });
      await queue.waitForIdle();

      const tasksAfter = store.listTasks(10);
      assert.equal(seenCwds.length, 1, `Expected 1 worker call; tasks=${JSON.stringify(tasksAfter)}`);
      assert.notEqual(path.resolve(seenCwds[0]), path.resolve(repoDir));
      assert.equal(fs.existsSync(path.join(repoDir, 'worker-change.txt')), false, 'Original repo must stay untouched');
      assert.equal(fs.existsSync(path.join(seenCwds[0], 'worker-change.txt')), true);
      assert.match(seenPrompts[0], /Worktree Isolation: ACTIVE/);

      const finished = editedCards.find((c) =>
        JSON.stringify(c).includes('Worktree Branch'),
      );
      assert.ok(finished, 'Finished Discord card must display Worktree Branch + Diff (--stat)');

      // /worktree list shows active worktree.
      const listRes = await queue.handleSlashCommand({
        commandName: 'worktree',
        options: { action: 'list' },
        guildId: 'g1',
        channelId: '300000000000000001',
        userId: 'u1',
        interactionId: 'i2',
        interactionToken: 'tok2',
        applicationId: 'app1',
      });
      assert.match(listRes.content, /Worktree đang mở.*1\/4/);
      assert.match(listRes.content, /<#400000000000000001> · 🟡 chưa lưu 1 file/);

      const activeWt = store.listWorktrees({ status: 'active' })[0];
      assert.ok(activeWt);

      // The list menu drives view and removal without typing IDs.
      const panel = (action: string, extra: { target?: string; values?: string[] } = {}) =>
        queue.handlePanelAction({
          scope: 'worktree',
          action,
          ...extra,
          channelId: '300000000000000001',
          userId: 'u1',
          interactionId: 'p1',
          interactionToken: 'ptok',
        });
      const picked = await panel('pick', { values: [activeWt.id] });
      assert.match(JSON.stringify(picked.updatedCard), new RegExp(`panel:worktree:remove:${activeWt.id}`));
      const warned = await panel('remove', { target: activeWt.id });
      assert.match(JSON.stringify(warned.updatedCard), new RegExp(`panel:worktree:force:${activeWt.id}`));
      assert.equal(store.countActiveWorktrees(), 1);
      const refreshed = await panel('cleanup');
      assert.match(JSON.stringify(refreshed.updatedCard), /Đã dọn 0, giữ lại 1/);

      // /worktree remove without confirm is rejected because worker-change.txt is untracked (dirty).
      const rejectRes = await queue.handleSlashCommand({
        commandName: 'worktree',
        options: { action: 'remove', target: activeWt.id },
        guildId: 'g1',
        channelId: '300000000000000001',
        userId: 'u1',
        interactionId: 'i3',
        interactionToken: 'tok3',
        applicationId: 'app1',
      });
      assert.match(rejectRes.content, /confirm:/);

      // /worktree remove WITH exact confirm succeeds and keeps branch by default.
      const okRes = await queue.handleSlashCommand({
        commandName: 'worktree',
        options: { action: 'remove', target: activeWt.id, confirm: activeWt.id },
        guildId: 'g1',
        channelId: '300000000000000001',
        userId: 'u1',
        interactionId: 'i4',
        interactionToken: 'tok4',
        applicationId: 'app1',
      });
      assert.match(okRes.content, /branch_deleted=false/);
      assert.equal(store.countActiveWorktrees(), 0);
    } finally {
      await queue.stop();
      store.close();
    }
  } finally {
    safeRm(base);
  }
});

test('SingleFlightTaskQueue falls back to isolation=none for non-git workdir when worktree is inherited', async () => {
  const base = makeTempDir('ta-wt-nongit-fallback-');
  const workspaces = path.join(base, 'workspaces');
  const wtRoot = path.join(workspaces, '.worktrees');
  const store = new AssistantStore({ dbPath: ':memory:' });

  try {
    fs.mkdirSync(workspaces, { recursive: true });
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      {
        THE_ASSISTANT_WORKTREE_ROOT: wtRoot,
        THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '4',
        THE_ASSISTANT_ISOLATION_DEFAULT: 'worktree',
      },
      workdirPolicy,
    );
    const worktreeManager = new WorktreeManager({ store, workdirPolicy, worktreePolicy });

    const seenCwds: string[] = [];
    const logs: Array<{ level: string; eventType: string; message: string }> = [];
    const fakeWorker: WorkerAdapter = {
      name: 'agy',
      async execute(task: WorkerTaskInput): Promise<WorkerExecutionResult> {
        seenCwds.push(task.cwd ?? '');
        return {
          adapter: 'agy',
          exitCode: 0,
          durationMs: 5,
          handoff: {
            schemaVersion: 1,
            source: 'agy',
            status: 'ok',
            summary: 'Completed without worktree',
            reply: 'Done.',
            touchedFiles: [],
            commands: [],
            actions: [],
            verifyStatus: 'PASS',
          },
        };
      },
    };

    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
      hitlNotifier: {
        async sendHandoffCard() {
          return { channelId: '500000000000000001', messageId: 'hitl_msg_nongit' };
        },
      },
    });
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: new AdapterRegistry({ adapters: { agy: fakeWorker } }),
      workdirPolicy,
      worktreeManager,
      defaultIsolation: 'worktree',
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      workdirPolicy,
      worktreeManager,
      defaultIsolation: 'worktree',
      onLog(level, eventType, message) {
        logs.push({ level, eventType, message });
      },
    });

    store.upsertProject({
      name: 'Workspace Root',
      discordChannelId: '500000000000000001',
      workdir: workspaces,
      isolationMode: 'worktree',
    });

    queue.start();
    try {
      const inheritedTask = queue.enqueueFromCommand({
        prompt: 'Analyze workspace structure',
        workdir: workspaces,
        mode: 'plan',
        source: 'discord',
        requestedBy: 'u1',
        channelId: '500000000000000001',
      });
      await queue.waitForIdle();

      const afterInherited = store.getTask(inheritedTask.id);
      assert.equal(afterInherited?.status, 'completed', `Expected completed; got ${JSON.stringify(afterInherited)}`);
      assert.equal(seenCwds.length, 1);
      assert.equal(path.resolve(seenCwds[0]), fs.realpathSync(workspaces));
      assert.equal(store.countActiveWorktrees(), 0);
      assert.ok(
        logs.some((l) => l.eventType === 'worktree_skipped_non_git'),
        `Expected worktree_skipped_non_git log; got ${JSON.stringify(logs)}`,
      );
    } finally {
      await queue.stop();
    }
  } finally {
    store.close();
    safeRm(base);
  }
});

test('SingleFlightTaskQueue still fails closed for explicit isolation=worktree on non-git workdir', async () => {
  const base = makeTempDir('ta-wt-nongit-explicit-');
  const workspaces = path.join(base, 'workspaces');
  const wtRoot = path.join(workspaces, '.worktrees');
  const store = new AssistantStore({ dbPath: ':memory:' });

  try {
    fs.mkdirSync(workspaces, { recursive: true });
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: wtRoot, THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '4' },
      workdirPolicy,
    );
    const worktreeManager = new WorktreeManager({ store, workdirPolicy, worktreePolicy });

    let called = 0;
    const fakeWorker: WorkerAdapter = {
      name: 'agy',
      async execute(): Promise<WorkerExecutionResult> {
        called += 1;
        return {
          adapter: 'agy',
          exitCode: 0,
          durationMs: 1,
          handoff: {
            schemaVersion: 1,
            source: 'agy',
            status: 'ok',
            summary: 'Should not run',
            reply: 'Should not run.',
            touchedFiles: [],
            commands: [],
            actions: [],
            verifyStatus: 'PASS',
          },
        };
      },
    };

    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
      hitlNotifier: {
        async sendHandoffCard() {
          return { channelId: '500000000000000002', messageId: 'hitl_msg_explicit' };
        },
      },
    });
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: new AdapterRegistry({ adapters: { agy: fakeWorker } }),
      workdirPolicy,
      worktreeManager,
      defaultIsolation: 'none',
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      workdirPolicy,
      worktreeManager,
      defaultIsolation: 'none',
    });

    queue.start();
    try {
      const explicitTask = queue.enqueueFromCommand({
        prompt: 'Require isolated worktree',
        workdir: workspaces,
        mode: 'plan',
        isolation: 'worktree',
        source: 'discord',
        requestedBy: 'u1',
        channelId: '500000000000000002',
      });
      await queue.waitForIdle();

      const afterExplicit = store.getTask(explicitTask.id);
      assert.equal(afterExplicit?.status, 'failed');
      assert.match(afterExplicit?.lastError ?? '', /Directory is not a valid git repository/);
      assert.equal(called, 0);
      assert.equal(store.countActiveWorktrees(), 0);
    } finally {
      await queue.stop();
    }
  } finally {
    store.close();
    safeRm(base);
  }
});

test('SingleFlightTaskQueue runs explicit isolation=worktree on a folder of git repos with a per-repo worktree instruction', async () => {
  const base = makeTempDir('ta-wt-nongit-explicit-');
  const workspaces = path.join(base, 'workspaces');
  const wtRoot = path.join(workspaces, '.worktrees');
  const store = new AssistantStore({ dbPath: ':memory:' });

  try {
    fs.mkdirSync(path.join(workspaces, 'app', '.git'), { recursive: true });
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: wtRoot, THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '4' },
      workdirPolicy,
    );
    const worktreeManager = new WorktreeManager({ store, workdirPolicy, worktreePolicy });

    let seenPrompt = '';
    const fakeWorker: WorkerAdapter = {
      name: 'agy',
      async execute(task): Promise<WorkerExecutionResult> {
        seenPrompt = task.prompt;
        return {
          adapter: 'agy',
          exitCode: 0,
          durationMs: 1,
          handoff: {
            schemaVersion: 1,
            source: 'agy',
            status: 'ok',
            summary: 'Should not run',
            reply: 'Should not run.',
            touchedFiles: [],
            commands: [],
            actions: [],
            verifyStatus: 'PASS',
          },
        };
      },
    };

    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
      hitlNotifier: {
        async sendHandoffCard() {
          return { channelId: '500000000000000002', messageId: 'hitl_msg_explicit' };
        },
      },
    });
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: new AdapterRegistry({ adapters: { agy: fakeWorker } }),
      workdirPolicy,
      worktreeManager,
      defaultIsolation: 'none',
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      workdirPolicy,
      worktreeManager,
      defaultIsolation: 'none',
    });

    queue.start();
    try {
      const explicitTask = queue.enqueueFromCommand({
        prompt: 'Require isolated worktree',
        workdir: workspaces,
        mode: 'turbo',
        isolation: 'worktree',
        source: 'discord',
        requestedBy: 'u1',
        channelId: '500000000000000002',
      });
      await queue.waitForIdle();

      const afterExplicit = store.getTask(explicitTask.id);
      assert.equal(afterExplicit?.status, 'completed', JSON.stringify(afterExplicit));
      assert.match(seenPrompt, /WORKTREE: the working directory is not a git repository/);
      assert.equal(store.countActiveWorktrees(), 0);
    } finally {
      await queue.stop();
    }
  } finally {
    store.close();
    safeRm(base);
  }
});

test('Worktree panel and commands protect .env, stale force clicks, detached HEAD, running/error states, and ambiguous threads', async () => {
  const base = makeTempDir('ta-wt-hardening-');
  const workspaces = path.join(base, 'workspaces');
  const repoDir = path.join(workspaces, 'repo');
  const wtRoot = path.join(workspaces, '.worktrees');
  const store = new AssistantStore({ dbPath: ':memory:' });
  let fakeNow = Date.UTC(2026, 11, 29, 0, 0, 0);

  try {
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, '.gitignore'), '.env\n', 'utf8');
    runGitSync(['add', '.gitignore'], repoDir);
    runGitSync(['commit', '-m', 'chore: ignore env'], repoDir);

    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: wtRoot, THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '10' },
      workdirPolicy,
    );
    const manager = new WorktreeManager({ store, workdirPolicy, worktreePolicy, nowFn: () => fakeNow });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
      hitlNotifier: {
        async sendHandoffCard() {
          return { channelId: '600000000000000001', messageId: 'hitl_hardening' };
        },
      },
    });
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: new AdapterRegistry({ adapters: {} }),
      workdirPolicy,
      worktreeManager: manager,
      defaultIsolation: 'none',
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      workdirPolicy,
      worktreeManager: manager,
      defaultIsolation: 'none',
    });

    const proj = store.upsertProject({ name: 'repo', discordChannelId: '600000000000000001', workdir: repoDir });
    const makeWt = (
      threadId: string,
      opts: { perHarnessWorktree?: boolean; harness?: 'agy' | 'claude' | 'codex'; taskId?: string } = {},
    ) => {
      store.upsertThread({ threadId, projectId: proj.id, title: `Thread ${threadId}` });
      return manager.prepareWorktree({
        repoWorkdir: repoDir,
        projectId: proj.id,
        projectName: 'repo',
        threadId,
        ...opts,
      });
    };
    const commitFile = (cwd: string, file: string) => {
      fs.writeFileSync(path.join(cwd, file), `${file}\n`, 'utf8');
      runGitSync(['add', file], cwd);
      runGitSync(['commit', '-m', `feat: ${file}`], cwd);
    };
    const panel = (action: string, extra: { target?: string; values?: string[] } = {}) =>
      queue.handlePanelAction({
        scope: 'worktree',
        action,
        ...extra,
        channelId: '600000000000000001',
        userId: 'u1',
        interactionId: 'p-h',
        interactionToken: 'ptok-h',
      });
    const slash = (channelId: string, options: Record<string, string>) =>
      queue.handleSlashCommand({
        commandName: 'worktree',
        options,
        guildId: 'g1',
        channelId,
        userId: 'u1',
        interactionId: 's-h',
        interactionToken: 'stok-h',
        applicationId: 'app1',
      });
    const extractForceTarget = (card: unknown): string => {
      const m = JSON.stringify(card).match(/panel:worktree:force:([^"]+)/);
      assert.ok(m, `Expected force button custom_id in ${JSON.stringify(card)}`);
      return m[1];
    };

    // 1. unmerged + ignored .env warns about BOTH and keeps .env on disk.
    const unmergedEnv = await makeWt('700000000000000001');
    commitFile(unmergedEnv.worktreePath, 'feat.txt');
    fs.writeFileSync(path.join(unmergedEnv.worktreePath, '.env'), 'SECRET_KEEP=1\n', 'utf8');
    const unmergedEnvWarn = await panel('remove', { target: unmergedEnv.worktreeId });
    assert.match(unmergedEnvWarn.updatedCard?.content ?? '', /commit chưa merge/i);
    assert.match(unmergedEnvWarn.updatedCard?.content ?? '', /\.env/);
    assert.equal(fs.readFileSync(path.join(unmergedEnv.worktreePath, '.env'), 'utf8'), 'SECRET_KEEP=1\n');
    assert.ok(store.getWorktree(unmergedEnv.worktreeId)?.status === 'active');

    // 2. Stale force button (state changed) and legacy force button (no token) re-prompt instead of deleting.
    const forceFlow = await makeWt('700000000000000002');
    commitFile(forceFlow.worktreePath, 'wip.txt');
    const firstWarn = await panel('remove', { target: forceFlow.worktreeId });
    const staleForceTarget = extractForceTarget(firstWarn.updatedCard);
    assert.ok(staleForceTarget.includes('@'));

    // Legacy tokenless force click must re-prompt.
    const legacyRes = await panel('force', { target: forceFlow.worktreeId });
    assert.match(legacyRes.updatedCard?.content ?? '', /đã thay đổi/);
    assert.equal(store.getWorktree(forceFlow.worktreeId)?.status, 'active');

    // Mutate worktree with an uncommitted file after the first warning.
    fs.writeFileSync(path.join(forceFlow.worktreePath, 'unsaved.txt'), 'draft\n', 'utf8');
    const staleRes = await panel('force', { target: staleForceTarget });
    assert.match(staleRes.updatedCard?.content ?? '', /đã thay đổi/);
    assert.match(staleRes.updatedCard?.content ?? '', /\.env/);
    assert.equal(fs.existsSync(path.join(forceFlow.worktreePath, 'unsaved.txt')), true);
    assert.equal(store.getWorktree(forceFlow.worktreeId)?.status, 'active');

    // Fresh token removes the worktree.
    const freshForceTarget = extractForceTarget(staleRes.updatedCard);
    assert.notEqual(freshForceTarget, staleForceTarget);
    const removedRes = await panel('force', { target: freshForceTarget });
    assert.match(removedRes.updatedCard?.content ?? '', /Đã xóa/);
    assert.equal(store.getWorktree(forceFlow.worktreeId)?.status, 'cleaned');

    // 3. /worktree remove with ONLY ignored .env requires confirm:<id>.
    const envOnly = await makeWt('700000000000000003');
    fs.writeFileSync(path.join(envOnly.worktreePath, '.env'), 'ONLY_ENV=1\n', 'utf8');
    const envOnlyInspect = await slash('700000000000000003', { action: 'inspect' });
    assert.match(envOnlyInspect.content, new RegExp(envOnly.worktreeId));
    const envOnlyReject = await slash('700000000000000003', { action: 'remove' });
    assert.match(envOnlyReject.content, /\.env/);
    assert.match(envOnlyReject.content, new RegExp(`confirm:${envOnly.worktreeId}`));
    assert.equal(fs.existsSync(path.join(envOnly.worktreePath, '.env')), true);
    const envOnlyOk = await slash('700000000000000003', { action: 'remove', confirm: envOnly.worktreeId });
    assert.match(envOnlyOk.content, /Removed worktree/);
    assert.equal(store.getWorktree(envOnly.worktreeId)?.status, 'cleaned');

    // 4. Thread with 2 active worktrees refuses to guess target for both inspect and remove.
    const multiA = await makeWt('700000000000000004', { perHarnessWorktree: true, harness: 'agy', taskId: 'task-multi-a' });
    commitFile(multiA.worktreePath, 'a.txt');
    const multiB = await makeWt('700000000000000004', { perHarnessWorktree: true, harness: 'claude', taskId: 'task-multi-b' });
    const multiInspect = await slash('700000000000000004', { action: 'inspect' });
    assert.match(multiInspect.content, new RegExp(multiA.worktreeId));
    assert.match(multiInspect.content, new RegExp(multiB.worktreeId));
    assert.match(multiInspect.content, /target:<id>/);
    const multiRemove = await slash('700000000000000004', { action: 'remove' });
    assert.match(multiRemove.content, new RegExp(multiA.worktreeId));
    assert.match(multiRemove.content, new RegExp(multiB.worktreeId));
    assert.equal(store.getWorktree(multiA.worktreeId)?.status, 'active');
    assert.equal(store.getWorktree(multiB.worktreeId)?.status, 'active');

    // 5. running and error states.
    const runningWt = await makeWt('700000000000000005');
    const runningTask = store.enqueueTask({
      prompt: 'long task',
      workdir: repoDir,
      source: 'test',
      requestedBy: 'u1',
      worktreeId: runningWt.worktreeId,
    });
    store.claimNextQueuedTask(runningTask.id);
    const runningEntry = await manager.readStatus(store.getWorktree(runningWt.worktreeId)!);
    assert.equal(runningEntry.state, 'running');
    const runningList = await slash('600000000000000001', { action: 'list' });
    assert.match(runningList.content, /🔵 đang chạy/);
    const runningPick = await panel('pick', { values: [runningWt.worktreeId] });
    assert.doesNotMatch(JSON.stringify(runningPick.updatedCard), /panel:worktree:(remove|force):/);
    const runningRemove = await panel('remove', { target: runningWt.worktreeId });
    assert.doesNotMatch(JSON.stringify(runningRemove.updatedCard), /panel:worktree:(remove|force):/);
    assert.equal(store.getWorktree(runningWt.worktreeId)?.status, 'active');

    const errorWt = await makeWt('700000000000000006');
    safeRm(errorWt.worktreePath);
    const errorEntry = await manager.readStatus(store.getWorktree(errorWt.worktreeId)!);
    assert.equal(errorEntry.state, 'error');
    const errorList = await slash('600000000000000001', { action: 'list' });
    assert.match(errorList.content, /❌ lỗi/);
    const errorWarn = await panel('remove', { target: errorWt.worktreeId });
    assert.match(errorWarn.updatedCard?.content ?? '', /Không đọc được trạng thái git/);
    assert.match(errorWarn.updatedCard?.content ?? '', /\.env/);
    assert.equal(store.getWorktree(errorWt.worktreeId)?.status, 'active');

    // 6. Detached HEAD commit is treated as unmerged (not done).
    const detachedWt = await makeWt('700000000000000007');
    runGitSync(['checkout', '--detach', 'HEAD'], detachedWt.worktreePath);
    commitFile(detachedWt.worktreePath, 'detached.txt');
    const detachedEntry = await manager.readStatus(store.getWorktree(detachedWt.worktreeId)!);
    assert.equal(detachedEntry.state, 'unmerged');
    assert.equal(detachedEntry.detachedHead, true);
    assert.equal(detachedEntry.unmergedCommits, 1);

    fakeNow += 2 * 3_600_000;
    const cleanup = await manager.cleanupWorktrees({ allClean: true });
    assert.equal(cleanup.removed.some((r) => r.id === detachedWt.worktreeId), false);
    assert.ok(cleanup.skippedDirtyOrUnmerged.some((s) => s.id === detachedWt.worktreeId));
    await assert.rejects(
      () => manager.removeWorktree({ target: detachedWt.worktreeId, force: false }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_DIRTY_OR_UNMERGED' && /detached HEAD/.test(err.message),
    );
    const detachedWarn = await panel('remove', { target: detachedWt.worktreeId });
    assert.match(detachedWarn.updatedCard?.content ?? '', /detached HEAD/);
    assert.equal(store.getWorktree(detachedWt.worktreeId)?.status, 'active');
  } finally {
    store.close();
    safeRm(base);
  }
});

test('createOrReuseWorktree resumes a kept branch even after 500+ newer worktree records', async () => {
  const base = makeTempDir('ta-wt-resume-500-');
  const workspaces = path.join(base, 'workspaces');
  const repoDir = path.join(workspaces, 'repo');
  const store = new AssistantStore({ dbPath: ':memory:' });
  const baseTime = Date.UTC(2026, 11, 20, 0, 0, 0);

  try {
    initGitRepo(repoDir);
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: path.join(workspaces, '.worktrees') },
      workdirPolicy,
    );
    const manager = new WorktreeManager({ store, workdirPolicy, worktreePolicy, nowFn: () => baseTime });
    const proj = store.upsertProject({ name: 'repo', discordChannelId: '800000000000000001', workdir: repoDir });
    const threadId = '800000000000000099';
    store.upsertThread({ threadId, projectId: proj.id, title: 'Old kept branch thread' });

    const initial = await manager.prepareWorktree({ repoWorkdir: repoDir, projectId: proj.id, projectName: 'repo', threadId });
    fs.writeFileSync(path.join(initial.worktreePath, 'kept.txt'), 'keep\n', 'utf8');
    runGitSync(['add', 'kept.txt'], initial.worktreePath);
    runGitSync(['commit', '-m', 'feat: keep'], initial.worktreePath);
    await manager.removeWorktree({ target: initial.worktreeId, force: true });

    for (let i = 0; i < 510; i++) {
      store.createWorktree({
        projectId: proj.id,
        repoWorkdir: fs.realpathSync(repoDir),
        worktreePath: path.join(workspaces, '.worktrees', 'repo', `hist-${i}`),
        branchName: `work/repo/t-hist-${i}`,
        baseRef: 'main',
        baseSha: initial.baseSha,
        status: 'cleaned',
        lastUsedAt: new Date(baseTime + (i + 1) * 1000).toISOString(),
      });
    }

    const resumed = await manager.prepareWorktree({ repoWorkdir: repoDir, projectId: proj.id, projectName: 'repo', threadId });
    assert.equal(resumed.branch, initial.branch);
    assert.equal(resumed.baseSha, initial.baseSha);
    assert.equal(fs.existsSync(path.join(resumed.worktreePath, 'kept.txt')), true);
  } finally {
    store.close();
    safeRm(base);
  }
});

test('Review round 2: combined remove warnings, content-hashed force token, cleanup label alignment, detached/switched/fail-closed merge checks, and reopen edge cases', async () => {
  const base = makeTempDir('ta-wt-r2-');
  const workspaces = path.join(base, 'workspaces');
  const repoDir = path.join(workspaces, 'repo');
  const wtRoot = path.join(workspaces, '.worktrees');
  const store = new AssistantStore({ dbPath: ':memory:' });
  let fakeNow = Date.UTC(2026, 11, 29, 0, 0, 0);

  try {
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, '.gitignore'), '.env\n.env.*\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'line1\n', 'utf8');
    runGitSync(['add', '.gitignore', 'app.txt'], repoDir);
    runGitSync(['commit', '-m', 'chore: seed repo'], repoDir);

    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: wtRoot, THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '12', THE_ASSISTANT_WORKTREE_TTL_HOURS: '24' },
      workdirPolicy,
    );
    const manager = new WorktreeManager({ store, workdirPolicy, worktreePolicy, nowFn: () => fakeNow });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
      hitlNotifier: {
        async sendHandoffCard() {
          return { channelId: '900000000000000001', messageId: 'hitl_r2' };
        },
      },
    });
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: new AdapterRegistry({ adapters: {} }),
      workdirPolicy,
      worktreeManager: manager,
      defaultIsolation: 'none',
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      workdirPolicy,
      worktreeManager: manager,
      defaultIsolation: 'none',
    });

    const proj = store.upsertProject({ name: 'repo', discordChannelId: '900000000000000001', workdir: repoDir });
    const makeWt = (
      threadId: string,
      opts: { perHarnessWorktree?: boolean; harness?: 'agy' | 'claude' | 'codex'; taskId?: string } = {},
    ) => {
      store.upsertThread({ threadId, projectId: proj.id, title: `Thread ${threadId}` });
      return manager.prepareWorktree({
        repoWorkdir: repoDir,
        projectId: proj.id,
        projectName: 'repo',
        threadId,
        ...opts,
      });
    };
    const commitFile = (cwd: string, file: string, body = `${file}\n`) => {
      fs.writeFileSync(path.join(cwd, file), body, 'utf8');
      runGitSync(['add', file], cwd);
      runGitSync(['commit', '-m', `feat: ${file}`], cwd);
    };
    const panel = (action: string, extra: { target?: string; values?: string[] } = {}) =>
      queue.handlePanelAction({
        scope: 'worktree',
        action,
        ...extra,
        channelId: '900000000000000001',
        userId: 'u1',
        interactionId: 'p-r2',
        interactionToken: 'ptok-r2',
      });
    const slash = (channelId: string, options: Record<string, string>) =>
      queue.handleSlashCommand({
        commandName: 'worktree',
        options,
        guildId: 'g1',
        channelId,
        userId: 'u1',
        interactionId: 's-r2',
        interactionToken: 'stok-r2',
        applicationId: 'app1',
      });
    const extractForceTarget = (card: unknown): string => {
      const m = JSON.stringify(card).match(/panel:worktree:force:([^"]+)/);
      assert.ok(m, `Expected force button custom_id in ${JSON.stringify(card)}`);
      assert.ok(m[0].length <= 100, `custom_id exceeds 100 chars: ${m[0]}`);
      return m[1];
    };

    // 1. `/worktree remove` with detached HEAD unmerged commit AND `.env` warns about BOTH.
    const detEnv = await makeWt('900000000000000011');
    runGitSync(['checkout', '--detach', 'HEAD'], detEnv.worktreePath);
    commitFile(detEnv.worktreePath, 'detached-env.txt');
    fs.writeFileSync(path.join(detEnv.worktreePath, '.env'), 'SECRET=1\n', 'utf8');
    const detEnvReject = await slash('900000000000000011', { action: 'remove' });
    assert.match(detEnvReject.content, /\.env/);
    assert.match(detEnvReject.content, /detached HEAD/);
    assert.match(detEnvReject.content, new RegExp(`confirm:${detEnv.worktreeId}`));
    assert.equal(fs.existsSync(path.join(detEnv.worktreePath, '.env')), true);

    // 2. Content-sensitive panel force token catches every mutation that keeps counts equal.
    const tokWt = await makeWt('900000000000000012');
    commitFile(tokWt.worktreePath, 'base-wip.txt', 'v1\n');
    fs.writeFileSync(path.join(tokWt.worktreePath, '.env'), 'A=1\n', 'utf8');
    fs.writeFileSync(path.join(tokWt.worktreePath, 'app.txt'), 'lineA\n', 'utf8');
    fs.mkdirSync(path.join(tokWt.worktreePath, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(tokWt.worktreePath, 'notes', 'one.txt'), '1\n', 'utf8');

    const getToken = async () => extractForceTarget((await panel('remove', { target: tokWt.worktreeId })).updatedCard);
    const t0 = await getToken();

    // (a) Add a second ignored file when `.env` already exists.
    fs.writeFileSync(path.join(tokWt.worktreePath, '.env.local'), 'B=2\n', 'utf8');
    const staleA = await panel('force', { target: t0 });
    assert.match(staleA.updatedCard?.content ?? '', /đã thay đổi/);
    const t1 = extractForceTarget(staleA.updatedCard);
    assert.notEqual(t1, t0);

    // (b) Add a file inside an already-untracked directory.
    fs.writeFileSync(path.join(tokWt.worktreePath, 'notes', 'two.txt'), '2\n', 'utf8');
    const staleB = await panel('force', { target: t1 });
    assert.match(staleB.updatedCard?.content ?? '', /đã thay đổi/);
    const t2 = extractForceTarget(staleB.updatedCard);
    assert.notEqual(t2, t1);

    // (c) Rewrite an already-modified tracked file with the exact same byte length.
    fs.writeFileSync(path.join(tokWt.worktreePath, 'app.txt'), 'lineB\n', 'utf8');
    const staleC = await panel('force', { target: t2 });
    assert.match(staleC.updatedCard?.content ?? '', /đã thay đổi/);
    const t3 = extractForceTarget(staleC.updatedCard);
    assert.notEqual(t3, t2);

    // (d) Amend the unmerged commit (ahead count stays 1, HEAD SHA changes).
    fs.writeFileSync(path.join(tokWt.worktreePath, 'base-wip.txt'), 'v2\n', 'utf8');
    runGitSync(['add', 'base-wip.txt'], tokWt.worktreePath);
    runGitSync(['commit', '--amend', '--no-edit'], tokWt.worktreePath);
    const staleD = await panel('force', { target: t3 });
    assert.match(staleD.updatedCard?.content ?? '', /đã thay đổi/);
    const t4 = extractForceTarget(staleD.updatedCard);
    assert.notEqual(t4, t3);

    // Fresh token removes cleanly.
    const removedTok = await panel('force', { target: t4 });
    assert.match(removedTok.updatedCard?.content ?? '', /Đã xóa/);
    assert.equal(store.getWorktree(tokWt.worktreeId)?.status, 'cleaned');

    // Clean up prior test worktrees before testing list label & cleanup button alignment.
    await manager.removeWorktree({ target: detEnv.worktreeId, force: true });

    // 3. List label & cleanup button match reality for ignored `.env` and missing directory.
    const envOnly = await makeWt('900000000000000013');
    fs.writeFileSync(path.join(envOnly.worktreePath, '.env'), 'KEEP_ENV=1\n', 'utf8');
    const missingDir = await makeWt('900000000000000014');
    safeRm(missingDir.worktreePath);

    const listEnv = await slash('900000000000000001', { action: 'list' });
    assert.match(listEnv.content, /🟡 xong \(còn file riêng\)/);
    assert.doesNotMatch(listEnv.content, /✅ xong/);
    assert.doesNotMatch(JSON.stringify(listEnv.components), /panel:worktree:cleanup/);

    // Panel cleanup (`allClean: true`) keeps missing-dir worktree AND `.env` worktree.
    fakeNow += 48 * 3_600_000;
    const allCleanRes = await manager.cleanupWorktrees({ allClean: true, force: false });
    assert.equal(allCleanRes.removed.length, 0);
    assert.ok(allCleanRes.errors.some((e) => e.id === missingDir.worktreeId));
    assert.equal(store.getWorktree(missingDir.worktreeId)?.status, 'active');
    assert.equal(fs.readFileSync(path.join(envOnly.worktreePath, '.env'), 'utf8'), 'KEEP_ENV=1\n');

    // Expired TTL cleanup (`force: false`) also preserves ignored `.env`.
    const ttlRes = await manager.cleanupWorktrees({ force: false });
    assert.equal(ttlRes.removed.some((r) => r.id === envOnly.worktreeId), false);
    assert.ok(ttlRes.skippedDirtyOrUnmerged.some((s) => s.id === envOnly.worktreeId));
    assert.equal(fs.readFileSync(path.join(envOnly.worktreePath, '.env'), 'utf8'), 'KEEP_ENV=1\n');

    // 4. Detached HEAD already merged while `record.branchName` still has unmerged commit.
    const detMergedBranchUnmerged = await makeWt('900000000000000015');
    commitFile(detMergedBranchUnmerged.worktreePath, 'branch-only.txt');
    runGitSync(['checkout', '--detach', detMergedBranchUnmerged.baseSha], detMergedBranchUnmerged.worktreePath);
    const branchUnmergedEntry = await manager.readStatus(store.getWorktree(detMergedBranchUnmerged.worktreeId)!);
    assert.equal(branchUnmergedEntry.state, 'unmerged');
    assert.equal(branchUnmergedEntry.detachedHead, true);
    assert.equal(branchUnmergedEntry.headMerged, true);
    assert.equal(branchUnmergedEntry.unmergedCommits, 1);
    await assert.rejects(
      () => manager.removeWorktree({ target: detMergedBranchUnmerged.worktreeId, force: false }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_DIRTY_OR_UNMERGED',
    );

    // 5. Fail-closed when `rev-list` fails while `refs/heads/<branch>` still exists (bad baseSha on detached HEAD).
    const failClosedWt = await makeWt('900000000000000016');
    runGitSync(['checkout', '--detach', failClosedWt.baseSha], failClosedWt.worktreePath);
    const badBaseRecord = { ...store.getWorktree(failClosedWt.worktreeId)!, baseSha: '0000000000000000000000000000000000000000' };
    const failClosedMerge = await (manager as unknown as {
      checkWorktreeMergeState: (p: string, r: typeof badBaseRecord, ahead: number) => Promise<{ merged: boolean; unmergedCommits: number }>;
    }).checkWorktreeMergeState(failClosedWt.worktreePath, badBaseRecord, 0);
    assert.equal(failClosedMerge.merged, false);
    assert.ok(failClosedMerge.unmergedCommits >= 1);

    // 6. Switched branch reports branch name (not "detached HEAD").
    const switchedWt = await makeWt('900000000000000017');
    runGitSync(['checkout', '-b', 'other-wip'], switchedWt.worktreePath);
    commitFile(switchedWt.worktreePath, 'switched.txt');
    const switchedEntry = await manager.readStatus(store.getWorktree(switchedWt.worktreeId)!);
    assert.equal(switchedEntry.state, 'unmerged');
    assert.equal(switchedEntry.detachedHead, false);
    assert.equal(switchedEntry.switchedBranch, 'other-wip');
    assert.equal(switchedEntry.unmergedCommits, 1);
    const switchedWarn = await panel('remove', { target: switchedWt.worktreeId });
    assert.match(switchedWarn.updatedCard?.content ?? '', /other-wip/);
    assert.doesNotMatch(switchedWarn.updatedCard?.content ?? '', /detached HEAD/);
    await assert.rejects(
      () => manager.removeWorktree({ target: switchedWt.worktreeId, force: false }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_DIRTY_OR_UNMERGED'
        && /other-wip/.test(err.message) && !/detached HEAD/.test(err.message),
    );

    // 7. Reopen edge cases: (a) older cleaned + live active record -> WORKTREE_BRANCH_CONFLICT.
    const liveReopen = await makeWt('900000000000000018', { perHarnessWorktree: true, harness: 'agy', taskId: 'reopen-live' });
    store.createWorktree({
      projectId: proj.id,
      repoWorkdir: fs.realpathSync(repoDir),
      worktreePath: path.join(wtRoot, 'repo', 'old-cleaned-copy'),
      branchName: liveReopen.branch,
      baseRef: 'main',
      baseSha: liveReopen.baseSha,
      status: 'cleaned',
      lastUsedAt: new Date(fakeNow + 1000).toISOString(),
    });
    await assert.rejects(
      () => makeWt('900000000000000018', { perHarnessWorktree: true, harness: 'agy', taskId: 'reopen-live' }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_BRANCH_CONFLICT',
    );

    // (b) perHarnessWorktree with deleted directory marks the lost active record orphaned (no duplicates).
    const lostHarness = await makeWt('900000000000000019', { perHarnessWorktree: true, harness: 'claude', taskId: 'reopen-lost' });
    safeRm(lostHarness.worktreePath);
    const resumedHarness = await makeWt('900000000000000019', { perHarnessWorktree: true, harness: 'claude', taskId: 'reopen-lost' });
    assert.equal(resumedHarness.branch, lostHarness.branch);
    assert.equal(store.getWorktree(lostHarness.worktreeId)?.status, 'orphaned');
    const activeOnThread = store.listActiveWorktreesForThread('900000000000000019');
    assert.deepEqual(activeOnThread.map((w) => w.id), [resumedHarness.worktreeId]);
  } finally {
    store.close();
    safeRm(base);
  }
});

test('Review round 3: fail-closed confirm fingerprint, real node_modules & disposable ignored paths, untracked file counts, 1h idle guard, redaction, >25 list cap, and rev-list fail-closed remove', async () => {
  const base = makeTempDir('ta-wt-r3-');
  const workspaces = path.join(base, 'workspaces');
  const repoDir = path.join(workspaces, 'repo');
  const wtRoot = path.join(workspaces, '.worktrees');
  const store = new AssistantStore({ dbPath: ':memory:' });
  let fakeNow = Date.UTC(2026, 11, 29, 0, 0, 0);

  try {
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, '.gitignore'), '.env\nnode_modules/\ndist/\n', 'utf8');
    runGitSync(['add', '.gitignore'], repoDir);
    runGitSync(['commit', '-m', 'chore: gitignore'], repoDir);

    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: wtRoot, THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '12' },
      workdirPolicy,
    );
    const manager = new WorktreeManager({ store, workdirPolicy, worktreePolicy, nowFn: () => fakeNow });
    const disposableManager = new WorktreeManager({
      store,
      workdirPolicy,
      worktreePolicy,
      disposableIgnoredPaths: ['dist', '.env', '../escape'],
      nowFn: () => fakeNow,
    });
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
      hitlNotifier: {
        async sendHandoffCard() {
          return { channelId: '910000000000000001', messageId: 'hitl_r3' };
        },
      },
    });
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: new AdapterRegistry({ adapters: {} }),
      workdirPolicy,
      worktreeManager: manager,
      defaultIsolation: 'none',
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      workdirPolicy,
      worktreeManager: manager,
      defaultIsolation: 'none',
    });

    const proj = store.upsertProject({ name: 'repo', discordChannelId: '910000000000000001', workdir: repoDir });
    const makeWt = (threadId: string) => {
      store.upsertThread({ threadId, projectId: proj.id, title: `Thread ${threadId}` });
      return manager.prepareWorktree({ repoWorkdir: repoDir, projectId: proj.id, projectName: 'repo', threadId });
    };
    const panel = (action: string, extra: { target?: string; values?: string[] } = {}) =>
      queue.handlePanelAction({
        scope: 'worktree',
        action,
        ...extra,
        channelId: '910000000000000001',
        userId: 'u1',
        interactionId: 'p-r3',
        interactionToken: 'ptok-r3',
      });
    const slash = (channelId: string, options: Record<string, string>) =>
      queue.handleSlashCommand({
        commandName: 'worktree',
        options,
        guildId: 'g1',
        channelId,
        userId: 'u1',
        interactionId: 's-r3',
        interactionToken: 'stok-r3',
        applicationId: 'app1',
      });
    const extractForceTarget = (card: unknown): string => {
      const m = JSON.stringify(card).match(/panel:worktree:force:([^"]+)/);
      assert.ok(m, `Expected force button custom_id in ${JSON.stringify(card)}`);
      return m[1];
    };

    // 1. Fail-closed when `git status` fails (e.g. maxBuffer overflow) during `force` click.
    const errStatusWt = await makeWt('910000000000000021');
    fs.writeFileSync(path.join(errStatusWt.worktreePath, 'wip.txt'), 'keep\n', 'utf8');
    const warnCard = await panel('remove', { target: errStatusWt.worktreeId });
    const validTarget = extractForceTarget(warnCard.updatedCard);

    const origRunGit = (manager as unknown as { runGit: (args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }> }).runGit.bind(manager);
    (manager as unknown as { runGit: (args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }> }).runGit = async (args: string[]) => {
      if (args.includes('--ignored=matching')) {
        return { exitCode: 1, stdout: '', stderr: 'stdout maxBuffer length exceeded' };
      }
      return origRunGit(args);
    };
    const fpOnFail = await manager.computeConfirmFingerprint(store.getWorktree(errStatusWt.worktreeId)!, {
      record: store.getWorktree(errStatusWt.worktreeId)!,
      state: 'dirty',
      changedFiles: 1,
      unmergedCommits: 0,
    });
    assert.equal(fpOnFail, null);
    const blockedForce = await panel('force', { target: validTarget });
    assert.match(blockedForce.updatedCard?.content ?? '', /Không thể xác minh/);
    assert.match(blockedForce.updatedCard?.content ?? '', /\/worktree remove target:/);
    assert.doesNotMatch(JSON.stringify(blockedForce.updatedCard), /panel:worktree:(remove|force):/);
    assert.equal(store.getWorktree(errStatusWt.worktreeId)?.status, 'active');
    (manager as unknown as { runGit: typeof origRunGit }).runGit = origRunGit;

    // 2. Real root + nested `node_modules` stay disposable; configured `disposableIgnoredPaths` allows `dist` but never `.env`.
    const nmWt = await makeWt('910000000000000022');
    fs.mkdirSync(path.join(nmWt.worktreePath, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(nmWt.worktreePath, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');
    fs.mkdirSync(path.join(nmWt.worktreePath, 'packages', 'a', 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(nmWt.worktreePath, 'packages', 'a', 'node_modules', 'pkg', 'index.js'), 'module.exports = 2;\n', 'utf8');
    const nmStatus = await manager.readStatus(store.getWorktree(nmWt.worktreeId)!);
    assert.equal(nmStatus.state, 'done');
    assert.equal(nmStatus.hasIgnoredFiles, false);
    const nmFp = await manager.computeConfirmFingerprint(store.getWorktree(nmWt.worktreeId)!, nmStatus);
    assert.ok(nmFp && /^[0-9a-f]{16}$/.test(nmFp));

    const distWt = await makeWt('910000000000000023');
    fs.mkdirSync(path.join(distWt.worktreePath, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(distWt.worktreePath, 'dist', 'bundle.js'), 'console.log(1);\n', 'utf8');
    assert.equal((await manager.readStatus(store.getWorktree(distWt.worktreeId)!)).hasIgnoredFiles, true);
    assert.equal((await disposableManager.readStatus(store.getWorktree(distWt.worktreeId)!)).hasIgnoredFiles, false);
    assert.equal(await disposableManager.hasNoLocalFiles(distWt.worktreePath), true);

    // Even if `.env` was passed to disposableIgnoredPaths, it is always sanitized out and protected.
    fs.writeFileSync(path.join(distWt.worktreePath, '.env'), 'SECRET=1\n', 'utf8');
    assert.equal((await disposableManager.readStatus(store.getWorktree(distWt.worktreeId)!)).hasIgnoredFiles, true);
    assert.equal(await disposableManager.hasNoLocalFiles(distWt.worktreePath), false);

    // 3. Untracked directory reports actual file count (not 1).
    const untrackedDirWt = await makeWt('910000000000000024');
    fs.mkdirSync(path.join(untrackedDirWt.worktreePath, 'newdir'), { recursive: true });
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(path.join(untrackedDirWt.worktreePath, 'newdir', `f${i}.txt`), `${i}\n`, 'utf8');
    }
    const untrackedStatus = await manager.readStatus(store.getWorktree(untrackedDirWt.worktreeId)!);
    assert.equal(untrackedStatus.state, 'dirty');
    assert.equal(untrackedStatus.changedFiles, 5);
    const listRes = await slash('910000000000000001', { action: 'list' });
    assert.match(listRes.content, /chưa lưu 5 file/);

    // 4. Panel one-click Xóa respects 1-hour idle guard on clean `done` worktrees.
    const recentDone = await makeWt('910000000000000025');
    const idleWarn = await panel('remove', { target: recentDone.worktreeId });
    assert.match(idleWarn.updatedCard?.content ?? '', /1 giờ/);
    assert.equal(store.getWorktree(recentDone.worktreeId)?.status, 'active');
    const idleForceTarget = extractForceTarget(idleWarn.updatedCard);
    const idleForced = await panel('force', { target: idleForceTarget });
    assert.match(idleForced.updatedCard?.content ?? '', /Đã xóa/);
    assert.equal(store.getWorktree(recentDone.worktreeId)?.status, 'cleaned');

    const oldDone = await makeWt('910000000000000026');
    fakeNow += 2 * 3_600_000;
    const oldRemoved = await panel('remove', { target: oldDone.worktreeId });
    assert.match(oldRemoved.updatedCard?.content ?? '', /Đã xóa/);
    assert.equal(store.getWorktree(oldDone.worktreeId)?.status, 'cleaned');

    // 5. List caps at 25 options with overflow notice; list & detail payloads redact secrets.
    const fakeToken = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz';
    const manyItems = Array.from({ length: 27 }, (_, i) => ({
      id: `wt_${String(i).padStart(12, '0')}`,
      projectName: i === 0 ? `proj-${fakeToken}` : `proj-${i}`,
      threadId: null,
      branch: i === 0 ? `work/proj/${fakeToken}` : `work/proj/t-${i}`,
      state: 'done' as const,
      changedFiles: 0,
      unmergedCommits: 0,
      taskPreview: i === 0 ? `debug ${fakeToken}` : `task ${i}`,
    }));
    const listPayload = buildWorktreeListPayload({ items: manyItems, max: 30 });
    const menuOptions = ((listPayload.components?.[0] as { components: Array<{ options: unknown[] }> }).components[0]).options;
    assert.equal(menuOptions.length, 25);
    assert.match(listPayload.content ?? '', /… còn 2 mục/);
    assert.doesNotMatch(JSON.stringify(listPayload), new RegExp(fakeToken));

    const detailPayload = buildWorktreeDetailPayload({
      item: manyItems[0],
      diffStat: `file with ${fakeToken}`,
      confirmWarning: `warn ${fakeToken}`,
    });
    assert.doesNotMatch(JSON.stringify(detailPayload), new RegExp(fakeToken));

    // 6. removeWorktree fails closed when `rev-list` fails (even with aheadCommits=0).
    const revFailWt = await makeWt('910000000000000027');
    fs.writeFileSync(path.join(revFailWt.worktreePath, 'commit.txt'), 'x\n', 'utf8');
    runGitSync(['add', 'commit.txt'], revFailWt.worktreePath);
    runGitSync(['commit', '-m', 'feat: unmerged'], revFailWt.worktreePath);
    const badSha = '0000000000000000000000000000000000000000';
    (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
      .prepare('UPDATE worktrees SET base_sha = ? WHERE id = ?')
      .run(badSha, revFailWt.worktreeId);
    await assert.rejects(
      () => manager.removeWorktree({ target: revFailWt.worktreeId, force: false }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_DIRTY_OR_UNMERGED',
    );
  } finally {
    store.close();
    safeRm(base);
  }
});

test('Review round 4: `.env` survives disposable folders and replaced links, confirm tokens fail closed past limits, and resume spares other worktrees', async () => {
  const base = makeTempDir('ca-wt-r4-');
  const workspaces = path.join(base, 'workspaces');
  const repoDir = path.join(workspaces, 'repo');
  const store = new AssistantStore({ dbPath: ':memory:' });

  try {
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, '.gitignore'), '.env\ndist/\n', 'utf8');
    runGitSync(['add', '.gitignore'], repoDir);
    runGitSync(['commit', '-m', 'chore: ignore'], repoDir);
    fs.writeFileSync(path.join(repoDir, '.env'), 'SHARED=1\n', 'utf8');

    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: path.join(workspaces, '.worktrees') },
      workdirPolicy,
    );
    const manager = new WorktreeManager({
      store, workdirPolicy, worktreePolicy, linkPaths: ['.env'], disposableIgnoredPaths: ['dist'],
    });

    // `.env` inside a configured disposable folder, which git reports as just `dist/`.
    const dist = await manager.prepareWorktree({ repoWorkdir: repoDir, taskId: 'dist' });
    fs.mkdirSync(path.join(dist.worktreePath, 'dist', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dist.worktreePath, 'dist', 'bundle.js'), '1\n', 'utf8');
    assert.equal(await manager.hasNoLocalFiles(dist.worktreePath), true);
    fs.writeFileSync(path.join(dist.worktreePath, 'dist', 'sub', '.env.local'), 'K=1\n', 'utf8');
    assert.equal(await manager.hasNoLocalFiles(dist.worktreePath), false);

    // A shared `.env` is disposable only while it is still the symlink.
    const linked = await manager.prepareWorktree({ repoWorkdir: repoDir, taskId: 'linked' });
    const envPath = path.join(linked.worktreePath, '.env');
    assert.equal(fs.lstatSync(envPath).isSymbolicLink(), true);
    assert.equal(await manager.hasNoLocalFiles(linked.worktreePath), true);
    fs.unlinkSync(envPath);
    fs.writeFileSync(envPath, 'OWN=1\n', 'utf8');
    assert.equal(await manager.hasNoLocalFiles(linked.worktreePath), false);
    await assert.rejects(
      () => manager.removeWorktree({ target: linked.worktreeId }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_DIRTY_OR_UNMERGED',
    );

    // A repo set to hide untracked files: clean worktrees stay removable, and unsaved files are still seen.
    const hidden = await manager.prepareWorktree({ repoWorkdir: repoDir, taskId: 'hidden' });
    runGitSync(['config', 'status.showUntrackedFiles', 'no'], repoDir);
    assert.equal(await manager.hasNoLocalFiles(hidden.worktreePath), true);
    fs.writeFileSync(path.join(hidden.worktreePath, 'draft.txt'), 'unsaved\n', 'utf8');
    assert.equal(await manager.hasNoLocalFiles(hidden.worktreePath), false);
    await assert.rejects(
      () => manager.removeWorktree({ target: hidden.worktreeId }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_DIRTY_OR_UNMERGED',
    );
    assert.equal(fs.existsSync(path.join(hidden.worktreePath, 'draft.txt')), true);
    runGitSync(['config', '--unset', 'status.showUntrackedFiles'], repoDir);

    // Too many files to stat: no token rather than one that misses changes.
    const big = await manager.prepareWorktree({ repoWorkdir: repoDir, taskId: 'big' });
    fs.mkdirSync(path.join(big.worktreePath, 'many'));
    for (let i = 0; i < 5_001; i += 1) fs.writeFileSync(path.join(big.worktreePath, 'many', `f${i}`), '');
    assert.equal(await manager.computeConfirmFingerprint(store.getWorktree(big.worktreeId)!), null);

    // Resuming a lost branch must not prune another missing worktree.
    const other = path.join(base, 'manual-wt');
    runGitSync(['worktree', 'add', '-b', 'manual', other], repoDir);
    fs.renameSync(other, `${other}-away`);
    fs.rmSync(big.worktreePath, { recursive: true, force: true });
    const resumed = await manager.prepareWorktree({ repoWorkdir: repoDir, taskId: 'big' });
    assert.equal(resumed.branch, big.branch);
    assert.match(runGitSync(['worktree', 'list', '--porcelain'], repoDir), /manual-wt/);
  } finally {
    store.close();
    safeRm(base);
  }
});

test('A worktree started from a side branch counts as merged once its work is in main', async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-merged-main-')));
  const workspaces = path.join(base, 'workspaces');
  const repoDir = path.join(workspaces, 'repo');
  const store = new AssistantStore({ dbPath: ':memory:' });
  try {
    initGitRepo(repoDir);
    runGitSync(['branch', '-M', 'main'], repoDir);
    runGitSync(['checkout', '-b', 'side'], repoDir);
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: path.join(workspaces, '.worktrees') },
      workdirPolicy,
    );
    const manager = new WorktreeManager({ store, workdirPolicy, worktreePolicy });
    const wt = await manager.prepareWorktree({ repoWorkdir: repoDir, taskId: 'side' });
    fs.writeFileSync(path.join(wt.worktreePath, 'work.txt'), 'w\n', 'utf8');
    runGitSync(['add', 'work.txt'], wt.worktreePath);
    runGitSync(['commit', '-m', 'feat: work'], wt.worktreePath);
    const state = async () => (await manager.readStatus(store.getWorktree(wt.worktreeId)!)).state;

    runGitSync(['checkout', 'main'], repoDir);
    assert.equal(await state(), 'unmerged');
    await assert.rejects(
      () => manager.removeWorktree({ target: wt.worktreeId }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_DIRTY_OR_UNMERGED',
    );

    runGitSync(['merge', '--ff-only', wt.branch], repoDir);
    assert.equal(await state(), 'done');
    // Still true while the main checkout is parked on another branch.
    runGitSync(['checkout', 'side'], repoDir);
    assert.equal(await state(), 'done');
    await manager.removeWorktree({ target: wt.worktreeId });
    assert.match(runGitSync(['log', '--format=%s', 'main'], repoDir), /feat: work/);
  } finally {
    store.close();
    safeRm(base);
  }
});

test('Discord task card says which worktree a turbo task uses, or why there is none', async () => {
  const base = makeTempDir('ta-wt-card-');
  const workspaces = path.join(base, 'workspaces');
  const store = new AssistantStore({ dbPath: ':memory:' });

  try {
    const repo = path.join(workspaces, 'app');
    const plain = path.join(workspaces, 'plain');
    initGitRepo(repo);
    fs.mkdirSync(plain, { recursive: true });
    const unborn = path.join(workspaces, 'unborn');
    initGitRepo(unborn, { withCommit: false });
    const many = path.join(workspaces, 'many');
    fs.mkdirSync(path.join(many, 'a', '.git'), { recursive: true });
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: path.join(workspaces, '.worktrees') },
      workdirPolicy,
    );
    const worktreeManager = new WorktreeManager({ store, workdirPolicy, worktreePolicy });
    const fakeWorker: WorkerAdapter = {
      name: 'agy',
      async execute(): Promise<WorkerExecutionResult> {
        return {
          adapter: 'agy',
          exitCode: 0,
          durationMs: 5,
          handoff: {
            schemaVersion: 1,
            source: 'agy',
            status: 'ok',
            summary: 'ok',
            reply: 'Done.',
            touchedFiles: [],
            commands: [],
            actions: [],
            verifyStatus: 'PASS',
          },
        };
      },
    };
    const orchestrator = new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate({ maxConsecutiveErrors: 2 }),
      hitlNotifier: {
        async sendHandoffCard() {
          return { channelId: '500000000000000001', messageId: 'hitl_msg_card' };
        },
      },
    });
    const engine = new TaskExecutionEngine({
      store,
      orchestrator,
      adapterRegistry: new AdapterRegistry({ adapters: { agy: fakeWorker } }),
      workdirPolicy,
      worktreeManager,
      agyCliBin: 'agy',
      skipBinaryExistsCheck: true,
    });
    type Card = { embeds: Array<{ title: string; fields: Array<{ name: string; value: string }> }> };
    const cards: Card[] = [];
    const queue = new SingleFlightTaskQueue({
      store,
      engine,
      workdirPolicy,
      worktreeManager,
      turboRequiresWorktree: 'auto',
      progressEditThrottleMs: 0,
      notifier: {
        async sendMessageToChannel(channelId) {
          return { channelId, messageId: 'card_1' };
        },
        async editChannelMessage(_channelId, _messageId, payload) {
          cards.push(payload as Card);
          return true;
        },
      },
    });

    const run = async (workdir: string, mode: 'plan' | 'turbo', isolation?: 'none' | 'worktree') => {
      cards.length = 0;
      const task = queue.enqueueFromCommand({
        prompt: 'Do it', workdir, mode, ...(isolation ? { isolation } : {}), source: 'discord', requestedBy: 'u1', channelId: '500000000000000001',
      });
      await queue.waitForIdle();
      assert.equal(store.getTask(task.id)?.status, 'completed');
      const field = (card: Card | undefined, name: string) => card?.embeds[0]?.fields.find((f) => f.name === name)?.value;
      const live = cards.filter((c) => c.embeds[0]?.title.startsWith('[TASK RUNNING]')).map((c) => field(c, 'Worktree'));
      const done = cards.find((c) => c.embeds[0]?.title.startsWith('[TASK COMPLETED]'));
      return { live: live.at(-1), done: field(done, 'Worktree'), branch: field(done, 'Worktree Branch') };
    };

    queue.start();
    try {
      const isolated = await run(repo, 'turbo');
      assert.match(isolated.live ?? '', /^✅ `[^`]+`/);
      assert.equal(isolated.done, undefined);
      assert.ok(isolated.branch);

      const direct = await run(plain, 'turbo');
      assert.equal(direct.live, '⚠️ Không, sửa trực tiếp `plain` (không phải repo git)');
      assert.equal(direct.done, direct.live);

      assert.equal((await run(repo, 'plan')).live, '➖ Không cần (chỉ đọc)');
      assert.equal((await run(unborn, 'turbo', 'none')).live, '⚠️ Không, sửa trực tiếp `unborn` (repo chưa có commit)');
      assert.match((await run(many, 'turbo', 'worktree')).live ?? '', /^⚠️ Thư mục có nhiều repo/);
    } finally {
      await queue.stop();
    }
  } finally {
    store.close();
    safeRm(base);
  }
});

test('Worktrees made outside the bot are registered, kept out of the limit, protected, and removed once finished', async () => {
  const base = makeTempDir('ta-wt-adopt-');
  const workspaces = path.join(base, 'workspaces');
  const wtRoot = path.join(workspaces, '.worktrees');
  const repoDir = path.join(workspaces, 'repo');
  const store = new AssistantStore({ dbPath: ':memory:' });
  let fakeNow = Date.now();

  try {
    initGitRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, '.gitignore'), '*.sqlite\n.env\n', 'utf8');
    runGitSync(['add', '.gitignore'], repoDir);
    runGitSync(['commit', '-m', 'chore: ignore'], repoDir);
    const proj = store.upsertProject({ name: 'Repo', discordChannelId: '100000000000000001', workdir: repoDir });
    const task = store.enqueueTask({ prompt: 'Many repos', workdir: workspaces, source: 'test', requestedBy: 'u1' });
    const workdirPolicy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: workspaces }, { requireDefaultWorkdir: true });
    const worktreePolicy = loadWorktreePolicy(
      { THE_ASSISTANT_WORKTREE_ROOT: wtRoot, THE_ASSISTANT_WORKTREE_MAX_ACTIVE: '1', THE_ASSISTANT_WORKTREE_TTL_HOURS: '72' },
      workdirPolicy,
    );
    const manager = new WorktreeManager({ store, workdirPolicy, worktreePolicy, nowFn: () => fakeNow });
    const add = (branch: string, ...dir: string[]): string => {
      const target = path.join(wtRoot, ...dir);
      runGitSync(['worktree', 'add', '-b', branch, target], repoDir);
      return target;
    };
    const commit = (dir: string, file: string): void => {
      fs.writeFileSync(path.join(dir, file), 'x\n', 'utf8');
      runGitSync(['add', file], dir);
      runGitSync(['commit', '-m', `feat: ${file}`], dir);
    };

    const finished = add('fix/finished', 'topic', 'repo');
    commit(finished, 'done.txt');
    runGitSync(['merge', '--ff-only', 'fix/finished'], repoDir);
    fs.mkdirSync(path.join(finished, 'data', 'memory'), { recursive: true });
    fs.writeFileSync(path.join(finished, 'data', 'memory', 'index.sqlite'), 'rebuildable', 'utf8');
    const unmerged = add('fix/unmerged', 'unmerged');
    commit(unmerged, 'wip.txt');
    const dirty = add('fix/dirty', 'dirty');
    fs.writeFileSync(path.join(dirty, 'README.md'), 'edit\n', 'utf8');
    const secret = add('fix/secret', 'secret');
    fs.writeFileSync(path.join(secret, '.env'), 'KEEP=1\n', 'utf8');
    const byAgent = add('ca/repo-task', `repo-${task.id}`);
    // Not manageable: no branch to keep the commits.
    runGitSync(['worktree', 'add', '--detach', path.join(wtRoot, 'detached')], repoDir);
    // Registered in git but invisible to this process, like another service's private /tmp.
    const elsewhere = path.join(base, 'elsewhere');
    runGitSync(['worktree', 'add', '-b', 'fix/elsewhere', elsewhere], repoDir);
    fs.renameSync(elsewhere, `${elsewhere}-hidden`);

    await manager.adoptWorktrees();
    await manager.adoptWorktrees(); // Refreshes, never duplicates.
    const record = (dir: string) => store.getWorktreeByPath(fs.realpathSync(dir))!;
    const records = [finished, unmerged, dirty, secret, byAgent].map(record);
    assert.equal(store.listWorktrees({ status: 'active' }).length, 5);
    assert.ok(records.every((rec) => rec.external && rec.projectId === proj.id && rec.threadId === null));
    assert.equal(record(byAgent).taskQueueId, task.id);
    assert.deepEqual(manager.surveyWorktrees(), { managedCount: 0, lostPaths: [], externalCount: 1 });
    const states = Object.fromEntries((await manager.listStatuses()).map((e) => [e.record.branchName, e.state]));
    assert.deepEqual(states, {
      'fix/finished': 'done', 'fix/unmerged': 'unmerged', 'fix/dirty': 'dirty', 'fix/secret': 'done', 'ca/repo-task': 'done',
    });

    // Five external worktrees leave the only slot free, and a lost record comes back as the bot's own.
    const own = await manager.prepareWorktree({ repoWorkdir: repoDir, projectId: proj.id, projectName: proj.name, taskId: 'own' });
    store.updateWorktree(own.worktreeId, { status: 'orphaned' });
    await manager.adoptWorktrees();
    const restored = store.getWorktree(own.worktreeId);
    assert.equal(restored?.status, 'active');
    assert.equal(restored?.external, false);
    assert.equal(manager.surveyWorktrees().managedCount, 1);

    // Nothing is old enough yet.
    assert.deepEqual((await manager.sweepWorktrees()).removed, []);

    // A full limit never takes a finished external worktree: that would free no slot.
    fakeNow += 2 * 3_600_000;
    fs.writeFileSync(path.join(own.worktreePath, 'wip.txt'), 'wip\n', 'utf8');
    await assert.rejects(
      () => manager.prepareWorktree({ repoWorkdir: repoDir, projectId: proj.id, projectName: proj.name, taskId: 'full' }),
      (err: unknown) => err instanceof WorktreeError && err.code === 'WORKTREE_QUOTA_EXCEEDED',
    );
    assert.ok([finished, byAgent].every((dir) => fs.existsSync(dir)));
    fs.rmSync(path.join(own.worktreePath, 'wip.txt'));

    fakeNow += 73 * 3_600_000;
    store.claimNextQueuedTask(task.id);
    const swept = await manager.sweepWorktrees();
    assert.deepEqual(swept.removed.map((r) => r.branch).sort(), ['fix/finished', own.branch].sort());
    assert.deepEqual(swept.skippedInUse.map((s) => s.branch), ['ca/repo-task']);
    assert.ok([unmerged, dirty, secret, byAgent].every((dir) => fs.existsSync(dir)));
    assert.equal(fs.readFileSync(path.join(secret, '.env'), 'utf8'), 'KEEP=1\n');
    assert.match(runGitSync(['worktree', 'list'], repoDir), /fix\/elsewhere/);

    // A directory someone deleted leaves the list.
    fs.rmSync(dirty, { recursive: true });
    await manager.adoptWorktrees();
    assert.equal(store.listWorktrees({ status: 'active' }).some((rec) => rec.branchName === 'fix/dirty'), false);

    const card = buildWorktreeListPayload({
      items: [{ id: 'wt_1', projectName: 'Repo', threadId: null, branch: 'fix/x', state: 'done', changedFiles: 0, unmergedCommits: 0, external: true }],
      max: 20,
    }).content ?? '';
    assert.match(card, /\(0\/20\)/);
    assert.match(card, /tạo ngoài/);
  } finally {
    store.close();
    safeRm(base);
  }
});
