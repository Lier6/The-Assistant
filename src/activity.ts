/**
 * Lines about what the bot does that no event log covers: Discord calls, programs it starts, steps of
 * a CLI. They go to the service log only, not to the database, so they never count as a problem.
 */
import type { ChildProcess } from 'node:child_process';
import diagnosticsChannel from 'node:diagnostics_channel';
import { redactSecrets } from './policy/redact.ts';

export type ActivitySink = (eventType: string, message: string) => void;

const MAX_LINE_CHARS = 800;
const MAX_ARG_CHARS = 120;
let sink: ActivitySink | null = null;

const oneLine = (text: string, max: number): string => {
  // Cut before redacting only to bound the work; the second cut is far inside the first.
  const clean = redactSecrets(text.slice(0, max * 8))
    // A signed review link opens the diff for whoever has it.
    .replace(/(\/r\/[^/\s]+\/)[0-9a-f]{32}/g, '$1***')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};

/** Writes one line. Never throws: a log must not break what it reports. */
export function logActivity(eventType: string, message: string): void {
  if (!sink) return;
  try {
    sink(eventType, oneLine(message, MAX_LINE_CHARS));
  } catch {
    // Nowhere left to report it.
  }
}

/** One line per finished program; its output is not included. */
function onChildProcess(message: unknown): void {
  const child = (message as { process: ChildProcess }).process;
  const startedAt = Date.now();
  let done = false;
  const report = (result: string): void => {
    if (done) return;
    done = true;
    const command = (child.spawnargs ?? []).map((arg) => oneLine(arg, MAX_ARG_CHARS)).join(' ');
    logActivity('program_run', `${result} ${Date.now() - startedAt}ms: ${command}`);
  };
  child.once('exit', (code, signal) => report(signal ? `killed=${signal}` : `exit=${code}`));
  child.once('error', (err) => report(`not started (${err.message})`));
}

/** Sends activity to `next` until the returned function is called. */
export function startActivityLog(next: ActivitySink): () => void {
  if (!sink) diagnosticsChannel.subscribe('child_process', onChildProcess);
  sink = next;
  return () => {
    if (sink !== next) return;
    sink = null;
    diagnosticsChannel.unsubscribe('child_process', onChildProcess);
  };
}

const TEXT_KEYS = new Set(['content', 'title', 'description', 'message', 'reason', 'name', 'label']);

/** The readable text of a Discord message or card, in order. */
export function payloadText(payload: unknown, depth = 0): string {
  if (typeof payload === 'string') return payload;
  if (!payload || typeof payload !== 'object' || depth > 8) return '';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (typeof value === 'string') {
      if (TEXT_KEYS.has(key) && value.trim()) parts.push(value);
    } else {
      const text = payloadText(value, depth + 1);
      if (text) parts.push(text);
    }
  }
  return parts.join(' | ');
}

const TARGET_KEYS = [
  /^(command|cmd|command_?line)$/i,
  /^(target_?|absolute_?|file_?|notebook_?)?(path|file)$/i,
  /^(pattern|query|url|skill|description)$/i,
];

/** What a CLI tool was pointed at: its command, file or query, without file contents. */
export function toolTarget(input: unknown): string {
  if (!input || typeof input !== 'object') return typeof input === 'string' ? input : '';
  const rec = input as Record<string, unknown>;
  for (const names of TARGET_KEYS) {
    const found = Object.entries(rec).find(([key, value]) => typeof value === 'string' && value && names.test(key));
    if (found) return found[1] as string;
  }
  const nested = rec.input ?? rec.args ?? rec.arguments ?? rec.parameters;
  if (nested) return toolTarget(nested);
  return Object.keys(rec).filter((key) => !/^(name|type|id|status)$/.test(key)).join(', ');
}
