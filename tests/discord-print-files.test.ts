import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  batchOutboundAttachments,
  collectOutboundDiscordImages,
  collectOutboundPrintFiles,
  detectPrintFileFormat,
  extractCandidateLocalPrintFilePaths,
  type OutboundDiscordAttachment,
} from '../src/discord/index.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/index.ts';

function binaryStl(triangles: number): Buffer {
  const buf = Buffer.alloc(84 + triangles * 50);
  buf.writeUInt32LE(triangles, 80);
  return buf;
}

const ASCII_STL = Buffer.from(
  'solid part\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid part\n',
);
const ZIP_HEAD = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const THREE_MF = Buffer.concat([ZIP_HEAD, Buffer.from('..[Content_Types].xml..3D/3dmodel.model..')]);
const OTHER_ZIP = Buffer.concat([ZIP_HEAD, Buffer.from('..word/document.xml..')]);

function withTmp(run: (dirs: { root: string; outside: string }) => Promise<void> | void): Promise<void> {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'print-files-')));
  const root = path.join(tmp, 'work');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  return Promise.resolve()
    .then(() => run({ root, outside }))
    .finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
}

test('detectPrintFileFormat accepts real STL and 3MF content only', () => {
  assert.equal(detectPrintFileFormat(binaryStl(2))?.ext, '.stl');
  assert.equal(detectPrintFileFormat(ASCII_STL)?.ext, '.stl');
  assert.equal(detectPrintFileFormat(THREE_MF)?.ext, '.3mf');
  assert.equal(detectPrintFileFormat(OTHER_ZIP), null);
  assert.equal(detectPrintFileFormat(binaryStl(2).subarray(0, 150)), null);
  assert.equal(detectPrintFileFormat(Buffer.alloc(84)), null);
  assert.equal(detectPrintFileFormat(Buffer.from('solid advice\nTOKEN=not-a-model\n')), null);
  assert.equal(detectPrintFileFormat(Buffer.alloc(0)), null);
});

test('extractCandidateLocalPrintFilePaths reads links, file URIs, and bare paths', () => {
  const text = [
    '[a.stl](file:///w/a.stl)',
    'file:///w/b.3mf, `/w/c.STL`.',
    '/w/d.stlx /w/e.stl.bak rel/f.stl',
  ].join('\n');
  const found = extractCandidateLocalPrintFilePaths(text, '/home/u');
  assert.deepEqual(found.slice(0, 3), ['/w/a.stl', '/w/b.3mf', '/w/c.STL']);
  assert.ok(!found.includes('/w/d.stl'));
});

test('collectOutboundPrintFiles stays inside allowed roots and reports unsendable files', () => withTmp(({ root, outside }) => {
  const put = (dir: string, name: string, data: Buffer): string => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, data);
    return p;
  };
  const good = put(root, 'part.stl', binaryStl(1));
  const project = put(root, 'part.3mf', THREE_MF);
  const fake = put(root, 'fake.stl', Buffer.from('SECRET=1\n'));
  const wrongExt = put(root, 'zip.stl', THREE_MF);
  const big = put(root, 'big.stl', binaryStl(100));
  const foreign = put(outside, 'foreign.stl', binaryStl(1));
  const link = path.join(root, 'link.stl');
  fs.symlinkSync(foreign, link);
  fs.symlinkSync(outside, path.join(root, 'dir'));

  const text = [
    good, good, project, fake, wrongExt, big, foreign, link,
    path.join(root, 'dir', 'foreign.stl'),
    `${root}/../outside/foreign.stl`,
    path.join(root, 'missing.stl'),
  ].join('\n');
  const { attachments, skipped } = collectOutboundPrintFiles({ text, allowedRoots: [root], maxBytes: 1024 });
  assert.deepEqual(attachments.map((a) => [a.filename, a.contentType]), [
    ['part.stl', 'model/stl'],
    ['part.3mf', 'model/3mf'],
  ]);
  assert.deepEqual(skipped.map((s) => s.filename), ['fake.stl', 'zip.stl', 'big.stl']);
  assert.deepEqual(collectOutboundPrintFiles({ text, allowedRoots: [] }), { attachments: [], skipped: [] });

  const limited = collectOutboundPrintFiles({ text: `${good}\n${project}`, allowedRoots: [root], maxFiles: 1 });
  assert.equal(limited.attachments.length, 1);
  assert.deepEqual(limited.skipped.map((s) => s.filename), ['part.3mf']);

  // The image collector must keep ignoring print files.
  assert.deepEqual(collectOutboundDiscordImages({ text, allowedRoots: [root] }), []);
}));

test('batchOutboundAttachments keeps each message within the size limit', () => {
  const file = (filename: string, size: number): OutboundDiscordAttachment => ({
    filename, contentType: 'model/stl', data: new Uint8Array(size),
  });
  const batches = batchOutboundAttachments([file('a', 6), file('b', 4), file('c', 1), file('d', 10)], 10);
  assert.deepEqual(batches.map((b) => b.map((f) => f.filename)), [['a', 'b'], ['c'], ['d']]);
  assert.deepEqual(batchOutboundAttachments([]), []);
});

test('task replies upload print files separately and say when an upload fails', () => withTmp(async ({ root }) => {
  const stl = path.join(root, 'part.stl');
  const broken = path.join(root, 'broken.stl');
  fs.writeFileSync(stl, binaryStl(1));
  fs.writeFileSync(broken, 'nope');

  const reply = async (failUploads: boolean) => {
    const sent: Array<{ text: string; files: string[] }> = [];
    const queue = Object.assign(Object.create(SingleFlightTaskQueue.prototype), {
      onLog: () => {},
      notifier: {
        async sendMessageToChannel(channelId: string, payload: unknown, files?: readonly OutboundDiscordAttachment[]) {
          if (failUploads && files?.length) throw new Error('HTTP 413');
          sent.push({ text: String(payload), files: (files ?? []).map((f) => f.filename) });
          return { channelId, messageId: 'm' };
        },
      },
    }) as { sendMarkdownToChannel(channelId: string, text: string, workdir: string): Promise<void> };
    await queue.sendMarkdownToChannel('ch', `Xong:\n${stl}\n${broken}`, root);
    return sent;
  };

  const ok = await reply(false);
  assert.deepEqual(ok.map((m) => m.files), [[], ['part.stl'], []]);
  assert.match(ok[2]!.text, /broken\.stl/);
  assert.doesNotMatch(ok[2]!.text, /part\.stl/);

  const failed = await reply(true);
  assert.deepEqual(failed.map((m) => m.files), [[], []]);
  assert.match(failed[1]!.text, /part\.stl/);
  assert.match(failed[1]!.text, /broken\.stl/);
}));
