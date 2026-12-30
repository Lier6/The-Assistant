import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ClaudeCodeCliAdapter } from '../src/adapters/claude-code-cli-adapter.ts';
import { NativeCommandRunner } from '../src/adapters/types.ts';

const LIMIT = 4 * 1024 * 1024;

test('keepStdoutTail reads every line past the limit and returns only the end', async () => {
  const script = "for (let i = 0; i < 9; i++) console.log(i + 'x'.repeat(1024 * 1024)); console.log('last');";
  const seen: string[] = [];
  const res = await new NativeCommandRunner().run(process.execPath, ['-e', script], {
    keepStdoutTail: true,
    onStdoutLine: (line) => seen.push(line.slice(0, 4)),
  });
  assert.equal(res.exitCode, 0);
  assert.equal(seen.length, 10);
  assert.equal(seen.at(-1), 'last');
  assert.ok(res.stdout.length <= LIMIT);
  assert.match(res.stdout, /last\n$/);

  // Callers that parse the whole output still get an error, never a silent cut.
  await assert.rejects(
    new NativeCommandRunner().run(process.execPath, ['-e', script]),
    /stdout exceeded/,
  );
});

test('a Claude task that reads several large images finishes', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-images-'));
  try {
    const bin = path.join(dir, 'claude');
    // As the real CLI does: each image appears twice in its tool result line.
    fs.writeFileSync(bin, `#!${process.execPath}
const data = 'A'.repeat(700 * 1024);
const say = (event) => console.log(JSON.stringify({ session_id: 'sess-images', ...event }));
say({ type: 'system' });
for (let i = 0; i < 10; i++) {
  say({ type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', data } }] }] }, tool_use_result: { file: { base64: data } } });
}
say({ type: 'result', is_error: false, result: 'Read all ten images.', usage: { input_tokens: 5, output_tokens: 7 } });
`, { mode: 0o755 });
    const result = await new ClaudeCodeCliAdapter({ enabled: true, bin }).execute({
      runId: 'run-images',
      prompt: 'read the images',
      cwd: dir,
      mode: 'plan',
      allowPlainTextChatFallback: true,
    });
    assert.match(JSON.stringify(result.handoff), /Read all ten images/);
    assert.equal(result.conversationId, 'sess-images');
    assert.equal(result.usage?.outputTokens, 7);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
