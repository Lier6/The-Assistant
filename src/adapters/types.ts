import { spawn, spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { redactSecrets } from '../policy/redact.ts';

export type AdapterErrorCode =
  | 'INVALID_JSON'
  | 'INVALID_INPUT'
  | 'CLI_FAILED'
  | 'MISSING_CONFIG'
  | 'NOT_IMPLEMENTED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'RATE_LIMITED'
  | 'QUOTA_EXHAUSTED'
  | 'USAGE_THRESHOLD'
  | 'AUTH_REQUIRED';

export type CooldownSignalReason = '429_rate_limit' | 'quota_exhausted' | 'usage_threshold';

export interface CooldownSignal {
  groupId: string;
  provider: string;
  reason: CooldownSignalReason;
  cooldownUntilMs: number;
  resetHint: string | null;
  bucket?: string;
  remainingPercent?: number;
  usedPercent?: number;
}

export interface WorkerUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number | null;
  model?: string;
}

export class AdapterError extends Error {
  /** Token/cost consumed before the failure, when the CLI reported it. */
  usage?: WorkerUsage;

  readonly code: AdapterErrorCode;
  readonly exitCode?: number;
  readonly cooldown?: CooldownSignal;

  constructor(
    code: AdapterErrorCode,
    message: string,
    exitCode?: number,
    cooldown?: CooldownSignal,
  ) {
    super(redactSecrets(message));
    this.name = 'AdapterError';
    this.code = code;
    this.exitCode = exitCode;
    this.cooldown = cooldown;
  }
}

export type WorkerActionKind = 'read' | 'edit' | 'create' | 'delete' | 'command' | 'git' | 'other';

export interface WorkerAction {
  kind: WorkerActionKind;
  target?: string;
  command?: string;
  detail?: string;
}

export interface WorkerLessonCandidate {
  title: string;
  content: string;
  tags?: string[];
  verified?: boolean;
  scope?: string;
}

export interface WorkerHandoff {
  schemaVersion: number;
  source: string;
  status: 'ok' | 'error' | 'blocked';
  summary: string;
  reply?: string;
  touchedFiles: string[];
  commands: string[];
  actions: WorkerAction[];
  lessons?: WorkerLessonCandidate[];
  lessonProposals?: WorkerLessonCandidate[];
  habitProposals?: string[];
  memoryProposals?: string[];
  /** Opening words of the project notes that helped with the task. */
  usedNotes?: string[];
  targetBranch?: string;
  verifyStatus: 'PASS' | 'FAIL' | 'SKIPPED' | 'UNKNOWN';
  verifySummary?: string;
  /** Outcome of an auto-review; other tasks do not set it. */
  verdict?: 'PASS' | 'FAIL';
  done?: boolean;
  nextStep?: string;
  raw?: unknown;
}

export interface UntrustedTaskInput {
  label: string;
  source: string;
  content: string;
}

export interface WorkerTaskInput {
  runId: string;
  prompt: string;
  cwd?: string;
  extraDirs?: readonly string[];
  tier?: 'fast' | 'low' | 'medium' | 'high';
  model?: string;
  groupId?: string;
  effort?: string;
  mode?: 'plan' | 'auto' | 'accept-edits' | 'turbo';
  allowEdits?: boolean;
  conversationId?: string;
  disableSlashCommands?: boolean;
  usageBuckets?: readonly string[];
  untrustedInputs?: readonly UntrustedTaskInput[];
  contextBlock?: string;
  conversational?: boolean;
  allowPlainTextChatFallback?: boolean;
  /** `full` also names the command or file; for the log, not for the card. */
  onProgress?: (detail: string, full?: string) => void;
  worktreeBranch?: string;
  skipPromptEnvelope?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  metadata?: Record<string, unknown>;
}

