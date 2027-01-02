import os from 'node:os';
import { toolTarget } from '../activity.ts';
import { gatedWorkerEnv, getActivePreExecGate } from '../policy/preexec-gate.ts';
import { wrapWorkerPrompt } from '../orchestrator/prompt-envelope.ts';
import { redactSecrets } from '../policy/redact.ts';
import type { CooldownRecorder } from './agy-cli-adapter.ts';
import { extractWorkerHandoff } from './handoff-extract.ts';
import { classifyQuotaOrRateLimitError } from './quota-classifier.ts';
import {
  AdapterError,
  NativeCommandRunner,
  buildSanitizedSubprocessEnv,
  type CommandRunner,
  type WorkerAdapter,
  type WorkerExecutionResult,
  type WorkerTaskInput,
  type WorkerUsage,
} from './types.ts';

export interface ClaudeCodeCliAdapterOptions {
  enabled?: boolean;
  bin?: string;
  defaultModel?: string;
  cooldownStore?: CooldownRecorder;
  nowFn?: () => number;
  runner?: CommandRunner;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  onLog?: (level: 'info' | 'warn' | 'error', eventType: string, message: string) => void;
  /** Checks `/usage` first and does not start when the 5h window has this much or less left; unset = no check. */
  minRemainingPercent?: number;
}

const VALID_MODES = new Set(['plan', 'auto', 'accept-edits', 'turbo']);
const CLAUDE_AUTH_ERROR_RE =
  /\b(?:not\s+logged\s+in|please\s+log\s+in|authentication|invalid\s+api\s+key|unauthorized|login\s+required|setup-token|claude\s+(?:auth\s+)?login|oauth\s+(?:token\s+)?(?:expired|invalid|revoked|failed))\b/i;

const CLAUDE_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

const CLAUDE_UNSUPPORTED_EFFORT_RE =
  /(?:unknown|unrecognized|invalid)\s+(?:option|flag|argument)[^\r\n]*--effort/i;

const CLAUDE_MODEL_ALIAS_MAP: Readonly<Record<string, { model: string; effort?: string }>> = {
  'claude-heavy-high': { model: 'opus', effort: 'high' },
  'claude-heavy-medium': { model: 'sonnet', effort: 'medium' },
  'claude-light-low': { model: 'haiku', effort: 'low' },
};

const CLAUDE_SYNTHETIC_SLUG_RE =
  /^claude-(opus|sonnet|haiku)(?:-[\w.-]+)?-(xhigh|high|medium|low|max)$/i;

const CLAUDE_BARE_ALIAS_RE =
  /^(opus|sonnet|haiku|opusplan)(?:-(xhigh|high|medium|low|max))?$/i;

const AGY_SYNTHETIC_MODEL_RE = /^(?:heavy|light|fast)-(?:high|medium|low|lite)$/i;

export function normalizeClaudeModel(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower in CLAUDE_MODEL_ALIAS_MAP) {
    return CLAUDE_MODEL_ALIAS_MAP[lower]!.model;
  }
  const slugMatch = CLAUDE_SYNTHETIC_SLUG_RE.exec(lower);
  if (slugMatch) {
    return slugMatch[1];
  }
  const bareMatch = CLAUDE_BARE_ALIAS_RE.exec(lower);
  if (bareMatch) {
    return bareMatch[1];
  }
  if (AGY_SYNTHETIC_MODEL_RE.test(lower)) {
    return undefined;
  }
  return trimmed;
}

export function resolveClaudeModelAndEffort(
  rawModel?: string,
  rawEffort?: string,
): { model?: string; effort?: string } {
  const model = normalizeClaudeModel(rawModel);
  const explicitEffort = rawEffort?.trim().toLowerCase();
  if (explicitEffort && CLAUDE_EFFORT_LEVELS.has(explicitEffort)) {
    return { ...(model ? { model } : {}), effort: explicitEffort };
  }

  const trimmedModel = rawModel?.trim().toLowerCase();
  if (trimmedModel) {
    if (trimmedModel in CLAUDE_MODEL_ALIAS_MAP) {
      const mapped = CLAUDE_MODEL_ALIAS_MAP[trimmedModel]!;
      return {
        ...(model ? { model } : {}),
        ...(mapped.effort ? { effort: mapped.effort } : {}),
      };
    }
    const slugMatch = CLAUDE_SYNTHETIC_SLUG_RE.exec(trimmedModel);
    if (slugMatch?.[2] && CLAUDE_EFFORT_LEVELS.has(slugMatch[2])) {
      return { ...(model ? { model } : {}), effort: slugMatch[2] };
    }
    const bareMatch = CLAUDE_BARE_ALIAS_RE.exec(trimmedModel);
    if (bareMatch?.[2] && CLAUDE_EFFORT_LEVELS.has(bareMatch[2])) {
      return { ...(model ? { model } : {}), effort: bareMatch[2] };
    }
  }

  return model ? { model } : {};
}

