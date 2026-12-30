/**
 * Pre-execution approval gate. Workers ask before running a command; dangerous ones are held
 * until an allowlisted Discord user decides. Workers can only *ask*: the decision never travels
 * through anything they can write to.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  consumeApproval, createApprovalGrant, DESTRUCTIVE_SHIMS, isPlainShellCall, quoteArg, runsRestOfGrant,
  waitsForEarlierCommand, type ApprovalGrant,
} from './destructive-command.ts';
import { PolicyGate } from './policy-gate.ts';
import { readProcStat } from './proc-stat.ts';
import { redactSecrets } from './redact.ts';

export type PreExecTarget = 'claude' | 'agy' | 'codex';

export const SHIMMED_COMMANDS = [
  'git', 'rm', 'rmdir', 'unlink', 'sudo', 'systemctl', 'chmod', 'chown', 'apt', 'apt-get',
  'dpkg', 'ufw', 'iptables', 'reboot', 'shutdown', 'crontab', 'pkill',
  'find', 'shred', 'truncate', 'dd', 'kill', 'service', 'mkfs', 'passwd', 'useradd', 'usermod',
  'env', 'xargs',
  ...DESTRUCTIVE_SHIMS,
] as const;

const SENSITIVE_SHIM_CASE = '*.env*|*.pem*|*.key*|*id_rsa*|*id_ed25519*|*id_ecdsa*';

/** Shells & interpreters checked only when invoked with inline-code flags or sensitive file markers. */
export const FAST_FILTERED_SHIMS: ReadonlyArray<{ name: string; casePattern: string }> = [
  { name: 'bash', casePattern: `-c*|-[!-]*c*|${SENSITIVE_SHIM_CASE}` },
  { name: 'sh', casePattern: `-c*|-[!-]*c*|${SENSITIVE_SHIM_CASE}` },
  { name: 'zsh', casePattern: `-c*|-[!-]*c*|${SENSITIVE_SHIM_CASE}` },
  { name: 'node', casePattern: `-e|--eval|-p|--print|${SENSITIVE_SHIM_CASE}` },
  { name: 'python', casePattern: `-c|-c*|${SENSITIVE_SHIM_CASE}` },
  { name: 'python3', casePattern: `-c|-c*|${SENSITIVE_SHIM_CASE}` },
  { name: 'perl', casePattern: `-e|-E|-e*|-E*|${SENSITIVE_SHIM_CASE}` },
  { name: 'ruby', casePattern: `-e|-E|-e*|-E*|${SENSITIVE_SHIM_CASE}` },
];

const AGY_PRETOOL_MATCHER =
  'run_command|read_file|write_file|edit_file|view_file|replace_file_content|multi_replace_file_content|write_to_file';

const APPROVAL_SUPPRESS_TTL_MS = 15_000;
/** A command behind another one is reached only after the earlier one (`npm ci`) finishes. */
const MULTI_COMMAND_APPROVAL_TTL_MS = 600_000;

interface StoredApproval {
  runId: string;
  /** Directory and target-selecting variables: the same words elsewhere are a different action. */
  context: string;
  grant: ApprovalGrant;
  expiresAtMs: number;
  /** Process token (`pid:startTime`) of the shell shim that owns this grant, if bound. */
  ownerProcess?: string;
  ownerVerifiedInProc?: boolean;
}

function isProcessAlive(token: string): boolean {
  const sep = token.indexOf(':');
  if (sep <= 0) return false;
  const pid = Number(token.slice(0, sep));
  const startTime = token.slice(sep + 1);
  const stat = readProcStat(pid);
  return stat !== null && stat.startTime === startTime && stat.state !== 'Z' && stat.state !== 'X';
}

export interface PreExecRequest {
  id: string;
  runId: string;
  tool: string;
  subject: string;
  reasons: string[];
}

