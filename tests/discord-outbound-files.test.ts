import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  batchOutboundFiles,
  buildZipArchive,
  bundleOutboundPrintFiles,
  collectOutboundFiles,
  detectPrintFileFormat,
  stripFileMarkers,
  type OutboundDiscordAttachment,
  type OutboundFileRef,
} from '../src/discord/index.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/index.ts';
import { containsCredential } from '../src/policy/redact.ts';

function binaryStl(triangles: number): Buffer {
  const buf = Buffer.alloc(84 + triangles * 50);
  buf.writeUInt32LE(triangles, 80);
  return buf;
}

/** Zip with stored empty entries: enough for reading entry names. */
function zipOf(...names: string[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  for (const name of names) {
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(n.length, 26);
    locals.push(local, n);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(n.length, 28);
    central.push(entry, n);
  }
  const body = Buffer.concat(locals);
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, dir, end]);
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const ASCII_STL = Buffer.from(
  'solid part\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid part\n',
);
const THREE_MF = zipOf('[Content_Types].xml', '3D/3dmodel.model');

function withTmp(run: (dirs: {
  root: string;
  outside: string;
  put: (dir: string, name: string, data: Buffer | string) => string;
}) => Promise<void> | void): Promise<void> {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outbound-files-')));
  const root = path.join(tmp, 'work');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  const put = (dir: string, name: string, data: Buffer | string): string => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, data);
    return p;
  };
  return Promise.resolve()
    .then(() => run({ root, outside, put }))
    .finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
}

test('detectPrintFileFormat accepts real STL and 3MF content only', () => {
  assert.equal(detectPrintFileFormat(binaryStl(2))?.ext, '.stl');
  assert.equal(detectPrintFileFormat(ASCII_STL)?.ext, '.stl');
  assert.equal(detectPrintFileFormat(THREE_MF)?.ext, '.3mf');
  assert.equal(detectPrintFileFormat(zipOf('word/document.xml')), null);
  assert.equal(detectPrintFileFormat(binaryStl(2).subarray(0, 150)), null);
  assert.equal(detectPrintFileFormat(Buffer.from('solid advice\n')), null);
});

test('mentioned paths send finished work; source files need a marker', () => withTmp(({ root, outside, put }) => {
  const video = put(root, 'clip.mp4', Buffer.alloc(20));
  const stl = put(root, 'part.stl', binaryStl(1));
  const model = put(root, 'part.3mf', THREE_MF);
  const code = put(root, 'app.ts', 'const apiToken = readToken();\n');
  const foreign = put(outside, 'foreign.mp4', Buffer.alloc(20));
  const text = `Xem \`${video}\`, [stl](file://${stl}) ${model}. Sửa ${code}. ${foreign} ${root}/missing.pdf`;

  const mentioned = collectOutboundFiles({ text, allowedRoots: [root] });
  assert.deepEqual(mentioned.files.map((f) => f.filename).sort(), ['clip.mp4', 'part.3mf', 'part.stl']);
  assert.equal(mentioned.files.find((f) => f.filename === 'clip.mp4')?.contentType, 'video/mp4');
  assert.deepEqual(mentioned.skipped, []);

  const named = put(root, 'báo cáo tháng 12.csv', 'a,b\n1,2\n');
  const marked = collectOutboundFiles({
    text: `[[file:${code}]] [[file:${named}]] [[file:app.ts]] [[file:part.stl]] ${stl}`,
    allowedRoots: ['/nonexistent-root', root],
  });
  assert.deepEqual(marked.files.map((f) => f.filename), ['app.ts', 'báo cáo tháng 12.csv', 'part.stl']);
  assert.deepEqual(collectOutboundFiles({ text, allowedRoots: [] }).files, []);
  assert.deepEqual(
    collectOutboundFiles({ text: stl, allowedRoots: [root], excludePaths: new Set([stl]) }).files, [],
  );
}));