function stripEffortArg(args: readonly string[]): string[] | null {
  const out: string[] = [];
  let stripped = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--effort') {
      stripped = true;
      i += 1;
      continue;
    }
    if (args[i]!.startsWith('--effort=')) {
      stripped = true;
      continue;
    }
    out.push(args[i]!);
  }
  return stripped ? out : null;
}

/**
 * Builds a minimal subprocess environment for Claude Code CLI.
 * Preserves HOME/XDG/CLAUDE_CONFIG_DIR/CLAUDE_CODE_OAUTH_TOKEN (for BYO Claude Pro/Max subscription)
 * and optional ANTHROPIC_API_KEY, while stripping DISCORD_BOT_TOKEN and OPENAI_API_KEY.
 */
export function buildSanitizedClaudeEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const sanitized = buildSanitizedSubprocessEnv(sourceEnv, [
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CONFIG_DIR',
    'DISABLE_AUTOUPDATER',
    'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  ]);
  if (!sanitized.DISABLE_AUTOUPDATER) {
    sanitized.DISABLE_AUTOUPDATER = '1';
  }
  sanitized.CI = '1';
  sanitized.TERM = 'dumb';
  return sanitized;
}

function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function parseClaudeUsage(event: Record<string, unknown>): WorkerUsage | undefined {
  const raw = event.usage && typeof event.usage === 'object'
    ? (event.usage as Record<string, unknown>)
    : undefined;
  const cost = typeof event.total_cost_usd === 'number' && Number.isFinite(event.total_cost_usd)
    ? Math.max(0, event.total_cost_usd)
    : null;
  if (!raw && cost === null) return undefined;
  return {
    inputTokens: toCount(raw?.input_tokens),
    outputTokens: toCount(raw?.output_tokens),
    cacheReadTokens: toCount(raw?.cache_read_input_tokens),
    cacheCreationTokens: toCount(raw?.cache_creation_input_tokens),
    costUsd: cost,
  };
}

export interface ClaudePlanLimitBucket {
  bucket: string;
  remainingPercent: number;
  usedPercent: number;
  resetHint: string | null;
  resetAtMs: number | null;
}

const CLAUDE_PLAN_LIMIT_CACHE_TTL_MS = 60_000;

const MONTH_INDEX_MAP: Readonly<Record<string, number>> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

function getTimeZoneParts(epochMs: number, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hourCycle: 'h23',
    }).formatToParts(new Date(epochMs));
    const num = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? NaN);
    const year = num('year');
    const month = num('month');
    const day = num('day');
    const hour = num('hour');
    const minute = num('minute');
    const second = num('second');
    if ([year, month, day, hour, minute, second].some((v) => !Number.isFinite(v))) {
      return null;
    }
    return { year, month, day, hour, minute, second };
  } catch {
    return null;
  }
}

function zonedWallTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number | null {
  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  if (!Number.isFinite(guessUtc)) return null;
  const local = getTimeZoneParts(guessUtc, timeZone);
  if (!local) return null;
  const localAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second, 0);
  const offsetMs = localAsUtc - guessUtc;
  let adjusted = guessUtc - offsetMs;
  const verify = getTimeZoneParts(adjusted, timeZone);
  if (verify) {
    const verifyAsUtc = Date.UTC(verify.year, verify.month - 1, verify.day, verify.hour, verify.minute, verify.second, 0);
    const verifyOffsetMs = verifyAsUtc - adjusted;
    if (verifyOffsetMs !== offsetMs) {
      adjusted = guessUtc - verifyOffsetMs;
    }
  }
  return Number.isFinite(adjusted) ? adjusted : null;
}