export interface WorkerExecutionResult {
  adapter: string;
  handoff: WorkerHandoff;
  exitCode: number;
  durationMs: number;
  conversationId?: string;
  resolvedModel?: string;
  modelResolutionSource?: string;
  usage?: WorkerUsage;
}

export interface WorkerAdapter {
  readonly name: string;
  execute(task: WorkerTaskInput): Promise<WorkerExecutionResult>;
}

export interface CommandRunOptions {
  cwd?: string;
  stdin?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  killGraceMs?: number;
  onStdoutLine?: (line: string) => void;
  /**
   * For callers that read the output through `onStdoutLine`: no size limit, and the returned stdout
   * holds only the last short lines. Images a CLI reads are echoed in its stream as huge lines.
   */
  streamStdout?: boolean;
}

export interface CommandRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  run(bin: string, args: readonly string[], opts?: CommandRunOptions): Promise<CommandRunResult>;
}

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_STDOUT_LINE_CHARS = 64 * 1024 * 1024;
/** `streamStdout`: longer lines are not kept, and this much is kept in all. */
const MAX_KEPT_LINE_CHARS = 64 * 1024;
const MAX_KEPT_STDOUT_CHARS = 1024 * 1024;

const SUBPROCESS_ALLOWED_ENV_KEYS = [
  'HOME',
  'USER',
  'PATH',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LOGNAME',
  'SHELL',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const;

const SUBPROCESS_WINDOWS_ENV_KEYS = [
  'SystemRoot',
  'SYSTEMROOT',
  'ComSpec',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'WINDIR',
  'USERNAME',
  'HOMEDRIVE',
  'HOMEPATH',
] as const;

/**
 * Builds a minimal allowlisted environment for child processes (git, the-core),
 * stripping application secrets such as DISCORD_BOT_TOKEN.
 */
export function buildSanitizedSubprocessEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  extraAllowedKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  const keys = [
    ...SUBPROCESS_ALLOWED_ENV_KEYS,
    ...(process.platform === 'win32' ? SUBPROCESS_WINDOWS_ENV_KEYS : []),
    ...extraAllowedKeys,
  ];
  for (const key of keys) {
    const val = sourceEnv[key];
    if (typeof val === 'string' && val !== '') {
      sanitized[key] = val;
    }
  }
  if (!sanitized.PATH) {
    const pathEntry = Object.entries(sourceEnv).find(
      ([k, v]) => k.toLowerCase() === 'path' && typeof v === 'string' && v !== '',
    );
    if (pathEntry) {
      sanitized.PATH = pathEntry[1];
    }
  }
  return sanitized;
}

function sendSignalToChildTree(
  child: ReturnType<typeof spawn>,
  signal: 'SIGTERM' | 'SIGKILL',
): void {
  const pid = child.pid;
  if (pid && process.platform !== 'win32') {
    try {
      // Negative PID targets the entire process group created via detached:true.
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to direct child signal if process group already exited.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore kill race if process already exited.
  }
}

function forceKillChildProcess(child: ReturnType<typeof spawn>): void {
  const pid = child.pid;
  if (pid && process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5_000,
      });
    } catch {
      // Ignore taskkill error if process already exited.
    }
    return;
  }
  sendSignalToChildTree(child, 'SIGKILL');
}

function terminateChildProcess(child: ReturnType<typeof spawn>): void {
  sendSignalToChildTree(child, 'SIGTERM');
  forceKillChildProcess(child);
}