test('files outside the workspace, credentials, and broken files are refused with a reason', () => withTmp(({ root, outside, put }) => {
  const foreign = put(outside, 'foreign.txt', 'x');
  fs.symlinkSync(foreign, path.join(root, 'link.txt'));
  fs.symlinkSync(outside, path.join(root, 'dir'));
  fs.mkdirSync(path.join(root, 'folder'));
  put(root, '.env', 'A=1');
  put(root, 'prod.env', 'A=1');
  put(root, '.env.example', 'API_TOKEN=\n');
  put(root, 'server.pem', 'x');
  put(root, 'notes.txt', 'DISCORD_BOT_TOKEN=abcdefgh12345678\n');
  put(root, 'backup.zip', zipOf('app/main.ts', 'app/.env'));
  put(root, 'clean.zip', zipOf('app/main.ts', 'app/.env.example'));
  put(root, 'broken.zip', zipOf('a').subarray(0, 20));
  put(root, 'fake.stl', 'nope');
  put(root, 'empty.txt', '');
  put(root, 'big.bin', Buffer.alloc(3000));
  const refused = [
    foreign, `${root}/../outside/foreign.txt`, 'link.txt', 'dir/foreign.txt', 'folder', 'missing.txt',
    '.env', 'prod.env', 'server.pem', 'notes.txt', 'backup.zip', 'broken.zip', 'fake.stl', 'empty.txt', 'big.bin',
  ];
  for (const name of refused) {
    const r = collectOutboundFiles({ text: `[[file:${name}]]`, allowedRoots: [root], maxBytes: 2048 });
    assert.deepEqual(r.files, [], name);
    assert.equal(r.skipped.length, 1, name);
    assert.ok(!r.skipped[0]!.reason.includes(root), name);
  }
  for (const name of ['.env.example', 'clean.zip']) {
    assert.equal(collectOutboundFiles({ text: `[[file:${name}]]`, allowedRoots: [root] }).files.length, 1, name);
  }
}));

test('containsCredential flags real values but not ordinary code', () => {
  assert.ok(containsCredential('export API_KEY="abcd1234efgh"'));
  assert.ok(containsCredential(`x ghp_${'a'.repeat(20)}`));
  assert.ok(!containsCredential('const token = input.token;\nmaxTokens: 4000\nAPI_TOKEN=<your-token>\nAPI_TOKEN=$OTHER_VALUE'));
});

test('batchOutboundFiles respects count and size, and sends large files alone', () => {
  const MiB = 1024 * 1024;
  const sizes = (list: number[]) => batchOutboundFiles(list.map((size) => ({ size: size * MiB }))).map((b) => b.length);
  assert.deepEqual(sizes([12, 8, 1, 60, 2]), [2, 1, 1, 1]);
  assert.deepEqual(sizes(Array(12).fill(0.1)), [10, 2]);
  assert.deepEqual(sizes([]), []);
});

test('stripFileMarkers shows only the file name', () => {
  assert.equal(stripFileMarkers('Đây: [[file:/w/a b.csv]] nhé'), 'Đây: `a b.csv` nhé');
});

