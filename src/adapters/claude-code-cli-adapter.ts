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

function parseClaudeStreamLine(
  line: string,
  state: {
    sessionId?: string;
    assistantTextParts: string[];
    resultText?: string;
    isError: boolean;
    errorObjects: unknown[];
  },
  onProgress?: (detail: string) => void,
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
          onProgress?.(`[claude] Tool: ${rec.name.trim()}`);
        } else if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
          state.assistantTextParts.push(rec.text);
        }
      }
    }
    return;
  }

  if (event.type === 'result') {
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
    });

    const sanitizedEnv = buildSanitizedClaudeEnv(this.env ?? process.env);
    const startMs = this.nowFn();
    let streamState = makeStreamState();
    let res = await this.runner.run(this.bin, args, {
      cwd: task.cwd,
      stdin: promptPayload,
      env: sanitizedEnv,
      timeoutMs: task.timeoutMs ?? this.timeoutMs,
      signal: task.signal,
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

    if (res.exitCode !== 0 || streamState.isError) {
      const combined = [
        res.stderr,
        streamState.resultText ?? '',
        res.stdout,
      ].filter(Boolean).join('\n');

      if (CLAUDE_AUTH_ERROR_RE.test(combined)) {
        throw new AdapterError(
          'AUTH_REQUIRED',
          `Claude Code authentication required: ${redactSecrets(combined.trim().slice(0, 400))}`,
          res.exitCode,
        );
      }

      const quota = classifyQuotaOrRateLimitError({
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        errorObjects: streamState.errorObjects,
        groupId: task.groupId ?? 'claude',
        provider: 'claude-cli',
        nowMs: this.nowFn(),
      });
      if (quota) {
        this.cooldownStore?.setCooldown({
          groupId: quota.cooldown.groupId,
          provider: quota.cooldown.provider,
          reason: quota.cooldown.reason,
          cooldownUntilMs: quota.cooldown.cooldownUntilMs,
          resetHint: quota.cooldown.resetHint,
          nowMs: this.nowFn(),
        });
        const code = quota.reason === '429_rate_limit' ? 'RATE_LIMITED' : 'QUOTA_EXHAUSTED';
        throw new AdapterError(
          code,
          `Claude Code ${quota.reason}: ${redactSecrets(combined.trim().slice(0, 300))}`,
          res.exitCode,
          quota.cooldown,
        );
      }

      const errDetail = (res.stderr.trim() || streamState.resultText?.trim() || res.stdout.trim() || 'non-zero exit')
        .slice(0, 400);
      throw new AdapterError(
        'CLI_FAILED',
        `Claude Code CLI failed (exit=${res.exitCode}): ${redactSecrets(errDetail)}`,
        res.exitCode,
      );
    }

    const candidateText = (
      streamState.resultText?.trim()
      || streamState.assistantTextParts.join('\n').trim()
      || res.stdout.trim()
    );
    const handoff = extractWorkerHandoff(candidateText, this.name, {
      allowPlainTextChatFallback: task.allowPlainTextChatFallback,
    });

    return {
      adapter: this.name,
      handoff,
      exitCode: res.exitCode,
      durationMs,
      ...(streamState.sessionId ? { conversationId: streamState.sessionId } : {}),
      ...(resolvedModel ? { resolvedModel, modelResolutionSource: 'claude-cli' } : {}),
    };
  }
}