function to24Hour(hourRaw: number, meridiem?: string): number | null {
  if (!Number.isInteger(hourRaw)) return null;
  if (!meridiem) return hourRaw >= 0 && hourRaw <= 23 ? hourRaw : null;
  if (hourRaw < 1 || hourRaw > 12) return null;
  const m = meridiem.toLowerCase();
  if (m === 'am') return hourRaw === 12 ? 0 : hourRaw;
  if (m === 'pm') return hourRaw === 12 ? 12 : hourRaw + 12;
  return null;
}

/**
 * Parses Claude CLI `/usage` reset hints (relative like "in 3h 42m" or absolute like
 * "Dec 27, 3:40am (Asia/Ho_Chi_Minh)" / "Dec 30, 8pm (Asia/Ho_Chi_Minh)" / "3:40am (UTC)")
 * into an epoch millisecond timestamp. Returns null on unrecognized input or invalid timezone.
 */
export function parseClaudeResetHintToMs(hint: string | null, nowMs = Date.now()): number | null {
  if (!hint) return null;
  const trimmed = hint.trim();
  if (!trimmed) return null;

  // Relative format: "in 3h 42m", "in 45m", "in 2d 1h"
  const relMatch = /^in\s+(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?$/i.exec(trimmed);
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3])) {
    const days = Number(relMatch[1] ?? 0);
    const hours = Number(relMatch[2] ?? 0);
    const minutes = Number(relMatch[3] ?? 0);
    const totalMs = (((days * 24) + hours) * 60 + minutes) * 60_000;
    return totalMs > 0 ? nowMs + totalMs : null;
  }

  // Absolute date + time: "Dec 27, 3:40am (Asia/Ho_Chi_Minh)" or "Dec 30, 8pm (UTC)"
  const absMatch = /^([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([^)]+)\))?$/i.exec(trimmed);
  if (absMatch) {
    const month = MONTH_INDEX_MAP[absMatch[1]!.toLowerCase()];
    const day = Number(absMatch[2]);
    const hour = to24Hour(Number(absMatch[3]), absMatch[5]);
    const minute = absMatch[4] ? Number(absMatch[4]) : 0;
    const tz = absMatch[6]?.trim() || 'UTC';
    if (!month || day < 1 || day > 31 || hour === null || minute < 0 || minute > 59) return null;
    const nowParts = getTimeZoneParts(nowMs, tz);
    if (!nowParts) return null;
    let ts = zonedWallTimeToUtcMs(nowParts.year, month, day, hour, minute, tz);
    if (ts === null) return null;
    const halfYearMs = 180 * 24 * 60 * 60_000;
    if (ts < nowMs - halfYearMs) {
      ts = zonedWallTimeToUtcMs(nowParts.year + 1, month, day, hour, minute, tz);
    }
    return ts;
  }

  // Time-only format: "3:40am (Asia/Ho_Chi_Minh)" or "20:00 (UTC)"
  const timeMatch = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([^)]+)\))?$/i.exec(trimmed);
  if (timeMatch && (timeMatch[2] !== undefined || timeMatch[3] !== undefined)) {
    const hour = to24Hour(Number(timeMatch[1]), timeMatch[3]);
    const minute = timeMatch[2] ? Number(timeMatch[2]) : 0;
    const tz = timeMatch[4]?.trim() || 'UTC';
    if (hour === null || minute < 0 || minute > 59) return null;
    const nowParts = getTimeZoneParts(nowMs, tz);
    if (!nowParts) return null;
    let ts = zonedWallTimeToUtcMs(nowParts.year, nowParts.month, nowParts.day, hour, minute, tz);
    if (ts === null) return null;
    if (ts < nowMs - 60_000) {
      const nextDayParts = getTimeZoneParts(nowMs + 24 * 60 * 60_000, tz);
      if (nextDayParts) {
        ts = zonedWallTimeToUtcMs(nextDayParts.year, nextDayParts.month, nextDayParts.day, hour, minute, tz);
      }
    }
    return ts;
  }

  return null;
}

