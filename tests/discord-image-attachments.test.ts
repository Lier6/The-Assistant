import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AdapterRegistry,
  AgyCliAdapter,
  type CommandRunner,
  type CommandRunResult,
} from '../src/adapters/index.ts';
import {
  DiscordGatewayClient,
  MAX_DISCORD_IMAGES_PER_MESSAGE,
  cleanupAttachmentDir,
  collectOutboundDiscordImages,
  detectImageMagic,
  downloadDiscordImageAttachments,
  extractCandidateLocalImagePaths,
  parseDiscordMessageAttachments,
  pruneStaleAttachmentDirs,
  validateDiscordAttachmentUrl,
  type DiscordMessageCreateEvent,
  type FetchLike,
} from '../src/discord/index.ts';
import {
  TheAssistantOrchestrator,
  SingleFlightTaskQueue,
  TaskExecutionEngine,
} from '../src/orchestrator/index.ts';
import { PolicyGate } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
  0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
const WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

function mkTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBinaryResponse(
  bytes: Uint8Array,
  contentType: string,
  status = 200,
): {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
} {
  const buf = Buffer.from(bytes);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name: string): string | null {
        const lower = name.toLowerCase();
        if (lower === 'content-type') return contentType;
        if (lower === 'content-length') return String(buf.length);
        return null;
      },
    },
    async text() {
      return buf.toString('binary');
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

test('DiscordGatewayClient forwards image-only MESSAGE_CREATE with parsed attachments and drops empty messages', async () => {
  const received: DiscordMessageCreateEvent[] = [];
  const client = new DiscordGatewayClient({
    config: {
      botToken: 'test-token-not-real',
      channelId: '100000000000000001',
      guildId: '100000000000000002',
      allowedUserIds: new Set(['200000000000000001']),
      apiBaseUrl: 'https://discord.com/api/v10',
      gatewayUrl: 'wss://gateway.discord.gg/?v=10&encoding=json',
      intents: 1,
      slashCommandsEnabled: false,
    },
    onHitlDecision: async () => ({ accepted: false }),
    onMessageCreate: async (event) => {
      received.push(event);
    },
  });

  const handleDispatch = (client as unknown as {
    handleDispatch(eventType: string | undefined, data: unknown): Promise<void>;
  }).handleDispatch.bind(client);

  // Empty content and no attachments -> ignored
  await handleDispatch('MESSAGE_CREATE', {
    id: 'msg-empty',
    channel_id: '100000000000000001',
    guild_id: '100000000000000002',
    author: { id: '200000000000000001', username: 'owner', bot: false },
    content: '   ',
    attachments: [],
  });
  assert.equal(received.length, 0);

  // Empty content + valid PNG attachment -> forwarded
  await handleDispatch('MESSAGE_CREATE', {
    id: 'msg-img-only',
    channel_id: '100000000000000001',
    guild_id: '100000000000000002',
    author: { id: '200000000000000001', username: 'owner', bot: false },
    content: '',
    attachments: [
      {
        id: 'att-1',
        filename: 'screenshot.png',
        content_type: 'image/png',
        size: 1234,
        url: 'https://cdn.discordapp.com/attachments/1/2/screenshot.png',
        width: 800,
        height: 600,
      },
    ],
  });

  assert.equal(received.length, 1);
  assert.equal(received[0]!.messageId, 'msg-img-only');
  assert.equal(received[0]!.content, '');
  assert.equal(received[0]!.attachments?.length, 1);
  assert.deepEqual(received[0]!.attachments?.[0], {
    id: 'att-1',
    filename: 'screenshot.png',
    contentType: 'image/png',
    size: 1234,
    url: 'https://cdn.discordapp.com/attachments/1/2/screenshot.png',
    width: 800,
    height: 600,
  });
});

test('attachment helpers enforce fail-closed URL, MIME, magic bytes, size, and count guards', async () => {
  assert.throws(() => validateDiscordAttachmentUrl('https://evil.example/a.png'), /Disallowed attachment host/);
  assert.throws(() => validateDiscordAttachmentUrl('http://cdn.discordapp.com/a.png'), /https required/);
  assert.throws(() => validateDiscordAttachmentUrl('https://user:pass@cdn.discordapp.com/a.png'), /credentials/);
  assert.equal(
    validateDiscordAttachmentUrl('https://cdn.discordapp.com/attachments/1/2/a.png').hostname,
    'cdn.discordapp.com',
  );
  assert.equal(
    validateDiscordAttachmentUrl('https://media.discordapp.com/attachments/1/2/b.webp').hostname,
    'media.discordapp.com',
  );

  assert.deepEqual(detectImageMagic(PNG_BYTES), { mime: 'image/png', ext: '.png' });
  assert.deepEqual(detectImageMagic(JPEG_BYTES), { mime: 'image/jpeg', ext: '.jpg' });
  assert.deepEqual(detectImageMagic(GIF_BYTES), { mime: 'image/gif', ext: '.gif' });
  assert.deepEqual(detectImageMagic(WEBP_BYTES), { mime: 'image/webp', ext: '.webp' });
  assert.equal(detectImageMagic(Buffer.from('<html><body>fake png</body></html>')), null);

  const rootDir = mkTempDir('ca-att-guards-');
  try {
    const fetchCalls: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      fetchCalls.push(url);
      assert.equal((init as RequestInit | undefined)?.redirect, 'error');
      if (url.includes('spoof.png')) {
        return makeBinaryResponse(Buffer.from('<html>not really png</html>'), 'image/png') as unknown as Response;
      }
      if (url.includes('img1.png')) return makeBinaryResponse(PNG_BYTES, 'image/png') as unknown as Response;
      if (url.includes('img2.jpg')) return makeBinaryResponse(JPEG_BYTES, 'image/jpeg') as unknown as Response;
      if (url.includes('img3.gif')) return makeBinaryResponse(GIF_BYTES, 'image/gif') as unknown as Response;
      if (url.includes('img4.webp')) return makeBinaryResponse(WEBP_BYTES, 'image/webp') as unknown as Response;
      return makeBinaryResponse(PNG_BYTES, 'image/png') as unknown as Response;
    };

    const parsed = parseDiscordMessageAttachments([
      { id: '1', filename: 'evil.png', content_type: 'image/png', url: 'https://evil.example/evil.png' },
      { id: '2', filename: 'http.png', content_type: 'image/png', url: 'http://cdn.discordapp.com/http.png' },
      { id: '3', filename: 'doc.pdf', content_type: 'application/pdf', url: 'https://cdn.discordapp.com/doc.pdf' },
      { id: '4', filename: 'notes.txt', url: 'https://cdn.discordapp.com/notes.txt' },
      { id: '5', filename: 'huge.png', content_type: 'image/png', size: 20 * 1024 * 1024, url: 'https://cdn.discordapp.com/huge.png' },
      { id: '6', filename: 'spoof.png', content_type: 'image/png', url: 'https://cdn.discordapp.com/spoof.png' },
      { id: '7', filename: 'img1.png', content_type: 'image/png', url: 'https://cdn.discordapp.com/img1.png' },
      { id: '8', filename: 'img2.jpg', content_type: 'image/jpeg', url: 'https://media.discordapp.com/img2.jpg' },
      { id: '9', filename: 'img3.gif', content_type: 'image/gif', url: 'https://cdn.discordapp.com/img3.gif' },
      { id: '10', filename: 'img4.webp', content_type: 'image/webp', url: 'https://cdn.discordapp.com/img4.webp' },
      { id: '11', filename: 'img5.png', content_type: 'image/png', url: 'https://cdn.discordapp.com/img5.png' },
    ]);

    const res = await downloadDiscordImageAttachments({
      attachments: parsed,
      messageId: 'msg-guards',
      rootDir,
      fetchImpl,
      maxImages: 4,
    });

    assert.equal(res.images.length, 4);
    assert.deepEqual(res.images.map((i) => i.contentType), [
      'image/png',
      'image/jpeg',
      'image/gif',
      'image/webp',
    ]);
    assert.equal(res.skipped.length, 7);
    assert.ok(res.batchDir && fs.existsSync(res.batchDir));
    // Blocked hosts, non-https, non-image, oversized, and 5th image must not trigger fetch
    assert.equal(fetchCalls.length, 5); // spoof.png + img1..img4

    // Prune stale dirs ignores recent batchDir and removes stale dirs
    const staleDir = path.join(rootDir, 'stale_old');
    fs.mkdirSync(staleDir, { recursive: true });
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(staleDir, oldTime, oldTime);
    const pruned = pruneStaleAttachmentDirs(rootDir, 24 * 60 * 60 * 1000);
    assert.equal(pruned, 1);
    assert.equal(fs.existsSync(staleDir), false);
    assert.equal(fs.existsSync(res.batchDir!), true);

    cleanupAttachmentDir(res.batchDir, rootDir);
    assert.equal(fs.existsSync(res.batchDir!), false);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('a full Discord message of 10 images is accepted by default', async () => {
  const rootDir = mkTempDir('ca-att-ten-');
  try {
    const res = await downloadDiscordImageAttachments({
      attachments: Array.from({ length: 11 }, (_, i) => ({
        id: String(i + 1),
        filename: `img${i + 1}.png`,
        contentType: 'image/png',
        url: `https://cdn.discordapp.com/img${i + 1}.png`,
      })),
      messageId: 'msg-ten',
      rootDir,
      fetchImpl: async () => makeBinaryResponse(PNG_BYTES, 'image/png') as unknown as Response,
    });
    assert.equal(MAX_DISCORD_IMAGES_PER_MESSAGE, 10);
    assert.equal(res.images.length, 10);
    assert.equal(new Set(res.images.map((i) => i.filePath)).size, 10);
    assert.deepEqual(res.skipped.map((s) => s.filename), ['img11.png']);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('SingleFlightTaskQueue + AgyCliAdapter forwards --add-dir for images in plan & turbo, cleans up, and ignores untracked channels', async () => {
  const tmpRoot = mkTempDir('ca-img-e2e-');
  const workdir = path.join(tmpRoot, 'workspace');
  const attachmentsDir = path.join(tmpRoot, 'attachments');
  const logDir = path.join(tmpRoot, 'logs');
  fs.mkdirSync(workdir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });

  const dbPath = path.join(tmpRoot, 'state.sqlite');
  const store = new AssistantStore({ dbPath });
  const capturedCalls: Array<{ args: string[]; stdin: string; dirExistsDuringRun: boolean; addedDir?: string }> = [];
  let fetchCount = 0;

  const runner: CommandRunner = {
    async run(_bin, args, opts): Promise<CommandRunResult> {
      if (args[0] === 'usage') {
        return { exitCode: 0, stdout: JSON.stringify({ buckets: [] }), stderr: '' };
      }
      const addDirIdx = args.indexOf('--add-dir');
      const addedDir = addDirIdx !== -1 ? args[addDirIdx + 1] : undefined;
      const dirExistsDuringRun = addedDir ? fs.existsSync(addedDir) : false;
      capturedCalls.push({ args: [...args], stdin: opts?.stdin ?? '', dirExistsDuringRun, addedDir });
      const resultPayload = {
        type: 'result',
        conversation_id: 'conv-img-1',
        result: {
          response: JSON.stringify({
            summary: 'Đã xem ảnh thành công',
            reply: 'Ảnh là PNG hợp lệ.',
            status: 'ok',
            verifyStatus: 'SKIPPED',
            touchedFiles: [],
            commands: [],
            actions: [],
          }),
        },
      };
      return { exitCode: 0, stdout: `${JSON.stringify(resultPayload)}\n`, stderr: '' };
    },
  };

  const fetchImpl: FetchLike = async () => {
    fetchCount += 1;
    return makeBinaryResponse(PNG_BYTES, 'image/png') as unknown as Response;
  };

  const agyAdapter = new AgyCliAdapter({
    bin: process.execPath,
    runner,
    mode: 'plan',
    preflightUsage: false,
  });

  const adapterRegistry = new AdapterRegistry({
    adapters: { agy: agyAdapter },
  });

  const orchestrator = new TheAssistantOrchestrator({
    store,
    policyGate: new PolicyGate({ maxConsecutiveErrors: 3 }),
    hitlNotifier: { async sendHandoffCard() { return { messageId: 'hitl-1' }; } },
    logDir,
  });

  const workdirPolicy = { defaultWorkdir: workdir, allowedWorkdirs: [workdir], allowedRoots: [fs.realpathSync(workdir)] };
  const engine = new TaskExecutionEngine({
    store,
    orchestrator,
    adapterRegistry,
    workdirPolicy,
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
  });

  const sentReplies: string[] = [];
  let threadCounter = 0;
  const queue = new SingleFlightTaskQueue({
    store,
    engine,
    workdirPolicy,
    attachmentsDir,
    fetchImpl,
    notifier: {
      async createThreadFromMessage(_channelId, _messageId, name) {
        threadCounter += 1;
        return { threadId: `thr-${threadCounter}`, parentId: 'ch-bound', name };
      },
      async sendMessageToChannel(channelId, payload) {
        if (typeof payload === 'string') {
          sentReplies.push(payload);
        }
        return { channelId, messageId: `reply-${sentReplies.length}` };
      },
    },
  });

  try {
    queue.start();
    // 1. Untracked channel with image attachment -> MUST NOT call fetchImpl
    await queue.handleMessageCreate({
      messageId: 'msg-untracked',
      channelId: 'ch-random-untracked',
      authorId: 'u1',
      content: '',
      attachments: [
        {
          id: 'att-u1',
          filename: 'ignored.png',
          contentType: 'image/png',
          url: 'https://cdn.discordapp.com/ignored.png',
        },
      ],
    });
    assert.equal(fetchCount, 0);

    // 2. Bind project in plan mode and send image-only message
    store.upsertProject({
      name: 'img-plan-proj',
      discordChannelId: 'ch-plan',
      workdir,
      defaultMode: 'plan',
      defaultTier: 'medium',
      busyInputMode: 'queue',
    });

    await queue.handleMessageCreate({
      messageId: 'msg-plan-img',
      channelId: 'ch-plan',
      authorId: 'u1',
      content: '',
      attachments: [
        {
          id: 'att-p1',
          filename: 'ui-bug.png',
          contentType: 'image/png',
          url: 'https://cdn.discordapp.com/attachments/1/2/ui-bug.png',
          width: 640,
          height: 480,
        },
      ],
    });
    await queue.waitForIdle();

    // 3. Bind project in turbo mode and send text + image
    store.upsertProject({
      name: 'img-turbo-proj',
      discordChannelId: 'ch-turbo',
      workdir,
      defaultMode: 'turbo',
      defaultTier: 'medium',
      busyInputMode: 'queue',
    });

    await queue.handleMessageCreate({
      messageId: 'msg-turbo-img',
      channelId: 'ch-turbo',
      authorId: 'u1',
      content: 'Kiểm tra nút trong ảnh này',
      attachments: [
        {
          id: 'att-t1',
          filename: 'layout.png',
          contentType: 'image/png',
          url: 'https://media.discordapp.com/attachments/3/4/layout.png',
        },
      ],
    });
    await queue.waitForIdle();

    assert.equal(fetchCount, 2);
    assert.equal(capturedCalls.length, 2);

    // Plan mode call
    assert.ok(capturedCalls[0]!.args.includes('--add-dir'));
    assert.ok(capturedCalls[0]!.addedDir);
    assert.equal(capturedCalls[0]!.dirExistsDuringRun, true);
    assert.equal(fs.existsSync(capturedCalls[0]!.addedDir!), false); // Cleaned up after task finished
    assert.match(capturedCalls[0]!.stdin, /\[DISCORD_IMAGE_ATTACHMENTS\]/);
    assert.match(capturedCalls[0]!.stdin, /ui-bug\.png/);
    assert.match(capturedCalls[0]!.stdin, /read_file/);

    // Turbo mode call
    assert.ok(capturedCalls[1]!.args.includes('--add-dir'));
    assert.ok(capturedCalls[1]!.addedDir);
    assert.equal(capturedCalls[1]!.dirExistsDuringRun, true);
    assert.equal(fs.existsSync(capturedCalls[1]!.addedDir!), false); // Cleaned up after task finished
    assert.match(capturedCalls[1]!.stdin, /Kiểm tra nút trong ảnh này/);
    assert.match(capturedCalls[1]!.stdin, /layout\.png/);
    assert.ok(sentReplies.length >= 2);
  } finally {
    await queue.stop();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('outbound image extraction & collection handles file:/<USER_HOME>, rejects symlinks/outside roots/spoofed magic', () => {
  const tmpRoot = mkTempDir('ca-outbound-img-');
  const fakeHome = path.join(tmpRoot, 'home');
  const brainDir = path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', 'conv-123');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const realJpg = path.join(brainDir, 'concept.jpg');
  const spoofPng = path.join(brainDir, 'spoof.png');
  const outsidePng = path.join(outsideDir, 'secret.png');
  const symlinkPng = path.join(brainDir, 'link.png');
  fs.writeFileSync(realJpg, JPEG_BYTES);
  fs.writeFileSync(spoofPng, Buffer.from('not an image'));
  fs.writeFileSync(outsidePng, PNG_BYTES);
  fs.symlinkSync(outsidePng, symlinkPng);

  try {
    const markdown = [
      'File ảnh:',
      '[concept.jpg](file:/<USER_HOME>/.gemini/antigravity-cli/brain/conv-123/concept.jpg)',
      '[spoof.png](file:///<USER_HOME>/.gemini/antigravity-cli/brain/conv-123/spoof.png)',
      `[secret.png](file://${outsidePng})`,
      '[link.png](file:/<USER_HOME>/.gemini/antigravity-cli/brain/conv-123/link.png)',
    ].join('\n');

    const extracted = extractCandidateLocalImagePaths(markdown, fakeHome);
    assert.ok(extracted.includes(path.resolve(realJpg)));
    assert.ok(extracted.includes(path.resolve(outsidePng)));

    const collected = collectOutboundDiscordImages({
      text: markdown,
      allowedRoots: [path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain')],
      homeDir: fakeHome,
    });
    assert.equal(collected.length, 1);
    assert.equal(collected[0]!.filename, 'concept.jpg');
    assert.equal(collected[0]!.contentType, 'image/jpeg');
    assert.deepEqual(Buffer.from(collected[0]!.data), JPEG_BYTES);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('DiscordGatewayClient.sendMessageToChannel sends multipart FormData when files are provided', async () => {
  const captured: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    captured.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      async json() {
        return { id: 'msg-out-1', channel_id: '100000000000000001' };
      },
      async text() {
        return '';
      },
    };
  };

  const client = new DiscordGatewayClient({
    config: {
      botToken: 'test-token-not-real',
      channelId: '100000000000000001',
      guildId: '100000000000000002',
      allowedUserIds: new Set(['200000000000000001']),
      apiBaseUrl: 'https://discord.com/api/v10',
      gatewayUrl: 'wss://gateway.discord.gg/?v=10&encoding=json',
      intents: 1,
      slashCommandsEnabled: false,
    },
    onHitlDecision: async () => ({ accepted: false }),
    fetchImpl,
  });

  await client.sendMessageToChannel('100000000000000001', 'Here is your image', [
    { filename: 'concept.jpg', contentType: 'image/jpeg', data: JPEG_BYTES },
  ]);

  assert.equal(captured.length, 1);
  const init = captured[0]!.init!;
  assert.equal(init.method, 'POST');
  const headers = init.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bot test-token-not-real');
  assert.equal(headers['Content-Type'], undefined);
  assert.ok(init.body instanceof FormData);
  const form = init.body as FormData;
  const payloadJson = form.get('payload_json');
  assert.equal(typeof payloadJson, 'string');
  assert.deepEqual(JSON.parse(payloadJson as string), { content: 'Here is your image' });
  const filePart = form.get('files[0]') as File;
  assert.ok(filePart);
  assert.equal(filePart.name, 'concept.jpg');
  assert.equal(filePart.type, 'image/jpeg');
  assert.deepEqual(Buffer.from(await filePart.arrayBuffer()), JPEG_BYTES);
});