test('task replies upload files once, isolate a rejected file, and report it', () => withTmp(async ({ root, put }) => {
  const image = put(root, 'shot.png', PNG);
  const video = put(root, 'clip.mp4', Buffer.alloc(20));
  put(root, 'data.csv', 'a,b\n');

  const reply = async (reject: string) => {
    const sent: Array<{ text: string; files: string[] }> = [];
    const queue = Object.assign(Object.create(SingleFlightTaskQueue.prototype), {
      onLog: () => {},
      notifier: {
        async sendMessageToChannel(channelId: string, payload: unknown, files?: readonly OutboundDiscordAttachment[]) {
          const names = (files ?? []).map((f) => f.filename);
          if (names.includes(reject)) throw new Error('Discord API send message failed (HTTP 413): too large');
          sent.push({ text: String(payload), files: names });
          return { channelId, messageId: 'm' };
        },
      },
    }) as { sendMarkdownToChannel(channelId: string, text: string, workdir: string): Promise<void> };
    await queue.sendMarkdownToChannel('ch', `Xong:\n${image}\n${video}\n[[file:data.csv]]`, root);
    return sent;
  };

  const ok = await reply('');
  assert.deepEqual(ok.map((m) => m.files), [['shot.png'], ['data.csv', 'clip.mp4']]);
  assert.doesNotMatch(ok[0]!.text, /\[\[file:/);

  const partial = await reply('clip.mp4');
  assert.deepEqual(partial.map((m) => m.files), [['shot.png'], ['data.csv'], []]);
  assert.match(partial[2]!.text, /clip\.mp4.*vượt giới hạn/);

  // An image rejected with the text is tried again on its own, then reported.
  const noImage = await reply('shot.png');
  assert.deepEqual(noImage.map((m) => m.files), [[], ['data.csv'], ['clip.mp4'], []]);
  assert.match(noImage[3]!.text, /shot\.png/);
}));

test('outbound collects PDF and Office formats automatically and assigns UTF-8 MIME for marker-only text files', () => withTmp(({ root, put }) => {
  const docs: Array<[string, string]> = [
    ['a.pdf', 'application/pdf'],
    ['b.doc', 'application/msword'],
    ['c.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['d.xls', 'application/vnd.ms-excel'],
    ['e.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['f.ppt', 'application/vnd.ms-powerpoint'],
    ['g.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['h.odt', 'application/vnd.oasis.opendocument.text'],
    ['i.rtf', 'application/rtf'],
  ];
  const paths = docs.map(([name]) => put(root, name, Buffer.from('sample payload')));
  const txt = put(root, 'notes.txt', 'hello');
  const md = put(root, 'summary.md', '# hi');
  const csv = put(root, 'rows.csv', 'a,b');
  const json = put(root, 'out.json', '{}');

  const proseMention = collectOutboundFiles({
    text: `${paths.join(' ')} và file ${txt} không tự gửi.`,
    allowedRoots: [root],
  });
  assert.deepEqual(proseMention.files.map((f) => [f.filename, f.contentType]), docs);

  const marked = collectOutboundFiles({
    text: `[[file:${txt}]] [[file:${md}]] [[file:${csv}]] [[file:${json}]]`,
    allowedRoots: [root],
  });
  assert.deepEqual(
    marked.files.map((f) => [f.filename, f.contentType]),
    [
      ['notes.txt', 'text/plain; charset=utf-8'],
      ['summary.md', 'text/markdown; charset=utf-8'],
      ['rows.csv', 'text/csv; charset=utf-8'],
      ['out.json', 'application/json; charset=utf-8'],
    ],
  );
}));

test('sendMarkdownToChannel accepts files from both task workdir and effective worktree dir', () => withTmp(async ({ root, outside, put }) => {
  const mainDoc = put(root, 'main.pdf', Buffer.from('%PDF-1.4\n'));
  put(outside, 'report.pdf', Buffer.from('%PDF-1.4\n'));
  const sent: string[][] = [];
  const queue = Object.assign(Object.create(SingleFlightTaskQueue.prototype), {
    onLog: () => {},
    notifier: {
      async sendMessageToChannel(channelId: string, _payload: unknown, files?: readonly OutboundDiscordAttachment[]) {
        if (files?.length) sent.push(files.map((f) => f.filename));
        return { channelId, messageId: 'm' };
      },
    },
  }) as { sendMarkdownToChannel(channelId: string, text: string, workdir: string | readonly string[]): Promise<void> };

  await queue.sendMarkdownToChannel('ch', `Đính kèm: ${mainDoc} và [[file:report.pdf]]`, [root, outside]);
  assert.deepEqual(sent, [['report.pdf', 'main.pdf']]);
}));

function readZipEntries(buf: Buffer): Array<{ name: string; method: number; data: Buffer }> {
  const eocdOffset = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocdOffset >= 0, 'EOCD missing');
  const count = buf.readUInt16LE(eocdOffset + 10);
  let offset = buf.readUInt32LE(eocdOffset + 16);
  const out: Array<{ name: string; method: number; data: Buffer }> = [];
  for (let i = 0; i < count; i += 1) {
    assert.equal(buf.readUInt32LE(offset), 0x02014b50);
    const flags = buf.readUInt16LE(offset + 8);
    assert.equal(flags & 0x0800, 0x0800, 'UTF-8 flag should be set');
    const method = buf.readUInt16LE(offset + 10);
    const crc = buf.readUInt32LE(offset + 16);
    const compSize = buf.readUInt32LE(offset + 20);
    const uncompSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
    offset += 46 + nameLen + extraLen + commentLen;

    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const slice = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(slice) : Buffer.from(slice);
    assert.equal(data.length, uncompSize);
    assert.equal(zlib.crc32(data) >>> 0, crc);
    out.push({ name, method, data });
  }
  return out;
}

test('buildZipArchive supports DEFLATE, STORE, UTF-8 names, and valid CRC-32', () => {
  const repeated = Buffer.from('solid part\n'.repeat(200), 'utf8');
  const rawBytes = Buffer.from([0x00, 0x01, 0x02, 0x03]);
  const archive = buildZipArchive([
    { name: 'mô_hình_chính.stl', data: repeated, compress: true },
    { name: 'model.3mf', data: rawBytes, compress: false },
    { name: 'empty.stl', data: Buffer.alloc(0) },
  ]);
  const entries = readZipEntries(archive);
  assert.equal(entries.length, 3);
  assert.equal(entries[0]!.name, 'mô_hình_chính.stl');
  assert.equal(entries[0]!.method, 8);
  assert.deepEqual(entries[0]!.data, repeated);
  assert.equal(entries[1]!.name, 'model.3mf');
  assert.equal(entries[1]!.method, 0);
  assert.deepEqual(entries[1]!.data, rawBytes);
  assert.equal(entries[2]!.name, 'empty.stl');
  assert.equal(entries[2]!.method, 0);
  assert.equal(entries[2]!.data.length, 0);
});

test('bundleOutboundPrintFiles bundles 2+ print files with smart naming and collision avoidance', () => withTmp(({ root, put }) => {
  const makeRef = (filename: string, contentType: string, data: Buffer): OutboundFileRef => {
    const filePath = put(root, filename, data);
    return { filename, contentType, filePath, size: data.length };
  };

  // Single print file stays unbundled.
  const single = makeRef('part.stl', 'model/stl', binaryStl(1));
  const pdf = makeRef('report.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n'));
  const singleOut = bundleOutboundPrintFiles([single, pdf]);
  assert.deepEqual(singleOut.map((f) => f.filename), ['part.stl', 'report.pdf']);
  assert.equal(singleOut[0]!.data, undefined);

  // Common prefix naming: stand_base.stl + stand_arm.stl + stand.3mf -> stand.zip
  const base = makeRef('stand_base.stl', 'model/stl', binaryStl(2));
  const arm = makeRef('stand_arm.stl', 'model/stl', binaryStl(3));
  const mf = makeRef('stand.3mf', 'model/3mf', THREE_MF);
  const bundled = bundleOutboundPrintFiles([pdf, base, arm, mf]);
  assert.deepEqual(bundled.map((f) => f.filename), ['report.pdf', 'stand.zip']);
  assert.equal(bundled[1]!.contentType, 'application/zip');
  assert.deepEqual(bundled[1]!.bundledNames, ['stand_base.stl', 'stand_arm.stl', 'stand.3mf']);
  const inner = readZipEntries(Buffer.from(bundled[1]!.data!));
  assert.deepEqual(inner.map((e) => e.name), ['stand_base.stl', 'stand_arm.stl', 'stand.3mf']);
  assert.equal(inner[2]!.method, 0, '.3mf should be stored without re-deflating');

  // Collision avoidance when stand.zip already exists in non-print files.
  const existingZip = makeRef('stand.zip', 'application/zip', THREE_MF);
  const collided = bundleOutboundPrintFiles([existingZip, base, arm, mf]);
  assert.deepEqual(collided.map((f) => f.filename), ['stand.zip', 'stand_2.zip']);

  // Fallback naming when there is no common prefix >= 3 chars.
  const a = makeRef('a.stl', 'model/stl', binaryStl(1));
  const b = makeRef('b.3mf', 'model/3mf', THREE_MF);
  const fallback = bundleOutboundPrintFiles([a, b]);
  assert.deepEqual(fallback.map((f) => f.filename), ['3d-models.zip']);

  // Supports .obj, .step, .stp, .gcode too.
  const obj = makeRef('case_top.obj', 'model/obj', Buffer.from('v 0 0 0\n'));
  const step = makeRef('case_bot.step', 'model/step', Buffer.from('ISO-10303-21;\n'));
  const stp = makeRef('case_pin.stp', 'model/step', Buffer.from('ISO-10303-21;\n'));
  const gcode = makeRef('case_test.gcode', 'text/x-gcode', Buffer.from('G28\n'));
  const multiExt = bundleOutboundPrintFiles([obj, step, stp, gcode]);
  assert.deepEqual(multiExt.map((f) => f.filename), ['case.zip']);
  assert.deepEqual(multiExt[0]!.bundledNames, ['case_top.obj', 'case_bot.step', 'case_pin.stp', 'case_test.gcode']);

  // Falls back to unbundled when maxRawBytes or maxZipBytes is exceeded.
  assert.deepEqual(bundleOutboundPrintFiles([base, arm], { maxRawBytes: 10 }).map((f) => f.filename), ['stand_base.stl', 'stand_arm.stl']);
  assert.deepEqual(bundleOutboundPrintFiles([base, arm], { maxZipBytes: 10 }).map((f) => f.filename), ['stand_base.stl', 'stand_arm.stl']);
}));

test('sendMarkdownToChannel bundles multiple print files into one zip while keeping single print file raw', () => withTmp(async ({ root, put }) => {
  const image = put(root, 'preview.png', PNG);
  const stl1 = put(root, 'bracket_left.stl', binaryStl(2));
  const stl2 = put(root, 'bracket_right.stl', binaryStl(2));
  const mf = put(root, 'bracket.3mf', THREE_MF);
  const pdf = put(root, 'report.pdf', Buffer.from('%PDF-1.4\n'));

  const send = async (text: string) => {
    const sent: Array<{ text: string; files: OutboundDiscordAttachment[] }> = [];
    const queue = Object.assign(Object.create(SingleFlightTaskQueue.prototype), {
      onLog: () => {},
      notifier: {
        async sendMessageToChannel(channelId: string, payload: unknown, files?: readonly OutboundDiscordAttachment[]) {
          sent.push({ text: String(payload), files: [...(files ?? [])] });
          return { channelId, messageId: 'm' };
        },
      },
    }) as { sendMarkdownToChannel(channelId: string, text: string, workdir: string): Promise<void> };
    await queue.sendMarkdownToChannel('ch', text, root);
    return sent;
  };

  const multi = await send(`Xong:\n${image}\n${stl1}\n${stl2}\n${mf}\n${pdf}`);
  assert.deepEqual(multi.map((m) => m.files.map((f) => f.filename)), [['preview.png'], ['bracket.zip', 'report.pdf']]);
  assert.match(multi[1]!.text, /bracket\.zip.*3 file:.*bracket_left\.stl.*bracket_right\.stl.*bracket\.3mf/);
  const zipAtt = multi[1]!.files[0]!;
  assert.equal(zipAtt.contentType, 'application/zip');
  assert.deepEqual(
    readZipEntries(Buffer.from(zipAtt.data)).map((e) => e.name),
    ['bracket_left.stl', 'bracket_right.stl', 'bracket.3mf'],
  );

  const single = await send(`Chỉ 1 file:\n${stl1}`);
  assert.deepEqual(single.map((m) => m.files.map((f) => f.filename)), [[], ['bracket_left.stl']]);
}));

test('a zip rejected as too large is resent as the original files', () => withTmp(async ({ root, put }) => {
  const left = put(root, 'bracket_left.stl', binaryStl(2));
  const right = put(root, 'bracket_right.stl', binaryStl(2));

  const reply = async (reject: readonly string[]) => {
    const sent: Array<{ text: string; files: string[] }> = [];
    const queue = Object.assign(Object.create(SingleFlightTaskQueue.prototype), {
      onLog: () => {},
      notifier: {
        async sendMessageToChannel(channelId: string, payload: unknown, files?: readonly OutboundDiscordAttachment[]) {
          const names = (files ?? []).map((f) => f.filename);
          if (names.some((n) => reject.includes(n))) throw new Error('Discord API send message failed (HTTP 413): too large');
          sent.push({ text: String(payload), files: names });
          return { channelId, messageId: 'm' };
        },
      },
    }) as { sendMarkdownToChannel(channelId: string, text: string, workdir: string): Promise<void> };
    await queue.sendMarkdownToChannel('ch', `Xong:\n${left}\n${right}`, root);
    return sent.filter((m) => m.files.length > 0 || m.text.startsWith('⚠️'));
  };

  const resent = await reply(['bracket.zip']);
  assert.deepEqual(resent.map((m) => m.files), [['bracket_left.stl', 'bracket_right.stl']]);

  const partial = await reply(['bracket.zip', 'bracket_right.stl']);
  assert.deepEqual(partial.map((m) => m.files), [['bracket_left.stl'], []]);
  assert.match(partial[1]!.text, /bracket_right\.stl.*vượt giới hạn/);
  assert.doesNotMatch(partial[1]!.text, /bracket\.zip|bracket_left/);
}));
