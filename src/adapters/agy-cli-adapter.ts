import { toolTarget } from '../activity.ts';
import { wrapWorkerPrompt } from '../orchestrator/prompt-envelope.ts';
import { redactSecrets } from '../policy/redact.ts';
import { gatedWorkerEnv } from '../policy/preexec-gate.ts';
import type { SetCooldownInput } from '../store/sqlite-store.ts';
import {
  parseAgyModelsOutput,
  resolveAgyModelSelection,
  type AgyModelCatalogEntry,
  type AgyModelResolution,
} from './agy-model-resolver.ts';
import { extractWorkerHandoff } from './handoff-extract.ts';
import {
  classifyAgyAuthError,
  classifyQuotaOrRateLimitError,
  evaluateAgyUsageJson,
  type AgyUsageEvaluation,
} from './quota-classifier.ts';
import {
  AdapterError,
  NativeCommandRunner,
  normalizeHandoffObject,
  parseHandoffJson,
  type CommandRunner,
  type CooldownSignal,
  type WorkerAdapter,
  type WorkerExecutionResult,
  type WorkerHandoff,
  type WorkerTaskInput,
} from './types.ts';

export type AgyProtocol = 'stream-json' | 'acp';
export const AGY_MODES = ['plan', 'auto', 'accept-edits', 'turbo'] as const;
export type AgyMode = (typeof AGY_MODES)[number];
export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export type AgyEffort = (typeof AGY_EFFORTS)[number];

export interface EffortNormalizationResult {
  effort?: AgyEffort;
  modelHasEffortSuffix: boolean;
  omittedDueToModelSuffix: boolean;
  isOrchestratorModel?: boolean;
  omittedDueToOrchestrator?: boolean;
}

export interface CooldownRecorder {
  setCooldown(input: SetCooldownInput): unknown;
}

export const AGY_FORCED_HEADLESS_ENV: Readonly<Record<string, string>> = Object.freeze({
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
});

export interface AgyPlanHeadlessSettings {
  readonly toolPermission: 'request-review';
  readonly allowNonWorkspaceAccess: false;
  readonly permissions: {
    readonly allow: readonly string[];
    readonly deny: readonly string[];
  };
}

/**
 * Ephemeral session-only `--settings` policy applied to `agy --mode plan` in headless
 * `stream-json` mode. Never persisted to disk and never uses `--dangerously-skip-permissions`.
 *
 * - Enforces `toolPermission: "request-review"` and `allowNonWorkspaceAccess: false` so any
 *   unlisted command, URL, MCP tool, or outside-workspace path still defaults to Ask and
 *   fails closed via `denied_actions` in headless mode.
 * - Hard-denies all file writes (`write_file(*)`), `.env` reads (`read_file(.env)`), and
 *   mutating/privileged commands (Deny > Ask > Allow).
 * - Allowlists strictly scoped, non-mutating workspace/git/platform inspection commands
 *   (excluding file-content readers like `cat`/`head`/`tail`/`grep`/`rg` and `find`) so
 *   read-only `plan` runs work even when OS terminal sandboxing is unavailable.
 */
export const AGY_PLAN_HEADLESS_SETTINGS: AgyPlanHeadlessSettings = Object.freeze({
  toolPermission: 'request-review',
  allowNonWorkspaceAccess: false,
  permissions: Object.freeze({
    allow: Object.freeze([
      'command(pwd)',
      'command(ls)',
      'command(uname)',
      'command(git status)',
      'command(git diff)',
      'command(git log)',
      'command(git show)',
      'command(git rev-parse)',
      'command(git branch --show-current)',
      'command(git branch --list)',
      'command(git ls-files)',
      'command(wc)',
      'command(stat)',
      'command(tree)',
      'command(which)',
      'command(node -v)',
      'command(node --version)',
      'command(npm -v)',
      'command(npm --version)',
    ]),
    deny: Object.freeze([
      'write_file(*)',
      'read_file(.env)',
      'command(rm)',
      'command(rmdir)',
      'command(mv)',
      'command(cp)',
      'command(chmod)',
      'command(chown)',
      'command(sudo)',
      'command(systemctl)',
      'command(git push)',
      'command(git commit)',
      'command(git merge)',
      'command(git rebase)',
      'command(git reset)',
      'command(git checkout)',
      'command(git clean)',
      'command(git rm)',
      'command(git branch -d)',
      'command(git branch -D)',
    ]),
  }),
});

export function buildAgyPlanHeadlessSettingsJson(): string {
  return JSON.stringify(AGY_PLAN_HEADLESS_SETTINGS);
}

