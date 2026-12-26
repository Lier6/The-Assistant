import test from 'node:test';
import assert from 'node:assert/strict';
import { splitDiscordReply } from '../src/discord/cards.ts';

test('command blocks become their own raw messages for mobile copy', () => {
  const raw = 'Xem diff:\n```bash\ngit diff origin/main\n```\nPush:\n  ```\n  bash push.sh\n  ```\nXong.';
  assert.deepEqual(splitDiscordReply(raw), [
    { content: 'Xem diff:', copyOnly: false },
    { content: 'git diff origin/main', copyOnly: true },
    { content: 'Push:', copyOnly: false },
    { content: 'bash push.sh', copyOnly: true },
    { content: 'Xong.', copyOnly: false },
  ]);
});

test('non-command and unclosed blocks stay fenced', () => {
  for (const raw of [
    '```ts\nconst a = 1;\n```',
    '```\nline 1\nline 2\n```',
    '````md\n```bash\nls\n```\n````',
    '```bash\nls',
  ]) {
    const messages = splitDiscordReply(raw);
    assert.equal(messages.length, 1, raw);
    assert.equal(messages[0]!.copyOnly, false, raw);
  }
});

test('oversized commands stay fenced and secrets stay redacted', () => {
  const long = splitDiscordReply(`\`\`\`bash\n${'echo x\n'.repeat(400)}\`\`\``);
  assert.ok(long.every((m) => !m.copyOnly && m.content.length <= 1900));
  const [secret] = splitDiscordReply('```bash\nexport T=ghp_123456789012345678901234567890123456\n```');
  assert.doesNotMatch(secret!.content, /ghp_1234/);
});