export interface PreExecGateOptions {
  targets: readonly PreExecTarget[];
  /** Directory for generated PATH shims (agy/codex). */
  shimDir: string;
  /** Directory for generated native agy PreToolUse plugin hook; empty string disables it. */
  agyPluginDir?: string;
  timeoutMs?: number;
  /** How long a single-use approval grant stays valid for inner shim calls. */
  approvalTtlMs?: number;
  onRequest: (request: PreExecRequest) => Promise<void>;
  onSettled?: (request: PreExecRequest, approved: boolean, by: string) => void;
}

export function parsePreExecTargets(raw: string | undefined): PreExecTarget[] {
  const value = raw?.trim().toLowerCase() ?? '';
  if (!value || ['off', 'false', '0', 'none'].includes(value)) return [];
  if (['all', 'true', '1', 'on'].includes(value)) return ['claude', 'agy', 'codex'];
  const targets = value.split(',').map((v) => v.trim()).filter(Boolean);
  const bad = targets.find((v) => v !== 'claude' && v !== 'agy' && v !== 'codex');
  if (bad) throw new Error(`THE_ASSISTANT_PREEXEC_GATE: unknown target "${bad}".`);
  return targets as PreExecTarget[];
}

const policy = new PolicyGate();

/** Reasons a command or file access needs approval; empty when it may run. */
export function inspectPreExec(input: { command?: string; path?: string }): string[] {
  return policy.evaluate({
    handoff: {
      summary: 'preexec',
      status: 'ok',
      verifyStatus: 'SKIPPED',
      ...(input.command ? { commands: [input.command] } : {}),
      ...(input.path ? { touchedFiles: [input.path] } : {}),
    } as never,
    consecutiveErrors: 0,
  }).reasons;
}

const SHELL_NAMES = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const CARD_SUBJECT_MAX = 1500;

/** Keeps both ends of a long command, and says how much is hidden, so a tail is never cut off unseen. */
function fitCard(subject: string): string {
  if (subject.length <= CARD_SUBJECT_MAX) return subject;
  const half = (CARD_SUBJECT_MAX - 60) >> 1;
  return `${subject.slice(0, half)}\n…[${subject.length - half * 2} ký tự bị ẩn]…\n${subject.slice(-half)}`;
}

/**
 * What the approval card shows. A shell shim sends only its `-c` script as the command, so any other
 * flag or argument (`--rcfile`, `-i`, `$0`) is shown with the whole argv.
 */
