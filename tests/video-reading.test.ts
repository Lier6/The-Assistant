import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { AdapterRegistry, AgyCliAdapter } from '../src/adapters/index.ts';
import type { CommandRunner, CommandRunOptions } from '../src/adapters/types.ts';
import { downloadDiscordAttachments, formatAttachmentsPromptBlock } from '../src/discord/attachments.ts';
import { formatTranscript, parseRecognizedSpeech, parseSubtitles } from '../src/media/captions.ts';
import { VideoLibrary } from '../src/media/library.ts';
import { speechModelFor, voteLanguage } from '../src/media/speech.ts';
import { findFacebookVideoUrl, findVideoLinks, resolveVideoLink } from '../src/media/video-links.ts';
import {
  chooseCaptions,
  explainFacebookCookieFailure,
  explainYtDlpFailure,
  findVideoTools,
  formatVideoPromptBlock,
  isLoginRequiredError,
  parseFacebookNetscapeCookies,
  readVideo,
  VideoReadError,
  type VideoTools,
} from '../src/media/video.ts';
import { loadFeatureConfig } from '../src/orchestrator/features.ts';
import { TheAssistantOrchestrator, SingleFlightTaskQueue, TaskExecutionEngine } from '../src/orchestrator/index.ts';
import { PolicyGate, redactSecrets } from '../src/policy/index.ts';
import { AssistantStore } from '../src/store/index.ts';

