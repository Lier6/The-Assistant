/**
 * Keeps every video with its pictures and transcript, so that follow-up questions and repeated links
 * need no second download. Nothing is deleted here; when the disk runs low, new videos are refused.
 * Messages whose video is still being read are kept too, and are picked up again after a restart.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { VideoReading, VideoSource } from './video.ts';

/** Raise when readings change in a way that makes the saved ones worth redoing. */
const READING_VERSION = 1;
export const MIN_FREE_BYTES = 20 * 1024 ** 3;

const safeName = (id: string): string => id.replace(/[^\w-]/g, '_').slice(0, 80) || 'unknown';
const digest = (data: string | Uint8Array): string => crypto.createHash('sha256').update(data).digest('hex').slice(0, 24);

/** The same video under slightly different links (time mark, tracking parameters) gets one folder. */
function linkKey(link: string): string {
  const url = new URL(link);
  const host = url.hostname.toLowerCase().replace(/^(?:www|m|web|music)\./, '');
  const id = url.searchParams.get('v') ?? '';
  if (host === 'youtu.be') return `youtube:${url.pathname.slice(1)}`;
  if (host === 'youtube.com') return `youtube:${id || url.pathname.split('/')[2]}`;
  return `${host}${url.pathname.replace(/\/+$/, '')}?${id}`;
}

export class VideoLibrary {
  readonly dir: string;
  private readonly busy = new Map<string, Promise<unknown>>();

  constructor(dir: string) {
    this.dir = path.resolve(dir);
  }

  private folder(...parts: string[]): string {
    const dir = path.join(this.dir, ...parts);
    fs.mkdirSync(dir, { recursive: true, mode: 0o770 });
    return dir;
  }

  hasRoom(): boolean {
    const disk = fs.statfsSync(this.folder());
    return disk.bavail * disk.bsize >= MIN_FREE_BYTES;
  }

  /**
   * Returns the saved reading of a video, or makes it with `read`. An uploaded file is moved into the
   * library first. Two messages with the same video share one reading.
   */
  async open(
    source: VideoSource,
    read: (source: VideoSource, outDir: string) => Promise<VideoReading>,
  ): Promise<VideoReading> {
    const key = source.kind === 'link' ? `link-${digest(linkKey(source.url))}` : `file-${await hashFile(source.filePath)}`;
    const turn = (this.busy.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const outDir = this.folder(key);
      const saved = path.join(outDir, 'reading.json');
      const name = source.kind === 'link' ? source.url : source.name;
      try {
        const { version, reading } = JSON.parse(fs.readFileSync(saved, 'utf8')) as { version: number; reading: VideoReading };
        const files = [reading.videoPath, reading.transcript?.filePath, ...reading.sheets.map((s) => s.filePath)];
        if (version === READING_VERSION && files.every((file) => !file || fs.existsSync(file))) return { ...reading, name };
      } catch {
        // Not read yet.
      }
      let input = source;
      if (source.kind === 'file') {
        const filePath = path.join(outDir, `media${path.extname(source.filePath)}`);
        await moveFile(source.filePath, filePath);
        input = { ...source, filePath };
      }
      const reading = await read(input, outDir);
      if (!reading.incomplete) {
        fs.writeFileSync(`${saved}.new`, JSON.stringify({ version: READING_VERSION, reading }, null, 1), { mode: 0o660 });
        fs.renameSync(`${saved}.new`, saved);
      }
      return reading;
    });
    this.busy.set(key, turn);
    try {
      return await turn;
    } finally {
      if (this.busy.get(key) === turn) this.busy.delete(key);
    }
  }

  // --- messages waiting for a video ----------------------------------------------------------

  /** `tries`: how often the bot has already restarted while reading this message. */
  saveWaiting(messageId: string, event: unknown, tries = 0): void {
    const file = path.join(this.folder('.waiting'), `${safeName(messageId)}.json`);
    fs.writeFileSync(file, JSON.stringify({ tries, event }), { mode: 0o600 });
  }

  dropWaiting(messageId: string): void {
    fs.rmSync(path.join(this.dir, '.waiting', `${safeName(messageId)}.json`), { force: true });
  }

  /** Oldest first. Unreadable entries are dropped. */
  listWaiting<T>(): Array<{ event: T; tries: number }> {
    const dir = path.join(this.dir, '.waiting');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort().flatMap((name) => {
      try {
        const { event, tries } = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as { event: T; tries: number };
        if (!event) throw new Error('not a waiting message');
        return [{ event, tries }];
      } catch {
        fs.rmSync(path.join(dir, name), { force: true });
        return [];
      }
    });
  }

  // --- threads that talk about a video -------------------------------------------------------

  rememberThread(threadId: string): void {
    fs.writeFileSync(path.join(this.folder('.threads'), safeName(threadId)), '');
  }

  isUsedBy(threadId: string): boolean {
    return fs.existsSync(path.join(this.dir, '.threads', safeName(threadId)));
  }
}

async function hashFile(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest('hex').slice(0, 24);
}

/** The library is usually on another disk than the bot's state, where a rename is not possible. */
async function moveFile(from: string, to: string): Promise<void> {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    // Not fs.copyFile: it calls fchown, and the service's system call filter kills the bot for that.
    await pipeline(fs.createReadStream(from), fs.createWriteStream(`${to}.part`, { mode: 0o660 }));
    fs.renameSync(`${to}.part`, to);
    fs.rmSync(from);
  }
}
