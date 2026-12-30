/** Runs inside the worker: Claude Code `PreToolUse` hook (--hook), agy `PreToolUse` hook (--agy-hook), or PATH shim (--shim). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { DESTRUCTIVE_SHIMS, isTargetEnvVar, quoteArg, shellScript } from './destructive-command.ts';

/** A hash, so that the values, some of them credentials, never leave this process. */
function targetEnvHash(): string {
  const entries = Object.entries(process.env)
    .filter(([name]) => isTargetEnvVar(name))
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

/** Symlinks resolved, so one directory named two ways still matches. */
function realDir(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

function readProcStat(pid: number): { state: string; ppid: number; startTime: string } | null {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = raw.lastIndexOf(')');
    if (close < 0) return null;
    const fields = raw.slice(close + 2).split(' ');
    const state = fields[0] ?? '';
    const ppid = Number(fields[1]);
    const startTime = fields[19] ?? '';
    if (!state || !Number.isInteger(ppid) || !startTime) return null;
    return { state, ppid, startTime };
  } catch {
    return null;
  }
}

function readProcessChain(startPid: number): string[] {
  const chain: string[] = [];
  const seen = new Set<number>();
  let pid = startPid;
  for (let i = 0; i < 64 && pid > 1 && !seen.has(pid); i += 1) {
    seen.add(pid);
    const stat = readProcStat(pid);
    if (!stat) break;
    chain.push(`${pid}:${stat.startTime}`);
    pid = stat.ppid;
  }
  return chain;
}

function ask(payload: Record<string, unknown>): Promise<{ allow: boolean; reason?: string }> {
  const url = process.env.THE_ASSISTANT_GATE_URL;
  if (!url) return Promise.resolve({ allow: false, reason: 'approval gate unavailable' });
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.THE_ASSISTANT_GATE_TOKEN ?? ''}` },
    }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    const cwd = typeof payload.cwd === 'string' ? payload.cwd : process.cwd();
    req.end(JSON.stringify({
      ...payload,
      cwd: realDir(cwd),
      envHash: targetEnvHash(),
      runId: process.env.THE_ASSISTANT_GATE_RUN ?? '',
      processChain: readProcessChain(process.ppid),
    }));
  });
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string') return value;
  }
  return undefined;
}

/** Programs whose arguments keep their boundaries, so `-c "DROP TABLE x"` is still one SQL string. */
const QUOTED_ARGS = new Set<string>([...DESTRUCTIVE_SHIMS, 'bash', 'sh', 'zsh', 'env', 'xargs', 'find']);

/** Commit/tag messages are prose, not commands; shell -c extracts the inner command cleanly. */
function shimCommand(name: string, args: string[]): string {
  if (name === 'bash' || name === 'sh' || name === 'zsh') {
    const script = shellScript(args, name);
    if (script) return script;
  }
  const kept: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (name === 'git' && (args[i] === '-m' || args[i] === '--message')) {
      i += 1;
      continue;
    }
    if (name === 'git' && args[i].startsWith('--message=')) continue;
    kept.push(QUOTED_ARGS.has(name) ? quoteArg(args[i]!) : args[i]!);
  }
  return [name, ...kept].join(' ');
}

async function runAgyHook(): Promise<number> {
  // User/workspace hooks in agy fail OPEN on non-zero exit: ALWAYS exit 0 with valid JSON on stdout.
  if (!process.env.THE_ASSISTANT_GATE_URL) {
    process.stdout.write(`${JSON.stringify({ decision: 'allow' })}\n`);
    return 0;
  }
  try {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const event = JSON.parse(raw) as { toolCall?: { name?: unknown; args?: Record<string, unknown> } };
    const tool = typeof event.toolCall?.name === 'string' ? event.toolCall.name : 'tool';
    const args = event.toolCall?.args && typeof event.toolCall.args === 'object' ? event.toolCall.args : {};
    const command = firstString(args.CommandLine, args.command, args.cmd);
    const filePath = firstString(args.Path, args.TargetFile, args.AbsolutePath, args.file_path, args.path);
    const cwd = firstString(args.Cwd, args.cwd);
    const payload: Record<string, unknown> = {
      tool,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(command !== undefined ? { command } : {}),
      ...(filePath !== undefined ? { path: filePath } : {}),
    };
    const verdict = await ask(payload);
    if (verdict.allow === true) {
      process.stdout.write(`${JSON.stringify({ decision: 'allow' })}\n`);
    } else {
      const reason = `Blocked by the-assistant approval gate: ${verdict.reason ?? 'denied'}`;
      process.stdout.write(`${JSON.stringify({ decision: 'deny', reason })}\n`);
    }
  } catch (err) {
    const reason = `Approval gate error: ${err instanceof Error ? err.message : String(err)}`;
    process.stdout.write(`${JSON.stringify({ decision: 'deny', reason })}\n`);
  }
  return 0;
}

async function main(): Promise<number> {
  const [mode, name, ...args] = process.argv.slice(2);
  if (mode === '--agy-hook') {
    return runAgyHook();
  }
  let payload: Record<string, unknown>;
  if (mode === '--shim') {
    payload = { tool: name, command: shimCommand(name, args), argv: [name, ...args] };
  } else {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const event = JSON.parse(raw) as { cwd?: unknown; tool_name?: string; tool_input?: Record<string, unknown> };
    const input = event.tool_input ?? {};
    const filePath = input.file_path ?? input.notebook_path;
    payload = {
      tool: event.tool_name,
      ...(typeof event.cwd === 'string' ? { cwd: event.cwd } : {}),
      ...(typeof input.command === 'string' ? { command: input.command } : {}),
      ...(typeof filePath === 'string' ? { path: filePath } : {}),
    };
  }
  const verdict = await ask(payload);
  if (verdict.allow === true) return 0;
  process.stderr.write(`Blocked by the-assistant approval gate: ${verdict.reason ?? 'denied'}\n`);
  return 2;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`Approval gate error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  },
);
