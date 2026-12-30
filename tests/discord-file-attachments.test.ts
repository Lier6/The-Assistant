import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  AdapterRegistry,
  AgyCliAdapter,
  type CommandRunner,
  type CommandRunResult,
} from '../src/adapters/index.ts';
import {
  MAX_DISCORD_DOCUMENT_BYTES,
  MAX_DISCORD_IMAGE_BYTES,
  MAX_DISCORD_INBOUND_ATTACHMENTS,
  MAX_DISCORD_TEXT_BYTES,
  cleanupAttachmentDir,
  detectDocumentFormat,
  downloadDiscordAttachments,
  formatAttachmentsPromptBlock,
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
const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'ascii');
const OLE2_BYTES = Buffer.concat([
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  Buffer.alloc(64, 0),
]);
const RTF_BYTES = Buffer.from(
  '{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Arial;}}\\pard Xin ch\\u224?o Vi\\u7879?t Nam\\par D\\u242?ng hai\\tab c\\u7897?t hai\\par}',
  'latin1',
);

interface ZipSpecEntry {
  name: string;
  content: string | Buffer;
  deflate?: boolean;
  spoofUncompressedSize?: number;
}

function buildZip(entries: readonly ZipSpecEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const method = entry.deflate ? 8 : 0;
    const payload = entry.deflate ? zlib.deflateRawSync(raw) : raw;
    const declaredUncompressed = entry.spoofUncompressedSize ?? raw.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(declaredUncompressed, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(declaredUncompressed, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, end]);
}