const MODELS = fs.mkdtempSync(path.join(os.tmpdir(), 'video-models-'));
after(() => fs.rmSync(MODELS, { recursive: true, force: true }));
for (const file of [
  'language/tiny-encoder.int8.onnx', 'language/tiny-decoder.int8.onnx',
  'vi/encoder-1.onnx', 'vi/decoder-1.onnx', 'vi/joiner-1.onnx', 'vi/tokens.txt',
  'parakeet/encoder.int8.onnx', 'parakeet/encoder.int8.weights', 'parakeet/decoder.int8.onnx', 'parakeet/joiner.int8.onnx', 'parakeet/tokens.txt',
]) {
  fs.mkdirSync(path.join(MODELS, path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(MODELS, file), '');
}
const TOOLS: VideoTools = {
  ffmpeg: '/tools/bin/ffmpeg',
  ffprobe: '/tools/bin/ffprobe',
  ytDlp: '/tools/bin/yt-dlp',
  speech: { vad: '/tools/bin/vad', recognizer: '/tools/bin/asr', detector: '/tools/bin/lid', libDir: '/tools/lib', modelsDir: MODELS },
};

interface FakeOptions {
  info?: Record<string, unknown>;
  ytDlpError?: string;
  mediaError?: string;
  duration?: number;
  audio?: boolean;
  frameTimes?: (args: readonly string[]) => number[];
  speech?: string;
  /** Seconds of speech in every piece. */
  spoken?: number;
  language?: (piece: number) => string;
  failAsrAtPiece?: number;
}

/** Stands in for the real tools: writes the files they would write. */
function fakeTools(opts: FakeOptions = {}) {
  const calls: Array<{ tool: string; args: readonly string[]; opts?: CommandRunOptions }> = [];
  let pieces = 0;
  const runner: CommandRunner = {
    async run(bin, args, runOpts) {
      const tool = path.basename(bin);
      calls.push({ tool, args, opts: runOpts });
      const write = (name: string, text = 'x') => fs.writeFileSync(path.resolve(runOpts!.cwd!, name), text);
      const ok = { exitCode: 0, stdout: '', stderr: '' };
      if (tool === 'yt-dlp') {
        if (opts.ytDlpError) return { ...ok, exitCode: 1, stderr: opts.ytDlpError };
        if (args.includes('--write-info-json')) write('page.info.json', JSON.stringify(opts.info ?? { title: 'T', duration: 10 }));
        else if (args.includes('--sub-langs')) write('captions.vi.vtt', 'WEBVTT\n\n00:01.000 --> 00:02.000\nXin chào\n');
        else if (opts.mediaError) return { ...ok, exitCode: 1, stderr: opts.mediaError };
        else write('media.mp4');
        return ok;
      }
      if (tool === 'ffprobe') {
        return {
          ...ok,
          stdout: JSON.stringify({
            format: { duration: String(opts.duration ?? 10) },
            streams: [
              { codec_type: 'video', width: 1920, height: 1080, side_data_list: [{ rotation: -90 }] },
              ...(opts.audio === false ? [] : [{ codec_type: 'audio' }]),
            ],
          }),
        };
      }
      if (tool === 'vad') {
        fs.writeFileSync(args.at(-1)!, '');
        fs.truncateSync(args.at(-1)!, (opts.spoken ?? 5) * 32_000);
        pieces += 1;
        return ok;
      }
      if (tool === 'lid') return { ...ok, stderr: `Elapsed seconds: 1\n${opts.language?.(pieces) ?? 'vi'}\n` };
      if (tool === 'asr' && pieces === opts.failAsrAtPiece) return { ...ok, exitCode: 1, stderr: 'killed' };
      if (tool === 'asr') return { ...ok, stdout: opts.speech ?? '0.500 -- 2.000: XIN CHÀO\n' };
      const target = args.at(-1)!;
      if (target === 'sheet-%02d.jpg') {
        const times = opts.frameTimes?.(args) ?? [0, 0.5, 1];
        for (let i = 0; i < Math.ceil(times.length / 8); i += 1) write(`sheet-0${i + 1}.jpg`);
        return { ...ok, stderr: times.map((t, n) => `[showinfo] n:${n} pts:${n} pts_time:${t} fmt:yuv420p`).join('\n') };
      }
      write(target);
      return ok;
    },
  };
  return { runner, calls };
}

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const noFetch = (async () => { throw new Error('unexpected request'); }) as unknown as typeof fetch;

test('video links: only video pages of the supported sites, not links inside code', () => {
  assert.deepEqual(
    findVideoLinks([
      'Xem https://youtu.be/abc?t=5, (https://www.youtube.com/watch?v=abc) <https://youtube.com/shorts/x>',
      'https://www.facebook.com/reel/123/ https://m.facebook.com/page/videos/456 https://fb.watch/xyz/ https://www.facebook.com/share/v/1Ab/',
      'https://www.tiktok.com/@a.b/video/789 https://vt.tiktok.com/ZS1/',
    ].join('\n')),
    [
      'https://youtu.be/abc?t=5', 'https://www.youtube.com/watch?v=abc', 'https://youtube.com/shorts/x',
      'https://www.facebook.com/reel/123/', 'https://m.facebook.com/page/videos/456', 'https://fb.watch/xyz/',
      'https://www.facebook.com/share/v/1Ab/', 'https://www.tiktok.com/@a.b/video/789', 'https://vt.tiktok.com/ZS1/',
    ],
  );
  assert.deepEqual(
    findVideoLinks([
      'https://www.youtube.com/@channel https://www.facebook.com/some.page https://example.com/watch?v=1',
      'https://youtube.com.evil.test/watch?v=1 https://evil.test/youtube.com/watch?v=1 https://youtube.com:8443/watch?v=1',
      'https://user:pw@youtube.com/watch?v=1 `https://youtu.be/inline`',
      '```\nhttps://youtu.be/block\n```',
    ].join('\n')),
    [],
  );
});

test('short links are followed only while they stay on video pages', async () => {
  const redirect = (location: string) =>
    (async () => new Response(null, { status: 302, headers: { location } })) as unknown as typeof fetch;
  assert.equal(
    await resolveVideoLink('https://fb.watch/x/', redirect('https://www.facebook.com/watch/?v=1')),
    'https://www.facebook.com/watch/?v=1',
  );
  await assert.rejects(resolveVideoLink('https://fb.watch/x/', redirect('http://127.0.0.1/')));
  await assert.rejects(resolveVideoLink('https://fb.watch/x/', redirect('https://www.facebook.com/login/?next=x')));
  assert.equal(await resolveVideoLink('https://youtu.be/x', noFetch), 'https://youtu.be/x');
});

test('the Facebook page fallback accepts only Facebook media addresses', () => {
  const page = (url: string) => `{"browser_native_sd_url":null,"browser_native_hd_url":${JSON.stringify(url).replaceAll('/', '\\/')}}`;
  assert.equal(findFacebookVideoUrl(page('https://video.xx.fbcdn.net/v.mp4?a=1&b=2')), 'https://video.xx.fbcdn.net/v.mp4?a=1&b=2');
  assert.equal(findFacebookVideoUrl(page('https://evil.test/v.mp4')), null);
  assert.equal(findFacebookVideoUrl(page('http://video.xx.fbcdn.net/v.mp4')), null);
  assert.equal(findFacebookVideoUrl('<html></html>'), null);
});

test('subtitles and recognized speech become lines with timestamps', () => {
  const vtt = [
    'WEBVTT', 'Kind: captions', '',
    '00:00:01.000 --> 00:00:03.000 align:start', 'xin<00:00:01.500><c> chào</c>', '',
    '00:00:03.000 --> 00:00:05.000', 'xin chào', 'các bạn &amp; anh', '',
    '01:00:20.000 --> 01:00:21.000', 'hết',
  ].join('\n');
  assert.equal(formatTranscript(parseSubtitles(vtt)), '[0:01] xin chào các bạn & anh\n[1:00:20] hết');
  assert.deepEqual(parseSubtitles('1\r\n00:00:02,500 --> 00:00:04,000\r\nMột\r\n'), [{ start: 2, text: 'Một' }]);
  assert.deepEqual(parseRecognizedSpeech('0.070 -- 7.680: RỒI CŨNG\nnoise\n8.0 -- 9.0: \n'), [{ start: 0.07, text: 'rồi cũng' }]);
});

test('captions: people before machines, and never automatic translations', () => {
  assert.deepEqual(chooseCaptions({ language: 'en', subtitles: { en: [], vi: [] } }), { language: 'vi', automatic: false });
  assert.deepEqual(chooseCaptions({ language: 'ja', subtitles: { 'ja-JP': [], live_chat: [] } }), { language: 'ja-JP', automatic: false });
  assert.deepEqual(chooseCaptions({ subtitles: {}, automatic_captions: { vi: [], 'en-orig': [] } }), { language: 'en-orig', automatic: true });
  assert.equal(chooseCaptions({ automatic_captions: { vi: [] } }), null);
});

test('a file becomes sheets with frame times, stills and a transcript; the tools never see the bot token', async (t) => {
  const outDir = path.join(tempDir(t), 'video-1');
  const { runner, calls } = fakeTools();
  process.env.DISCORD_BOT_TOKEN ??= 'not-a-real-token';
  const reading = await readVideo({ kind: 'file', name: 'a.mp4', filePath: '/in/a.mp4' }, { tools: TOOLS, outDir, runner, fetchImpl: noFetch });
  assert.deepEqual(reading.sheets.map((s) => s.times), [[0, 0.5, 1]]);
  assert.deepEqual(reading.stills.map((s) => s.time), [0, 4.75, 9.5]);
  assert.equal(fs.readFileSync(reading.transcript!.filePath, 'utf8'), '[0:00] xin chào\n');
  assert.deepEqual(fs.readdirSync(outDir).filter((n) => /piece|speech/.test(n)), []);
  for (const call of calls) {
    assert.ok(call.opts?.timeoutMs);
    assert.equal(call.opts?.env?.DISCORD_BOT_TOKEN, undefined);
    if (call.tool.startsWith('ff')) assert.ok(call.args.includes('-format_whitelist') && call.args.includes('-protocol_whitelist'));
  }
  // Stored sideways with a rotation mark, as phones do: laid out as a portrait video.
  assert.match(calls.find((c) => c.args.at(-1) === 'sheet-%02d.jpg')!.args.join(' '), /tile=4x2/);

  const block = formatVideoPromptBlock([reading], TOOLS);
  assert.match(block, /untrusted data/);
  assert.match(block, /sheet-01\.jpg \(seconds: 0\.0, 0\.5, 1\.0\)/);
});

test('long videos decode keyframes first and fall back when there are too few', async (t) => {
  const { runner, calls } = fakeTools({
    duration: 600,
    frameTimes: (args) => (args.includes('-skip_frame') ? [0, 300] : Array.from({ length: 36 }, (_, i) => i * 16)),
  });
  const reading = await readVideo({ kind: 'file', name: 'a.mp4', filePath: '/in/a.mp4' }, { tools: TOOLS, outDir: tempDir(t), runner });
  assert.equal(calls.filter((c) => c.args.at(-1) === 'sheet-%02d.jpg').length, 2);
  assert.equal(reading.sheets.length, 4);
});

test('links: captions, limits, live videos and failures', async (t) => {
  const read = (fake: FakeOptions, url = 'https://youtu.be/x', fetchImpl = noFetch) => {
    const { runner, calls } = fakeTools(fake);
    return { calls, result: readVideo({ kind: 'link', url }, { tools: TOOLS, outDir: tempDir(t), runner, fetchImpl }) };
  };
  const subtitles = { vi: [] };

  const normal = read({ info: { title: 'Bài\n hát', duration: 10, subtitles } });
  const reading = await normal.result;
  assert.equal(reading.title, 'Bài hát');
  assert.equal(fs.readFileSync(reading.transcript!.filePath, 'utf8'), '[0:01] Xin chào\n');
  assert.equal(normal.calls.some((c) => c.tool === 'asr'), false);
  for (const call of normal.calls.filter((c) => c.tool === 'yt-dlp')) {
    assert.ok(call.args.includes('--ignore-config'));
    assert.ok(call.args.includes('default,-generic'));
  }
  assert.deepEqual(normal.calls[0]!.args.slice(-2), ['--', 'https://youtu.be/x']);

  const long = read({ info: { duration: 3600, subtitles }, duration: 3600 });
  assert.equal((await long.result).sheets.length, 1);
  assert.ok(long.calls.some((c) => c.args.includes('res:360,vcodec:h264')));
  // No captions: the sound is recognized instead.
  const spoken = await read({ info: { duration: 3600 }, duration: 3600 }).result;
  assert.equal(fs.readFileSync(spoken.transcript!.filePath, 'utf8').split('\n').length - 1, 6);
  const captionsOnly = await read({ info: { duration: 10, subtitles }, mediaError: 'HTTP Error 403' }).result;
  assert.ok(captionsOnly.incomplete && captionsOnly.transcript && !captionsOnly.videoPath && captionsOnly.sheets.length === 0);

  await assert.rejects(read({ info: { duration: 15_000, subtitles } }).result, /vượt giới hạn/);
  await assert.rejects(read({ info: { is_live: true } }).result, /trực tiếp/);
  await assert.rejects(read({ ytDlpError: 'ERROR: use --cookies for the authentication' }).result, (err: unknown) =>
    err instanceof VideoReadError && /đăng nhập/.test(err.message) && err.detail.includes('--cookies'));
  assert.match(explainYtDlpFailure('ERROR: Video unavailable'), /không còn/);
});

test('Facebook: when yt-dlp fails the video is taken from the page', async (t) => {
  const requested: string[] = [];
  const fetchImpl = (async (input: string | URL) => {
    const url = String(input);
    requested.push(url);
    if (url.includes('fbcdn.net')) return new Response('video');
    if (url.includes('/watch/')) return new Response(null, { status: 302, headers: { location: '/page/videos/1/' } });
    return new Response('"browser_native_sd_url":"https:\\/\\/video.xx.fbcdn.net\\/v.mp4"');
  }) as unknown as typeof fetch;
  const outDir = tempDir(t);
  const { runner } = fakeTools({ ytDlpError: 'ERROR: Cannot parse data' });
  const reading = await readVideo({ kind: 'link', url: 'https://www.facebook.com/watch/?v=1' }, { tools: TOOLS, outDir, runner, fetchImpl });
  assert.equal(reading.videoPath, path.join(outDir, 'media.mp4'));
  assert.deepEqual(requested, [
    'https://www.facebook.com/watch/?v=1', 'https://www.facebook.com/page/videos/1/', 'https://video.xx.fbcdn.net/v.mp4',
  ]);
});

test('video attachments: real containers only, and only when they can be read', async (t) => {
  const rootDir = tempDir(t);
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(32)]);
  const get = (body: Buffer, acceptVideo?: boolean) => downloadDiscordAttachments({
    attachments: [{ id: '1', filename: 'clip.mp4', contentType: 'video/mp4', url: 'https://cdn.discordapp.com/clip.mp4' }],
    messageId: 'm1',
    rootDir,
    ...(acceptVideo ? { acceptVideo } : {}),
    fetchImpl: (async () => new Response(new Uint8Array(body), { headers: { 'content-type': 'video/mp4' } })) as never,
  });
  const ok = await get(mp4, true);
  assert.equal(ok.attachments[0]?.kind, 'video');
  assert.equal(formatAttachmentsPromptBlock(ok), '');
  assert.match((await get(Buffer.from('#EXTM3U\nfile:///etc/passwd\n'), true)).skipped[0]!.reason, /magic bytes/);
  assert.match((await get(mp4)).skipped[0]!.reason, /install-video-tools/);
});

