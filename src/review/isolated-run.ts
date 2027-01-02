/** Runs a repository's own checks without the bot's secrets or home folder. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSanitizedSubprocessEnv } from '../adapters/types.ts';
import { redactSecrets } from '../policy/redact.ts';

export interface IsolatedRun {
  code: number | null;
  /** Last part of stdout and stderr together. */
  output: string;
  /** Why it was ended early or never started; '' when it ran to its end. */
  stopped: string;
}

const MAX_OUTPUT = 400_000;

export function runIsolated(
  bin: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; shell?: boolean; env?: Record<string, string> },
): Promise<IsolatedRun> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-home-'));
  const who = { NAME: 'checks', EMAIL: 'checks@example.com' };
  const env: NodeJS.ProcessEnv = {
    ...buildSanitizedSubprocessEnv(),
    HOME: home,
    GIT_AUTHOR_NAME: who.NAME, GIT_AUTHOR_EMAIL: who.EMAIL, GIT_COMMITTER_NAME: who.NAME, GIT_COMMITTER_EMAIL: who.EMAIL,
    ...opts.env,
  };
  for (const key of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']) delete env[key];
  return new Promise((resolve) => {
    const posix = process.platform !== 'win32';
    const child = spawn(bin, args, { cwd: opts.cwd, env, detached: posix, shell: opts.shell ?? false, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const keep = (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-MAX_OUTPUT); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    let stopped = '';
    const stop = (why: string) => {
      stopped ||= why;
      try {
        // The whole group: test runners start workers of their own.
        if (posix && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    };
    const timer = setTimeout(() => stop('hết thời gian chạy test'), opts.timeoutMs);
    const onAbort = () => stop('đã dừng');
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (code: number | null) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      fs.rmSync(home, { recursive: true, force: true });
      resolve({ code, output, stopped });
    };
    child.on('error', (err) => {
      stopped ||= redactSecrets(err.message);
      finish(null);
    });
    child.on('close', finish);
  });
}
