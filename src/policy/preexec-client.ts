/** Runs inside the worker: Claude Code `PreToolUse` hook (--hook) or PATH shim (--shim). Fail-closed. */
import http from 'node:http';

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
    req.end(JSON.stringify({ ...payload, runId: process.env.THE_ASSISTANT_GATE_RUN ?? '' }));
  });
}

/** Commit/tag messages are prose, not commands: drop them so "remove rm calls" is not flagged. */
function shimCommand(name: string, args: string[]): string {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (name === 'git' && (args[i] === '-m' || args[i] === '--message')) {
      i += 1;
      continue;
    }
    if (name === 'git' && args[i].startsWith('--message=')) continue;
    kept.push(args[i]);
  }
  return [name, ...kept].join(' ');
}

async function main(): Promise<number> {
  const [mode, name, ...args] = process.argv.slice(2);
  let payload: Record<string, unknown>;
  if (mode === '--shim') {
    payload = { tool: name, command: shimCommand(name, args) };
  } else {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const event = JSON.parse(raw) as { tool_name?: string; tool_input?: Record<string, unknown> };
    const input = event.tool_input ?? {};
    const filePath = input.file_path ?? input.notebook_path;
    payload = {
      tool: event.tool_name,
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
