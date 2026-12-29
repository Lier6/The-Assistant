/** Which project a task, a lesson or a skill candidate came from. Only recorded facts, never keyword matching. */
import fs from 'node:fs';
import path from 'node:path';
import type { AssistantStore, ProjectRecord, TaskQueueRecord, WorktreeRecord } from '../store/sqlite-store.ts';

function toSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function pathKey(raw: string): string {
  const abs = path.resolve(raw.trim());
  let real = abs;
  try {
    real = fs.realpathSync(abs);
  } catch {
    // Removed worktrees and unmounted projects still compare by their recorded path.
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function lastSegment(raw: string): string {
  return raw.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
}

export function projectScopeSlug(project: Pick<ProjectRecord, 'id' | 'name'>): string {
  return toSlug(project.name) || toSlug(project.id);
}

/** Memory scope used both when saving a lesson and when recalling lessons for a project. */
export function projectMemoryScope(project: Pick<ProjectRecord, 'id' | 'name'>): string {
  return `project:${projectScopeSlug(project)}`;
}

function isInsideDir(target: string, root: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target.startsWith(prefix);
}

export function findProjectByWorkdir(
  store: AssistantStore,
  workdir: string,
  preferredProjectId?: string,
): ProjectRecord | null {
  if (!workdir.trim()) return null;
  const target = pathKey(workdir);
  let best: ProjectRecord | null = null;
  let bestLen = -1;
  for (const p of store.listProjects(100)) {
    const root = pathKey(p.workdir);
    if (!isInsideDir(target, root)) continue;
    if (root.length > bestLen || (root.length === bestLen && preferredProjectId && p.id === preferredProjectId)) {
      best = p;
      bestLen = root.length;
    }
  }
  return best;
}

function findWorktreeContaining(store: AssistantStore, dir: string): WorktreeRecord | null {
  const target = pathKey(dir);
  let best: WorktreeRecord | null = null;
  let bestLen = -1;
  for (const wt of store.listWorktrees({ limit: 1000 })) {
    const root = pathKey(wt.worktreePath);
    if (!isInsideDir(target, root)) continue;
    if (root.length > bestLen) {
      best = wt;
      bestLen = root.length;
    }
  }
  return best;
}

function projectOfWorktree(
  store: AssistantStore,
  wt: WorktreeRecord,
  preferredProjectId?: string,
): ProjectRecord | null {
  return (wt.projectId ? store.getProject(wt.projectId) : null)
    ?? findProjectByWorkdir(store, wt.repoWorkdir, preferredProjectId);
}

/** Project that owns a directory, seeing through git worktrees to the repo they were made from. */
export function findProjectByDirectory(
  store: AssistantStore,
  dir: string,
  preferredProjectId?: string,
): ProjectRecord | null {
  if (!dir.trim()) return null;
  const wt = findWorktreeContaining(store, dir);
  if (wt) return projectOfWorktree(store, wt, preferredProjectId);
  return findProjectByWorkdir(store, dir, preferredProjectId);
}

/** The directory the task ran in decides; the channel only breaks ties or fills in for unbound folders. */
export function resolveTaskProject(store: AssistantStore, task: TaskQueueRecord): ProjectRecord | null {
  const thread = task.threadId ? store.getThread(task.threadId) : null;
  const byChannel = thread
    ? store.getProject(thread.projectId)
    : (task.channelId ? store.getProjectByChannelId(task.channelId) : null);
  return findProjectByDirectory(store, task.workdir, byChannel?.id) ?? byChannel;
}

export function resolveRunOrigin(
  store: AssistantStore,
  runId: string,
  cwd?: string,
): { project: ProjectRecord | null; scope?: string } {
  const task = store.getTaskByRunId(runId);
  const project = (task ? resolveTaskProject(store, task) : null) ?? (cwd ? findProjectByDirectory(store, cwd) : null);
  if (project) return { project, scope: projectMemoryScope(project) };
  const dir = cwd ?? task?.workdir;
  if (!dir) return { project: null };
  // Unbound folder: keep its own name, but never the name of a throwaway worktree folder.
  const slug = toSlug(lastSegment(findWorktreeContaining(store, dir)?.repoWorkdir ?? dir));
  return { project: null, ...(slug ? { scope: `project:${slug}` } : {}) };
}

export interface CandidateOrigin {
  project: ProjectRecord | null;
  /** Set when the scope is a worktree folder name saved by older versions. */
  worktreeScope?: { from: string; to: string };
}

function resolveScope(store: AssistantStore, scope: string | undefined): CandidateOrigin {
  const slug = scope?.trim().toLowerCase().replace(/^project:/, '') ?? '';
  if (!slug || slug === 'global') return { project: null };

  const worktrees = store.listWorktrees({ limit: 1000 }).filter((wt) => toSlug(lastSegment(wt.worktreePath)) === slug);
  if (worktrees.length > 0) {
    const owners = new Map(worktrees.map((wt) => {
      const project = projectOfWorktree(store, wt);
      return [project?.id ?? wt.repoWorkdir, { project, name: project ? projectScopeSlug(project) : toSlug(lastSegment(wt.repoWorkdir)) }];
    }));
    if (owners.size !== 1) return { project: null };
    const [owner] = owners.values();
    return { project: owner!.project, ...(owner!.name ? { worktreeScope: { from: slug, to: owner!.name } } : {}) };
  }

  // Older lessons used the folder name, newer ones the project name.
  const matches = store.listProjects(100).filter(
    (p) => projectScopeSlug(p) === slug || toSlug(lastSegment(p.workdir)) === slug,
  );
  return { project: matches.length === 1 ? matches[0]! : null };
}

export function resolveCandidateOrigin(
  store: AssistantStore,
  candidate: { scope?: string; sourceLessonIds?: readonly string[] },
): CandidateOrigin {
  const byScope = resolveScope(store, candidate.scope);
  const lessonIds = candidate.sourceLessonIds ?? [];
  const recorded = store.getLessonProjects(lessonIds);
  const projectIds = new Set(recorded.values());
  if (byScope.project) projectIds.add(byScope.project.id);
  if (projectIds.size > 1) return { ...byScope, project: null };
  if (byScope.project) return byScope;
  const allRecorded = lessonIds.length > 0 && lessonIds.every((id) => recorded.has(id));
  return { ...byScope, project: allRecorded ? store.getProject([...projectIds][0]!) : null };
}