/** Parses the "Current session/week: N% used · resets ..." lines of `claude -p /usage`. */
export function parseClaudePlanLimits(text: string, nowMs = Date.now()): ClaudePlanLimitBucket[] {
  const buckets: ClaudePlanLimitBucket[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*Current (session|week)(?: \(([^)]+)\))?:\s*(\d+(?:\.\d+)?)% used(.*)$/i.exec(line);
    if (!match) continue;
    const [, kind, scope, percent, rest] = match;
    const usedPercent = Math.min(100, Number(percent));
    const window = kind!.toLowerCase() === 'session' ? '5h' : 'tuần';
    const resetHint = /\bresets\s+(.+)$/i.exec(rest!)?.[1]?.trim() ?? null;
    buckets.push({
      bucket: `Claude ${window}${scope ? ` (${scope})` : ''}`,
      remainingPercent: 100 - usedPercent,
      usedPercent,
      resetHint,
      resetAtMs: parseClaudeResetHintToMs(resetHint, nowMs),
    });
  }
  return buckets;
}

const CLAUDE_LIMIT_RESET_RE =
  /\bresets?\s+(?:at\s+)?((?:[a-z]{3,9}\s+\d{1,2},?\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)(?:\s*\([^)\r\n]{1,64}\))?)/i;
const CLAUDE_LIMIT_EPOCH_RE = /\blimit\s+reached\|(\d{10})\b/i;
const MAX_CLAUDE_RESET_MS = 8 * 24 * 60 * 60_000;
const UNKNOWN_RESET_WAIT_MS = 15 * 60_000;

/** Reset time in "You've hit your 5-hour limit · resets 12:50am (Asia/Ho_Chi_Minh)". */
export function parseClaudeLimitReset(text: string, nowMs: number): { atMs: number; hint: string } | null {
  const epoch = CLAUDE_LIMIT_EPOCH_RE.exec(text);
  const clock = epoch ? null : CLAUDE_LIMIT_RESET_RE.exec(text);
  const atMs = epoch ? Number(epoch[1]) * 1000 : parseClaudeResetHintToMs(clock?.[1] ?? null, nowMs);
  if (atMs === null || atMs <= nowMs || atMs > nowMs + MAX_CLAUDE_RESET_MS) return null;
  return { atMs, hint: epoch ? new Date(atMs).toISOString() : clock![1]!.trim() };
}

function parseClaudeStreamLine(
  line: string,
  state: {
    sessionId?: string;
    assistantTextParts: string[];
    resultText?: string;
    isError: boolean;
    errorObjects: unknown[];
    usage?: WorkerUsage;
  },
  onProgress?: (detail: string, full?: string) => void,
): void {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return;
  let event: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    event = parsed as Record<string, unknown>;
  } catch {
    return;
  }

  const sid = typeof event.session_id === 'string' && event.session_id.trim()
    ? event.session_id.trim()
    : typeof event.sessionId === 'string' && event.sessionId.trim()
      ? event.sessionId.trim()
      : undefined;
  if (sid) {
    state.sessionId = sid;
  }

  if (event.type === 'assistant') {
    const message = event.message as { content?: unknown } | undefined;
    if (Array.isArray(message?.content)) {
      for (const block of message.content) {
        if (!block || typeof block !== 'object') continue;
        const rec = block as Record<string, unknown>;
        if (rec.type === 'tool_use' && typeof rec.name === 'string' && rec.name.trim()) {
          onProgress?.(`[claude] Tool: ${rec.name.trim()}`, `[claude] ${rec.name.trim()}: ${toolTarget(rec.input)}`);
        } else if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
          state.assistantTextParts.push(rec.text);
        }
      }
    }
    return;
  }

  if (event.type === 'result') {
    state.usage = parseClaudeUsage(event) ?? state.usage;
    if (event.is_error === true) {
      state.isError = true;
      state.errorObjects.push(event);
    }
    if (typeof event.result === 'string') {
      state.resultText = event.result;
    }
  } else if (event.type === 'error' || event.error) {
    state.errorObjects.push(event);
  }
}

/**
 * Headless Claude Code CLI adapter (`claude -p --output-format stream-json --verbose`).
 * Opt-in: stays a fail-closed NOT_IMPLEMENTED stub unless `enabled: true`.
 */
export class ClaudeCodeCliAdapter implements WorkerAdapter {
  readonly name = 'claude-code-cli';
  readonly status: 'stub' | 'ready';
  private readonly enabled: boolean;
  private readonly bin: string;
  private readonly defaultModel?: string;
  private readonly cooldownStore?: CooldownRecorder;
  private readonly nowFn: () => number;
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly minRemainingPercent?: number;
  private readonly onLog?: ClaudeCodeCliAdapterOptions['onLog'];
  private planLimitsCache: { buckets: ClaudePlanLimitBucket[]; cachedAtMs: number } | null = null;

