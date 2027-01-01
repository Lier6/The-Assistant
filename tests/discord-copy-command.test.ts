import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COPY_COMMAND_CUSTOM_ID,
  buildReplyMessagePayload,
  splitDiscordReply,
  unframeCommand,
} from '../src/discord/cards.ts';
import { loadDiscordConfig } from '../src/discord/config.ts';
import { DiscordGatewayClient } from '../src/discord/gateway.ts';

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

const block = (command: string) => `\`\`\`bash\n${command}\n\`\`\``;
/** One string per message: "[title] body" for a step card, "$ command" for a command. */
const shape = (raw: string) => splitDiscordReply(raw).map((m) =>
  m.step !== undefined ? `[${m.step}] ${m.content}`.trim() : m.copyOnly ? `$ ${m.content}` : m.content);

test('each step becomes a card and its command stays separate', () => {
  assert.deepEqual(
    shape(`Làm lần lượt:\n### Bước 1: Tạo token\nMở trang GitHub.\n### Bước 2: Lưu token\nHiện active là xong.\n${block('sudo one')}\n> 💡 Context: Ổn định`),
    ['Làm lần lượt:', '[Bước 1: Tạo token] Mở trang GitHub.', '[Bước 2: Lưu token] Hiện active là xong.', '$ sudo one', '> 💡 Context: Ổn định'],
  );
  // The reply that looked messy: a bold numbered list, then a dashed line without a number.
  assert.deepEqual(
    shape(`1. **Tạo token chỉ đọc**\n- Mở trang\n\n2. **SSH vào máy** (nhập ẩn):\n${block('sudo one')}\n--------- bước kiểm tra (không in token) ---------\n${block('sudo two')}\nXong.`),
    ['[Bước 1: Tạo token chỉ đọc] - Mở trang', '[Bước 2: SSH vào máy] (nhập ẩn):', '$ sudo one', '[Bước 3: kiểm tra (không in token)]', '$ sudo two', 'Xong.'],
  );
});

test('dashed lines mark steps, the first one too', () => {
  assert.deepEqual(
    shape(`SSH vào trước:\n${block('one')}\n---------\n${block('two')}\n---------\nRồi public:\n${block('three')}\nXong.`),
    ['SSH vào trước:', '[Bước 1]', '$ one', '[Bước 2]', '$ two', '[Bước 3] Rồi public:', '$ three', 'Xong.'],
  );
  const numbered = ['[Bước 1]', '$ one', '[Bước 2]', '$ two'];
  assert.deepEqual(shape(`${block('one')}\n--------- bước 2 ---------\n${block('two')}`), numbered, 'the first one was left out');
  assert.deepEqual(shape(`----------bước 1----------\n${block('one')}\n----------bước 2----------\n${block('two')}`), numbered);
  assert.deepEqual(shape(`### Bước 1\n${block('one')}\n---------\n### Bước 2\n${block('two')}`), numbered, 'no step for a doubled line');
  assert.deepEqual(shape(`**Bước 1:** a\n${block('one')}\n---------\n${block('two')}`), ['[Bước 1: a]', '$ one', '[Bước 2]', '$ two']);
  // A reply that continues from step 2 keeps its number.
  assert.deepEqual(shape(`### Bước 3: c\n${block('three')}`), ['[Bước 3: c]', '$ three']);
});

test('replies that are not a sequence of steps stay as written', () => {
  assert.deepEqual(shape(`Linux:\n${block('one')}\nWindows:\n${block('two')}`), ['Linux:', '$ one', 'Windows:', '$ two']);
  assert.deepEqual(shape(`A\n---------\n${block('one')}`), ['A\n---------', '$ one']);
  for (const raw of ['### Bước 1: a\nx\n### Bước 2: b\ny', '1. **A** x\n2. **B** y', `${block('one')}\n1. **A** x\n2. **B** y`]) {
    assert.ok(splitDiscordReply(raw).every((m) => m.step === undefined), raw);
  }
  // A numbered list inside a step is not a step.
  assert.deepEqual(shape(`### Bước 1: a\n1. **X** x\n2. **Y** y\n${block('one')}`), ['[Bước 1: a] 1. **X** x\n2. **Y** y', '$ one']);
});

test('no text is lost when a step line is very long', () => {
  const long = 'dài '.repeat(100).trim();
  const [card] = splitDiscordReply(`**Bước 1:** ${long}\n${block('one')}`);
  assert.equal(card!.step, 'Bước 1');
  assert.equal(card!.content, long);
});

test('a command is sent framed with a copy button that gives it back unchanged', () => {
  const command = "sudo sed -i -e '/^A=/d' -e '$a\\' \"$F\" &&\necho `date` | tee *_x_*";
  const payload = buildReplyMessagePayload({ content: command, copyOnly: true }) as Record<string, any>;
  assert.equal(payload.content, `\`\`\`bash\n${command}\n\`\`\``);
  assert.equal(payload.components[0].components[0].custom_id, COPY_COMMAND_CUSTOM_ID);
  assert.equal(unframeCommand(payload.content), command);
  assert.equal(unframeCommand('hello'), null);
  // A fence inside the command would break the frame: sent raw.
  const fenced = buildReplyMessagePayload({ content: 'echo "```"', copyOnly: true }) as Record<string, any>;
  assert.equal(fenced.content, 'echo "```"');
  assert.equal(fenced.components, undefined);
  const card = buildReplyMessagePayload({ content: '', copyOnly: false, step: 'Bước 1' }) as Record<string, any>;
  assert.equal(card.embeds[0].title, 'Bước 1');
  assert.ok(!('description' in card.embeds[0]), 'Discord rejects an empty description');
});

test('the copy button answers only allowed users, privately', async () => {
  const sent: Array<Record<string, any>> = [];
  const client = new DiscordGatewayClient({
    config: loadDiscordConfig({
      DISCORD_BOT_TOKEN: 'TEST_FAKE_BOT_TOKEN_1234567890_SAFE', DISCORD_APPLICATION_ID: '100000000000000001',
      DISCORD_GUILD_ID: '200000000000000001', DISCORD_CHANNEL_ID: '300000000000000001',
      DISCORD_ALLOWED_USER_IDS: '400000000000000001',
    }),
    fetchImpl: (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return { ok: true, status: 200, async json() { return {}; }, async text() { return ''; } };
    }) as any,
    onHitlDecision: () => ({ accepted: true, decision: 'approved' }),
  } as any);
  const click = (userId: string) => (client as any).handleInteraction({
    type: 3, id: 'i1', token: 't1', channel_id: '300000000000000001',
    data: { custom_id: COPY_COMMAND_CUSTOM_ID },
    member: { user: { id: userId } },
    message: { content: block('sudo one') },
  });
  await click('400000000000000001');
  await click('999999999999999999');
  assert.equal(sent[0]!.data.content, 'sudo one');
  assert.equal(sent[0]!.data.flags & 64, 64);
  assert.match(sent[1]!.data.content, /Unauthorized/);
});