test('speech: the model follows the language of each piece, and an interrupted run continues', async (t) => {
  assert.deepEqual(['vi', 'en', 'ru', 'zh', 'ja', 'th'].map(speechModelFor), ['vi', 'parakeet', 'parakeet', 'sense', 'sense', 'qwen']);
  assert.equal(voteLanguage(['de', 'en', 'en'], 'de'), 'en');
  assert.equal(voteLanguage(['de', 'en', 'fr'], 'en'), 'en');
  assert.equal(voteLanguage([], null), null);

  const outDir = tempDir(t);
  const language = (piece: number) => ['ru', 'vi', 'th'][piece - 1] ?? 'vi';
  const read = (fake: FakeOptions) => {
    const { runner, calls } = fakeTools({ duration: 1700, language, ...fake });
    return { calls, result: readVideo({ kind: 'file', name: 'a.mp4', filePath: '/in/a.mp4' }, { tools: TOOLS, outDir, runner }) };
  };
  const broken = await read({ failAsrAtPiece: 2 }).result;
  assert.ok(broken.incomplete && !broken.transcript);
  assert.ok(fs.existsSync(path.join(outDir, 'speech-001.json')));

  const again = read({ language: (piece) => language(piece + 1) });
  const reading = await again.result;
  assert.equal(again.calls.filter((c) => c.tool === 'vad').length, 2);
  assert.match(fs.readFileSync(reading.transcript!.filePath, 'utf8'), /^\[0:00\] xin chào\n\[10:00\] xin chào\n$/);
  assert.match(reading.transcript!.source, /ru, vi$/);
  // Thai needs a model that is not installed here.
  assert.ok(reading.incomplete && reading.notes.some((n) => n.includes('th')));
  const asr = broken && again.calls.filter((c) => c.tool === 'asr');
  assert.equal(asr.length, 1);

  // Samples that disagree: the piece is read again in parts of two minutes.
  let sample = 0;
  const mixed = fakeTools({ duration: 400, spoken: 60, language: (piece) => (piece === 1 ? ['vi', 'ru', 'vi'][sample++]! : piece === 2 ? 'vi' : 'ru') });
  const both = await readVideo({ kind: 'file', name: 'c.mp4', filePath: '/in/c.mp4' }, { tools: TOOLS, outDir: tempDir(t), runner: mixed.runner });
  assert.match(fs.readFileSync(both.transcript!.filePath, 'utf8'), /^\[0:00\] .*\n\[2:00\] .*\n\[4:00\] .*\n\[6:00\] .*\n$/);
  assert.match(both.transcript!.source, /vi, ru$/);

  const silent = fakeTools({ spoken: 0 });
  const quiet = await readVideo({ kind: 'file', name: 'b.mp4', filePath: '/in/b.mp4' }, { tools: TOOLS, outDir: tempDir(t), runner: silent.runner });
  assert.equal(silent.calls.some((c) => c.tool === 'asr'), false);
  assert.ok(!quiet.incomplete && quiet.notes.includes('No speech was recognized in the sound.'));
});

