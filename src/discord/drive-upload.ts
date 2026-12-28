/** Uploads files Discord cannot take to the owner's Google Drive through the local `rclone`. */
import { execFile } from 'node:child_process';
import type { OutboundFileRef } from './attachments.ts';

const UPLOAD_TIMEOUT_MS = 60 * 60_000;

/** Runs `rclone` with the given arguments and resolves with its stdout. */
export type RcloneRunner = (args: readonly string[]) => Promise<string>;

export class DriveUploadError extends Error {
  /** Short explanation for the chat. */
  readonly reason: string;

  constructor(reason: string, detail: string) {
    super(detail);
    this.name = 'DriveUploadError';
    this.reason = reason;
  }
}

/** Validates `remote:folder`; a folder is required so the bot never writes to the Drive root. */
export function parseDriveRemote(raw: string | undefined): string | undefined {
  const value = raw?.trim().replace(/\/+$/, '');
  if (!value) return undefined;
  const folder = /^[A-Za-z0-9_][A-Za-z0-9_-]*:([^/:\\][^:\\]*)$/.exec(value)?.[1];
  if (!folder || folder.split('/').some((part) => !part.trim() || part === '.' || part === '..')) {
    throw new Error('THE_ASSISTANT_DRIVE_REMOTE must look like "gdrive:Folder".');
  }
  return value;
}

export const runRclone: RcloneRunner = (args) => new Promise((resolve, reject) => {
  // The bot's own environment holds its Discord token, so pass only what rclone needs.
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  execFile('rclone', [...args], { env, timeout: UPLOAD_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) reject(new Error(`${err.message}\n${stderr}`.slice(0, 2000)));
    else resolve(stdout);
  });
});

function explainFailure(detail: string): string {
  if (/storageQuotaExceeded|storage quota/i.test(detail)) return 'Google Drive đã hết dung lượng';
  if (/ENOENT/.test(detail)) return 'máy chủ chưa cài rclone';
  if (/didn't find section|invalid_grant|token expired|empty token|unauthorized_client|invalid_client/i.test(detail)) {
    return 'chưa đăng nhập Google Drive hoặc phiên đăng nhập đã hết hạn';
  }
  return 'tải lên Google Drive bị lỗi';
}

/**
 * Uploads one file and returns its Drive link. The link opens only for accounts that already
 * have access: `rclone link` is avoided on purpose because it makes the file public.
 */
export async function uploadToDrive(input: {
  remote: string;
  file: Pick<OutboundFileRef, 'filePath' | 'filename'>;
  nowMs?: number;
  runner?: RcloneRunner;
}): Promise<string> {
  const run = input.runner ?? runRclone;
  // The time prefix keeps earlier uploads with the same name.
  const stamp = new Date(input.nowMs ?? Date.now()).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const target = `${input.remote}/${stamp}-${input.file.filename}`;
  let raw: string;
  try {
    await run(['copyto', '--retries', '2', '--drive-chunk-size', '32M', '--', input.file.filePath, target]);
    raw = await run(['lsjson', '--stat', '--no-modtime', '--', target]);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new DriveUploadError(explainFailure(detail), detail);
  }
  let id: unknown;
  try {
    id = (JSON.parse(raw) as { ID?: unknown }).ID;
  } catch {
    // Reported below.
  }
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{10,}$/.test(id)) {
    throw new DriveUploadError('đã tải lên Google Drive nhưng không lấy được link', 'rclone lsjson returned no file ID');
  }
  return `https://drive.google.com/file/d/${id}/view`;
}
