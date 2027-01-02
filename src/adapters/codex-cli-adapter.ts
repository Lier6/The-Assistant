import { toolTarget } from '../activity.ts';
import { wrapWorkerPrompt } from '../orchestrator/prompt-envelope.ts';
import { gatedWorkerEnv } from '../policy/preexec-gate.ts';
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

export interface CodexCliAdapterOptions {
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
const CODEX_AUTH_ERROR_RE =
  /\b(?:not\s+logged\s+in|authentication|invalid\s+api\s+key|unauthorized|login\s+required)\b/i;

const SYNTHETIC_MODEL_ALIAS_RE = /^(?:codex-)?(?:heavy|light|fast)-(?:high|medium|low|lite)$/i;

export function normalizeCodexModel(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (SYNTHETIC_MODEL_ALIAS_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/**
 * Builds a minimal subprocess environment for OpenAI Codex CLI.
 * Preserves HOME/XDG/CODEX_HOME (for BYO ChatGPT Plus/Pro subscription auth)
 * and optional OPENAI_API_KEY, while stripping DISCORD_BOT_TOKEN and ANTHROPIC_API_KEY.
 */
export function buildSanitizedCodexEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const sanitized = buildSanitizedSubprocessEnv(sourceEnv, [
    'OPENAI_API_KEY',
    'CODEX_HOME',
  ]);
  sanitized.CI = '1';
  sanitized.TERM = 'dumb';
  return sanitized;
}

function parseCodexJsonlLine(
  line: string,
  state: {
    threadId?: string;
    messageParts: string[];
    errorMessages: string[];
    turnFailed: boolean;
    errorObjects: unknown[];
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

  if (event.type === 'thread.started') {
    if (typeof event.thread_id === 'string' && event.thread_id.trim()) {
      state.threadId = event.thread_id.trim();
    }
    return;
  }

  if (event.type === 'item.started') {
    const item = event.item as { type?: unknown } | undefined;
    const itemType = typeof item?.type === 'string' ? item.type : '';
    if (itemType === 'command_execution' || itemType === 'file_change' || itemType === 'mcp_tool_call') {
      onProgress?.(`[codex] ${itemType}`, `[codex] ${itemType}: ${toolTarget(item)}`);
    }
    return;
  }

  if (event.type === 'item.completed') {
    const item = event.item as { type?: unknown; text?: unknown } | undefined;
    if (item?.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
      state.messageParts.push(item.text);
    }
    return;
  }

  if (event.type === 'turn.failed' || event.type === 'error') {
    state.turnFailed = true;
    state.errorObjects.push(event);
    const errObj = event.error as { message?: unknown } | undefined;
    const msg = typeof event.message === 'string'
      ? event.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : '';
    if (msg.trim()) {
      state.errorMessages.push(msg.trim());
    }
  }
}

/**
 * Headless OpenAI Codex CLI adapter (`codex exec --json ... -`).
 * Opt-in: stays a fail-closed NOT_IMPLEMENTED stub unless `enabled: true`.
 */
export class CodexCliAdapter implements WorkerAdapter {
  readonly name = 'codex-cli';
  readonly status: 'stub' | 'ready';
  private readonly enabled: boolean;
  private readonly bin: string;
  private readonly defaultModel?: string;
  private readonly cooldownStore?: CooldownRecorder;
  private readonly nowFn: () => number;
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;
  private readonly env?: NodeJS.ProcessEnv;

  constructor(options: CodexCliAdapterOptions = {}) {
    this.enabled = options.enabled === true;
    this.status = this.enabled ? 'ready' : 'stub';
    this.bin = options.bin?.trim() || 'codex';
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
        'CodexCliAdapter is disabled (set CODEX_CLI_ENABLED=true to enable).',
      );
    }

    const mode = (task.mode ?? 'plan').trim().toLowerCase();
    if (!VALID_MODES.has(mode)) {
      throw new AdapterError(
        'INVALID_INPUT',
        `Unsupported Codex execution mode "${task.mode}". Allowed: plan, auto, accept-edits, turbo.`,
      );
    }
    const allowEdits = mode !== 'plan';
    if (allowEdits && task.allowEdits !== true) {
      throw new AdapterError(
        'INVALID_INPUT',
        `Execution mode "${mode}" requires explicit allowEdits=true.`,
      );
    }

    const resolvedModel = normalizeCodexModel(task.model ?? this.defaultModel);
    const conversationId = task.conversationId?.trim();
    const args: string[] = conversationId
      ? ['exec', 'resume', conversationId, '--json', '--skip-git-repo-check']
      : ['exec', '--json', '--skip-git-repo-check'];

    if (!allowEdits) {
      args.push('--sandbox', 'read-only');
    } else {
      args.push('--full-auto');
    }

    if (!conversationId && task.cwd?.trim()) {
      args.push('--cd', task.cwd.trim());
    }

    if (resolvedModel) {
      args.push('--model', resolvedModel);
    }

    if (!conversationId) {
      for (const dir of task.extraDirs ?? []) {
        const trimmed = dir.trim();
        if (trimmed) {
          args.push('--add-dir', trimmed);
        }
      }
    }

    args.push('-');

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

    const jsonlState: {
      threadId?: string;
      messageParts: string[];
      errorMessages: string[];
      turnFailed: boolean;
      errorObjects: unknown[];
    } = {
      messageParts: [],
      errorMessages: [],
      turnFailed: false,
      errorObjects: [],
    };

    const startMs = this.nowFn();
    const res = await this.runner.run(this.bin, args, {
      cwd: task.cwd,
      stdin: promptPayload,
      env: gatedWorkerEnv('codex', mode, task.runId, buildSanitizedCodexEnv(this.env ?? process.env)),
      timeoutMs: task.timeoutMs ?? this.timeoutMs,
      signal: task.signal,
      streamStdout: true,
      onStdoutLine: (line) => {
        parseCodexJsonlLine(line, jsonlState, task.onProgress);
      },
    });
    const durationMs = Math.max(0, this.nowFn() - startMs);

    if (
      !jsonlState.threadId
      && jsonlState.messageParts.length === 0
      && !jsonlState.turnFailed
      && res.stdout.trim()
    ) {
      for (const line of res.stdout.split(/\r?\n/)) {
        parseCodexJsonlLine(line, jsonlState, task.onProgress);
      }
    }

    if (res.exitCode !== 0 || jsonlState.turnFailed) {
      const combined = [
        res.stderr,
        ...jsonlState.errorMessages,
        res.stdout,
      ].filter(Boolean).join('\n');

      if (CODEX_AUTH_ERROR_RE.test(combined)) {
        throw new AdapterError(
          'AUTH_REQUIRED',
          `Codex CLI authentication required: ${redactSecrets(combined.trim().slice(0, 400))}`,
          res.exitCode,
        );
      }

      const quota = classifyQuotaOrRateLimitError({
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        errorObjects: jsonlState.errorObjects,
        groupId: task.groupId ?? 'codex',
        provider: 'codex-cli',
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
          `Codex CLI ${quota.reason}: ${redactSecrets(combined.trim().slice(0, 300))}`,
          res.exitCode,
          quota.cooldown,
        );
      }

      const errDetail = (res.stderr.trim() || jsonlState.errorMessages.join('; ') || res.stdout.trim() || 'non-zero exit')
        .slice(0, 400);
      throw new AdapterError(
        'CLI_FAILED',
        `Codex CLI failed (exit=${res.exitCode}): ${redactSecrets(errDetail)}`,
        res.exitCode,
      );
    }

    const candidateText = jsonlState.messageParts.join('\n').trim() || res.stdout.trim();
    const handoff = extractWorkerHandoff(candidateText, this.name, {
      allowPlainTextChatFallback: task.allowPlainTextChatFallback,
    });

    return {
      adapter: this.name,
      handoff,
      exitCode: res.exitCode,
      durationMs,
      ...(jsonlState.threadId ? { conversationId: jsonlState.threadId } : {}),
      ...(resolvedModel ? { resolvedModel, modelResolutionSource: 'codex-cli' } : {}),
    };
  }
}
