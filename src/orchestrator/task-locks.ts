import fs from 'node:fs';
import path from 'node:path';
import type { IsolationMode } from '../policy/worktree.ts';

/** What a task needs exclusive use of while it runs. */
export interface TaskLock {
  /** Run alone (radar pipelines share proposal state across steps). */
  exclusive: boolean;
  /** Turns of one thread share a CLI conversation, so they never overlap. */
  threadId: string | null;
  /** Checkout the worker writes into when it is not isolated; null for worktree tasks. */
  dir: string | null;
}

export function buildTaskLock(input: {
  threadId: string | null;
  workdir: string;
  isolation: IsolationMode;
  source: string;
}): TaskLock {
  const exclusive = input.source.startsWith('hot_repo') || input.source.startsWith('hot-repo');
  let dir: string | null = null;
  if (input.isolation !== 'worktree') {
    try {
      dir = fs.realpathSync(input.workdir);
    } catch {
      dir = path.resolve(input.workdir);
    }
  }
  const isParallelIsolated =
    input.isolation === 'worktree'
    && (input.source === 'discord:fanout' || input.source === 'discord:subtask');
  return { exclusive, threadId: isParallelIsolated ? null : input.threadId, dir };
}

export function overlaps(a: string, b: string): boolean {
  const rel = path.relative(a, b);
  const back = path.relative(b, a);
  const inside = (r: string) => r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
  return inside(rel) || inside(back);
}

export function locksConflict(a: TaskLock, b: TaskLock): boolean {
  if (a.exclusive || b.exclusive) return true;
  if (a.threadId && a.threadId === b.threadId) return true;
  return Boolean(a.dir && b.dir && overlaps(a.dir, b.dir));
}
