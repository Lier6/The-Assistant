/** Bring-your-own-agent: any non-interactive CLI described in a JSON file. */
import fs from 'node:fs';
import { gatedWorkerEnv } from '../policy/preexec-gate.ts';
import { redactSecrets } from '../policy/redact.ts';
import { wrapWorkerPrompt } from '../orchestrator/prompt-envelope.ts';
import { extractWorkerHandoff } from './handoff-extract.ts';
import {
  AdapterError,
  NativeCommandRunner,
  buildSanitizedSubprocessEnv,
  type CommandRunner,
  type WorkerAdapter,
  type WorkerExecutionResult,
  type WorkerTaskInput,
} from './types.ts';

export interface GenericCliSpec {
  /** Driver name used by routing config, e.g. "opencode". */
  name: string;
  bin: string;
  /** Arguments for read-only turns. Without them the CLI is refused for plan mode. */
  planArgs?: string[];
  /** Arguments for turns that may edit files. */
  editArgs?: string[];
  modelFlag?: string;
  promptVia?: 'stdin' | 'arg';
  /** Extra environment variable names the CLI needs (for its own credentials). */
  envKeys?: string[];
}

const RESERVED = new Set(['agy', 'agy-cli', 'claude', 'claude-cli', 'claude-code-cli', 'codex', 'codex-cli']);
const isStringList = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string'));

export function loadGenericCliSpecs(filePath: string): GenericCliSpec[] {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
  if (!Array.isArray(parsed)) throw new Error('CLI adapter file must contain a JSON array.');
  return parsed.map((entry: GenericCliSpec, i) => {
    const name = String(entry?.name ?? '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(name) || RESERVED.has(name)) {
      throw new Error(`CLI adapter #${i + 1}: invalid or reserved name "${name}".`);
    }
    if (typeof entry.bin !== 'string' || !entry.bin.trim()) throw new Error(`CLI adapter ${name}: bin is required.`);
    if (![entry.planArgs, entry.editArgs, entry.envKeys].every(isStringList)) {
      throw new Error(`CLI adapter ${name}: planArgs/editArgs/envKeys must be string arrays.`);
    }
    return { ...entry, name };
  });
}

export class GenericCliAdapter implements WorkerAdapter {
  readonly name: string;
  private readonly spec: GenericCliSpec;
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;

  constructor(spec: GenericCliSpec, options: { runner?: CommandRunner; timeoutMs?: number } = {}) {
    this.spec = spec;
    this.name = spec.name;
    this.runner = options.runner ?? new NativeCommandRunner();
    this.timeoutMs = options.timeoutMs ?? 600_000;
  }

  async execute(task: WorkerTaskInput): Promise<WorkerExecutionResult> {
    const mode = task.mode ?? 'plan';
    if (mode !== 'plan' && task.allowEdits !== true) {
      throw new AdapterError('INVALID_INPUT', `Mode "${mode}" requires explicit allowEdits=true.`);
    }
    const base = mode === 'plan' ? this.spec.planArgs : this.spec.editArgs;
    if (!base) {
      throw new AdapterError('MISSING_CONFIG', `${this.name} has no ${mode === 'plan' ? 'planArgs' : 'editArgs'}.`);
    }
    const prompt = task.skipPromptEnvelope
      ? task.prompt
      : wrapWorkerPrompt({
          runId: task.runId,
          taskInstruction: task.prompt,
          allowedMode: mode,
          ...(task.contextBlock ? { contextBlock: task.contextBlock } : {}),
          ...(task.conversational !== undefined ? { conversational: task.conversational } : {}),
          ...(task.untrustedInputs ? { untrustedInputs: task.untrustedInputs } : {}),
        });
    const args = [...base];
    if (task.model && this.spec.modelFlag) args.push(this.spec.modelFlag, task.model);
    if (this.spec.promptVia === 'arg') args.push(prompt);
    const start = Date.now();
    const res = await this.runner.run(this.spec.bin, args, {
      cwd: task.cwd,
      ...(this.spec.promptVia === 'arg' ? {} : { stdin: prompt }),
      // The gate has no shim target for custom CLIs; they share the codex setting.
      env: gatedWorkerEnv('codex', mode, task.runId, buildSanitizedSubprocessEnv(process.env, this.spec.envKeys)),
      timeoutMs: task.timeoutMs ?? this.timeoutMs,
      signal: task.signal,
      onStdoutLine: (line) => task.onProgress?.(line.slice(0, 200)),
    });
    if (task.signal?.aborted) throw new AdapterError('CANCELLED', `${this.name} aborted.`);
    if (res.exitCode !== 0) {
      throw new AdapterError(
        'CLI_FAILED',
        `${this.name} exited ${res.exitCode}: ${redactSecrets((res.stderr || res.stdout).slice(-500))}`,
        res.exitCode,
      );
    }
    return {
      adapter: this.name,
      handoff: extractWorkerHandoff(res.stdout, this.name, {
        allowPlainTextChatFallback: task.allowPlainTextChatFallback,
      }),
      exitCode: res.exitCode,
      durationMs: Date.now() - start,
    };
  }
}