export class NativeCommandRunner implements CommandRunner {
  run(bin: string, args: readonly string[], opts: CommandRunOptions = {}): Promise<CommandRunResult> {
    if (opts.signal?.aborted) {
      return Promise.reject(new AdapterError('CANCELLED', `Command aborted before start: ${bin}`));
    }
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const killGraceMs = Number.isFinite(opts.killGraceMs) && (opts.killGraceMs ?? 0) >= 0
      ? opts.killGraceMs!
      : 250;

    return new Promise<CommandRunResult>((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let killGraceTimer: ReturnType<typeof setTimeout> | null = null;
      let killFallbackTimer: ReturnType<typeof setTimeout> | null = null;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      // The unfinished last line, in pieces: joining on every chunk is slow for huge lines.
      let linePieces: string[] = [];
      let lineChars = 0;
      const stdoutDecoder = new StringDecoder('utf8');
      const keptLines: string[] = [];
      let keptChars = 0;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      const child = spawn(bin, [...args], {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        detached: process.platform !== 'win32',
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const cleanup = (): void => {
        clearTimeout(timer);
        if (killGraceTimer) {
          clearTimeout(killGraceTimer);
          killGraceTimer = null;
        }
        if (killFallbackTimer) {
          clearTimeout(killFallbackTimer);
          killFallbackTimer = null;
        }
        if (opts.signal) {
          opts.signal.removeEventListener('abort', onAbort);
        }
      };

      const finishResolve = (result: CommandRunResult): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const finishReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onAbort = (): void => {
        if (settled || aborted) return;
        aborted = true;
        clearTimeout(timer);
        sendSignalToChildTree(child, 'SIGTERM');
        killGraceTimer = setTimeout(() => {
          if (settled) return;
          forceKillChildProcess(child);
          killFallbackTimer = setTimeout(() => {
            if (settled) return;
            finishReject(new AdapterError('CANCELLED', `Command aborted by signal: ${bin}`));
          }, 150);
          killFallbackTimer.unref?.();
        }, killGraceMs);
        killGraceTimer.unref?.();
      };

      if (opts.signal) {
        if (opts.signal.aborted) {
          onAbort();
        } else {
          opts.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const timer = setTimeout(() => {
        if (settled || aborted) return;
        timedOut = true;
        terminateChildProcess(child);
        finishReject(new AdapterError('TIMEOUT', `Command timed out after ${timeoutMs}ms: ${bin}`));
      }, timeoutMs);
      timer.unref?.();

      const emitLine = (raw: string): void => {
        const line = raw.replace(/\r$/, '');
        if (!line.trim()) return;
        if (opts.streamStdout && line.length <= MAX_KEPT_LINE_CHARS) {
          keptLines.push(line);
          keptChars += line.length + 1;
          while (keptChars > MAX_KEPT_STDOUT_CHARS) keptChars -= keptLines.shift()!.length + 1;
        }
        try {
          opts.onStdoutLine?.(line);
        } catch {
          // Ignore progress callback failures so subprocess execution continues safely.
        }
      };

      child.stdout?.on('data', (chunk: Buffer | string) => {
        if (aborted || settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (!opts.streamStdout) {
          if (stdoutBytes + buf.length > MAX_OUTPUT_BYTES) {
            terminateChildProcess(child);
            finishReject(new AdapterError('CLI_FAILED', `Command stdout exceeded ${MAX_OUTPUT_BYTES} bytes: ${bin}`));
            return;
          }
          stdoutBytes += buf.length;
          stdoutChunks.push(buf);
        }
        if (opts.onStdoutLine || opts.streamStdout) {
          const parts = stdoutDecoder.write(buf).split('\n');
          for (const part of parts.slice(0, -1)) {
            linePieces.push(part);
            const line = linePieces.join('');
            linePieces = [];
            lineChars = 0;
            emitLine(line);
          }
          const rest = parts.at(-1)!;
          linePieces.push(rest);
          lineChars += rest.length;
          if (lineChars > MAX_STDOUT_LINE_CHARS) {
            terminateChildProcess(child);
            finishReject(new AdapterError('CLI_FAILED', `Command stdout line exceeded ${MAX_STDOUT_LINE_CHARS} characters: ${bin}`));
          }
        }
      });

      child.stderr?.on('data', (chunk: Buffer | string) => {
        if (aborted) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (stderrBytes + buf.length > MAX_OUTPUT_BYTES) {
          terminateChildProcess(child);
          finishReject(new AdapterError('CLI_FAILED', `Command stderr exceeded ${MAX_OUTPUT_BYTES} bytes: ${bin}`));
          return;
        }
        stderrBytes += buf.length;
        stderrChunks.push(buf);
      });

      child.on('error', (err) => {
        if (aborted) {
          finishReject(new AdapterError('CANCELLED', `Command aborted by signal: ${bin}`));
          return;
        }
        finishReject(new AdapterError('CLI_FAILED', `Failed to spawn ${bin}: ${err.message}`));
      });

      child.on('close', (code) => {
        if (timedOut) return;
        if (aborted) {
          finishReject(new AdapterError('CANCELLED', `Command aborted by signal: ${bin}`));
          return;
        }
        if (opts.onStdoutLine || opts.streamStdout) emitLine(linePieces.join('') + stdoutDecoder.end());
        finishResolve({
          exitCode: typeof code === 'number' ? code : 1,
          stdout: opts.streamStdout ? keptLines.join('\n') : Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      });

      if (child.stdin) {
        child.stdin.on('error', () => {
          // Ignore EPIPE when child exits before consuming stdin.
        });
        if (opts.stdin !== undefined) {
          child.stdin.write(opts.stdin);
        }
        child.stdin.end();
      }
    });
  }
}

const VALID_STATUSES = new Set(['ok', 'error', 'blocked']);
const VALID_VERIFY = new Set(['PASS', 'FAIL', 'SKIPPED', 'UNKNOWN']);
const VALID_ACTION_KINDS = new Set(['read', 'edit', 'create', 'delete', 'command', 'git', 'other']);

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function asActions(value: unknown): WorkerAction[] {
  if (!Array.isArray(value)) return [];
  const out: WorkerAction[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawKind = typeof rec.kind === 'string' ? rec.kind.toLowerCase() : 'other';
    const kind = (VALID_ACTION_KINDS.has(rawKind) ? rawKind : 'other') as WorkerActionKind;
    out.push({
      kind,
      ...(typeof rec.target === 'string' ? { target: rec.target } : {}),
      ...(typeof rec.command === 'string' ? { command: rec.command } : {}),
      ...(typeof rec.detail === 'string' ? { detail: rec.detail } : {}),
    });
  }
  return out;
}

function normalizeLessonContentKey(content: string): string {
  return content
    .replace(/\r\n/g, '\n')
    .trim()
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .toLowerCase();
}

export function truncateAtWordBoundary(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, Math.max(0, maxLen));
  const limit = maxLen - 1;
  const sliced = text.slice(0, limit);
  const lastSpace = sliced.lastIndexOf(' ');
  const base = lastSpace >= Math.floor(maxLen * 0.6) ? sliced.slice(0, lastSpace) : sliced;
  const cleaned = base.replace(/[,;:\-–—(\[]+$/, '').trimEnd();
  return `${cleaned || sliced.trimEnd()}…`;
}

function asLessons(...sources: unknown[]): WorkerLessonCandidate[] {
  const out: WorkerLessonCandidate[] = [];
  const seenContent = new Set<string>();
  for (const value of sources) {
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const title = typeof rec.title === 'string' ? rec.title.trim() : '';
      const content = typeof rec.content === 'string' ? rec.content.trim() : '';
      if (!title || !content) continue;
      const key = normalizeLessonContentKey(content);
      if (seenContent.has(key)) continue;
      seenContent.add(key);
      const tags = asStringArray(rec.tags).map((t) => t.trim()).filter(Boolean).slice(0, 10);
      out.push({
        title: truncateAtWordBoundary(title, 160),
        content: truncateAtWordBoundary(content, 2000),
        ...(tags.length > 0 ? { tags } : {}),
        ...(typeof rec.verified === 'boolean' ? { verified: rec.verified } : {}),
        ...(typeof rec.scope === 'string' && rec.scope.trim() ? { scope: rec.scope.trim() } : {}),
      });
      if (out.length >= 2) return out;
    }
  }
  return out;
}

function asProposalStrings(values: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (typeof item !== 'string') continue;
      const cleaned = item.replace(/\s+/g, ' ').trim();
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(truncateAtWordBoundary(cleaned, 300));
      if (out.length >= 3) return out;
    }
  }
  return out;
}

function asHabitProposals(value: unknown): string[] {
  return asProposalStrings([value]);
}

function asMemoryProposals(...values: unknown[]): string[] {
  return asProposalStrings(values);
}

export function normalizeHandoffObject(obj: unknown, defaultSource: string): WorkerHandoff {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new AdapterError('INVALID_JSON', 'Handoff payload must be a JSON object.');
  }
  const rec = obj as Record<string, unknown>;
  if (typeof rec.summary !== 'string' || !rec.summary.trim()) {
    throw new AdapterError('INVALID_JSON', 'Handoff payload is missing non-empty string "summary".');
  }

  const rawStatus = typeof rec.status === 'string' ? rec.status.toLowerCase() : 'ok';
  const status = (VALID_STATUSES.has(rawStatus) ? rawStatus : 'blocked') as WorkerHandoff['status'];

  const rawVerify = typeof rec.verifyStatus === 'string' ? rec.verifyStatus.toUpperCase() : 'UNKNOWN';
  const verifyStatus = (VALID_VERIFY.has(rawVerify) ? rawVerify : 'UNKNOWN') as WorkerHandoff['verifyStatus'];

  const lessons = asLessons(rec.lessons, rec.lessonProposals);
  const habitProposals = asHabitProposals(rec.habitProposals);
  const memoryProposals = asMemoryProposals(rec.memoryProposals, rec.memoryUpdates, rec.personalNotes);
  const usedNotes = asProposalStrings([rec.usedNotes]);
  const reply = typeof rec.reply === 'string' && rec.reply.trim() ? rec.reply.trim() : undefined;
  const verdict = typeof rec.verdict === 'string' ? rec.verdict.trim().toUpperCase() : '';

  return {
    schemaVersion: typeof rec.schemaVersion === 'number' && Number.isInteger(rec.schemaVersion)
      ? rec.schemaVersion
      : 1,
    source: typeof rec.source === 'string' && rec.source.trim() ? rec.source.trim() : defaultSource,
    status,
    summary: rec.summary.trim(),
    ...(reply ? { reply } : {}),
    touchedFiles: asStringArray(rec.touchedFiles),
    commands: asStringArray(rec.commands),
    actions: asActions(rec.actions),
    ...(lessons.length > 0 ? { lessons } : {}),
    ...(habitProposals.length > 0 ? { habitProposals } : {}),
    ...(memoryProposals.length > 0 ? { memoryProposals } : {}),
    ...(usedNotes.length > 0 ? { usedNotes } : {}),
    ...(typeof rec.targetBranch === 'string' && rec.targetBranch.trim()
      ? { targetBranch: rec.targetBranch.trim() }
      : {}),
    verifyStatus,
    ...(typeof rec.verifySummary === 'string' ? { verifySummary: rec.verifySummary } : {}),
    ...(verdict === 'PASS' || verdict === 'FAIL' ? { verdict } : {}),
    ...(typeof rec.done === 'boolean' ? { done: rec.done } : {}),
    ...(typeof rec.nextStep === 'string' ? { nextStep: rec.nextStep } : {}),
    raw: obj,
  };
}

export function parseHandoffJson(rawText: string, defaultSource: string): WorkerHandoff {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new AdapterError('INVALID_JSON', `Empty handoff JSON from ${defaultSource}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AdapterError('INVALID_JSON', `Invalid handoff JSON from ${defaultSource}: ${msg}`);
  }
  return normalizeHandoffObject(parsed, defaultSource);
}