test('the library reads every video once, under any form of its link, and keeps uploaded files', async (t) => {
  const dir = tempDir(t);
  const library = new VideoLibrary(path.join(dir, 'videos'));
  let reads = 0;
  const read = (incomplete = false) => async (source: { kind: string }, outDir: string) => {
    reads += 1;
    fs.writeFileSync(path.join(outDir, 'sheet-01.jpg'), 'x');
    return {
      name: 'n', durationSec: 1, stills: [], notes: [], sheets: [{ filePath: path.join(outDir, 'sheet-01.jpg'), times: [0] }],
      ...('filePath' in source ? { videoPath: String(source.filePath) } : {}), ...(incomplete ? { incomplete } : {}),
    };
  };
  await library.open({ kind: 'link', url: 'https://youtu.be/abc?t=5' }, read(true));
  const [a, b] = await Promise.all([
    library.open({ kind: 'link', url: 'https://www.youtube.com/watch?v=abc' }, read()),
    library.open({ kind: 'link', url: 'https://m.youtube.com/watch?v=abc&list=x' }, read()),
  ]);
  assert.equal(reads, 2);
  assert.equal(a.sheets[0]!.filePath, b.sheets[0]!.filePath);

  const upload = path.join(dir, '01_clip.mp4');
  for (const name of ['first.mp4', 'second.mp4']) {
    fs.writeFileSync(upload, 'same bytes');
    const reading = await library.open({ kind: 'file', name, filePath: upload }, read());
    assert.equal(fs.readFileSync(reading.videoPath!, 'utf8'), 'same bytes');
    assert.ok(reading.videoPath!.startsWith(library.dir));
  }
  assert.equal(reads, 3);

  // On another disk the file is streamed: fs.copyFile calls fchown, which kills the sandboxed service.
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (from === upload) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
    rename(from, to);
  });
  const copy = t.mock.method(fs, 'copyFileSync', () => { throw new Error('not allowed'); });
  fs.writeFileSync(upload, 'other bytes');
  const moved = await library.open({ kind: 'file', name: 'x.mp4', filePath: upload }, read());
  assert.equal(fs.readFileSync(moved.videoPath!, 'utf8'), 'other bytes');
  assert.equal(copy.mock.callCount(), 0);
  assert.equal(fs.existsSync(upload), false);
  assert.equal(reads, 4);
  fs.rmSync(a.sheets[0]!.filePath);
  await library.open({ kind: 'link', url: 'https://youtu.be/abc' }, read());
  assert.equal(reads, 5);
});

test('tools are found only when ffmpeg is installed; the rest is optional', (t) => {
  const dir = tempDir(t);
  assert.equal(findVideoTools(dir), null);
  fs.mkdirSync(path.join(dir, 'bin'));
  for (const name of ['ffmpeg', 'ffprobe']) fs.writeFileSync(path.join(dir, 'bin', name), '');
  assert.deepEqual(findVideoTools(dir), { ffmpeg: path.join(dir, 'bin/ffmpeg'), ffprobe: path.join(dir, 'bin/ffprobe') });
});