const AGY_ALLOWED_ENV_KEYS = [
  'HOME',
  'USER',
  'PATH',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LOGNAME',
  'SHELL',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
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

const AGY_WINDOWS_ENV_KEYS = [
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
 * Builds a minimal, conflict-free environment for spawning `agy` headlessly.
 * Preserves core POSIX/XDG variables, strips secrets and desktop-session/keyring vars,
 * and always enforces file-backed token storage with auto-update disabled.
 */
export function buildSanitizedAgyEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};

  for (const key of AGY_ALLOWED_ENV_KEYS) {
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

  if (process.platform === 'win32') {
    for (const key of AGY_WINDOWS_ENV_KEYS) {
      const val = sourceEnv[key];
      if (typeof val === 'string' && val !== '') {
        sanitized[key] = val;
      }
    }
  }

  for (const [key, val] of Object.entries(AGY_FORCED_HEADLESS_ENV)) {
    sanitized[key] = val;
  }

  return sanitized;
}

export interface AgyCliAdapterOptions {
  /** `false` turns the adapter into a fail-closed stub, like claude/codex. Default true. */
  enabled?: boolean;
  bin?: string;
  protocol?: AgyProtocol;
  mode?: AgyMode;
  disableSlashCommands?: boolean;
  defaultModel?: string;
  defaultEffort?: string;
  defaultGroupId?: string;
  modelsCacheTtlMs?: number;
  preflightUsage?: boolean;
  minRemainingPercent?: number;
  cooldownStore?: CooldownRecorder;
  nowFn?: () => number;
  runner?: CommandRunner;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  onLog?: (level: 'info' | 'warn' | 'error', eventType: string, message: string) => void;
}

const VALID_MODES = new Set<string>(AGY_MODES);
const VALID_EFFORTS = new Set<string>(AGY_EFFORTS);
const MODEL_EFFORT_SUFFIX_RE = /(?:-(low|medium|high|xhigh)|\s*\((low|medium|high|xhigh)\))$/i;
const ORCHESTRATOR_MODEL_RE = /\borchestrator\b/i;
const DEFAULT_MODELS_CACHE_TTL_MS = 5 * 60_000;

const RETRYABLE_OPTIONAL_BOOLEAN_FLAGS = new Set<string>(['--disable-slash-commands']);
const RETRYABLE_OPTIONAL_VALUE_FLAGS = new Set<string>(['--conversation', '--effort', '--model']);
const PERMISSION_DENIED_ERROR_RE =
  /\b(?:permission\s+denied|access\s+denied|denied\s+permission|unauthorized|forbidden|eacces|eperm)\b/i;

const EFFORT_COMPAT_ERROR_RE =
  /(?:invalid\s+effort|does\s+not\s+support\s+(?:--)?effort|effort\b.*\b(?:not\s+supported|isn['’]?t\s+adjustable|not\s+adjustable)|unsupported\s+effort|cannot\s+specify\s+--effort)/i;

const UNSUPPORTED_CLI_FLAG_PATTERNS: readonly RegExp[] = [
  /\b(?:unknown|unrecognized|unsupported|invalid)\s+(?:flag|option|argument)\s*:?\s*[`'"]?(--[a-z0-9][a-z0-9-]*)[`'"]?/i,
  /\bunexpected\s+argument\s+[`'"]?(--[a-z0-9][a-z0-9-]*)[`'"]?\s+found\b/i,
  /\bflag\s+provided\s+but\s+not\s+defined\s*:?\s*[`'"]?(-{1,2}[a-z0-9][a-z0-9-]*)[`'"]?/i,
  /\bno\s+such\s+(?:option|flag)\s*:?\s*[`'"]?(--[a-z0-9][a-z0-9-]*)[`'"]?/i,
  /[`'"]?(--[a-z0-9][a-z0-9-]*)[`'"]?\s+is\s+not\s+(?:a\s+)?(?:recognized|supported|valid)\s+(?:flag|option)\b/i,
];

function hasArgFlag(args: readonly string[], flag: string): boolean {
  return args.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
}

/**
 * Detects whether an agy CLI failure clearly reports an unsupported/unrecognized
 * optional CLI flag that is safe to drop on a single retry.
 * Never matches AUTH_REQUIRED, quota/429, permission denied, or security/core flags
 * such as --settings, --mode, or --dangerously-skip-permissions.
 */
export function detectUnsupportedCliFlag(
  stderr: string,
  stdout: string,
  sentArgs: readonly string[],
): string | null {
  if (classifyAgyAuthError({ stdout, stderr })) {
    return null;
  }
  const combined = [stderr, stdout].filter(Boolean).join('\n');
  if (!combined.trim() || PERMISSION_DENIED_ERROR_RE.test(combined)) {
    return null;
  }

  for (const re of UNSUPPORTED_CLI_FLAG_PATTERNS) {
    const match = re.exec(combined);
    if (!match?.[1]) continue;
    const rawFlag = match[1].toLowerCase();
    const normalizedFlag = rawFlag.startsWith('--') ? rawFlag : `--${rawFlag.slice(1)}`;
    const isRetryable =
      RETRYABLE_OPTIONAL_BOOLEAN_FLAGS.has(normalizedFlag) ||
      RETRYABLE_OPTIONAL_VALUE_FLAGS.has(normalizedFlag);
    if (isRetryable && hasArgFlag(sentArgs, normalizedFlag)) {
      return normalizedFlag;
    }
  }
  if (hasArgFlag(sentArgs, '--effort') && EFFORT_COMPAT_ERROR_RE.test(combined)) {
    return '--effort';
  }
  return null;
}

/** The command or file of a tool step in the agy stream, when it gives one. */
function streamToolTarget(line: string): string {
  const rec = JSON.parse(line) as { step_update?: { tool_info?: unknown }; tool_call?: unknown; input?: unknown; args?: unknown };
  return toolTarget(rec.step_update?.tool_info ?? rec.tool_call ?? rec.input ?? rec.args);
}

export function extractStreamProgressDetail(line: string): string | null {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  const evt = typeof rec.event === 'string'
    ? rec.event
    : typeof rec.type === 'string'
      ? rec.type
      : '';

  if (evt === 'step_update' && rec.step_update && typeof rec.step_update === 'object' && !Array.isArray(rec.step_update)) {
    const step = rec.step_update as Record<string, unknown>;
    const stepType = typeof step.step_type === 'string' ? step.step_type : '';
    const state = typeof step.state === 'string' ? step.state : '';
    if (stepType === 'tool' && state === 'ACTIVE') {
      const toolInfo = step.tool_info && typeof step.tool_info === 'object'
        ? (step.tool_info as Record<string, unknown>)
        : undefined;
      const toolName =
        typeof step.tool_name === 'string'
          ? step.tool_name
          : typeof toolInfo?.name === 'string'
            ? toolInfo.name
            : '';
      if (toolName.trim()) {
        return redactSecrets(`Running tool: ${toolName.trim().slice(0, 60)}...`);
      }
      return 'Running tool...';
    }
    if (stepType === 'agent_response') {
      return 'Drafting response...';
    }
    return null;
  }

  if (evt === 'tool_use' || evt === 'tool_call') {
    const toolName =
      typeof rec.name === 'string'
        ? rec.name
        : typeof rec.tool === 'string'
          ? rec.tool
          : (rec.tool_call && typeof rec.tool_call === 'object'
              ? String((rec.tool_call as Record<string, unknown>).name ?? '')
              : '');
    if (toolName.trim()) {
      return redactSecrets(`Running tool: ${toolName.trim().slice(0, 60)}...`);
    }
    return 'Running tool...';
  }

  if (evt === 'thinking' || evt === 'reasoning') {
    return 'Thinking...';
  }

  if (evt === 'status' && typeof rec.message === 'string' && rec.message.trim()) {
    return redactSecrets(rec.message.trim().slice(0, 120));
  }

  if (evt === 'assistant') {
    const msg = rec.message as { content?: unknown } | undefined;
    const text = typeof msg?.content === 'string'
      ? msg.content
      : typeof rec.text === 'string'
        ? rec.text
        : '';
    if (text.trim()) {
      return 'Drafting response...';
    }
  }

  return null;
}

function extractLastJsonBlockAndProse(raw: string): { jsonText: string; proseOutside: string } | null {
  const re = /```json[ \t]*\r?\n([\s\S]*?)\r?\n```/gi;
  let lastMatch: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    lastMatch = match;
  }
  if (!lastMatch) return null;
  const jsonText = lastMatch[1].trim();
  const before = raw.slice(0, lastMatch.index).trim();
  const after = raw.slice(lastMatch.index + lastMatch[0].length).trim();
  const proseOutside = [before, after].filter(Boolean).join('\n\n').trim();
  return { jsonText, proseOutside };
}

/**
 * Removes a single optional CLI flag (and its associated value argument when
 * applicable) from an argument list without mutating the original array.
 */
export function stripCliFlag(args: readonly string[], flag: string): string[] {
  const takesValue = RETRYABLE_OPTIONAL_VALUE_FLAGS.has(flag);
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag) {
      if (takesValue && i + 1 < args.length) {
        i++;
      }
      continue;
    }
    if (arg.startsWith(`${flag}=`)) {
      continue;
    }
    out.push(arg);
  }
  return out;
}

function normalizeConversationId(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (/[\s\x00-\x1f]/.test(trimmed)) {
    throw new AdapterError(
      'INVALID_INPUT',
      'conversationId must not contain whitespace or control characters.',
    );
  }
  return trimmed;
}

function extractConversationIdFromRecord(rec: Record<string, unknown>): string | undefined {
  const direct = rec.conversation_id ?? rec.conversationId;
  if (typeof direct === 'string' && direct.trim()) {
    return direct.trim();
  }
  if (rec.result && typeof rec.result === 'object' && !Array.isArray(rec.result)) {
    const nested = (rec.result as Record<string, unknown>).conversation_id
      ?? (rec.result as Record<string, unknown>).conversationId;
    if (typeof nested === 'string' && nested.trim()) {
      return nested.trim();
    }
  }
  return undefined;
}

function extractConversationIdFromEvents(
  events: readonly Record<string, unknown>[],
  candidate?: Record<string, unknown>,
): string | undefined {
  if (candidate) {
    const fromCandidate = extractConversationIdFromRecord(candidate);
    if (fromCandidate) return fromCandidate;
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const found = extractConversationIdFromRecord(events[i]);
    if (found) return found;
  }
  return undefined;
}

const EFFORT_ALIASES: Readonly<Record<string, AgyEffort>> = {
  low: 'low',
  medium: 'medium',
  med: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  'x-high': 'xhigh',
  'extra-high': 'xhigh',
  extra_high: 'xhigh',
};

/**
 * Normalizes effort values supported by agy CLI and omits `--effort` when
 * rawEffort is empty/whitespace or the target model already embeds an effort
 * suffix (`-low/-medium/-high/-xhigh` or `(Low)/(Medium)/(High)/(XHigh)`).
 * Fails closed on unsupported effort strings.
 */
export function normalizeAgyEffort(
  rawEffort?: string,
  modelId?: string,
): EffortNormalizationResult {
  const modelHasEffortSuffix = Boolean(
    modelId && MODEL_EFFORT_SUFFIX_RE.test(modelId.trim()),
  );
  const isOrchestratorModel = Boolean(
    modelId && ORCHESTRATOR_MODEL_RE.test(modelId.trim()),
  );

  const trimmedEffort = rawEffort?.trim() ?? '';
  if (!trimmedEffort) {
    return {
      modelHasEffortSuffix,
      omittedDueToModelSuffix: false,
      ...(isOrchestratorModel ? { isOrchestratorModel: true } : {}),
    };
  }

  const key = trimmedEffort.toLowerCase();
  const normalized = EFFORT_ALIASES[key];
  if (!normalized || !VALID_EFFORTS.has(normalized)) {
    throw new AdapterError(
      'INVALID_INPUT',
      `Unsupported agy effort "${rawEffort}". Allowed values: ${AGY_EFFORTS.join(', ')}.`,
    );
  }

  if (isOrchestratorModel) {
    return {
      effort: normalized,
      modelHasEffortSuffix,
      omittedDueToModelSuffix: false,
      isOrchestratorModel: true,
      omittedDueToOrchestrator: true,
    };
  }

  if (modelHasEffortSuffix) {
    return {
      effort: normalized,
      modelHasEffortSuffix: true,
      omittedDueToModelSuffix: true,
    };
  }

  return {
    effort: normalized,
    modelHasEffortSuffix: false,
    omittedDueToModelSuffix: false,
  };
}

function stripSingleMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/i);
  return match ? match[1].trim() : trimmed;
}

function isAgyResultEnvelope(obj: Record<string, unknown>): boolean {
  return 'response' in obj || 'denied_actions' in obj || 'conversation_id' in obj;
}

function formatDeniedActions(deniedActions: readonly unknown[]): string {
  const labels = deniedActions.map((item) => {
    if (typeof item === 'string' && item.trim()) {
      return item.trim();
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const action = typeof rec.action === 'string' && rec.action.trim() ? rec.action.trim() : '';
      const displayName =
        typeof rec.display_name === 'string' && rec.display_name.trim()
          ? rec.display_name.trim()
          : '';
      if (action && displayName && action.toLowerCase() !== displayName.toLowerCase()) {
        return `${action} (${displayName})`;
      }
      return action || displayName || 'unknown';
    }
    return 'unknown';
  });
  return redactSecrets(labels.join(', '));
}

export class AgyCliAdapter implements WorkerAdapter {
  readonly name = 'agy-cli';
  readonly status: 'stub' | 'ready';
  readonly protocol: AgyProtocol;
  readonly mode: AgyMode;
  private readonly bin: string;
  private readonly disableSlashCommands: boolean;
  private readonly defaultModel?: string;
  private readonly defaultEffort?: string;
  private readonly defaultGroupId: string;
  private readonly modelsCacheTtlMs: number;
  private modelsCache: AgyModelCatalogEntry[] | null = null;
  private modelsCacheFetchedAtMs = 0;
  private readonly preflightUsage: boolean;
  private readonly minRemainingPercent: number;
  private readonly cooldownStore?: CooldownRecorder;
  private readonly nowFn: () => number;
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private readonly onLog: NonNullable<AgyCliAdapterOptions['onLog']>;

  constructor(options: AgyCliAdapterOptions = {}) {
    this.status = options.enabled === false ? 'stub' : 'ready';
    this.bin = options.bin ?? 'agy';
    this.protocol = options.protocol ?? 'stream-json';
    const mode = options.mode ?? 'plan';
    if (!VALID_MODES.has(mode)) {
      throw new AdapterError(
        'INVALID_INPUT',
        `Unsupported agy mode "${String(mode)}". Allowed modes: ${AGY_MODES.join(', ')}.`,
      );
    }
    this.mode = mode;
    this.disableSlashCommands = options.disableSlashCommands ?? true;
    this.defaultModel = options.defaultModel;
    this.defaultEffort = options.defaultEffort;
    this.defaultGroupId = options.defaultGroupId?.trim() || 'agy-cli';
    const cacheTtl = options.modelsCacheTtlMs ?? DEFAULT_MODELS_CACHE_TTL_MS;
    if (!Number.isFinite(cacheTtl) || cacheTtl < 0) {
      throw new AdapterError(
        'INVALID_INPUT',
        `modelsCacheTtlMs must be a non-negative finite number, got ${String(cacheTtl)}.`,
      );
    }
    this.modelsCacheTtlMs = cacheTtl;
    this.preflightUsage = options.preflightUsage ?? true;
    const minRemaining = options.minRemainingPercent ?? 5;
    if (!Number.isFinite(minRemaining) || minRemaining < 0 || minRemaining > 100) {
      throw new AdapterError(
        'INVALID_INPUT',
        `minRemainingPercent must be between 0 and 100, got ${String(minRemaining)}.`,
      );
    }
    this.minRemainingPercent = minRemaining;
    this.cooldownStore = options.cooldownStore;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.runner = options.runner ?? new NativeCommandRunner();
    this.timeoutMs = options.timeoutMs ?? 300_000;
    this.baseEnv = options.env;
    this.onLog = options.onLog ?? (() => {});
  }

  async listAvailableModels(opts: {
    cwd?: string;
    timeoutMs?: number;
    forceRefresh?: boolean;
    signal?: AbortSignal;
  } = {}): Promise<AgyModelCatalogEntry[]> {
    if (opts.signal?.aborted) {
      throw new AdapterError('CANCELLED', 'agy models aborted by signal.');
    }
    const now = this.nowFn();
    if (
      !opts.forceRefresh &&
      this.modelsCache !== null &&
      this.modelsCacheTtlMs > 0 &&
      now - this.modelsCacheFetchedAtMs < this.modelsCacheTtlMs
    ) {
      return [...this.modelsCache];
    }

    const res = await this.runner.run(this.bin, ['models'], {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs ?? Math.min(this.timeoutMs, 30_000),
      env: this.getSanitizedEnv(),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    if (opts.signal?.aborted) {
      throw new AdapterError('CANCELLED', 'agy models aborted by signal.');
    }

    this.throwIfAuthError({
      stdout: res.stdout,
      stderr: res.stderr,
      exitCode: res.exitCode,
      context: 'models',
    });

    if (res.exitCode !== 0) {
      const detail = redactSecrets((res.stderr || res.stdout || '').trim().slice(0, 400));
      throw new AdapterError(
        'CLI_FAILED',
        `agy models exited with code ${res.exitCode}${detail ? `: ${detail}` : ''}`,
        res.exitCode,
      );
    }

    const entries = parseAgyModelsOutput(res.stdout);
    if (entries.length === 0) {
      this.throwIfAuthError({
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: 0,
        context: 'models',
      });
    } else {
      this.modelsCache = entries;
      this.modelsCacheFetchedAtMs = this.nowFn();
    }

    return [...entries];
  }

  async resolveModel(
    rawModel?: string,
    opts: { cwd?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<AgyModelResolution> {
    if (opts.signal?.aborted) {
      throw new AdapterError('CANCELLED', 'agy model resolution aborted by signal.');
    }
    const requested = rawModel?.trim();
    if (!requested) {
      return { source: 'none' };
    }

    let catalog: AgyModelCatalogEntry[] | null = null;

    try {
      const fetched = await this.listAvailableModels(opts);
      if (fetched.length > 0) {
        catalog = fetched;
      }
    } catch (err) {
      if (
        (err instanceof AdapterError && (err.code === 'AUTH_REQUIRED' || err.code === 'CANCELLED'))
        || opts.signal?.aborted
      ) {
        if (err instanceof AdapterError) throw err;
        throw new AdapterError('CANCELLED', 'agy model resolution aborted by signal.');
      }
    }

    return resolveAgyModelSelection({
      requestedModel: requested,
      catalog,
    });
  }

  private getSanitizedEnv(): NodeJS.ProcessEnv {
    return buildSanitizedAgyEnv(this.baseEnv ?? process.env);
  }

  private throwIfAuthError(input: {
    stdout?: string;
    stderr?: string;
    errorObjects?: readonly unknown[];
    exitCode?: number;
    context: string;
  }): void {
    const hit = classifyAgyAuthError({
      stdout: input.stdout,
      stderr: input.stderr,
      errorObjects: input.errorObjects,
    });
    if (!hit) return;
    throw new AdapterError(
      'AUTH_REQUIRED',
      `agy ${input.context} requires authentication [${hit.matchedPattern}] (fail-fast, no retry): ${redactSecrets(hit.detail)}. Ensure AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true and valid file-backed credentials under HOME/XDG_CONFIG_HOME.`,
      input.exitCode,
    );
  }

  /**
   * Read-only usage inspection via `agy usage --json`.
   * Unlike `checkUsagePreflight`, this never records cooldowns or throws `USAGE_THRESHOLD`
   * when a bucket is low/exhausted, making it safe for `/usage` reporting and delta tracking.
   */
  async inspectUsage(opts: {
    modelId?: string;
    groupId?: string;
    explicitBuckets?: readonly string[];
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {}): Promise<AgyUsageEvaluation> {
    if (opts.signal?.aborted) {
      throw new AdapterError('CANCELLED', 'agy usage inspection aborted by signal.');
    }
    const groupId = opts.groupId?.trim() || this.defaultGroupId;
    const res = await this.runner.run(this.bin, ['usage', '--json'], {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs ?? Math.min(this.timeoutMs, 30_000),
      env: this.getSanitizedEnv(),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    if (opts.signal?.aborted) {
      throw new AdapterError('CANCELLED', 'agy usage inspection aborted by signal.');
    }

    if (res.exitCode !== 0) {
      this.throwIfAuthError({
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: res.exitCode,
        context: 'usage inspection',
      });
      const detail = redactSecrets((res.stderr || res.stdout || '').trim().slice(0, 400));
      throw new AdapterError(
        'CLI_FAILED',
        `agy usage --json exited with code ${res.exitCode}${detail ? `: ${detail}` : ''}`,
        res.exitCode,
      );
    }

    const trimmedStdout = res.stdout.trim();
    if (!trimmedStdout) {
      this.throwIfAuthError({
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: 0,
        context: 'usage inspection',
      });
    } else {
      let parsedUsage: unknown;
      let parseOk = false;
      try {
        parsedUsage = JSON.parse(trimmedStdout);
        parseOk = true;
      } catch {
        this.throwIfAuthError({
          stdout: res.stdout,
          stderr: res.stderr,
          exitCode: 0,
          context: 'usage inspection',
        });
      }
      if (parseOk && parsedUsage && typeof parsedUsage === 'object' && !Array.isArray(parsedUsage)) {
        const root = parsedUsage as Record<string, unknown>;
        const cmd = root.command && typeof root.command === 'object' && !Array.isArray(root.command)
          ? (root.command as Record<string, unknown>)
          : undefined;
        const cmdData = cmd?.data && typeof cmd.data === 'object' && !Array.isArray(cmd.data)
          ? (cmd.data as Record<string, unknown>)
          : undefined;
        const explicitErr = root.error ?? cmd?.error ?? cmdData?.error;
        if (explicitErr !== undefined || root.ok === false) {
          this.throwIfAuthError({
            errorObjects: [explicitErr, root.message, cmd?.message],
            stderr: res.stderr,
            exitCode: 0,
            context: 'usage inspection',
          });
        }
      }
    }

    const evaluation = evaluateAgyUsageJson(res.stdout, {
      groupId,
      provider: this.name,
      modelId: opts.modelId,
      explicitBuckets: opts.explicitBuckets,
      minRemainingPercent: this.minRemainingPercent,
      nowMs: this.nowFn(),
    });

    if (evaluation.buckets.length === 0 && res.stderr.trim()) {
      this.throwIfAuthError({
        stderr: res.stderr,
        exitCode: 0,
        context: 'usage inspection',
      });
    }

    return evaluation;
  }

  async checkUsagePreflight(opts: {
    modelId?: string;
    groupId?: string;
    explicitBuckets?: readonly string[];
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {}): Promise<AgyUsageEvaluation> {
    if (opts.signal?.aborted) {
      throw new AdapterError('CANCELLED', 'agy usage preflight aborted by signal.');
    }
    const groupId = opts.groupId?.trim() || this.defaultGroupId;
    const res = await this.runner.run(this.bin, ['usage', '--json'], {
      cwd: opts.cwd,
      timeoutMs: opts.timeoutMs ?? Math.min(this.timeoutMs, 30_000),
      env: this.getSanitizedEnv(),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });

    if (opts.signal?.aborted) {
      throw new AdapterError('CANCELLED', 'agy usage preflight aborted by signal.');
    }

    if (res.exitCode !== 0) {
      this.throwIfAuthError({
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: res.exitCode,
        context: 'usage preflight',
      });
      const classified = classifyQuotaOrRateLimitError({
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: res.exitCode,
        groupId,
        provider: this.name,
        nowMs: this.nowFn(),
      });
      if (classified) {
        this.recordCooldown(classified.cooldown);
        throw new AdapterError(
          classified.reason === 'quota_exhausted' ? 'QUOTA_EXHAUSTED' : 'RATE_LIMITED',
          `agy usage preflight hit ${classified.reason} (${classified.matchedPattern}) for group "${groupId}"`,
          res.exitCode,
          classified.cooldown,
        );
      }
      const detail = redactSecrets((res.stderr || res.stdout || '').trim().slice(0, 400));
      throw new AdapterError(
        'CLI_FAILED',
        `agy usage --json exited with code ${res.exitCode}${detail ? `: ${detail}` : ''}`,
        res.exitCode,
      );
    }

    const trimmedStdout = res.stdout.trim();
    if (!trimmedStdout) {
      this.throwIfAuthError({
        stdout: res.stdout,
        stderr: res.stderr,
        exitCode: 0,
        context: 'usage preflight',
      });
    } else {
      let parsedUsage: unknown;
      let parseOk = false;
      try {
        parsedUsage = JSON.parse(trimmedStdout);
        parseOk = true;
      } catch {
        this.throwIfAuthError({
          stdout: res.stdout,
          stderr: res.stderr,
          exitCode: 0,
          context: 'usage preflight',
        });
      }
      if (parseOk && parsedUsage && typeof parsedUsage === 'object' && !Array.isArray(parsedUsage)) {
        const root = parsedUsage as Record<string, unknown>;
        const cmd = root.command && typeof root.command === 'object' && !Array.isArray(root.command)
          ? (root.command as Record<string, unknown>)
          : undefined;
        const cmdData = cmd?.data && typeof cmd.data === 'object' && !Array.isArray(cmd.data)
          ? (cmd.data as Record<string, unknown>)
          : undefined;
        const explicitErr = root.error ?? cmd?.error ?? cmdData?.error;
        if (explicitErr !== undefined || root.ok === false) {
          this.throwIfAuthError({
            errorObjects: [explicitErr, root.message, cmd?.message],
            stderr: res.stderr,
            exitCode: 0,
            context: 'usage preflight',
          });
        }
      }
    }

    const evaluation = evaluateAgyUsageJson(res.stdout, {
      groupId,
      provider: this.name,
      modelId: opts.modelId,
      explicitBuckets: opts.explicitBuckets,
      minRemainingPercent: this.minRemainingPercent,
      nowMs: this.nowFn(),
    });

    if (evaluation.buckets.length === 0 && res.stderr.trim()) {
      this.throwIfAuthError({
        stderr: res.stderr,
        exitCode: 0,
        context: 'usage preflight',
      });
    }

    if (!evaluation.ok && evaluation.cooldown && evaluation.blockedBucket) {
      this.recordCooldown(evaluation.cooldown);
      const b = evaluation.blockedBucket;
      const rem = Number(b.remainingPercent.toFixed(2));
      const used = Number(b.usedPercent.toFixed(2));
      throw new AdapterError(
        'USAGE_THRESHOLD',
        `Đã chặn pre-flight nhóm "${groupId}": quota "${b.bucket}" chỉ còn ${rem}% (đã dùng ${used}%, ngưỡng chặn <= ${this.minRemainingPercent}%). Vui lòng đợi reset quota.`,
        0,
        evaluation.cooldown,
      );
    }

    return evaluation;
  }

  async execute(input: WorkerTaskInput): Promise<WorkerExecutionResult> {
    if (this.status === 'stub') {
      throw new AdapterError('NOT_IMPLEMENTED', 'AgyCliAdapter is disabled (set AGY_CLI_ENABLED=true to enable).');
    }
    if (input.signal?.aborted) {
      throw new AdapterError('CANCELLED', 'agy task aborted before execution.');
    }
    const start = Date.now();
    const groupId = input.groupId?.trim() || this.defaultGroupId;
    const effectiveMode = this.resolveEffectiveMode(input);
    // Callers outside the orchestrator (auto-review) pass untrustedInputs next to a bare prompt; put them in it.
    const task: WorkerTaskInput = input.skipPromptEnvelope || !input.untrustedInputs?.length
      ? input
      : {
          ...input,
          skipPromptEnvelope: true,
          prompt: wrapWorkerPrompt({
            runId: input.runId,
            taskInstruction: input.prompt,
            allowedMode: effectiveMode,
            ...(input.worktreeBranch ? { worktreeBranch: input.worktreeBranch } : {}),
            ...(input.hermesContext ? { hermesContext: input.hermesContext } : {}),
            ...(input.conversational !== undefined ? { conversational: input.conversational } : {}),
            untrustedInputs: input.untrustedInputs,
          }),
        };
    const conversationId = normalizeConversationId(task.conversationId);
    const disableSlashCommands = task.disableSlashCommands ?? this.disableSlashCommands;
    // Validate effort syntax fail-closed before spawning any subprocess.
    normalizeAgyEffort(task.effort ?? this.defaultEffort);

    const requestedModel = task.model ?? this.defaultModel;

    if (this.preflightUsage) {
      await this.checkUsagePreflight({
        modelId: requestedModel,
        groupId,
        explicitBuckets: task.usageBuckets,
        cwd: task.cwd,
        timeoutMs: task.timeoutMs ?? this.timeoutMs,
        signal: task.signal,
      });
    }

    const modelResolution = await this.resolveModel(requestedModel, {
      cwd: task.cwd,
      timeoutMs: task.timeoutMs ?? this.timeoutMs,
      signal: task.signal,
    });
    const effortInfo = normalizeAgyEffort(
      task.effort ?? this.defaultEffort,
      modelResolution.resolvedModel,
    );

    if (task.signal?.aborted) {
      throw new AdapterError('CANCELLED', 'agy task aborted before subprocess launch.');
    }

    const ctx = {
      model: modelResolution.resolvedModel,
      modelResolutionSource: modelResolution.source,
      groupId,
      effectiveMode,
      effortInfo,
      conversationId,
      disableSlashCommands,
    };

    if (this.protocol === 'acp') {
      return this.executeAcp(task, start, ctx);
    }
    return this.executeStreamJson(task, start, ctx);
  }

  private resolveEffectiveMode(task: WorkerTaskInput): AgyMode {
    if (task.mode !== undefined && !VALID_MODES.has(task.mode)) {
      throw new AdapterError(
        'INVALID_INPUT',
        `Unsupported agy task mode "${String(task.mode)}". Allowed modes: ${AGY_MODES.join(', ')}.`,
      );
    }

    if (task.allowEdits === true) {
      if (task.mode) return task.mode;
      return this.mode !== 'plan' ? this.mode : 'accept-edits';
    }

    if (task.mode && task.mode !== 'plan') {
      throw new AdapterError(
        'INVALID_INPUT',
        `Modifying agy mode "${task.mode}" requires explicit task.allowEdits=true.`,
      );
    }

    return 'plan';
  }

  private recordCooldown(signal: CooldownSignal): void {
    if (!this.cooldownStore) return;
    this.cooldownStore.setCooldown({
      groupId: signal.groupId,
      provider: signal.provider,
      reason: signal.reason,
      cooldownUntilMs: signal.cooldownUntilMs,
      resetHint: signal.resetHint,
      nowMs: this.nowFn(),
    });
  }

  private async executeStreamJson(
    task: WorkerTaskInput,
    start: number,
    ctx: {
      model?: string;
      modelResolutionSource: string;
      groupId: string;
      effectiveMode: AgyMode;
      effortInfo: EffortNormalizationResult;
      conversationId?: string;
      disableSlashCommands: boolean;
    },
  ): Promise<WorkerExecutionResult> {
    // Follow agy CLI contract: stream-json NDJSON over stdin, NEVER pass prompt in argv.
    const cliMode = ctx.effectiveMode === 'turbo' ? 'auto' : ctx.effectiveMode;
    const args = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '-p=',
      '--mode',
      cliMode,
    ];
    if (ctx.effectiveMode === 'turbo') {
      args.push('--dangerously-skip-permissions');
    } else if (ctx.effectiveMode === 'plan') {
      // Ephemeral read-only session permissions; NEVER pass --dangerously-skip-permissions.
      args.push('--settings', buildAgyPlanHeadlessSettingsJson());
    }
    if (ctx.disableSlashCommands) {
      args.push('--disable-slash-commands');
    }
    if (task.extraDirs && task.extraDirs.length > 0) {
      for (const extraDir of task.extraDirs) {
        const trimmed = extraDir.trim();
        if (trimmed) {
          args.push('--add-dir', trimmed);
        }
      }
    }
    if (ctx.conversationId) {
      args.push('--conversation', ctx.conversationId);
    }
    if (ctx.model) args.push('--model', ctx.model);
    if (
      ctx.effortInfo.effort &&
      !ctx.effortInfo.omittedDueToModelSuffix &&
      !ctx.effortInfo.omittedDueToOrchestrator
    ) {
      args.push('--effort', ctx.effortInfo.effort);
    }

    const stdinFrame = `${JSON.stringify({
      event: 'user',
      message: {
        content: task.prompt,
      },
    })}\n`;

    const runOpts = {
      cwd: task.cwd,
      stdin: stdinFrame,
      timeoutMs: task.timeoutMs ?? this.timeoutMs,
      env: gatedWorkerEnv('agy', ctx.effectiveMode, task.runId, this.getSanitizedEnv()),
      ...(task.signal ? { signal: task.signal } : {}),
      ...(task.onProgress
        ? {
            onStdoutLine: (line: string) => {
              const detail = extractStreamProgressDetail(line);
              if (detail) {
                task.onProgress!(detail, `[agy] ${detail} ${streamToolTarget(line)}`);
              }
            },
          }
        : {}),
    };

    let res = await this.runner.run(this.bin, args, runOpts);

    if (task.signal?.aborted) {
      throw new AdapterError('CANCELLED', 'agy stream-json execution aborted by signal.');
    }

    if (res.exitCode !== 0) {
      const rejectedFlag = detectUnsupportedCliFlag(res.stderr, res.stdout, args);
      if (rejectedFlag) {
        const retryArgs = stripCliFlag(args, rejectedFlag);
        const eventType = rejectedFlag === '--effort' && EFFORT_COMPAT_ERROR_RE.test(`${res.stderr}\n${res.stdout}`)
          ? 'agy_cli_effort_autoheal'
          : 'agy_cli_flag_retry';
        this.onLog(
          'warn',
          eventType,
          `agy stream-json rejected optional flag "${rejectedFlag}"; retrying once without it.`,
        );
        res = await this.runner.run(this.bin, retryArgs, runOpts);
        if (task.signal?.aborted) {
          throw new AdapterError('CANCELLED', 'agy stream-json execution aborted by signal.');
        }
      }
    }

    if (res.exitCode !== 0) {
      this.throwForFailure(res.exitCode, res.stdout, res.stderr, ctx.groupId, 'stream-json');
    }

    const parsed = this.parseStreamJsonOutput(
      res.stdout,
      res.stderr,
      ctx.groupId,
      task.allowPlainTextChatFallback === true,
    );
    return {
      adapter: this.name,
      handoff: parsed.handoff,
      exitCode: res.exitCode,
      durationMs: Date.now() - start,
      ...(parsed.conversationId ? { conversationId: parsed.conversationId } : {}),
      ...(ctx.model ? { resolvedModel: ctx.model } : {}),
      modelResolutionSource: ctx.modelResolutionSource,
    };
  }

  private throwForFailure(
    exitCode: number,
    stdout: string,
    stderr: string,
    groupId: string,
    protocol: AgyProtocol,
    errorObjects?: readonly unknown[],
  ): never {
    this.throwIfAuthError({
      stdout,
      stderr,
      errorObjects,
      exitCode,
      context: protocol,
    });
    const classified = classifyQuotaOrRateLimitError({
      stdout,
      stderr,
      errorObjects,
      exitCode,
      groupId,
      provider: this.name,
      nowMs: this.nowFn(),
    });
    if (classified) {
      this.recordCooldown(classified.cooldown);
      const hint = classified.cooldown.resetHint ? ` (${classified.cooldown.resetHint})` : '';
      throw new AdapterError(
        classified.reason === 'quota_exhausted' ? 'QUOTA_EXHAUSTED' : 'RATE_LIMITED',
        `agy ${protocol} hit ${classified.reason} [${classified.matchedPattern}]${hint} for group "${groupId}"`,
        exitCode,
        classified.cooldown,
      );
    }
    const detail = redactSecrets((stderr || stdout || '').trim().slice(0, 400));
    throw new AdapterError(
      'CLI_FAILED',
      `agy ${protocol} exited with code ${exitCode}${detail ? `: ${detail}` : ''}`,
      exitCode,
    );
  }

  private parseStreamJsonOutput(
    stdout: string,
    stderr: string,
    groupId: string,
    allowPlainTextChatFallback = false,
  ): { handoff: WorkerHandoff; conversationId?: string } {
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (lines.length === 0) {
      this.throwIfAuthError({
        stdout,
        stderr,
        exitCode: 0,
        context: 'stream-json',
      });
      const classified = classifyQuotaOrRateLimitError({
        stdout,
        stderr,
        groupId,
        provider: this.name,
        nowMs: this.nowFn(),
      });
      if (classified) {
        this.recordCooldown(classified.cooldown);
        throw new AdapterError(
          classified.reason === 'quota_exhausted' ? 'QUOTA_EXHAUSTED' : 'RATE_LIMITED',
          `agy stream-json hit ${classified.reason} [${classified.matchedPattern}] for group "${groupId}"`,
          0,
          classified.cooldown,
        );
      }
      throw new AdapterError('INVALID_JSON', 'agy stream-json produced empty stdout.');
    }

    const events: Record<string, unknown>[] = [];
    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        this.throwIfAuthError({
          stdout,
          stderr,
          exitCode: 0,
          context: 'stream-json',
        });
        const classified = classifyQuotaOrRateLimitError({
          stdout,
          stderr,
          groupId,
          provider: this.name,
          nowMs: this.nowFn(),
        });
        if (classified) {
          this.recordCooldown(classified.cooldown);
          throw new AdapterError(
            classified.reason === 'quota_exhausted' ? 'QUOTA_EXHAUSTED' : 'RATE_LIMITED',
            `agy stream-json hit ${classified.reason} [${classified.matchedPattern}] for group "${groupId}"`,
            0,
            classified.cooldown,
          );
        }
        const msg = err instanceof Error ? err.message : String(err);
        throw new AdapterError('INVALID_JSON', `Malformed NDJSON line from agy stream-json: ${msg}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new AdapterError('INVALID_JSON', 'Each NDJSON event from agy must be a JSON object.');
      }
      events.push(parsed as Record<string, unknown>);
    }

    const errorEvent = [...events].reverse().find(
      (e) => e.type === 'error' || e.event === 'error' || e.error !== undefined,
    );
    if (errorEvent) {
      this.throwForFailure(1, stdout, stderr, groupId, 'stream-json', [errorEvent]);
    }

    const candidate = [...events].reverse().find(
      (e) =>
        e.handoff !== undefined ||
        e.type === 'result' ||
        e.event === 'result' ||
        e.event === 'assistant' ||
        e.result !== undefined,
    );
    if (!candidate) {
      throw new AdapterError('INVALID_JSON', 'agy stream-json did not emit a final result/handoff event.');
    }

    const conversationId = extractConversationIdFromEvents(events, candidate);
    const wrapResult = (handoff: WorkerHandoff) => ({
      handoff,
      ...(conversationId ? { conversationId } : {}),
    });

    if (candidate.handoff !== undefined) {
      return wrapResult(normalizeHandoffObject(candidate.handoff, this.name));
    }
    if (typeof candidate.result === 'string') {
      return wrapResult(extractWorkerHandoff(candidate.result, this.name, { allowPlainTextChatFallback }));
    }
    if (candidate.result && typeof candidate.result === 'object' && !Array.isArray(candidate.result)) {
      const resultObj = candidate.result as Record<string, unknown>;
      if (isAgyResultEnvelope(resultObj)) {
        const deniedActions = Array.isArray(resultObj.denied_actions)
          ? resultObj.denied_actions
          : [];
        if (deniedActions.length > 0) {
          const deniedList = formatDeniedActions(deniedActions);
          throw new AdapterError(
            'CLI_FAILED',
            `agy stream-json denied permission for action(s): ${deniedList}. Headless mode cannot prompt for approval.`,
          );
        }

        if (
          typeof resultObj.status === 'string' &&
          resultObj.status.trim() &&
          resultObj.status.trim().toUpperCase() !== 'SUCCESS'
        ) {
          const safeStatus = redactSecrets(resultObj.status.trim());
          throw new AdapterError(
            'CLI_FAILED',
            `agy stream-json returned non-SUCCESS status "${safeStatus}".`,
          );
        }

        if (typeof resultObj.response !== 'string') {
          throw new AdapterError(
            'INVALID_JSON',
            'agy stream-json result envelope is missing string "response".',
          );
        }

        const unwrapped = stripSingleMarkdownFence(resultObj.response);
        if (!unwrapped) {
          throw new AdapterError(
            'INVALID_JSON',
            'agy stream-json result.response is empty.',
          );
        }
        try {
          return wrapResult(parseHandoffJson(unwrapped, this.name));
        } catch (err) {
          const rawResponse = resultObj.response.trim();
          const extracted = extractLastJsonBlockAndProse(rawResponse);
          if (extracted) {
            try {
              const handoff = parseHandoffJson(extracted.jsonText, this.name);
              if (!handoff.reply && extracted.proseOutside) {
                handoff.reply = extracted.proseOutside;
              }
              return wrapResult(handoff);
            } catch {
              // Fall through to balanced JSON extraction or plain-text synthesis.
            }
          }
          try {
            return wrapResult(extractWorkerHandoff(rawResponse, this.name));
          } catch {
            // Fall through to plain-text conversational synthesis (chat mode) or fail closed.
          }
          if (allowPlainTextChatFallback) {
            const firstLine = rawResponse
              .split(/\r?\n/)
              .map((line) => line.replace(/^#+\s*/, '').trim())
              .find(Boolean) ?? rawResponse;
            const summary = firstLine.length > 200 ? `${firstLine.slice(0, 197)}...` : firstLine;
            return wrapResult({
              schemaVersion: 1,
              source: this.name,
              status: 'ok',
              summary: redactSecrets(summary),
              reply: redactSecrets(rawResponse),
              touchedFiles: [],
              commands: [],
              actions: [],
              verifyStatus: 'SKIPPED',
              done: true,
              raw: resultObj,
            });
          }
          const detail = err instanceof Error ? err.message : String(err);
          throw new AdapterError(
            'INVALID_JSON',
            `agy stream-json result.response is not a valid WorkerHandoff JSON object (fail-closed): ${redactSecrets(detail)}`,
          );
        }
      }
      return wrapResult(normalizeHandoffObject(resultObj, this.name));
    }
    if (candidate.message && typeof candidate.message === 'object' && !Array.isArray(candidate.message)) {
      const msgObj = candidate.message as Record<string, unknown>;
      if (typeof msgObj.content === 'string') {
        return wrapResult(extractWorkerHandoff(msgObj.content, this.name, { allowPlainTextChatFallback }));
      }
    }
    if (typeof candidate.text === 'string') {
      return wrapResult(extractWorkerHandoff(candidate.text, this.name, { allowPlainTextChatFallback }));
    }
    return wrapResult(normalizeHandoffObject(candidate, this.name));
  }

  private async executeAcp(
    task: WorkerTaskInput,
    start: number,
    ctx: {
      model?: string;
      modelResolutionSource: string;
      groupId: string;
      effectiveMode: AgyMode;
      effortInfo: EffortNormalizationResult;
      conversationId?: string;
      disableSlashCommands: boolean;
    },
  ): Promise<WorkerExecutionResult> {
    const acpMode = ctx.effectiveMode === 'turbo' ? 'auto' : ctx.effectiveMode;
    const requestFrame = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'session/prompt',
      params: {
        runId: task.runId,
        prompt: task.prompt,
        cwd: task.cwd,
        ...(ctx.conversationId ? { conversationId: ctx.conversationId } : {}),
        ...(ctx.model ? { model: ctx.model } : {}),
        mode: acpMode,
        ...(ctx.effectiveMode === 'turbo' ? { dangerouslySkipPermissions: true } : {}),
        ...(ctx.effortInfo.effort &&
        !ctx.effortInfo.omittedDueToModelSuffix &&
        !ctx.effortInfo.omittedDueToOrchestrator
          ? { effort: ctx.effortInfo.effort }
          : {}),
      },
    });

    const res = await this.runner.run(this.bin, ['acp'], {
      cwd: task.cwd,
      stdin: `${requestFrame}\n`,
      timeoutMs: task.timeoutMs ?? this.timeoutMs,
      env: gatedWorkerEnv('agy', ctx.effectiveMode, task.runId, this.getSanitizedEnv()),
      ...(task.signal ? { signal: task.signal } : {}),
    });

    if (task.signal?.aborted) {
      throw new AdapterError('CANCELLED', 'agy acp execution aborted by signal.');
    }

    if (res.exitCode !== 0) {
      this.throwForFailure(res.exitCode, res.stdout, res.stderr, ctx.groupId, 'acp');
    }

    const parsed = this.parseAcpOutput(res.stdout, res.stderr, ctx.groupId);
    return {
      adapter: this.name,
      handoff: parsed.handoff,
      exitCode: res.exitCode,
      durationMs: Date.now() - start,
      ...(parsed.conversationId ? { conversationId: parsed.conversationId } : {}),
      ...(ctx.model ? { resolvedModel: ctx.model } : {}),
      modelResolutionSource: ctx.modelResolutionSource,
    };
  }

  private parseAcpOutput(
    stdout: string,
    stderr: string,
    groupId: string,
  ): { handoff: WorkerHandoff; conversationId?: string } {
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (lines.length === 0) {
      this.throwIfAuthError({
        stdout,
        stderr,
        exitCode: 0,
        context: 'acp',
      });
      throw new AdapterError('INVALID_JSON', 'agy acp produced empty stdout.');
    }

    let responseFrame: Record<string, unknown> | null = null;
    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        this.throwIfAuthError({
          stdout,
          stderr,
          exitCode: 0,
          context: 'acp',
        });
        const msg = err instanceof Error ? err.message : String(err);
        throw new AdapterError('INVALID_JSON', `Malformed JSON-RPC line from agy acp: ${msg}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new AdapterError('INVALID_JSON', 'Each ACP frame must be a JSON object.');
      }
      const rec = parsed as Record<string, unknown>;
      if (rec.id === 1) {
        responseFrame = rec;
      }
    }

    if (!responseFrame) {
      throw new AdapterError('INVALID_JSON', 'agy acp did not return JSON-RPC response for id=1.');
    }
    if (responseFrame.error) {
      this.throwForFailure(1, stdout, stderr, groupId, 'acp', [responseFrame.error]);
    }

    const result = responseFrame.result;
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new AdapterError('INVALID_JSON', 'agy acp JSON-RPC response missing object "result".');
    }
    const rec = result as Record<string, unknown>;
    const conversationId = extractConversationIdFromRecord(rec);
    const wrapResult = (handoff: WorkerHandoff) => ({
      handoff,
      ...(conversationId ? { conversationId } : {}),
    });
    if (rec.handoff !== undefined) {
      return wrapResult(normalizeHandoffObject(rec.handoff, `${this.name}:acp`));
    }
    if (typeof rec.text === 'string') {
      return wrapResult(extractWorkerHandoff(rec.text, `${this.name}:acp`));
    }
    return wrapResult(normalizeHandoffObject(rec, `${this.name}:acp`));
  }
}