  constructor(options: ClaudeCodeCliAdapterOptions = {}) {
    this.enabled = options.enabled === true;
    this.status = this.enabled ? 'ready' : 'stub';
    this.bin = options.bin?.trim() || 'claude';
    this.defaultModel = options.defaultModel?.trim() || undefined;
    this.cooldownStore = options.cooldownStore;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.runner = options.runner ?? new NativeCommandRunner();
    this.timeoutMs = options.timeoutMs ?? 900_000;
    this.env = options.env;
    this.minRemainingPercent = options.minRemainingPercent;
    this.onLog = options.onLog;
  }

  /**
   * Read-only subscription limit check. `/usage` is a local CLI command (no model turn, no tokens).
   * Deliberately not named `inspectUsage`: the engine treats that as agy-style quota tracking.
   */
  async inspectPlanLimits(opts: { forceRefresh?: boolean; cacheTtlMs?: number } = {}): Promise<ClaudePlanLimitBucket[]> {
    if (!this.enabled) return [];
    const nowMs = this.nowFn();
    const ttlMs = opts.cacheTtlMs ?? CLAUDE_PLAN_LIMIT_CACHE_TTL_MS;
    if (
      opts.forceRefresh !== true &&
      this.planLimitsCache &&
      ttlMs > 0 &&
      nowMs - this.planLimitsCache.cachedAtMs < ttlMs
    ) {
      return this.planLimitsCache.buckets.map((b) => ({ ...b }));
    }
    const res = await this.runner.run(
      this.bin,
      ['-p', '/usage', '--output-format', 'json', '--no-session-persistence'],
      {
        cwd: os.tmpdir(),
        env: buildSanitizedClaudeEnv(this.env ?? process.env),
        timeoutMs: 30_000,
      },
    );
    let text = '';
    try {
      const parsed = JSON.parse(res.stdout.trim()) as { result?: unknown };
      if (typeof parsed.result === 'string') text = parsed.result;
    } catch {
      // handled below: no parsable limit lines
    }
    const buckets = res.exitCode === 0 ? parseClaudePlanLimits(text, this.nowFn()) : [];
    if (buckets.length === 0) {
      const detail = (res.stderr.trim() || text.trim() || res.stdout.trim()).slice(0, 200);
      throw new AdapterError(
        'CLI_FAILED',
        `claude /usage returned no limit data (exit=${res.exitCode}): ${redactSecrets(detail)}`,
        res.exitCode,
      );
    }
    this.planLimitsCache = { buckets, cachedAtMs: this.nowFn() };
    return buckets.map((b) => ({ ...b }));
  }