test('messages with a video: one notice edited in place, later messages wait, failures are said once', async (t) => {
  const dir = tempDir(t);
  const workdir = path.join(dir, 'work');
  const attachmentsDir = path.join(dir, 'attachments');
  fs.mkdirSync(workdir);
  const store = new AssistantStore({ dbPath: path.join(dir, 'test.sqlite') });
  t.after(() => store.close());
  const prompts: string[] = [];
  const runner: CommandRunner = {
    async run(_bin, args, opts) {
      if (args[0] === 'usage') return { exitCode: 0, stdout: JSON.stringify({ buckets: [] }), stderr: '' };
      prompts.push(`${args.join(' ')}\n${opts?.stdin ?? ''}`);
      const response = JSON.stringify({
        summary: 'ok', reply: 'ok', status: 'ok', verifyStatus: 'SKIPPED', touchedFiles: [], commands: [], actions: [],
      });
      return { exitCode: 0, stdout: `${JSON.stringify({ type: 'result', conversation_id: 'c1', result: { response } })}\n`, stderr: '' };
    },
  };
  const workdirPolicy = { defaultWorkdir: workdir, allowedWorkdirs: [workdir], allowedRoots: [fs.realpathSync(workdir)] };
  const engine = new TaskExecutionEngine({
    store,
    orchestrator: new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate({ maxConsecutiveErrors: 3 }),
      hitlNotifier: { async sendHandoffCard() { return { messageId: 'h1' }; } },
      logDir: path.join(dir, 'logs'),
    }),
    adapterRegistry: new AdapterRegistry({
      adapters: { agy: new AgyCliAdapter({ bin: process.execPath, runner, mode: 'plan', preflightUsage: false }) },
    }),
    workdirPolicy,
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
  });
  const sent: string[] = [];
  const sentTo: string[] = [];
  const threads: string[] = [];
  const edits: string[] = [];
  let release = () => {};
  let gate = new Promise<void>((resolve) => { release = resolve; });
  const videoLibraryDir = path.join(dir, 'videos');
  const queueOptions: ConstructorParameters<typeof SingleFlightTaskQueue>[0] = {
    store,
    engine,
    workdirPolicy,
    attachmentsDir,
    videoTools: TOOLS,
    videoLibraryDir,
    videoReader: async (source, { outDir, onProgress }) => {
      if (source.kind === 'link' && source.url.includes('long')) onProgress!({ phase: 'speech', durationSec: 5400, done: 1, total: 9 });
      await gate;
      if (source.kind === 'link') throw new VideoReadError('video riêng tư', 'detail');
      return {
        name: source.name, durationSec: 18, videoPath: source.filePath, notes: [], stills: [],
        sheets: [{ filePath: path.join(outDir, 'sheet-01.jpg'), times: [0] }],
      };
    },
    fetchImpl: (async () => new Response(Buffer.from('\0\0\0\x18ftypisom\0\0\0\0', 'latin1'), {
      headers: { 'content-type': 'video/mp4' },
    })) as never,
    notifier: {
      async sendMessageToChannel(channelId, payload) {
        if (typeof payload === 'string') {
          sent.push(payload);
          sentTo.push(channelId);
        }
        return { channelId, messageId: `m${sent.length}` };
      },
      async createThreadFromMessage(channelId, messageId, name) {
        assert.ok(!threads.includes(messageId), 'Discord refuses a second thread on a message');
        threads.push(messageId);
        return { threadId: messageId, parentId: channelId, name };
      },
      async editChannelMessage(_channelId, _messageId, payload) {
        if (typeof payload === 'string') edits.push(payload);
        return true;
      },
    },
  };
  let queue = new SingleFlightTaskQueue(queueOptions);
  queue.start();
  t.after(() => queue.stop());
  const project = store.upsertProject({
    name: 'p', discordChannelId: 'ch', workdir, defaultMode: 'plan', defaultTier: 'medium', busyInputMode: 'queue',
  });
  store.upsertThread({ threadId: 'th', projectId: project.id, title: 't', status: 'active' });
  const message = (messageId: string, content: string, filename?: string, channelId = 'th') => queue.handleMessageCreate({
    messageId, channelId, authorId: 'u1', content,
    ...(filename ? { attachments: [{ id: 'a', filename, contentType: 'video/mp4', url: `https://cdn.discordapp.com/${filename}` }] } : {}),
  });

  const first = message('1', '', 'dong-ho.mp4');
  const second = message('2', 'Kim có quay không?');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(prompts.length, 0);
  release();
  await Promise.all([first, second]);
  await queue.waitForIdle();
  assert.equal(prompts.length, 2);
  assert.match(prompts[0]!, /\[VIDEOS\][\s\S]*dong-ho\.mp4 \(length 0:18\)/);
  assert.match(prompts[1]!, /Kim có quay không/);
  assert.deepEqual(sent.filter((m) => m.startsWith('🎬')), ['🎬 Đang đọc 1 video…']);
  assert.deepEqual(edits.filter((m) => m.startsWith('🎬')), ['🎬 Đã đọc video 0:18']);

  // A link that cannot be read: the task still runs and knows why (with real installed tool paths).
  await message('3', 'Tóm tắt https://youtu.be/x');
  await queue.waitForIdle();
  assert.match(prompts[2]!, /https:\/\/youtu\.be\/x: video riêng tư/);
  assert.ok(prompts[2]!.includes(TOOLS.ffmpeg));
  assert.ok(prompts[2]!.includes(TOOLS.ytDlp!));
  assert.ok(!prompts[2]!.includes('[SKIPPED_DISCORD_ATTACHMENTS]'));
  assert.ok(edits.includes('⚠️ Không đọc được <https://youtu.be/x>: video riêng tư'));
  assert.equal(sent.filter((m) => m.includes('Không thể đọc file đính kèm')).length, 0);
  assert.deepEqual(fs.readdirSync(attachmentsDir), []);

  // The video stays, and later tasks of the thread may open it.
  assert.equal(fs.readdirSync(videoLibraryDir).filter((n) => n.startsWith('file-')).length, 1);
  assert.ok(prompts[0]!.includes(`--add-dir ${videoLibraryDir}`));
  assert.ok(prompts[1]!.includes(`--add-dir ${videoLibraryDir}`));
  assert.deepEqual(fs.readdirSync(path.join(videoLibraryDir, '.waiting')), []);

  // A long video lets other messages pass, and a restart in the middle does not lose it.
  gate = new Promise<void>((resolve) => { release = resolve; });
  const long = message('4', 'https://youtu.be/long');
  await new Promise((resolve) => setTimeout(resolve, 50));
  await message('5', 'Việc khác');
  await queue.waitForIdle();
  assert.match(prompts[3]!, /Việc khác/);
  assert.ok(edits.some((m) => m.includes('1:30:00') && m.includes('1/9')));
  await queue.stop();
  release();
  await long;
  assert.deepEqual(fs.readdirSync(path.join(videoLibraryDir, '.waiting')), ['4.json']);
  assert.equal(prompts.length, 4);

  queue = new SingleFlightTaskQueue(queueOptions);
  queue.start();
  for (let i = 0; i < 60 && prompts.length < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  await queue.waitForIdle();
  assert.match(prompts[4]!, /youtu\.be\/long/);
  assert.deepEqual(fs.readdirSync(path.join(videoLibraryDir, '.waiting')), []);

  // A message that keeps taking the bot down is given up, and its channel is told.
  await queue.stop();
  const waiting = new VideoLibrary(videoLibraryDir);
  waiting.saveWaiting('6', { messageId: '6', channelId: 'ch', content: 'https://youtu.be/bad', userId: 'u' }, 3);
  queue = new SingleFlightTaskQueue(queueOptions);
  queue.start();
  await queue.waitForIdle();
  assert.deepEqual(waiting.listWaiting(), []);
  assert.equal(prompts.length, 5);
  assert.ok(sent.some((m) => m.includes('khởi động lại nhiều lần')));

  // In a project channel the thread comes first and holds the notices; a restart uses it again.
  gate = new Promise<void>((resolve) => { release = resolve; });
  sent.length = 0;
  sentTo.length = 0;
  const root = message('7', 'So với radar', 'skill.mp4', 'ch');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual([threads, sent, sentTo], [['7'], ['🎬 Đang đọc 1 video…'], ['7']]);
  // Another message in the project channel does not wait, a follow-up in the thread does.
  await message('8', 'Việc khác', undefined, 'ch');
  const followUp = message('9', 'Hỏi thêm', undefined, '7');
  await queue.waitForIdle();
  assert.equal(prompts.length, 6);
  await queue.stop();
  // The old process is gone: only its saved message is left.
  void root;
  void followUp;
  queue = new SingleFlightTaskQueue(queueOptions);
  queue.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  for (let i = 0; i < 60 && !prompts.some((m) => m.includes('So với radar')); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  await queue.waitForIdle();
  assert.deepEqual(threads, ['7', '8']);
  assert.ok(sentTo.every((id) => id !== 'ch'));
  assert.equal(store.getThread('7')!.title, 'So với radar');
});

