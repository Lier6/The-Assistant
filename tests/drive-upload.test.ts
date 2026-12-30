import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  collectOutboundFiles,
  DriveUploadError,
  MAX_DISCORD_FILE_BYTES,
  MAX_DRIVE_FILE_BYTES,
  parseDriveRemote,
  uploadToDrive,
  type OutboundDiscordAttachment,
  type RcloneRunner,
} from '../src/discord/index.ts';
import { loadFeatureConfig } from '../src/orchestrator/features.ts';
import { SingleFlightTaskQueue } from '../src/orchestrator/index.ts';

const FILE_ID = '1AbCdEfGhIjKlMnOp_-9';
const LINK = `https://drive.google.com/file/d/${FILE_ID}/view`;

/** Sparse file: takes no real disk space. */
function sparse(file: string, size: number, head: Buffer | string, tail: Buffer = Buffer.alloc(0)): string {
  const fd = fs.openSync(file, 'w');
  fs.writeSync(fd, Buffer.from(head as string), 0);
  fs.ftruncateSync(fd, size);
  if (tail.length > 0) fs.writeSync(fd, tail, 0, tail.length, size - tail.length);
  fs.closeSync(fd);
  return file;
}

function zipTail(size: number, name: string): Buffer {
  const n = Buffer.from(name);
  const entry = Buffer.alloc(46);
  entry.writeUInt32LE(0x02014b50, 0);
  entry.writeUInt16LE(n.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(size - 22 - 46 - n.length, 16);
  return Buffer.concat([entry, n, end]);
}

test('parseDriveRemote needs a named remote and a folder', () => {
  assert.equal(parseDriveRemote(' gdrive:Bot/files/ '), 'gdrive:Bot/files');
  assert.equal(parseDriveRemote(''), undefined);
  for (const bad of ['gdrive', 'gdrive:', 'gdrive:/', 'gdrive:a/../b', ':drive,token=x:a', '-x:a', '/tmp/a']) {
    assert.throws(() => parseDriveRemote(bad), /must look like/, bad);
  }
  assert.equal(loadFeatureConfig({}).driveRemote, undefined);
  assert.equal(loadFeatureConfig({ THE_ASSISTANT_DRIVE_REMOTE: 'gdrive:Bot' }).driveRemote, 'gdrive:Bot');
});

test('uploadToDrive copies the file and returns a private link without sharing it', async () => {
  const calls: string[][] = [];
  const runner: RcloneRunner = async (args) => {
    calls.push([...args]);
    return args[0] === 'lsjson' ? JSON.stringify({ ID: FILE_ID }) : '';
  };
  const file = { filePath: '/w/phim dài.mp4', filename: 'phim dài.mp4' };
  assert.equal(await uploadToDrive({ remote: 'gdrive:Bot', file, nowMs: Date.UTC(2026, 0, 2, 3, 4, 5), runner }), LINK);
  assert.deepEqual(calls.map((c) => c[0]), ['copyto', 'lsjson']);
  assert.deepEqual(calls[0]!.slice(-3), ['--', '/w/phim dài.mp4', 'gdrive:Bot/20260102-030405-phim dài.mp4']);
});

test('uploadToDrive explains failures', async () => {
  const file = { filePath: '/w/a', filename: 'a' };
  const reasonFor = async (runner: RcloneRunner): Promise<string> => {
    try {
      await uploadToDrive({ remote: 'gdrive:Bot', file, runner });
    } catch (err) {
      assert.ok(err instanceof DriveUploadError);
      return err.reason;
    }
    return 'no error';
  };
  const fail = (message: string): RcloneRunner => async () => { throw new Error(message); };
  assert.match(await reasonFor(fail('googleapi: storageQuotaExceeded')), /hết dung lượng/);
  assert.match(await reasonFor(fail("didn't find section in config file")), /chưa đăng nhập/);
  assert.match(await reasonFor(fail('spawn rclone ENOENT')), /chưa cài rclone/);
  assert.match(await reasonFor(fail('boom')), /bị lỗi/);
  assert.match(await reasonFor(async () => '{}'), /không lấy được link/);
});

test('large files are checked without loading them and go to Drive', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drive-upload-')));
  try {
    const size = MAX_DISCORD_FILE_BYTES + 1000;
    const zipHead = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    const video = sparse(path.join(root, 'long.mp4'), size, Buffer.alloc(16));
    const zip = sparse(path.join(root, 'ok.zip'), size, zipHead, zipTail(size, 'src/main.ts'));
    const secretZip = sparse(path.join(root, 'secret.zip'), size, zipHead, zipTail(size, 'src/.env'));
    const log = path.join(root, 'huge.log');
    fs.writeFileSync(log, Buffer.alloc(size, 'a'));
    const medium = path.join(root, 'medium.mp4');
    fs.writeFileSync(medium, Buffer.alloc(100));
    const text = `${video} ${zip} ${secretZip} [[file:${log}]] ${medium}`;

    const off = collectOutboundFiles({ text, allowedRoots: [root] });
    assert.deepEqual(off.files.map((f) => f.filename), ['medium.mp4']);
    const on = collectOutboundFiles({ text, allowedRoots: [root], maxBytes: MAX_DRIVE_FILE_BYTES });
    assert.deepEqual(on.files.map((f) => f.filename), ['long.mp4', 'ok.zip', 'medium.mp4']);
    assert.deepEqual(on.skipped.map((s) => s.filename), ['huge.log', 'secret.zip']);

    const run = async (driveRemote: string | undefined, runner: RcloneRunner) => {
      const sent: string[] = [];
      const driveUploads = new Set<Promise<void>>();
      const queue = Object.assign(Object.create(SingleFlightTaskQueue.prototype), {
        onLog: () => {},
        nowFn: () => 0,
        driveRemote,
        rcloneRunner: runner,
        driveUploads,
        notifier: {
          async sendMessageToChannel(channelId: string, payload: unknown, files?: readonly OutboundDiscordAttachment[]) {
            if (files?.length) throw new Error('Discord API send message failed (HTTP 413): too large');
            sent.push(String(payload));
            return { channelId, messageId: 'm' };
          },
        },
      }) as { sendMarkdownToChannel(channelId: string, text: string, workdir: string): Promise<void> };
      await queue.sendMarkdownToChannel('ch', `Xong ${video} ${medium}`, root);
      await Promise.all(driveUploads);
      assert.equal(driveUploads.size, 0);
      return sent.slice(1);
    };

    const viaDrive = await run('gdrive:Bot', async (args) => (args[0] === 'lsjson' ? JSON.stringify({ ID: FILE_ID }) : ''));
    assert.equal(viaDrive.length, 3);
    assert.match(viaDrive[0]!, /đang tải lên Google Drive.*long\.mp4.*medium\.mp4/);
    assert.ok(viaDrive[1]!.includes(LINK) && viaDrive[2]!.includes(LINK));

    const failed = await run('gdrive:Bot', async () => { throw new Error('invalid_grant'); });
    assert.match(failed.at(-1)!, /Không gửi được file.*long\.mp4.*hết hạn.*medium\.mp4/);

    const noDrive = await run(undefined, async () => { throw new Error('must not run'); });
    assert.equal(noDrive.length, 1);
    assert.match(noDrive[0]!, /long\.mp4.*quá lớn.*medium\.mp4.*vượt giới hạn/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bundled print zip rejected by Discord uploads to Drive via temp file and cleans up', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drive-zip-bundle-')));
  try {
    const stl = (triangles: number): Buffer => {
      const buf = Buffer.alloc(84 + triangles * 50);
      buf.writeUInt32LE(triangles, 80);
      return buf;
    };
    const partA = path.join(root, 'mount_left.stl');
    const partB = path.join(root, 'mount_right.stl');
    fs.writeFileSync(partA, stl(2));
    fs.writeFileSync(partB, stl(2));

    let uploadedTempPath: string | undefined;
    const sent: string[] = [];
    const driveUploads = new Set<Promise<void>>();
    const queue = Object.assign(Object.create(SingleFlightTaskQueue.prototype), {
      onLog: () => {},
      nowFn: () => Date.UTC(2026, 0, 2, 3, 4, 5),
      driveRemote: 'gdrive:Bot',
      driveUploads,
      rcloneRunner: async (args: readonly string[]) => {
        if (args[0] === 'copyto') {
          uploadedTempPath = args[args.length - 2];
          assert.ok(uploadedTempPath && fs.existsSync(uploadedTempPath), 'temp zip must exist during upload');
          const head = fs.readFileSync(uploadedTempPath).subarray(0, 4);
          assert.equal(head.readUInt32LE(0), 0x04034b50, 'temp file must be a valid zip');
          return '';
        }
        return JSON.stringify({ ID: FILE_ID });
      },
      notifier: {
        async sendMessageToChannel(channelId: string, payload: unknown, files?: readonly OutboundDiscordAttachment[]) {
          if (files?.length) throw new Error('Discord API send message failed (HTTP 413): too large');
          sent.push(String(payload));
          return { channelId, messageId: 'm' };
        },
      },
    }) as { sendMarkdownToChannel(channelId: string, text: string, workdir: string): Promise<void> };

    await queue.sendMarkdownToChannel('ch', `Xong ${partA} ${partB}`, root);
    await Promise.all(driveUploads);

    assert.ok(uploadedTempPath, 'copyto should have been invoked');
    assert.equal(fs.existsSync(path.dirname(uploadedTempPath!)), false, 'temp dir must be cleaned up');
    assert.match(sent.slice(1)[0]!, /đang tải lên Google Drive.*mount\.zip/);
    assert.ok(sent.slice(1)[1]!.includes(LINK));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