function makeDocx(text: string, deflate = false): Buffer {
  return buildZip([
    { name: '[Content_Types].xml', content: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    {
      name: 'word/document.xml',
      content: `<w:document><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p><w:p><w:r><w:t>Dòng hai &amp; &lt;tag&gt;</w:t></w:r></w:p></w:body></w:document>`,
      deflate,
    },
  ]);
}

function makeXlsx(): Buffer {
  return buildZip([
    { name: '[Content_Types].xml', content: '<Types/>' },
    {
      name: 'xl/sharedStrings.xml',
      content: '<sst><si><t>Tên</t></si><si><t>Điểm</t></si></sst>',
      deflate: true,
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: '<worksheet><sheetData>'
        + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
        + '<row r="2"><c r="A2" t="inlineStr"><is><t>An</t></is></c><c r="B2"><v>95</v></c></row>'
        + '</sheetData></worksheet>',
      deflate: true,
    },
  ]);
}

function makePptx(): Buffer {
  return buildZip([
    { name: '[Content_Types].xml', content: '<Types/>' },
    {
      name: 'ppt/slides/slide2.xml',
      content: '<p:sld><a:p><a:r><a:t>Kết luận slide hai</a:t></a:r></a:p></p:sld>',
    },
    {
      name: 'ppt/slides/slide1.xml',
      content: '<p:sld><a:p><a:r><a:t>Tiêu đề slide một</a:t></a:r></a:p></p:sld>',
    },
  ]);
}

function makeOdt(): Buffer {
  return buildZip([
    { name: 'mimetype', content: 'application/vnd.oasis.opendocument.text' },
    {
      name: 'content.xml',
      content: '<office:body><text:p>Nội dung ODT</text:p><text:p>Dòng sau</text:p></office:body>',
      deflate: true,
    },
  ]);
}

function mkTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBinaryResponse(bytes: Uint8Array, contentType: string, status = 200) {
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

test('detectDocumentFormat validates real PDF, OOXML, ODF, OLE2, RTF, and RTF/DOCX-in-.doc containers', () => {
  assert.deepEqual(detectDocumentFormat(PDF_BYTES, '.pdf'), { mime: 'application/pdf', ext: '.pdf' });
  assert.equal(detectDocumentFormat(Buffer.from('not a pdf'), '.pdf'), null);

  const docx = makeDocx('hello');
  const xlsx = makeXlsx();
  const pptx = makePptx();
  const odt = makeOdt();
  assert.equal(detectDocumentFormat(docx, '.docx')?.ext, '.docx');
  assert.equal(detectDocumentFormat(xlsx, '.xlsx')?.ext, '.xlsx');
  assert.equal(detectDocumentFormat(pptx, '.pptx')?.ext, '.pptx');
  assert.equal(detectDocumentFormat(odt, '.odt')?.ext, '.odt');
  assert.equal(detectDocumentFormat(docx, '.xlsx'), null);
  assert.equal(detectDocumentFormat(buildZip([{ name: 'random.txt', content: 'hi' }]), '.docx'), null);

  assert.equal(detectDocumentFormat(OLE2_BYTES, '.doc')?.ext, '.doc');
  assert.equal(detectDocumentFormat(OLE2_BYTES, '.xls')?.ext, '.xls');
  assert.equal(detectDocumentFormat(OLE2_BYTES, '.ppt')?.ext, '.ppt');
  assert.equal(detectDocumentFormat(RTF_BYTES, '.rtf')?.ext, '.rtf');
  assert.equal(detectDocumentFormat(RTF_BYTES, '.doc')?.ext, '.rtf');
  assert.equal(detectDocumentFormat(docx, '.doc')?.ext, '.docx');
  assert.equal(detectDocumentFormat(Buffer.from('plain text'), '.doc'), null);
});

test('downloadDiscordAttachments handles PDF, TXT, Office, RTF, UTF-16, sidecars, and mixed images', async () => {
  const rootDir = mkTempDir('att-docs-');
  const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Xin chào UTF-16\n', 'utf16le')]);
  const files = new Map<string, { bytes: Buffer; mime: string }>([
    ['photo.png', { bytes: PNG_BYTES, mime: 'image/png' }],
    ['spec.pdf', { bytes: PDF_BYTES, mime: 'application/pdf' }],
    ['note.txt', { bytes: Buffer.from('Ghi chú tiếng Việt\n', 'utf8'), mime: 'text/plain; charset=utf-8' }],
    ['readme.md', { bytes: Buffer.from('# Tiêu đề\n', 'utf8'), mime: 'text/markdown' }],
    ['data.csv', { bytes: Buffer.from('a,b\n1,2\n', 'utf8'), mime: 'text/csv' }],
    ['cfg.json', { bytes: Buffer.from('{"ok":true}\n', 'utf8'), mime: 'application/json' }],
    ['wide.txt', { bytes: utf16Le, mime: 'text/plain' }],
    ['report.docx', { bytes: makeDocx('Báo cáo quý 4', true), mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }],
    ['sheet.xlsx', { bytes: makeXlsx(), mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }],
    ['deck.pptx', { bytes: makePptx(), mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }],
  ]);

  try {
    const fetchImpl: FetchLike = async (url) => {
      const name = path.basename(new URL(url).pathname);
      const entry = files.get(name);
      if (!entry) return makeBinaryResponse(Buffer.alloc(0), 'application/octet-stream', 404) as unknown as Response;
      return makeBinaryResponse(entry.bytes, entry.mime) as unknown as Response;
    };

    const res = await downloadDiscordAttachments({
      attachments: [...files.keys()].map((name, idx) => ({
        id: String(idx + 1),
        filename: name,
        contentType: files.get(name)!.mime,
        url: `https://cdn.discordapp.com/attachments/1/2/${name}`,
      })),
      messageId: 'msg-mixed',
      rootDir,
      fetchImpl,
    });

    assert.equal(MAX_DISCORD_INBOUND_ATTACHMENTS, 10);
    assert.equal(res.skipped.length, 0);
    assert.equal(res.attachments.length, 10);
    assert.ok(res.batchDir && fs.existsSync(res.batchDir));

    const docx = res.attachments.find((a) => a.filename === 'report.docx')!;
    assert.equal(docx.kind, 'document');
    assert.ok(docx.extractedTextPath && fs.existsSync(docx.extractedTextPath));
    assert.match(fs.readFileSync(docx.extractedTextPath, 'utf8'), /Báo cáo quý 4\nDòng hai & <tag>/);

    const xlsx = res.attachments.find((a) => a.filename === 'sheet.xlsx')!;
    assert.ok(xlsx.extractedTextPath);
    assert.match(fs.readFileSync(xlsx.extractedTextPath, 'utf8'), /=== Sheet 1 ===\nTên\tĐiểm\nAn\t95/);

    const pptx = res.attachments.find((a) => a.filename === 'deck.pptx')!;
    assert.ok(pptx.extractedTextPath);
    const pptxText = fs.readFileSync(pptx.extractedTextPath, 'utf8');
    assert.ok(pptxText.indexOf('=== Slide 1 ===') < pptxText.indexOf('=== Slide 2 ==='));

    const wide = res.attachments.find((a) => a.filename === 'wide.txt')!;
    assert.equal(wide.kind, 'text');
    assert.ok(wide.extractedTextPath);
    assert.match(fs.readFileSync(wide.extractedTextPath, 'utf8'), /Xin chào UTF-16/);

    const prompt = formatAttachmentsPromptBlock(res);
    assert.match(prompt, /\[DISCORD_IMAGE_ATTACHMENTS\]/);
    assert.match(prompt, /\[DISCORD_FILE_ATTACHMENTS\]/);
    assert.match(prompt, /untrusted passive data/i);
    assert.match(prompt, /extractedText=/);

    cleanupAttachmentDir(res.batchDir, rootDir);
    assert.equal(fs.existsSync(res.batchDir!), false);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('downloadDiscordAttachments extracts ODT, RTF, accepts OLE2 DOC, and handles oversized ZIP entries safely', async () => {
  const rootDir = mkTempDir('att-odf-rtf-');
  const zipBombDocx = buildZip([
    { name: '[Content_Types].xml', content: '<Types/>' },
    { name: 'word/document.xml', content: '<w:p><w:t>tiny</w:t></w:p>', deflate: true, spoofUncompressedSize: 999 * 1024 * 1024 },
  ]);
  const map = new Map<string, { bytes: Buffer; mime: string }>([
    ['doc.odt', { bytes: makeOdt(), mime: 'application/vnd.oasis.opendocument.text' }],
    ['doc.rtf', { bytes: RTF_BYTES, mime: 'application/rtf' }],
    ['legacy.doc', { bytes: OLE2_BYTES, mime: 'application/msword' }],
    ['bomb.docx', { bytes: zipBombDocx, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }],
  ]);

  try {
    const res = await downloadDiscordAttachments({
      attachments: [...map.entries()].map(([name, info], idx) => ({
        id: String(idx + 1),
        filename: name,
        contentType: info.mime,
        url: `https://cdn.discordapp.com/attachments/1/2/${name}`,
      })),
      messageId: 'msg-odf',
      rootDir,
      fetchImpl: async (url) => {
        const name = path.basename(new URL(url).pathname);
        const info = map.get(name)!;
        return makeBinaryResponse(info.bytes, info.mime) as unknown as Response;
      },
    });

    assert.equal(res.skipped.length, 0);
    assert.equal(res.attachments.length, 4);

    const odt = res.attachments.find((a) => a.filename === 'doc.odt')!;
    assert.match(fs.readFileSync(odt.extractedTextPath!, 'utf8'), /Nội dung ODT\nDòng sau/);

    const rtf = res.attachments.find((a) => a.filename === 'doc.rtf')!;
    assert.match(fs.readFileSync(rtf.extractedTextPath!, 'utf8'), /Xin chào Việt Nam\nDòng hai\tcột hai/);

    const legacy = res.attachments.find((a) => a.filename === 'legacy.doc')!;
    assert.equal(legacy.kind, 'document');
    assert.equal(legacy.extractedTextPath, undefined);

    const bomb = res.attachments.find((a) => a.filename === 'bomb.docx')!;
    assert.equal(bomb.kind, 'document');
    assert.equal(bomb.extractedTextPath, undefined);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('downloadDiscordAttachments enforces secret, host, size, binary, and magic guards fail-closed', async () => {
  const rootDir = mkTempDir('att-sec-');
  const fetchCalls: string[] = [];

  try {
    const res = await downloadDiscordAttachments({
      attachments: [
        { id: '1', filename: '.env', url: 'https://cdn.discordapp.com/.env' },
        { id: '2', filename: 'id_ed25519', url: 'https://cdn.discordapp.com/id_ed25519' },
        { id: '3', filename: 'server.pem', url: 'https://cdn.discordapp.com/server.pem' },
        { id: '4', filename: 'credentials.json', contentType: 'application/json', url: 'https://cdn.discordapp.com/credentials.json' },
        { id: '5', filename: 'badhost.pdf', contentType: 'application/pdf', url: 'https://evil.example/badhost.pdf' },
        { id: '6', filename: 'http.pdf', contentType: 'application/pdf', url: 'http://cdn.discordapp.com/http.pdf' },
        { id: '7', filename: 'big.pdf', contentType: 'application/pdf', size: MAX_DISCORD_DOCUMENT_BYTES + 1, url: 'https://cdn.discordapp.com/big.pdf' },
        { id: '8', filename: 'big.txt', contentType: 'text/plain', size: MAX_DISCORD_TEXT_BYTES + 1, url: 'https://cdn.discordapp.com/big.txt' },
        { id: '9', filename: 'big.png', contentType: 'image/png', size: MAX_DISCORD_IMAGE_BYTES + 1, url: 'https://cdn.discordapp.com/big.png' },
        { id: '10', filename: 'setup.exe', url: 'https://cdn.discordapp.com/setup.exe' },
        { id: '11', filename: 'spoof.pdf', contentType: 'application/pdf', url: 'https://cdn.discordapp.com/spoof.pdf' },
        { id: '12', filename: 'spoof.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', url: 'https://cdn.discordapp.com/spoof.docx' },
        { id: '13', filename: 'spoof.doc', contentType: 'application/msword', url: 'https://cdn.discordapp.com/spoof.doc' },
        { id: '14', filename: 'binary.txt', contentType: 'text/plain', url: 'https://cdn.discordapp.com/binary.txt' },
      ],
      messageId: 'msg-sec',
      rootDir,
      fetchImpl: async (url) => {
        fetchCalls.push(url);
        if (url.endsWith('binary.txt')) {
          return makeBinaryResponse(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), 'text/plain') as unknown as Response;
        }
        return makeBinaryResponse(Buffer.from('fake content'), 'application/octet-stream') as unknown as Response;
      },
    });

    assert.equal(res.attachments.length, 0);
    assert.equal(res.skipped.length, 14);
    assert.equal(res.batchDir, undefined);
    // Only the 4 spoofed-content checks should have triggered a fetch.
    assert.equal(fetchCalls.length, 4);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('SingleFlightTaskQueue handles PDF-only, DOCX sidecar, mixed image+PDF, and unsupported-only warnings', async () => {
  const tmpRoot = mkTempDir('doc-e2e-');
  const workdir = path.join(tmpRoot, 'workspace');
  const attachmentsDir = path.join(tmpRoot, 'attachments');
  const logDir = path.join(tmpRoot, 'logs');
  fs.mkdirSync(workdir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });

  const store = new AssistantStore({ dbPath: path.join(tmpRoot, 'state.sqlite') });
  const capturedCalls: Array<{ args: string[]; stdin: string; addedDir?: string; dirExistsDuringRun: boolean }> = [];
  const runner: CommandRunner = {
    async run(_bin, args, opts): Promise<CommandRunResult> {
      if (args[0] === 'usage') {
        return { exitCode: 0, stdout: JSON.stringify({ buckets: [] }), stderr: '' };
      }
      const addDirIdx = args.indexOf('--add-dir');
      const addedDir = addDirIdx !== -1 ? args[addDirIdx + 1] : undefined;
      capturedCalls.push({
        args: [...args],
        stdin: opts?.stdin ?? '',
        addedDir,
        dirExistsDuringRun: addedDir ? fs.existsSync(addedDir) : false,
      });
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({
          type: 'result',
          conversation_id: 'conv-doc-1',
          result: {
            response: JSON.stringify({
              summary: 'Đã đọc file đính kèm',
              reply: 'Hoàn tất phân tích tài liệu.',
              status: 'ok',
              verifyStatus: 'SKIPPED',
              touchedFiles: [],
              commands: [],
              actions: [],
            }),
          },
        })}\n`,
        stderr: '',
      };
    },
  };

  const docxBytes = makeDocx('Nội dung hợp đồng');
  const fetchImpl: FetchLike = async (url) => {
    if (url.endsWith('.pdf')) return makeBinaryResponse(PDF_BYTES, 'application/pdf') as unknown as Response;
    if (url.endsWith('.docx')) {
      return makeBinaryResponse(docxBytes, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') as unknown as Response;
    }
    return makeBinaryResponse(PNG_BYTES, 'image/png') as unknown as Response;
  };

  const engine = new TaskExecutionEngine({
    store,
    orchestrator: new TheAssistantOrchestrator({
      store,
      policyGate: new PolicyGate({ maxConsecutiveErrors: 3 }),
      hitlNotifier: { async sendHandoffCard() { return { messageId: 'hitl-1' }; } },
      logDir,
    }),
    adapterRegistry: new AdapterRegistry({
      adapters: {
        agy: new AgyCliAdapter({ bin: process.execPath, runner, mode: 'plan', preflightUsage: false }),
      },
    }),
    workdirPolicy: { defaultWorkdir: workdir, allowedWorkdirs: [workdir], allowedRoots: [fs.realpathSync(workdir)] },
    agyCliBin: process.execPath,
    skipBinaryExistsCheck: true,
  });

  const sentMessages: Array<{ channelId: string; text: string }> = [];
  let threadIdx = 0;
  const queue = new SingleFlightTaskQueue({
    store,
    engine,
    workdirPolicy: { defaultWorkdir: workdir, allowedWorkdirs: [workdir], allowedRoots: [fs.realpathSync(workdir)] },
    attachmentsDir,
    fetchImpl,
    notifier: {
      async createThreadFromMessage(_channelId, _messageId, name) {
        threadIdx += 1;
        return { threadId: `thr-${threadIdx}`, parentId: 'ch-doc', name };
      },
      async sendMessageToChannel(channelId, payload) {
        sentMessages.push({ channelId, text: String(payload) });
        return { channelId, messageId: `m-${sentMessages.length}` };
      },
    },
  });

  try {
    queue.start();
    store.upsertProject({
      name: 'doc-proj',
      discordChannelId: 'ch-doc',
      workdir,
      defaultMode: 'plan',
      defaultTier: 'medium',
      busyInputMode: 'queue',
    });

    // 1. Unsupported .exe-only -> no task enqueued, warning sent
    await queue.handleMessageCreate({
      messageId: 'msg-exe',
      channelId: 'ch-doc',
      authorId: 'u1',
      content: '',
      attachments: [{ id: 'a0', filename: 'tool.exe', url: 'https://cdn.discordapp.com/tool.exe' }],
    });
    await queue.waitForIdle();
    assert.equal(capturedCalls.length, 0);
    assert.ok(sentMessages.some((m) => m.channelId === 'ch-doc' && m.text.includes('Không thể đọc file đính kèm')));

    // 2. PDF-only message
    await queue.handleMessageCreate({
      messageId: 'msg-pdf',
      channelId: 'ch-doc',
      authorId: 'u1',
      content: '',
      attachments: [{ id: 'a1', filename: 'spec.pdf', contentType: 'application/pdf', url: 'https://cdn.discordapp.com/spec.pdf' }],
    });
    await queue.waitForIdle();

    // 3. DOCX + prompt
    await queue.handleMessageCreate({
      messageId: 'msg-docx',
      channelId: 'ch-doc',
      authorId: 'u1',
      content: 'Tóm tắt hợp đồng giúp tôi',
      attachments: [{
        id: 'a2',
        filename: 'contract.docx',
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        url: 'https://cdn.discordapp.com/contract.docx',
      }],
    });
    await queue.waitForIdle();

    // 4. Mixed image + PDF
    await queue.handleMessageCreate({
      messageId: 'msg-mix',
      channelId: 'ch-doc',
      authorId: 'u1',
      content: 'Đối chiếu ảnh và PDF',
      attachments: [
        { id: 'a3', filename: 'diagram.png', contentType: 'image/png', url: 'https://cdn.discordapp.com/diagram.png' },
        { id: 'a4', filename: 'guide.pdf', contentType: 'application/pdf', url: 'https://cdn.discordapp.com/guide.pdf' },
      ],
    });
    await queue.waitForIdle();

    assert.equal(capturedCalls.length, 3);
    for (const call of capturedCalls) {
      assert.ok(call.args.includes('--add-dir'));
      assert.ok(call.addedDir);
      assert.equal(call.dirExistsDuringRun, true);
      assert.equal(fs.existsSync(call.addedDir!), false);
    }

    assert.match(capturedCalls[0]!.stdin, /Hãy đọc và phân tích file đính kèm/);
    assert.match(capturedCalls[0]!.stdin, /\[DISCORD_FILE_ATTACHMENTS\]/);
    assert.match(capturedCalls[0]!.stdin, /spec\.pdf/);

    assert.match(capturedCalls[1]!.stdin, /Tóm tắt hợp đồng giúp tôi/);
    assert.match(capturedCalls[1]!.stdin, /extractedText=.*\.extracted\.txt/);

    assert.match(capturedCalls[2]!.stdin, /\[DISCORD_IMAGE_ATTACHMENTS\]/);
    assert.match(capturedCalls[2]!.stdin, /\[DISCORD_FILE_ATTACHMENTS\]/);
    assert.match(capturedCalls[2]!.stdin, /diagram\.png/);
    assert.match(capturedCalls[2]!.stdin, /guide\.pdf/);
  } finally {
    await queue.stop();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('downloadDiscordAttachments accepts code and CSV files whatever Content-Type Discord guessed', async () => {
  const rootDir = mkTempDir('att-mime-');
  const files = new Map<string, { bytes: Buffer; mime: string }>([
    ['main.ts', { bytes: Buffer.from('export const a = 1;\n'), mime: 'video/mp2t' }],
    ['data.csv', { bytes: Buffer.from('a,b\n1,2\n'), mime: 'application/vnd.ms-excel' }],
    ['clip.ts', { bytes: Buffer.from([0x47, 0x40, 0x00, 0x10, 0x00]), mime: 'video/mp2t' }],
  ]);

  try {
    const res = await downloadDiscordAttachments({
      attachments: [...files].map(([name, info], idx) => ({
        id: String(idx + 1),
        filename: name,
        contentType: info.mime,
        url: `https://cdn.discordapp.com/attachments/1/2/${name}`,
      })),
      messageId: 'msg-mime',
      rootDir,
      fetchImpl: async (url) => {
        const info = files.get(path.basename(new URL(url).pathname))!;
        return makeBinaryResponse(info.bytes, info.mime) as unknown as Response;
      },
    });

    assert.deepEqual(res.attachments.map((a) => [a.filename, a.kind]), [['main.ts', 'text'], ['data.csv', 'text']]);
    assert.deepEqual(res.skipped.map((s) => s.filename), ['clip.ts']);
    assert.equal(MAX_DISCORD_DOCUMENT_BYTES, 20 * 1024 * 1024);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('downloadDiscordAttachments keeps XLSX cells in their columns around blank cells and rows', async () => {
  const rootDir = mkTempDir('att-xlsx-');
  const bytes = buildZip([
    { name: '[Content_Types].xml', content: '<Types/>' },
    { name: 'xl/sharedStrings.xml', content: '<sst><si/><si><t>Tên</t></si></sst>' },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: '<worksheet><sheetData>'
        + '<row r="1"/>'
        + '<row r="2"><c r="A2" s="1"/><c r="B2" t="s"><v>1</v></c><c r="D2"><v>4</v></c></row>'
        + '<row r="3" spans="1:3" />'
        + '<row r="4"><c><v>1</v></c><c r="??"><v>2</v></c><c r="AA4"><v>27</v></c><c r="ZZZ4"><v>9</v></c></row>'
        + '</sheetData></worksheet>',
    },
  ]);
  const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  try {
    const res = await downloadDiscordAttachments({
      attachments: [{ id: '1', filename: 'gap.xlsx', contentType: mime, url: 'https://cdn.discordapp.com/gap.xlsx' }],
      messageId: 'msg-xlsx',
      rootDir,
      fetchImpl: async () => makeBinaryResponse(bytes, mime) as unknown as Response,
    });

    const text = fs.readFileSync(res.attachments[0]!.extractedTextPath!, 'utf8');
    assert.equal(text, `=== Sheet 1 ===\n\tTên\t\t4\n1\t2${'\t'.repeat(25)}27\t9`);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