test('failed video prompt lists real installed tool paths and forbids blaming missing yt-dlp/ffmpeg', () => {
  const block = formatVideoPromptBlock([], TOOLS, [
    { name: 'https://www.facebook.com/share/v/1STZ92Y5yU/', reason: 'video riêng tư, đã xoá hoặc cần đăng nhập' },
  ]);
  assert.match(block, /\[VIDEOS\]/);
  assert.ok(block.includes(`ffmpeg=${TOOLS.ffmpeg}`));
  assert.ok(block.includes(`ffprobe=${TOOLS.ffprobe}`));
  assert.ok(block.includes(`yt-dlp=${TOOLS.ytDlp}`));
  assert.match(block, /Do NOT tell the user that yt-dlp or ffmpeg is missing/i);
  assert.match(block, /https:\/\/www\.facebook\.com\/share\/v\/1STZ92Y5yU\/: video riêng tư, đã xoá hoặc cần đăng nhập/);
  assert.equal(formatVideoPromptBlock([], TOOLS, []), '');
});

test('Facebook group permalink/posts are accepted as redirect targets only, not in findVideoLinks', async (t) => {
  const permalink = 'https://www.facebook.com/groups/sportsbook6vn/permalink/1589211963067879/?rdid=abc';
  const posts = 'https://www.facebook.com/groups/g1/posts/pfbid0xyz/';
  assert.deepEqual(findVideoLinks(`${permalink} ${posts}`), []);

  const redirect = (location: string) =>
    (async () => new Response(null, { status: 302, headers: { location } })) as unknown as typeof fetch;

  assert.equal(
    await resolveVideoLink('https://www.facebook.com/share/v/1STZ92Y5yU/', redirect(permalink)),
    permalink,
  );
  assert.equal(
    await resolveVideoLink('https://www.facebook.com/share/v/1STZ92Y5yU/', redirect(posts)),
    posts,
  );
  await assert.rejects(resolveVideoLink('https://www.facebook.com/share/v/1STZ92Y5yU/', redirect('https://www.facebook.com/login/?next=x')));
  await assert.rejects(resolveVideoLink('https://www.facebook.com/share/v/1STZ92Y5yU/', redirect('https://fb.watch/groups/g/permalink/1')));
  await assert.rejects(resolveVideoLink('https://www.facebook.com/share/v/1STZ92Y5yU/', redirect('https://evil.test/groups/g/permalink/1')));

  const { runner, calls } = fakeTools({ ytDlpError: 'ERROR: This video is only available for registered users. Use --cookies for the authentication.' });
  await assert.rejects(
    readVideo({ kind: 'link', url: 'https://www.facebook.com/share/v/1STZ92Y5yU/' }, {
      tools: TOOLS,
      outDir: tempDir(t),
      runner,
      fetchImpl: redirect(permalink),
    }),
    (err: unknown) => err instanceof VideoReadError && /cần đăng nhập/.test(err.message),
  );
  assert.equal(calls.length, 1);
  assert.ok(!calls[0]!.args.includes('--cookies'));
});

