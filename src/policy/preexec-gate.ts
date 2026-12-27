/**
 * Pre-execution approval gate. Workers ask before running a command; dangerous ones are held
 * until an allowlisted Discord user decides. Workers can only *ask*: the decision never travels
 * through anything they can write to.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PolicyGate } from './policy-gate.ts';
import { redactSecrets } from './redact.ts';

export type PreExecTarget = 'claude' | 'agy' | 'codex';

export const SHIMMED_COMMANDS = [
  'git', 'rm', 'rmdir', 'unlink', 'sudo', 'systemctl', 'chmod', 'chown', 'apt', 'apt-get',
  'dpkg', 'ufw', 'iptables', 'reboot', 'shutdown', 'crontab', 'pkill',
] as const;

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
  timeoutMs?: number;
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

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

export class PreExecGate {
  private readonly options: PreExecGateOptions;
  private readonly token = crypto.randomBytes(24).toString('hex');
  private readonly pending = new Map<string, (approved: boolean, by: string) => void>();
  private server: http.Server | null = null;
  private url = '';
  private shimsReady = false;
  private readonly clientPath = fileURLToPath(new URL('./preexec-client.ts', import.meta.url));

  constructor(options: PreExecGateOptions) {
    this.options = options;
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
  }

  async stop(): Promise<void> {
    for (const settle of [...this.pending.values()]) settle(false, 'daemon-stop');
    const server = this.server;
    this.server = null;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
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
    for (const name of SHIMMED_COMMANDS) {
      const real = searchPath.map((p) => path.join(p, name)).find((p) => fs.existsSync(p));
      if (!real) continue;
      const script = [
        '#!/bin/sh',
        `${shellQuote(process.execPath)} ${shellQuote(this.clientPath)} --shim ${name} "$@" || exit 126`,
        `exec ${shellQuote(real)} "$@"`,
        '',
      ].join('\n');
      fs.writeFileSync(path.join(dir, name), script, { mode: 0o755 });
    }
    this.shimsReady = true;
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
      const reasons = inspectPreExec({ command, path: filePath });
      if (reasons.length === 0) {
        reply(200, { allow: true });
        return;
      }
      const request: PreExecRequest = {
        id: crypto.randomBytes(8).toString('hex'),
        runId: typeof body.runId === 'string' ? body.runId : '',
        tool: typeof body.tool === 'string' ? body.tool : 'command',
        subject: redactSecrets(command ?? filePath ?? '').slice(0, 1500),
        reasons: reasons.map((r) => redactSecrets(r).slice(0, 300)),
      };
      const decision = new Promise<{ approved: boolean; by: string }>((resolve) => {
        const timer = setTimeout(() => settle(false, 'timeout'), this.options.timeoutMs ?? 300_000);
        const settle = (approved: boolean, by: string) => {
          if (!this.pending.delete(request.id)) return;
          clearTimeout(timer);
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