function cardSubject(command: string | undefined, argv: readonly string[] | undefined): string | undefined {
  if (!argv?.length || !SHELL_NAMES.has(path.basename(argv[0]!)) || isPlainShellCall(argv)) return command;
  return argv.map(quoteArg).join(' ');
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

export class PreExecGate {
  private readonly options: PreExecGateOptions;
  private readonly token = crypto.randomBytes(24).toString('hex');
  private readonly pending = new Map<string, (approved: boolean, by: string) => void>();
  private readonly recentApprovals: StoredApproval[] = [];
  private server: http.Server | null = null;
  private url = '';
  private shimsReady = false;
  private agyPluginWritten = false;
  private readonly agyPluginDir: string;
  private readonly clientPath = fileURLToPath(new URL('./preexec-client.ts', import.meta.url));

  constructor(options: PreExecGateOptions) {
    this.options = options;
    this.agyPluginDir = options.agyPluginDir !== undefined
      ? options.agyPluginDir
      : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'the-assistant-preexec');
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    server.requestTimeout = 0;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    server.unref();
    this.server = server;
    this.url = `http://127.0.0.1:${(server.address() as { port: number }).port}/check`;
    if (this.covers('agy') || this.covers('codex')) this.writeShims();
    if (this.covers('agy') && this.agyPluginDir) this.writeAgyPlugin();
  }

  async stop(): Promise<void> {
    for (const settle of [...this.pending.values()]) settle(false, 'daemon-stop');
    this.recentApprovals.length = 0;
    const server = this.server;
    this.server = null;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    this.removeAgyPlugin();
  }

  covers(target: PreExecTarget): boolean {
    return this.options.targets.includes(target);
  }

  workerEnv(runId: string, baseEnv: NodeJS.ProcessEnv, target: PreExecTarget): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      THE_ASSISTANT_GATE_URL: this.url,
      THE_ASSISTANT_GATE_TOKEN: this.token,
      THE_ASSISTANT_GATE_RUN: runId,
    };
    if (target !== 'claude' && this.shimsReady) {
      env.PATH = `${this.options.shimDir}${path.delimiter}${baseEnv.PATH ?? ''}`;
      const bashShim = path.join(this.options.shimDir, 'bash');
      const shShim = path.join(this.options.shimDir, 'sh');
      if (fs.existsSync(bashShim)) {
        env.SHELL = bashShim;
      } else if (fs.existsSync(shShim)) {
        env.SHELL = shShim;
      }
    }
    return env;
  }

  /** `claude --settings` payload. Exit 2 is the only status Claude Code treats as a block. */
  claudeSettingsJson(): string {
    const timeoutSec = Math.ceil((this.options.timeoutMs ?? 300_000) / 1000) + 30;
    return JSON.stringify({
      hooks: {
        PreToolUse: [{
          matcher: 'Bash|Read|Edit|Write|MultiEdit|NotebookEdit',
          hooks: [{
            type: 'command',
            command: `${shellQuote(process.execPath)} ${shellQuote(this.clientPath)} --hook || exit 2`,
            timeout: timeoutSec,
          }],
        }],
      },
    });
  }

  decide(id: string, approved: boolean, by: string): boolean {
    const settle = this.pending.get(id);
    if (!settle) return false;
    settle(approved, by);
    return true;
  }

  private writeShims(): void {
    if (process.platform === 'win32') return;
    const dir = path.resolve(this.options.shimDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
    const searchPath = (process.env.PATH ?? '').split(path.delimiter).filter((p) => p && path.resolve(p) !== dir);
    const findReal = (name: string) => searchPath.map((p) => path.join(p, name)).find((p) => fs.existsSync(p));
    for (const name of SHIMMED_COMMANDS) {
      const real = findReal(name);
      if (!real) continue;
      const script = [
        '#!/bin/sh',
        `${shellQuote(process.execPath)} ${shellQuote(this.clientPath)} --shim ${name} "$@" || exit 126`,
        `exec ${shellQuote(real)} "$@"`,
        '',
      ].join('\n');
      fs.writeFileSync(path.join(dir, name), script, { mode: 0o755 });
    }
    for (const { name, casePattern } of FAST_FILTERED_SHIMS) {
      const real = findReal(name);
      if (!real) continue;
      const script = [
        '#!/bin/sh',
        '_ca_check=0',
        'for _ca_arg in "$@"; do',
        '  case "$_ca_arg" in',
        `    ${casePattern}) _ca_check=1; break ;;`,
        '  esac',
        'done',
        'if [ "$_ca_check" = 1 ]; then',
        `  ${shellQuote(process.execPath)} ${shellQuote(this.clientPath)} --shim ${name} "$@" || exit 126`,
        'fi',
        `exec ${shellQuote(real)} "$@"`,
        '',
      ].join('\n');
      fs.writeFileSync(path.join(dir, name), script, { mode: 0o755 });
    }
    this.shimsReady = true;
  }

  private writeAgyPlugin(): void {
    try {
      const dir = path.resolve(this.agyPluginDir);
      fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
      const timeoutSec = Math.ceil((this.options.timeoutMs ?? 300_000) / 1000) + 30;
      fs.writeFileSync(
        path.join(dir, 'plugin.json'),
        `${JSON.stringify({ name: 'the-assistant-preexec' }, null, 2)}\n`,
        { mode: 0o644 },
      );
      fs.writeFileSync(
        path.join(dir, 'hooks.json'),
        `${JSON.stringify({
          'the-assistant-preexec': {
            enabled: true,
            PreToolUse: [{
              matcher: AGY_PRETOOL_MATCHER,
              hooks: [{
                type: 'command',
                command: `${shellQuote(process.execPath)} ${shellQuote(this.clientPath)} --agy-hook`,
                timeout: timeoutSec,
              }],
            }],
          },
        }, null, 2)}\n`,
        { mode: 0o644 },
      );
      this.agyPluginWritten = true;
    } catch {
      // Read-only home directories fall back cleanly to PATH/SHELL/interpreter shims.
      this.agyPluginWritten = false;
    }
  }

  private removeAgyPlugin(): void {
    if (!this.agyPluginWritten || !this.agyPluginDir) return;
    this.agyPluginWritten = false;
    const dir = path.resolve(this.agyPluginDir);
    for (const file of ['hooks.json', 'plugin.json']) {
      try {
        fs.unlinkSync(path.join(dir, file));
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  private pruneRecentApprovals(nowMs: number): void {
    for (let i = this.recentApprovals.length - 1; i >= 0; i -= 1) {
      const entry = this.recentApprovals[i]!;
      if (
        entry.expiresAtMs <= nowMs
        || (entry.ownerProcess && entry.ownerVerifiedInProc && !isProcessAlive(entry.ownerProcess))
      ) {
        this.recentApprovals.splice(i, 1);
      }
    }
  }

  private revokeApprovals(runId: string): void {
    for (let i = this.recentApprovals.length - 1; i >= 0; i -= 1) {
      const entry = this.recentApprovals[i]!;
      if (entry.runId !== runId) continue;
      if (entry.ownerProcess && entry.ownerVerifiedInProc && isProcessAlive(entry.ownerProcess)) continue;
      this.recentApprovals.splice(i, 1);
    }
  }

  /**
   * Consumes one matching single-use grant entry for an inner shim call in the same run, directory,
   * target environment, and owning shell process tree. Hook calls never consume prior approvals.
   */
  private consumeRecentApproval(
    runId: string,
    command: string | undefined,
    argv: readonly string[] | undefined,
    context: string,
    processChain: readonly string[],
  ): boolean {
    if (!runId || !command || !argv?.length) return false;
    this.pruneRecentApprovals(Date.now());
    for (let i = 0; i < this.recentApprovals.length; i += 1) {
      const entry = this.recentApprovals[i]!;
      if (entry.runId !== runId || entry.context !== context) continue;
      if (entry.ownerProcess && !processChain.includes(entry.ownerProcess)) continue;
      const wrappersBefore = entry.grant.remainingShellWrappers;
      if (consumeApproval(entry.grant, command, argv)) {
        // The outer shell may not be shimmed; then the approved `bash -c` itself is the first call seen.
        const ownsGrant = entry.grant.remainingShellWrappers < wrappersBefore || runsRestOfGrant(entry.grant, argv);
        if (ownsGrant && !entry.ownerProcess && processChain[0]) {
          entry.ownerProcess = processChain[0];
          entry.ownerVerifiedInProc = isProcessAlive(entry.ownerProcess);
          // A grant that cannot be tied to a live process falls back to the short window.
          if (!entry.ownerVerifiedInProc) {
            entry.expiresAtMs = Math.min(entry.expiresAtMs, Date.now() + APPROVAL_SUPPRESS_TTL_MS);
          }
        }
        if (entry.grant.remainingShellWrappers <= 0 && entry.grant.remainingArgvs.length === 0) {
          this.recentApprovals.splice(i, 1);
        }
        return true;
      }
    }
    return false;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reply = (status: number, body: Record<string, unknown>) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method !== 'POST' || req.url !== '/check' || req.headers.authorization !== `Bearer ${this.token}`) {
        reply(403, { allow: false, reason: 'forbidden' });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > 1_000_000) throw new Error('payload too large');
        chunks.push(chunk as Buffer);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const command = typeof body.command === 'string' ? body.command : undefined;
      const filePath = typeof body.path === 'string' ? body.path : undefined;
      const runId = typeof body.runId === 'string' ? body.runId : '';
      const argv = Array.isArray(body.argv) && body.argv.every((a) => typeof a === 'string')
        ? body.argv as string[]
        : undefined;
      const processChain = Array.isArray(body.processChain) && body.processChain.every((v) => typeof v === 'string')
        ? body.processChain as string[]
        : [];
      const context = JSON.stringify([body.cwd, body.envHash]);
      // Only hooks send a line without argv. A new one means the previous unbound line is over, so
      // whatever it left unused must not cover anything later. Active bound shells keep their grant.
      if (runId && command && !argv) this.revokeApprovals(runId);
      const reasons = inspectPreExec({ command, path: filePath });
      if (reasons.length === 0) {
        reply(200, { allow: true });
        return;
      }
      if (this.consumeRecentApproval(runId, command, argv, context, processChain)) {
        reply(200, { allow: true });
        return;
      }
      const request: PreExecRequest = {
        id: crypto.randomBytes(8).toString('hex'),
        runId,
        tool: typeof body.tool === 'string' ? body.tool : 'command',
        subject: fitCard(redactSecrets(cardSubject(command, argv) ?? filePath ?? '')),
        reasons: reasons.map((r) => redactSecrets(r).slice(0, 300)),
      };
      const decision = new Promise<{ approved: boolean; by: string }>((resolve) => {
        const timer = setTimeout(() => settle(false, 'timeout'), this.options.timeoutMs ?? 300_000);
        const settle = (approved: boolean, by: string) => {
          if (!this.pending.delete(request.id)) return;
          clearTimeout(timer);
          if (approved && runId && command) {
            this.pruneRecentApprovals(Date.now());
            const grant = createApprovalGrant({ command, argv });
            if (grant) {
              const ownerProcess = argv?.length ? processChain[0] : undefined;
              const bound = ownerProcess ? isProcessAlive(ownerProcess) : false;
              const now = Date.now();
              const short = now + (this.options.approvalTtlMs ?? APPROVAL_SUPPRESS_TTL_MS);
              // A hook line is bound later, by the shell that runs it; only Linux can do that.
              const bindable = ownerProcess ? bound : process.platform === 'linux';
              const long = this.options.approvalTtlMs === undefined && bindable
                && waitsForEarlierCommand(grant, (line) => inspectPreExec({ command: line }).length > 0)
                ? now + MULTI_COMMAND_APPROVAL_TTL_MS
                : short;
              this.recentApprovals.push({
                runId,
                context,
                grant,
                ...(ownerProcess ? { ownerProcess, ownerVerifiedInProc: bound } : {}),
                expiresAtMs: long,
              });
            }
          }
          this.options.onSettled?.(request, approved, by);
          resolve({ approved, by });
        };
        this.pending.set(request.id, settle);
        // The worker gave up (stopped or killed): nothing left to approve.
        res.once('close', () => settle(false, 'worker-gone'));
      });
      this.options.onRequest(request).catch(() => this.decide(request.id, false, 'card-failed'));
      const { approved, by } = await decision;
      reply(200, approved ? { allow: true } : { allow: false, reason: `Not approved (${by}): ${request.reasons.join('; ')}` });
    } catch {
      reply(400, { allow: false, reason: 'bad request' });
    }
  }
}

let activeGate: PreExecGate | null = null;

export function setActivePreExecGate(gate: PreExecGate | null): void {
  activeGate = gate;
}

export function getActivePreExecGate(): PreExecGate | null {
  return activeGate;
}

/** Env for one worker launch; unchanged when the gate is off, does not cover the CLI, or the turn is read-only. */
export function gatedWorkerEnv(
  target: PreExecTarget,
  mode: string,
  runId: string,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const gate = activeGate;
  return gate && mode !== 'plan' && gate.covers(target) ? gate.workerEnv(runId, env, target) : env;
}
