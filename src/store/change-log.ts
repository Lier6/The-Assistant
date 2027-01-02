/**
 * Reports every change of the bot's state, whichever code made it, through triggers of this
 * connection only. Nothing is added to the database file.
 */
import type { DatabaseSync } from 'node:sqlite';
import { redactSecrets } from '../policy/redact.ts';

export type ChangeReport = (
  level: 'info' | 'warn' | 'error',
  eventType: string,
  message: string,
  runId?: string,
) => void;

interface WatchedTable {
  table: string;
  event: string;
  key: string;
  /** An update is reported when one of these changes. */
  changes: readonly string[];
  /** Shown with each line when not empty. */
  show: readonly string[];
}

const WATCHED: readonly WatchedTable[] = [
  {
    table: 'task_queue', event: 'task_status', key: 'id', changes: ['status', 'resume_after_ms'],
    show: ['source', 'requested_by', 'thread_id', 'run_id', 'mode', 'requested_tier', 'harness', 'preferred_model', 'result_summary', 'last_error', 'prompt'],
  },
  { table: 'runs', event: 'run_status', key: 'id', changes: ['status'], show: ['worker_name', 'last_error'] },
  { table: 'handoffs', event: 'run_result', key: 'run_id', changes: [], show: ['decision', 'reasons_json', 'payload_json'] },
  { table: 'hitl_queue', event: 'approval', key: 'id', changes: ['status'], show: ['run_id', 'reason', 'decided_by', 'decision_note'] },
  { table: 'proposals', event: 'proposal', key: 'id', changes: ['status', 'decision_note'], show: ['kind', 'title', 'source', 'decided_by'] },
  { table: 'worktrees', event: 'worktree', key: 'id', changes: ['status', 'pr_number'], show: ['branch_name', 'worktree_path', 'thread_id'] },
  {
    table: 'projects', event: 'project', key: 'id',
    changes: ['name', 'discord_channel_id', 'workdir', 'busy_input_mode', 'default_mode', 'default_tier', 'isolation_mode', 'default_harness', 'preferred_model', 'split_strategy'],
    show: [],
  },
  { table: 'threads', event: 'thread', key: 'thread_id', changes: ['status', 'title', 'compacted_at', 'conversations_json'], show: ['project_id'] },
  { table: 'daemon_state', event: 'state', key: 'key', changes: ['value'], show: [] },
  { table: 'group_cooldowns', event: 'model_cooldown', key: 'group_id', changes: ['cooldown_until_ms'], show: ['reason', 'reset_hint'] },
  { table: 'lesson_projects', event: 'lesson_project', key: 'lesson_id', changes: ['project_id'], show: [] },
];

const MAX_VALUE_CHARS = 200;

function clip(value: unknown): string {
  // Redacted first, so that no secret is cut into something the filter does not know.
  const text = redactSecrets(String(value).slice(0, 20_000)).replace(/\s+/g, ' ').trim();
  return text.length > MAX_VALUE_CHARS ? `${text.slice(0, MAX_VALUE_CHARS)}…` : text;
}

/** The parts of a worker's answer that say what it did. */
function describeHandoff(json: string): string {
  try {
    const p = JSON.parse(json) as Record<string, unknown>;
    return ['error', 'status', 'verifyStatus', 'verifySummary', 'touchedFiles', 'commands', 'summary']
      .flatMap((key) => {
        const value = Array.isArray(p[key]) ? (p[key] as unknown[]).join('; ') : p[key];
        return value ? [`${key}=${clip(value)}`] : [];
      })
      .join(' ');
  } catch {
    return '';
  }
}

export function watchChanges(db: DatabaseSync, report: ChangeReport): void {
  const safely = (fn: () => void): null => {
    try {
      fn();
    } catch {
      // An error here would undo the change being reported.
    }
    return null;
  };

  db.function('report_log', { varargs: true }, (...args) => safely(() => {
    const [level, eventType, message, runId] = args as [string, string, string, string | null];
    report(level as 'info' | 'warn' | 'error', eventType, message, runId ?? undefined);
  }));
  db.exec(`CREATE TEMP TRIGGER report_event_logs AFTER INSERT ON main.event_logs
           BEGIN SELECT report_log(new.level, new.event_type, new.message, new.run_id); END;`);

  db.function('report_change', { varargs: true }, (...args) => safely(() => {
    const [index, op, key, ...values] = args as [number, string, string, ...unknown[]];
    const { event, changes, show } = WATCHED[index]!;
    const before = values.slice(0, changes.length);
    const after = values.slice(changes.length, changes.length * 2);
    const parts = changes.flatMap((name, i) => {
      if (op === 'updated') return before[i] === after[i] ? [] : [`${name}=${clip(before[i] ?? '-')} → ${clip(after[i] ?? '-')}`];
      return after[i] === null ? [] : [`${name}=${clip(after[i])}`];
    });
    show.forEach((name, i) => {
      const value = values[changes.length * 2 + i];
      if (value === null || value === '' || value === '[]') return;
      parts.push(name === 'payload_json' ? describeHandoff(String(value)) : `${name}=${clip(value)}`);
    });
    report('info', event, `${key} ${op}: ${parts.join(' ')}`);
  }));
  WATCHED.forEach(({ table, key, changes, show }, index) => {
    const call = (op: string, row: 'new' | 'old'): string => {
      const before = changes.map((c) => (op === 'updated' ? `old.${c}` : 'NULL'));
      const args = [index, `'${op}'`, `${row}.${key}`, ...before, ...changes.map((c) => `${row}.${c}`), ...show.map((c) => `${row}.${c}`)];
      return `BEGIN SELECT report_change(${args.join(', ')}); END;`;
    };
    db.exec(`CREATE TEMP TRIGGER report_${table}_insert AFTER INSERT ON main.${table} ${call('added', 'new')}`);
    db.exec(`CREATE TEMP TRIGGER report_${table}_delete AFTER DELETE ON main.${table} ${call('removed', 'old')}`);
    if (changes.length > 0) {
      db.exec(`CREATE TEMP TRIGGER report_${table}_update AFTER UPDATE ON main.${table}
               WHEN ${changes.map((c) => `old.${c} IS NOT new.${c}`).join(' OR ')} ${call('updated', 'new')}`);
    }
  });
}