  /** Throws before any token is spent when the plan is out of quota or down to the 5h reserve. */
  private async assertPlanHeadroom(groupId: string, model: string | undefined): Promise<void> {
    if (this.minRemainingPercent === undefined) return;
    let buckets: ClaudePlanLimitBucket[];
    try {
      buckets = await this.inspectPlanLimits();
    } catch (err) {
      // Without a reading the task still runs; a real limit error is handled after the run.
      this.onLog?.('warn', 'claude_limit_check_failed', redactSecrets(err instanceof Error ? err.message : String(err)));
      return;
    }
    const nowMs = this.nowFn();
    const blocked = buckets.filter((b) => {
      if (b.resetAtMs !== null && b.resetAtMs <= nowMs) return false;
      const scope = /\(([^)]+)\)/.exec(b.bucket)?.[1]?.toLowerCase();
      if (scope && scope !== 'all models' && !(model ?? '').toLowerCase().includes(scope)) return false;
      return b.remainingPercent <= (b.bucket.startsWith('Claude 5h') ? this.minRemainingPercent! : 0);
    });
    if (blocked.length === 0) return;
    // Every blocked window has to reopen first.
    const last = blocked.reduce((a, b) => ((b.resetAtMs ?? 0) > (a.resetAtMs ?? 0) ? b : a));
    const cooldown = {
      groupId,
      provider: 'claude-cli',
      reason: 'usage_threshold' as const,
      cooldownUntilMs: last.resetAtMs ?? nowMs + UNKNOWN_RESET_WAIT_MS,
      resetHint: last.resetHint,
    };
    this.cooldownStore?.setCooldown({ ...cooldown, nowMs });
    throw new AdapterError(
      'USAGE_THRESHOLD',
      `Claude not started: ${last.bucket} has ${last.remainingPercent}% left, resets ${last.resetHint ?? 'at an unknown time'}.`,
      undefined,
      cooldown,
    );
  }

  async execute(task: WorkerTaskInput): Promise<WorkerExecutionResult> {
    if (!this.enabled) {
      throw new AdapterError(
        'NOT_IMPLEMENTED',
        'ClaudeCodeCliAdapter is disabled (set CLAUDE_CLI_ENABLED=true to enable).',
      );
    }

    const mode = (task.mode ?? 'plan').trim().toLowerCase();
    if (!VALID_MODES.has(mode)) {
      throw new AdapterError(
        'INVALID_INPUT',
        `Unsupported Claude Code execution mode "${task.mode}". Allowed: plan, auto, accept-edits, turbo.`,
      );
    }
    if (mode !== 'plan' && task.allowEdits !== true) {
      throw new AdapterError(
        'INVALID_INPUT',
        `Execution mode "${mode}" requires explicit allowEdits=true.`,
      );
    }

    const { model: resolvedModel, effort: resolvedEffort } = resolveClaudeModelAndEffort(
      task.model ?? this.defaultModel,
      task.effort,
    );
    await this.assertPlanHeadroom(task.groupId ?? 'claude', resolvedModel);
    const args: string[] = ['-p', '--output-format', 'stream-json', '--verbose'];

    if (mode === 'plan') {
      args.push('--permission-mode', 'plan', '--disallowedTools', 'Write,Edit,MultiEdit,NotebookEdit');
    } else if (mode === 'accept-edits') {
      args.push('--permission-mode', 'acceptEdits');
    } else {
      args.push('--permission-mode', 'bypassPermissions');
    }

    if (resolvedModel) {
      args.push('--model', resolvedModel);
    }

    if (resolvedEffort) {
      args.push('--effort', resolvedEffort);
    }

    const conversationId = task.conversationId?.trim();
    if (conversationId) {
      args.push('--resume', conversationId);
    }

    for (const dir of task.extraDirs ?? []) {
      const trimmed = dir.trim();
      if (trimmed) {
        args.push('--add-dir', trimmed);
      }
    }

    const promptPayload = task.skipPromptEnvelope
      ? task.prompt
      : wrapWorkerPrompt({
          runId: task.runId,
          taskInstruction: task.prompt,
          allowedMode: mode as 'plan' | 'auto' | 'accept-edits' | 'turbo',
          ...(task.worktreeBranch ? { worktreeBranch: task.worktreeBranch } : {}),
          ...(task.contextBlock ? { contextBlock: task.contextBlock } : {}),
          ...(task.conversational !== undefined ? { conversational: task.conversational } : {}),
          ...(task.untrustedInputs ? { untrustedInputs: task.untrustedInputs } : {}),
        });

    const makeStreamState = () => ({
      sessionId: undefined as string | undefined,
      assistantTextParts: [] as string[],
      resultText: undefined as string | undefined,
      isError: false,
      errorObjects: [] as unknown[],
      usage: undefined as WorkerUsage | undefined,
    });

    const gate = getActivePreExecGate();
    if (gate && mode !== 'plan' && gate.covers('claude')) {
      args.push('--settings', gate.claudeSettingsJson());
    }
    const sanitizedEnv = gatedWorkerEnv('claude', mode, task.runId, buildSanitizedClaudeEnv(this.env ?? process.env));
    const startMs = this.nowFn();
    let streamState = makeStreamState();
    let res = await this.runner.run(this.bin, args, {
      cwd: task.cwd,
      stdin: promptPayload,
      env: sanitizedEnv,
      timeoutMs: task.timeoutMs ?? this.timeoutMs,
      signal: task.signal,
      streamStdout: true,
      onStdoutLine: (line) => {
        parseClaudeStreamLine(line, streamState, task.onProgress);
      },
    });

    if (res.exitCode !== 0 && CLAUDE_UNSUPPORTED_EFFORT_RE.test(`${res.stderr}\n${res.stdout}`)) {
      const argsWithoutEffort = stripEffortArg(args);
      if (argsWithoutEffort) {
        streamState = makeStreamState();
        res = await this.runner.run(this.bin, argsWithoutEffort, {
          cwd: task.cwd,
          stdin: promptPayload,
          env: sanitizedEnv,
          timeoutMs: task.timeoutMs ?? this.timeoutMs,
          signal: task.signal,
          streamStdout: true,
          onStdoutLine: (line) => {
            parseClaudeStreamLine(line, streamState, task.onProgress);
          },
        });
      }
    }
    const durationMs = Math.max(0, this.nowFn() - startMs);

    // Ensure lines emitted by mock runners that don't invoke onStdoutLine are also parsed.
    if (
      !streamState.sessionId
      && streamState.assistantTextParts.length === 0
      && streamState.resultText === undefined
      && res.stdout.trim()
    ) {
      for (const line of res.stdout.split(/\r?\n/)) {
        parseClaudeStreamLine(line, streamState, task.onProgress);
      }
    }

    const usage: WorkerUsage | undefined = streamState.usage
      ? { ...streamState.usage, ...(resolvedModel ? { model: resolvedModel } : {}) }
      : undefined;
    const withUsage = (err: AdapterError): AdapterError => {
      if (usage) err.usage = usage;
      return err;
    };

    if (res.exitCode !== 0 || streamState.isError) {
      const combined = [
        res.stderr,
        streamState.resultText ?? '',
        res.stdout,
      ].filter(Boolean).join('\n');

      if (CLAUDE_AUTH_ERROR_RE.test(combined)) {
        throw withUsage(new AdapterError(
          'AUTH_REQUIRED',
          `Claude Code authentication required: ${redactSecrets(combined.trim().slice(0, 400))}`,
          res.exitCode,
        ));
      }

      const quota = classifyQuotaOrRateLimitError({
        exitCode: res.exitCode,
        // The transcript holds files and tool output, so read it only when there is no result to go by.
        stdout: streamState.resultText ?? res.stdout,
        stderr: res.stderr,
        errorObjects: streamState.errorObjects,
        groupId: task.groupId ?? 'claude',
        provider: 'claude-cli',
        nowMs: this.nowFn(),
      });
      if (quota) {
        const reset = quota.reason === 'quota_exhausted'
          ? parseClaudeLimitReset(`${streamState.resultText ?? res.stdout}\n${res.stderr}`, this.nowFn())
          : null;
        if (reset) {
          quota.cooldown.cooldownUntilMs = reset.atMs;
          quota.cooldown.resetHint = reset.hint;
        }
        this.cooldownStore?.setCooldown({
          groupId: quota.cooldown.groupId,
          provider: quota.cooldown.provider,
          reason: quota.cooldown.reason,
          cooldownUntilMs: quota.cooldown.cooldownUntilMs,
          resetHint: quota.cooldown.resetHint,
          nowMs: this.nowFn(),
        });
        const code = quota.reason === '429_rate_limit' ? 'RATE_LIMITED' : 'QUOTA_EXHAUSTED';
        throw withUsage(new AdapterError(
          code,
          `Claude Code ${quota.reason}: ${redactSecrets(combined.trim().slice(0, 300))}`,
          res.exitCode,
          quota.cooldown,
        ));
      }

      const errDetail = (res.stderr.trim() || streamState.resultText?.trim() || res.stdout.trim() || 'non-zero exit')
        .slice(0, 400);
      throw withUsage(new AdapterError(
        'CLI_FAILED',
        `Claude Code CLI failed (exit=${res.exitCode}): ${redactSecrets(errDetail)}`,
        res.exitCode,
      ));
    }

    const candidateText = (
      streamState.resultText?.trim()
      || streamState.assistantTextParts.join('\n').trim()
      || res.stdout.trim()
    );
    let handoff;
    try {
      handoff = extractWorkerHandoff(candidateText, this.name, {
        allowPlainTextChatFallback: task.allowPlainTextChatFallback,
      });
    } catch (err) {
      throw err instanceof AdapterError ? withUsage(err) : err;
    }

    return {
      adapter: this.name,
      handoff,
      exitCode: res.exitCode,
      durationMs,
      ...(usage ? { usage } : {}),
      ...(streamState.sessionId ? { conversationId: streamState.sessionId } : {}),
      ...(resolvedModel ? { resolvedModel, modelResolutionSource: 'claude-cli' } : {}),
    };
  }
}