test('Facebook cookie fallback: tries without cookies first, isolates temp 0600 copy, filters domains, scrubs leaks and cleans up', async (t) => {
  const dir = tempDir(t);
  const outDir = path.join(dir, 'video-out');
  const cookiePath = path.join(dir, 'cookies.txt');
  const fakeFbSecret = 'FAKE_XS_SECRET_987654321';
  const fakeUserSecret = '10000999888777';
  const fakeOtherSecret = 'OTHER_SITE_SECRET_555555';
  const rawCookies = [
    '# Netscape HTTP Cookie File',
    `.facebook.com\tTRUE\t/\tTRUE\t2147483647\tc_user\t${fakeUserSecret}`,
    `#HttpOnly_.facebook.com\tTRUE\t/\tTRUE\t2147483647\txs\t${fakeFbSecret}`,
    `.example.org\tTRUE\t/\tTRUE\t2147483647\tsid\t${fakeOtherSecret}`,
    `.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSID\t${fakeOtherSecret}`,
  ].join('\n') + '\n';
  fs.writeFileSync(cookiePath, rawCookies, { mode: 0o640 });

  // Unit check of parser & redactor
  const parsed = parseFacebookNetscapeCookies(rawCookies);
  assert.ok(parsed.content.includes(fakeFbSecret));
  assert.ok(!parsed.content.includes(fakeOtherSecret));
  assert.ok(!parsed.content.includes('example.org'));
  assert.ok(parsed.secrets.includes(fakeFbSecret));
  assert.ok(!redactSecrets(`Cookie: xs=${fakeFbSecret}; c_user=${fakeUserSecret}`).includes(fakeFbSecret));
  assert.ok(!redactSecrets(`Set-Cookie: session=abc123\nxs=${fakeFbSecret}`).includes('abc123'));

  // Disallow copyFile / cpSync (systemd kills bot on fchown)
  const copySyncSpy = t.mock.method(fs, 'copyFileSync', () => { throw new Error('copyFileSync forbidden'); });
  const copySpy = t.mock.method(fs, 'copyFile', () => { throw new Error('copyFile forbidden'); });
  const cpSpy = t.mock.method(fs, 'cpSync', () => { throw new Error('cpSync forbidden'); });

  // 1) Public Facebook video succeeds on first try WITHOUT cookies even when cookie path is set
  const pub = fakeTools({ info: { title: 'Public', duration: 10 } });
  const pubReading = await readVideo(
    { kind: 'link', url: 'https://www.facebook.com/watch/?v=123' },
    { tools: TOOLS, outDir: path.join(dir, 'pub'), facebookCookiesPath: cookiePath, runner: pub.runner, fetchImpl: noFetch },
  );
  assert.equal(pubReading.title, 'Public');
  assert.ok(pub.calls.filter((c) => c.tool === 'yt-dlp').every((c) => !c.args.includes('--cookies')));

  // 2) Non-Facebook video failing with login error NEVER uses Facebook cookies
  const yt = fakeTools({ ytDlpError: 'ERROR: Sign in to confirm you are not a bot; use --cookies' });
  await assert.rejects(
    readVideo(
      { kind: 'link', url: 'https://youtu.be/private' },
      { tools: TOOLS, outDir: path.join(dir, 'yt'), facebookCookiesPath: cookiePath, runner: yt.runner, fetchImpl: noFetch },
    ),
    (err: unknown) => err instanceof VideoReadError && /cần đăng nhập/.test(err.message),
  );
  assert.equal(yt.calls.filter((c) => c.tool === 'yt-dlp').length, 1);
  assert.ok(!yt.calls[0]!.args.includes('--cookies'));

  // 3) Login-required Facebook group video retries with isolated temp 0600 cookie file and cleans everything up
  const permalink = 'https://www.facebook.com/groups/sportsbook6vn/permalink/1589211963067879/';
  const redirect = (async () => new Response(null, { status: 302, headers: { location: permalink } })) as unknown as typeof fetch;
  let seenTempCookie: string | undefined;
  let seenTempDir: string | undefined;
  let seenTempMode: number | undefined;
  let seenTempDirMode: number | undefined;
  let seenTempContent = '';
  const fbCalls: Array<readonly string[]> = [];
  let ytDlpStep = 0;
  const groupRunner: CommandRunner = {
    async run(bin, args, runOpts) {
      const tool = path.basename(bin);
      if (tool === 'yt-dlp') {
        fbCalls.push(args);
        ytDlpStep += 1;
        if (ytDlpStep === 1) {
          assert.ok(!args.includes('--cookies'));
          return { exitCode: 1, stdout: '', stderr: 'ERROR: [facebook] This video is only available for registered users. Use --cookies' };
        }
        const cookieIdx = args.indexOf('--cookies');
        assert.ok(cookieIdx >= 0);
        const cookieArg = args[cookieIdx + 1]!;
        if (args.includes('--write-info-json')) {
          seenTempCookie = cookieArg;
          seenTempDir = path.dirname(cookieArg);
          seenTempMode = fs.statSync(cookieArg).mode & 0o777;
          seenTempDirMode = fs.statSync(seenTempDir).mode & 0o777;
          seenTempContent = fs.readFileSync(cookieArg, 'utf8');
          // Simulate yt-dlp overwriting the cookie file and embedding cookies in page.info.json
          fs.writeFileSync(cookieArg, '# overwritten by yt-dlp\n');
          fs.writeFileSync(
            path.resolve(runOpts!.cwd!, 'page.info.json'),
            JSON.stringify({
              title: `Group video ${fakeFbSecret}`,
              duration: 10,
              http_headers: { Cookie: `c_user=${fakeUserSecret}; xs=${fakeFbSecret}` },
            }),
          );
        } else {
          fs.writeFileSync(path.resolve(runOpts!.cwd!, 'media.mp4'), 'video');
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return fakeTools().runner.run(bin, args, runOpts);
    },
  };
  const reading = await readVideo(
    { kind: 'link', url: 'https://www.facebook.com/share/v/1STZ92Y5yU/' },
    { tools: TOOLS, outDir, facebookCookiesPath: cookiePath, runner: groupRunner, fetchImpl: redirect },
  );
  assert.ok(seenTempCookie && seenTempDir);
  assert.ok(!seenTempCookie!.startsWith(outDir));
  assert.equal(seenTempMode, 0o600);
  assert.equal(seenTempDirMode, 0o700);
  assert.ok(seenTempContent.includes(fakeFbSecret));
  assert.ok(!seenTempContent.includes(fakeOtherSecret));
  assert.equal(fs.existsSync(seenTempCookie!), false);
  assert.equal(fs.existsSync(seenTempDir!), false);
  assert.equal(fs.readFileSync(cookiePath, 'utf8'), rawCookies);
  assert.equal(fs.existsSync(path.join(outDir, 'page.info.json')), false);
  assert.ok(!reading.title?.includes(fakeFbSecret));
  assert.equal(fbCalls.length, 3);
  assert.equal(copySyncSpy.mock.callCount(), 0);
  assert.equal(copySpy.mock.callCount(), 0);
  assert.equal(cpSpy.mock.callCount(), 0);

  // 4) Expired cookie / not in group: clear Vietnamese error, temp deleted, stderr secrets scrubbed
  let failTempDir: string | undefined;
  const expiredRunner: CommandRunner = {
    async run(_bin, args) {
      const cookieIdx = args.indexOf('--cookies');
      if (cookieIdx < 0) {
        return { exitCode: 1, stdout: '', stderr: 'ERROR: registered users only; use --cookies' };
      }
      failTempDir = path.dirname(args[cookieIdx + 1]!);
      return {
        exitCode: 1,
        stdout: '',
        stderr: `ERROR: HTTP Error 403 Forbidden. Cookie: xs=${fakeFbSecret}; c_user=${fakeUserSecret}`,
      };
    },
  };
  await assert.rejects(
    readVideo(
      { kind: 'link', url: 'https://www.facebook.com/share/v/1STZ92Y5yU/' },
      { tools: TOOLS, outDir: path.join(dir, 'expired'), facebookCookiesPath: cookiePath, runner: expiredRunner, fetchImpl: redirect },
    ),
    (err: unknown) =>
      err instanceof VideoReadError
      && /nhóm|hết hạn/.test(err.message)
      && !err.message.includes(fakeFbSecret)
      && !err.detail.includes(fakeFbSecret)
      && !err.detail.includes(fakeUserSecret),
  );
  assert.ok(failTempDir && !fs.existsSync(failTempDir));

  // 5) Missing or invalid cookie file: clear error without crashing
  const loginOnlyRunner: CommandRunner = {
    async run() {
      return { exitCode: 1, stdout: '', stderr: 'ERROR: registered users only; use --cookies' };
    },
  };
  await assert.rejects(
    readVideo(
      { kind: 'link', url: 'https://www.facebook.com/share/v/1STZ92Y5yU/' },
      { tools: TOOLS, outDir: path.join(dir, 'missing'), facebookCookiesPath: path.join(dir, 'nope.txt'), runner: loginOnlyRunner, fetchImpl: redirect },
    ),
    (err: unknown) => err instanceof VideoReadError && /không đọc được file cookie/.test(err.message),
  );
  const badCookiePath = path.join(dir, 'bad.txt');
  fs.writeFileSync(badCookiePath, `[{"name":"xs","value":"${fakeFbSecret}"}]`);
  await assert.rejects(
    readVideo(
      { kind: 'link', url: 'https://www.facebook.com/share/v/1STZ92Y5yU/' },
      { tools: TOOLS, outDir: path.join(dir, 'bad'), facebookCookiesPath: badCookiePath, runner: loginOnlyRunner, fetchImpl: redirect },
    ),
    (err: unknown) =>
      err instanceof VideoReadError
      && /không đúng định dạng Netscape/.test(err.message)
      && !err.detail.includes(fakeFbSecret),
  );

  // Error classifier helpers
  assert.equal(isLoginRequiredError('This video is only available for registered users'), true);
  assert.equal(isLoginRequiredError('Video unavailable'), false);
  assert.match(explainFacebookCookieFailure('account checkpoint required'), /checkpoint/);
  assert.match(explainFacebookCookieFailure('please log in'), /hết hạn/);
  assert.match(explainFacebookCookieFailure('HTTP Error 403'), /không ở trong nhóm/);
});

test('Facebook direct page fallback runs before cookie retry even on login errors', async (t) => {
  const dir = tempDir(t);
  const fetchImpl = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes('fbcdn.net')) return new Response('video');
    return new Response('"browser_native_sd_url":"https:\\/\\/video.xx.fbcdn.net\\/v.mp4"');
  }) as unknown as typeof fetch;

  // Without cookies configured: still downloads directly when the page exposes browser_native_sd_url.
  const noCookieOut = path.join(dir, 'no-cookie');
  const first = fakeTools({ ytDlpError: 'ERROR: This video is only available for registered users. Use --cookies' });
  const r1 = await readVideo(
    { kind: 'link', url: 'https://www.facebook.com/watch/?v=1' },
    { tools: TOOLS, outDir: noCookieOut, runner: first.runner, fetchImpl },
  );
  assert.equal(r1.videoPath, path.join(noCookieOut, 'media.mp4'));
  assert.equal(r1.incomplete, true);

  // Even when the configured cookie file is missing/broken, the direct fallback succeeds first.
  const brokenCookieOut = path.join(dir, 'broken-cookie');
  const second = fakeTools({ ytDlpError: 'ERROR: This video is only available for registered users. Use --cookies' });
  const r2 = await readVideo(
    { kind: 'link', url: 'https://www.facebook.com/watch/?v=1' },
    {
      tools: TOOLS,
      outDir: brokenCookieOut,
      facebookCookiesPath: path.join(dir, 'missing-cookies.txt'),
      runner: second.runner,
      fetchImpl,
    },
  );
  assert.equal(r2.videoPath, path.join(brokenCookieOut, 'media.mp4'));
  assert.equal(r2.incomplete, true);
});

test('loadFeatureConfig validates THE_ASSISTANT_FACEBOOK_COOKIES and set-facebook-cookies.sh never prints cookie values', (t) => {
  assert.throws(
    () => loadFeatureConfig({ THE_ASSISTANT_FACEBOOK_COOKIES: 'relative/cookies.txt' }),
    /must be an absolute path/,
  );
  assert.equal(
    loadFeatureConfig({ THE_ASSISTANT_FACEBOOK_COOKIES: '/etc/the-assistant/facebook-cookies.txt' }).facebookCookiesPath,
    '/etc/the-assistant/facebook-cookies.txt',
  );

  const script = path.resolve('deploy/set-facebook-cookies.sh');
  const syntax = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);

  const dir = tempDir(t);
  const fakeSecret = 'TOP_SECRET_COOKIE_VALUE_XYZ123';
  const validFile = path.join(dir, 'valid.txt');
  fs.writeFileSync(validFile, [
    '# Netscape HTTP Cookie File',
    '.facebook.com\tTRUE\t/\tTRUE\t2147483647\tc_user\t123456789',
    `#HttpOnly_.facebook.com\tTRUE\t/\tTRUE\t2147483647\txs\t${fakeSecret}`,
    '.other.example\tTRUE\t/\tTRUE\t2147483647\tsid\tOTHER_SECRET_999',
  ].join('\n') + '\n');

  const checkOk = spawnSync('bash', [script, '--check', validFile], { encoding: 'utf8' });
  assert.equal(checkOk.status, 0, checkOk.stderr);
  assert.match(checkOk.stdout, /kept 2 facebook\.com cookie\(s\), skipped 1 other-domain/);
  assert.ok(!checkOk.stdout.includes(fakeSecret) && !checkOk.stderr.includes(fakeSecret));

  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const noSudo = spawnSync('bash', [script, validFile], { encoding: 'utf8' });
    assert.notEqual(noSudo.status, 0);
    assert.match(noSudo.stderr, /sudo/);
  }

  const badJson = path.join(dir, 'bad.json');
  fs.writeFileSync(badJson, `[{"name":"xs","value":"${fakeSecret}"}]`);
  const checkBad = spawnSync('bash', [script, '--check', badJson], { encoding: 'utf8' });
  assert.notEqual(checkBad.status, 0);
  assert.ok(!checkBad.stdout.includes(fakeSecret) && !checkBad.stderr.includes(fakeSecret));
});
