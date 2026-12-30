import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { containsCredential, redactSecrets, USER_HOME_TOKEN } from '../policy/redact.ts';
import type { FetchLike } from './gateway.ts';

export const ALLOWED_DISCORD_ATTACHMENT_HOSTS: ReadonlySet<string> = new Set([
  'cdn.discordapp.com',
  'media.discordapp.com',
]);

/** Images accepted from one user message; Discord itself allows at most 10 attachments. */
export const MAX_DISCORD_IMAGES_PER_MESSAGE = 10;
/** Images attached directly to a reply; the rest follow in size-limited batches. */
const MAX_INLINE_REPLY_IMAGES = 4;
export const MAX_DISCORD_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_DISCORD_FILES_PER_MESSAGE = 10;
export const MAX_DISCORD_FILES_PER_REPLY = 30;
/** Memory guard only: Discord decides the real limit (20 MiB by default, more on boosted servers). */
export const MAX_DISCORD_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_DRIVE_FILE_BYTES = 20 * 1024 * 1024 * 1024;
const ZIP_TAIL_BYTES = 16 * 1024 * 1024;
const DISCORD_FILE_BATCH_BYTES = 20 * 1024 * 1024;
export const DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS = 15_000;

const ALLOWED_IMAGE_MIME_TO_EXT: Readonly<Record<string, string>> = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
});

const ALLOWED_IMAGE_EXT_TO_MIME: Readonly<Record<string, string>> = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
});

export interface DiscordMessageAttachment {
  id: string;
  filename: string;
  contentType?: string;
  size?: number;
  url: string;
  proxyUrl?: string;
  width?: number;
  height?: number;
}

export interface DownloadedImageAttachment {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  filePath: string;
  width?: number;
  height?: number;
}

export interface SkippedDiscordAttachment {
  filename: string;
  reason: string;
}

export interface OutboundDiscordAttachment {
  filename: string;
  contentType: string;
  data: Uint8Array;
  /** Real local path of the file; never sent to Discord. */
  sourcePath?: string;
}

export interface CollectOutboundImagesOptions {
  text: string;
  allowedRoots: readonly string[];
  homeDir?: string;
  maxImages?: number;
  maxBytes?: number;
}

export interface CollectOutboundFilesOptions {
  text: string;
  /** Files must be inside one of these; relative markers resolve against the last one. */
  allowedRoots: readonly string[];
  homeDir?: string;
  /** Real paths that were already sent. */
  excludePaths?: ReadonlySet<string>;
  maxFiles?: number;
  maxBytes?: number;
}

/** A validated file; its content is read again only when it is sent. */
export interface OutboundFileRef {
  filename: string;
  contentType: string;
  filePath: string;
  size: number;
}

export interface CollectOutboundFilesResult {
  files: OutboundFileRef[];
  /** Requested files that cannot be sent. */
  skipped: SkippedDiscordAttachment[];
}

export interface DownloadDiscordImagesOptions {
  attachments: readonly DiscordMessageAttachment[];
  messageId: string;
  rootDir: string;
  fetchImpl?: FetchLike;
  maxImages?: number;
  maxBytes?: number;
  timeoutMs?: number;
}

export interface DownloadDiscordImagesResult {
  images: DownloadedImageAttachment[];
  skipped: SkippedDiscordAttachment[];
  batchDir?: string;
}

function normalizeMime(raw: string | undefined): string | null {
  if (!raw) return null;
  const base = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return base || null;
}

function sanitizeFilenameBase(raw: string): string {
  const base = path.basename(raw || 'image');
  const withoutExt = base.replace(/\.[^.]+$/, '');
  const cleaned = withoutExt.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '');
  return (cleaned || 'image').slice(0, 64);
}

function sanitizeMessageId(raw: string): string {
  const cleaned = (raw || 'msg').replace(/[^a-zA-Z0-9_-]+/g, '').slice(0, 32);
  return cleaned || 'msg';
}

export function parseDiscordMessageAttachments(raw: unknown): DiscordMessageAttachment[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: DiscordMessageAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    const filename = typeof obj.filename === 'string' ? obj.filename.trim() : '';
    const url = typeof obj.url === 'string' ? obj.url.trim() : '';
    if (!id || !filename || !url) continue;
    const contentType = typeof obj.content_type === 'string' && obj.content_type.trim()
      ? obj.content_type.trim()
      : undefined;
    const proxyUrl = typeof obj.proxy_url === 'string' && obj.proxy_url.trim()
      ? obj.proxy_url.trim()
      : undefined;
    const size = typeof obj.size === 'number' && Number.isFinite(obj.size) && obj.size >= 0
      ? Math.floor(obj.size)
      : undefined;
    const width = typeof obj.width === 'number' && Number.isFinite(obj.width) && obj.width > 0
      ? Math.floor(obj.width)
      : undefined;
    const height = typeof obj.height === 'number' && Number.isFinite(obj.height) && obj.height > 0
      ? Math.floor(obj.height)
      : undefined;
    out.push({
      id,
      filename,
      url,
      ...(contentType ? { contentType } : {}),
      ...(proxyUrl ? { proxyUrl } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    });
  }
  return out;
}

/**
 * Fail-closed URL validation: only HTTPS URLs on official Discord attachment CDN hosts,
 * with no embedded credentials.
 */
export function validateDiscordAttachmentUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid attachment URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Disallowed attachment protocol "${parsed.protocol}" (https required).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Attachment URL must not contain embedded credentials.');
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_DISCORD_ATTACHMENT_HOSTS.has(host)) {
    throw new Error(`Disallowed attachment host "${host}".`);
  }
  return parsed;
}

/**
 * Verifies actual image magic bytes so spoofed HTML/text/executable payloads fail closed.
 */
export function detectImageMagic(buf: Uint8Array): { mime: string; ext: string } | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89
    && buf[1] === 0x50
    && buf[2] === 0x4e
    && buf[3] === 0x47
    && buf[4] === 0x0d
    && buf[5] === 0x0a
    && buf[6] === 0x1a
    && buf[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: '.png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  // GIF: GIF87a / GIF89a
  if (
    buf[0] === 0x47
    && buf[1] === 0x49
    && buf[2] === 0x46
    && buf[3] === 0x38
    && (buf[4] === 0x37 || buf[4] === 0x39)
    && buf[5] === 0x61
  ) {
    return { mime: 'image/gif', ext: '.gif' };
  }
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52
    && buf[1] === 0x49
    && buf[2] === 0x46
    && buf[3] === 0x46
    && buf[8] === 0x57
    && buf[9] === 0x45
    && buf[10] === 0x42
    && buf[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: '.webp' };
  }
  return null;
}

function isCandidateImageAttachment(att: DiscordMessageAttachment): boolean {
  const mime = normalizeMime(att.contentType);
  if (mime) {
    return Boolean(ALLOWED_IMAGE_MIME_TO_EXT[mime]);
  }
  const ext = path.extname(att.filename).toLowerCase();
  return Boolean(ALLOWED_IMAGE_EXT_TO_MIME[ext]);
}

function assertContainedPath(targetPath: string, rootDir: string): void {
  const resolvedRoot = fs.realpathSync(path.resolve(rootDir));
  const resolvedTarget = fs.realpathSync(path.resolve(targetPath));
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Attachment path escapes allowed attachments root.');
  }
}

export async function downloadDiscordImageAttachments(
  options: DownloadDiscordImagesOptions,
): Promise<DownloadDiscordImagesResult> {
  const maxImages = Math.max(1, options.maxImages ?? MAX_DISCORD_IMAGES_PER_MESSAGE);
  const maxBytes = Math.max(1024, options.maxBytes ?? MAX_DISCORD_IMAGE_BYTES);
  const timeoutMs = Math.max(1000, options.timeoutMs ?? DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS);
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);

  const images: DownloadedImageAttachment[] = [];
  const skipped: SkippedDiscordAttachment[] = [];

  if (!options.attachments || options.attachments.length === 0) {
    return { images, skipped };
  }

  const rootResolved = path.resolve(options.rootDir);
  fs.mkdirSync(rootResolved, { recursive: true, mode: 0o700 });
  const batchName = `${sanitizeMessageId(options.messageId)}_${crypto.randomBytes(4).toString('hex')}`;
  const batchDir = path.join(rootResolved, batchName);
  let batchCreated = false;

  const ensureBatchDir = (): string => {
    if (!batchCreated) {
      fs.mkdirSync(batchDir, { recursive: true, mode: 0o700 });
      assertContainedPath(batchDir, rootResolved);
      batchCreated = true;
    }
    return batchDir;
  };

  for (const att of options.attachments) {
    const safeName = redactSecrets(att.filename || 'unnamed');
    if (images.length >= maxImages) {
      skipped.push({ filename: safeName, reason: `vượt giới hạn tối đa ${maxImages} ảnh/tin nhắn` });
      continue;
    }
    if (!isCandidateImageAttachment(att)) {
      skipped.push({ filename: safeName, reason: 'không phải định dạng ảnh được hỗ trợ (PNG/JPEG/WebP/GIF)' });
      continue;
    }
    if (att.size !== undefined && att.size > maxBytes) {
      skipped.push({
        filename: safeName,
        reason: `dung lượng vượt giới hạn ${(maxBytes / (1024 * 1024)).toFixed(0)}MB`,
      });
      continue;
    }

    let validatedUrl: URL;
    try {
      validatedUrl = validateDiscordAttachmentUrl(att.url);
    } catch (err) {
      skipped.push({
        filename: safeName,
        reason: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
      continue;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Image download timed out')), timeoutMs);
    try {
      const resp = await fetchImpl(validatedUrl.toString(), {
        method: 'GET',
        redirect: 'error',
        signal: controller.signal,
      } as RequestInit);
      if (!resp.ok) {
        skipped.push({ filename: safeName, reason: `tải ảnh thất bại (HTTP ${resp.status})` });
        continue;
      }

      const headerMime = normalizeMime(resp.headers?.get?.('content-type') ?? undefined);
      if (headerMime && !ALLOWED_IMAGE_MIME_TO_EXT[headerMime]) {
        skipped.push({ filename: safeName, reason: `Content-Type không hợp lệ (${headerMime})` });
        continue;
      }

      const headerLenRaw = resp.headers?.get?.('content-length');
      if (headerLenRaw) {
        const headerLen = Number(headerLenRaw);
        if (Number.isFinite(headerLen) && headerLen > maxBytes) {
          skipped.push({
            filename: safeName,
            reason: `dung lượng vượt giới hạn ${(maxBytes / (1024 * 1024)).toFixed(0)}MB`,
          });
          continue;
        }
      }

      const rawBuf = typeof (resp as unknown as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer === 'function'
        ? Buffer.from(await (resp as unknown as { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer())
        : Buffer.from(await resp.text(), 'binary');

      if (rawBuf.length === 0) {
        skipped.push({ filename: safeName, reason: 'file ảnh rỗng' });
        continue;
      }
      if (rawBuf.length > maxBytes) {
        skipped.push({
          filename: safeName,
          reason: `dung lượng vượt giới hạn ${(maxBytes / (1024 * 1024)).toFixed(0)}MB`,
        });
        continue;
      }

      const magic = detectImageMagic(rawBuf);
      if (!magic) {
        skipped.push({ filename: safeName, reason: 'dữ liệu ảnh không hợp lệ (sai magic bytes)' });
        continue;
      }

      const targetDir = ensureBatchDir();
      const idx = String(images.length + 1).padStart(2, '0');
      const fileName = `${idx}_${sanitizeFilenameBase(att.filename)}${magic.ext}`;
      const filePath = path.join(targetDir, fileName);
      fs.writeFileSync(filePath, rawBuf, { mode: 0o600 });
      assertContainedPath(filePath, rootResolved);

      images.push({
        id: att.id,
        filename: safeName,
        contentType: magic.mime,
        size: rawBuf.length,
        filePath,
        ...(att.width ? { width: att.width } : {}),
        ...(att.height ? { height: att.height } : {}),
      });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      skipped.push({ filename: safeName, reason: `lỗi tải ảnh: ${msg}` });
    } finally {
      clearTimeout(timer);
    }
  }

  if (batchCreated && images.length === 0) {
    cleanupAttachmentDir(batchDir, rootResolved);
    return { images, skipped };
  }

  return {
    images,
    skipped,
    ...(batchCreated && images.length > 0 ? { batchDir } : {}),
  };
}

export function formatImageAttachmentsPromptBlock(result: DownloadDiscordImagesResult): string {
  const lines: string[] = [];
  if (result.images.length > 0) {
    lines.push('[DISCORD_IMAGE_ATTACHMENTS]');
    lines.push(
      'The user attached the following image file(s) from Discord. Use `read_file` on each local path below to visually inspect the image(s) before answering:',
    );
    for (const img of result.images) {
      const dims = img.width && img.height ? `, ${img.width}x${img.height}` : '';
      lines.push(`- ${img.filePath} (filename="${img.filename}", type=${img.contentType}, size=${img.size}B${dims})`);
    }
  }
  if (result.skipped.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push('[SKIPPED_DISCORD_ATTACHMENTS]');
    for (const item of result.skipped) {
      lines.push(`- ${item.filename}: ${item.reason}`);
    }
  }
  return lines.join('\n');
}

export function cleanupAttachmentDir(dirPath: string | undefined, rootDir: string): void {
  if (!dirPath) return;
  try {
    if (!fs.existsSync(dirPath)) return;
    assertContainedPath(dirPath, rootDir);
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Best-effort fail-safe cleanup; never delete outside rootDir.
  }
}

export function pruneStaleAttachmentDirs(
  rootDir: string,
  maxAgeMs = 24 * 60 * 60 * 1000,
  nowMs = Date.now(),
): number {
  let removed = 0;
  try {
    const resolvedRoot = path.resolve(rootDir);
    if (!fs.existsSync(resolvedRoot)) return 0;
    for (const entry of fs.readdirSync(resolvedRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(resolvedRoot, entry.name);
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isSymbolicLink()) continue;
        if (nowMs - st.mtimeMs >= maxAgeMs) {
          assertContainedPath(fullPath, resolvedRoot);
          fs.rmSync(fullPath, { recursive: true, force: true });
          removed += 1;
        }
      } catch {
        // Skip individual entry errors.
      }
    }
  } catch {
    // Ignore root scan errors.
  }
  return removed;
}

const IMAGE_EXT_PATTERN = '\\.(?:png|jpe?g|webp|gif)';

/** Finished-work formats that are sent whenever their absolute path is mentioned. */
const DELIVERABLE_MIME: Readonly<Record<string, string>> = Object.freeze({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
  '.stl': 'model/stl', '.3mf': 'model/3mf', '.obj': 'model/obj', '.step': 'model/step', '.stp': 'model/step',
  '.gcode': 'text/x-gcode',
  '.pdf': 'application/pdf', '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
});
const DELIVERABLE_EXT_PATTERN = `\\.(?:${Object.keys(DELIVERABLE_MIME).map((e) => e.slice(1)).join('|')})(?![A-Za-z0-9])`;
/** `[[file:/path]]` sends a file of any type. */
const FILE_MARKER_RE = /\[\[file:([^\]\n]+)\]\]/gi;
const SENSITIVE_FILE_RE =
  /(^|[\\/])(\.env(\.(?!example$|sample$|template$)[^\\/]*)?|[^\\/]+\.env|\.dev\.vars|\.npmrc|\.netrc|\.pgpass|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?\.(json|ya?ml|toml)|[^\\/]*\.(pem|key|p12|pfx|jks|kdbx))$/i;

/** Markdown `file:` links, bare `file:` URIs, then bare absolute paths. */
function buildLocalPathPatterns(extPattern: string): readonly RegExp[] {
  return [
    new RegExp(`!?\\[[^\\]]*\\]\\((file:/+[^)\\s]+${extPattern})\\)`, 'gi'),
    new RegExp(`file:/+[^\\s'"\`()<>,;]+${extPattern}`, 'gi'),
    new RegExp(`(?:${USER_HOME_TOKEN}|/(?:[A-Za-z0-9._-]+/)+)[A-Za-z0-9._-]+${extPattern}`, 'gi'),
  ];
}

const IMAGE_PATH_PATTERNS = buildLocalPathPatterns(IMAGE_EXT_PATTERN);
const DELIVERABLE_PATH_PATTERNS = buildLocalPathPatterns(DELIVERABLE_EXT_PATTERN);

function normalizeLocalPathCandidate(raw: string, homeDir: string): string | null {
  let cleaned = raw.trim().replace(/[.,;:!?)\]>]+$/, '');
  if (!cleaned) return null;

  const isFileUri = /^file:\/+/i.test(cleaned);
  if (isFileUri) {
    cleaned = cleaned.replace(/^file:\/+/i, '');
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // Keep raw string if percent-decoding fails.
    }
    if (cleaned.startsWith(USER_HOME_TOKEN)) {
      const rest = cleaned.slice(USER_HOME_TOKEN.length);
      if (!rest || rest.startsWith('/') || rest.startsWith('\\')) {
        cleaned = path.join(homeDir, rest);
      }
    } else if (!path.isAbsolute(cleaned)) {
      cleaned = `/${cleaned}`;
    }
  } else if (cleaned.startsWith(USER_HOME_TOKEN)) {
    const rest = cleaned.slice(USER_HOME_TOKEN.length);
    if (!rest || rest.startsWith('/') || rest.startsWith('\\')) {
      cleaned = path.join(homeDir, rest);
    } else {
      return null;
    }
  } else if (!path.isAbsolute(cleaned)) {
    return null;
  }

  return path.resolve(cleaned);
}

function extractCandidateLocalPaths(
  text: string,
  homeDir: string,
  patterns: readonly RegExp[],
): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: string[] = [];

  const push = (raw: string): void => {
    const normalized = normalizeLocalPathCandidate(raw, homeDir);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    out.push(normalized);
  };

  for (const pattern of patterns) {
    for (const m of text.matchAll(pattern)) push(m[1] ?? m[0]);
  }

  return out;
}

/**
 * Extracts candidate local image paths from agent markdown output, including
 * `file:` URIs (both `file:///` and redacted `file:/<USER_HOME>/...`) and bare paths.
 */
export function extractCandidateLocalImagePaths(
  text: string,
  homeDir: string = os.homedir(),
): string[] {
  return extractCandidateLocalPaths(text, homeDir, IMAGE_PATH_PATTERNS);
}

function resolveExistingRoots(roots: readonly string[]): string[] {
  const resolved: string[] = [];
  for (const rawRoot of roots) {
    const trimmed = rawRoot?.trim();
    if (!trimmed) continue;
    try {
      resolved.push(fs.realpathSync(path.resolve(trimmed)));
    } catch {
      // Skip nonexistent or unreadable roots.
    }
  }
  return resolved;
}

function claimUniqueFilename(base: string, ext: string, used: Set<string>): string {
  let filename = `${base}${ext}`;
  for (let suffix = 2; used.has(filename); suffix += 1) filename = `${base}_${suffix}${ext}`;
  used.add(filename);
  return filename;
}

function isStrictlyContainedInAnyRoot(resolvedTarget: string, resolvedRoots: readonly string[]): boolean {
  for (const root of resolvedRoots) {
    const rel = path.relative(root, resolvedTarget);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return true;
    }
  }
  return false;
}

/**
 * Collects validated outbound image files referenced in agent markdown output.
 * Fail-closed: only regular non-symlink files inside `allowedRoots`, within
 * byte/count limits, and matching real PNG/JPEG/WebP/GIF magic bytes.
 */
export function collectOutboundDiscordImages(
  options: CollectOutboundImagesOptions,
): OutboundDiscordAttachment[] {
  const maxImages = Math.max(1, options.maxImages ?? MAX_INLINE_REPLY_IMAGES);
  const maxBytes = Math.max(1024, options.maxBytes ?? MAX_DISCORD_IMAGE_BYTES);
  const homeDir = options.homeDir ?? os.homedir();

  const resolvedRoots = resolveExistingRoots(options.allowedRoots);
  if (resolvedRoots.length === 0) return [];

  const candidates = extractCandidateLocalImagePaths(options.text, homeDir);
  if (candidates.length === 0) return [];

  const attachments: OutboundDiscordAttachment[] = [];
  const usedFilenames = new Set<string>();
  const seenRealPaths = new Set<string>();

  for (const candidate of candidates) {
    if (attachments.length >= maxImages) break;
    try {
      const lst = fs.lstatSync(candidate);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      if (lst.size <= 0 || lst.size > maxBytes) continue;

      const realTarget = fs.realpathSync(candidate);
      if (seenRealPaths.has(realTarget)) continue;
      if (!isStrictlyContainedInAnyRoot(realTarget, resolvedRoots)) continue;

      const buf = fs.readFileSync(realTarget);
      if (buf.length === 0 || buf.length > maxBytes) continue;

      const magic = detectImageMagic(buf);
      if (!magic) continue;

      const filename = claimUniqueFilename(sanitizeFilenameBase(candidate), magic.ext, usedFilenames);
      seenRealPaths.add(realTarget);

      attachments.push({
        filename,
        contentType: magic.mime,
        data: buf,
        sourcePath: realTarget,
      });
    } catch {
      // Ignore missing, unreadable, or disallowed image paths.
    }
  }

  return attachments;
}

/** Detects a real STL (binary or ASCII) or 3MF model by content, not by extension. */
export function detectPrintFileFormat(data: Uint8Array): { mime: string; ext: '.stl' | '.3mf' } | null {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
    // Zip entry names are stored uncompressed.
    return buf.includes('[Content_Types].xml') && buf.includes('3D/') && buf.includes('.model')
      ? { mime: 'model/3mf', ext: '.3mf' }
      : null;
  }
  const isBinaryStl = buf.length > 84 && buf.length === 84 + buf.readUInt32LE(80) * 50;
  const isAsciiStl = /^\s*solid\b[^\n]*\n\s*facet\s+normal\s/.test(buf.toString('latin1', 0, 1024))
    && /endsolid\b[^\n]*\s*$/.test(buf.toString('latin1', Math.max(0, buf.length - 1024)));
  return isBinaryStl || isAsciiStl ? { mime: 'model/stl', ext: '.stl' } : null;
}

/** Replaces `[[file:/path/name]]` markers with the file name for display. */
export function stripFileMarkers(text: string): string {
  return text.replace(FILE_MARKER_RE, (_full, raw: string) => `\`${path.basename(raw.trim()).replace(/`/g, "'")}\``);
}

/**
 * Entry names of a zip archive, or null when its directory cannot be read.
 * `buf` may be just the end of the file, starting at `start`.
 */
function listZipEntryNames(buf: Buffer, start = 0): string[] | null {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > buf.length) return null;
  const count = buf.readUInt16LE(end + 10);
  let offset = buf.readUInt32LE(end + 16) - start;
  if (offset < 0) return null;
  const names: string[] = [];
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) return null;
    const nameLen = buf.readUInt16LE(offset + 28);
    names.push(buf.toString('utf8', offset + 46, offset + 46 + nameLen));
    offset += 46 + nameLen + buf.readUInt16LE(offset + 30) + buf.readUInt16LE(offset + 32);
  }
  return names;
}

function findZipProblem(names: string[] | null): string | null {
  if (!names) return 'file nén hỏng hoặc không đọc được danh sách bên trong';
  const secret = names.find((name) => SENSITIVE_FILE_RE.test(name));
  return secret ? `bên trong có file nhạy cảm ${path.basename(secret)}` : null;
}

/** Same check for files too large to load: reads only the start and, for archives, the end. */
function findLargeFileProblem(filePath: string, size: number): string | null {
  const fd = fs.openSync(filePath, 'r');
  try {
    const read = (length: number, position: number): Buffer => {
      const buf = Buffer.alloc(length);
      return buf.subarray(0, fs.readSync(fd, buf, 0, length, position));
    };
    const head = read(8192, 0);
    if (head.length >= 4 && head.readUInt32LE(0) === 0x04034b50) {
      const start = Math.max(0, size - ZIP_TAIL_BYTES);
      return findZipProblem(listZipEntryNames(read(size - start, start), start));
    }
    return head.includes(0) ? null : 'file văn bản quá lớn để kiểm tra khóa và mật khẩu, hãy nén .zip';
  } finally {
    fs.closeSync(fd);
  }
}

/** Why a file must not be sent, judged by its content; null when it is fine. */
function findContentProblem(buf: Buffer, ext: string): string | null {
  if ((ext === '.stl' || ext === '.3mf') && detectPrintFileFormat(buf)?.ext !== ext) {
    return `nội dung không phải file ${ext} hợp lệ`;
  }
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
    // A 3MF was already recognised above by its own parts.
    return ext === '.3mf' ? null : findZipProblem(listZipEntryNames(buf));
  }
  const isText = !buf.subarray(0, 8192).includes(0);
  return isText && containsCredential(buf.toString('utf8')) ? 'có vẻ chứa khóa, token hoặc mật khẩu' : null;
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/**
 * Collects files to send with a reply: any file named by a `[[file:/path]]` marker, plus
 * finished-work formats (images, video, audio, documents, archives, 3D models) whose
 * absolute path is mentioned. Fail-closed: only regular non-symlink files inside
 * `allowedRoots` that do not look like credentials. Marker problems are always reported;
 * mentioned paths that are missing or outside the roots are ignored.
 */
export function collectOutboundFiles(options: CollectOutboundFilesOptions): CollectOutboundFilesResult {
  const maxFiles = Math.max(1, options.maxFiles ?? MAX_DISCORD_FILES_PER_REPLY);
  const maxBytes = Math.max(1024, options.maxBytes ?? MAX_DISCORD_FILE_BYTES);
  const homeDir = options.homeDir ?? os.homedir();
  const result: CollectOutboundFilesResult = { files: [], skipped: [] };
  const roots = resolveExistingRoots(options.allowedRoots);

  const candidates = new Map<string, boolean>();
  for (const m of options.text.matchAll(FILE_MARKER_RE)) {
    const raw = m[1]!.trim();
    const base = options.allowedRoots.at(-1);
    const isRelative = !/^(?:file:|[/\\])/i.test(raw) && !raw.startsWith(USER_HOME_TOKEN);
    const target = isRelative && base ? path.resolve(base, raw) : normalizeLocalPathCandidate(raw, homeDir);
    if (target) candidates.set(target, true);
  }
  const plainText = options.text.replace(FILE_MARKER_RE, ' ');
  for (const target of extractCandidateLocalPaths(plainText, homeDir, DELIVERABLE_PATH_PATTERNS)) {
    if (!candidates.has(target)) candidates.set(target, false);
  }

  const usedFilenames = new Set<string>();
  const seenRealPaths = new Set<string>(options.excludePaths);
  for (const [candidate, requested] of candidates) {
    const name = path.basename(candidate).replace(/[\u0000-\u001f\u007f"`\\]+/g, '_').slice(-120);
    const skip = (reason: string): void => {
      result.skipped.push({ filename: name, reason });
    };
    try {
      const lst = fs.lstatSync(candidate);
      const realTarget = fs.realpathSync(candidate);
      if (seenRealPaths.has(realTarget)) continue;
      if (lst.isSymbolicLink() || !isStrictlyContainedInAnyRoot(realTarget, roots)) {
        if (requested) skip('nằm ngoài thư mục dự án');
        continue;
      }
      if (!lst.isFile()) {
        if (requested) skip('không phải file; thư mục thì cần nén .zip trước');
        continue;
      }
      seenRealPaths.add(realTarget);

      if (SENSITIVE_FILE_RE.test(realTarget)) {
        skip('file chứa thông tin nhạy cảm');
        continue;
      }
      if (result.files.length >= maxFiles) {
        skip(`quá ${maxFiles} file trong một câu trả lời`);
        continue;
      }
      if (lst.size === 0 || lst.size > maxBytes) {
        skip(lst.size === 0 ? 'file rỗng' : `${formatMiB(lst.size)}, quá lớn để gửi qua Discord`);
        continue;
      }
      const ext = path.extname(realTarget).toLowerCase();
      const problem = lst.size > MAX_DISCORD_FILE_BYTES
        ? findLargeFileProblem(realTarget, lst.size)
        : findContentProblem(fs.readFileSync(realTarget), ext);
      if (problem) {
        skip(problem);
        continue;
      }
      const nameExt = path.extname(name);
      result.files.push({
        filename: claimUniqueFilename(nameExt ? name.slice(0, -nameExt.length) : name, nameExt, usedFilenames),
        contentType: DELIVERABLE_MIME[ext] ?? 'application/octet-stream',
        filePath: realTarget,
        size: lst.size,
      });
    } catch {
      if (requested) skip('không tìm thấy hoặc không đọc được');
    }
  }
  return result;
}

/** Groups files into messages; a file above the default Discord limit goes alone. */
export function batchOutboundFiles<T extends { size: number }>(files: readonly T[]): T[][] {
  const batches: T[][] = [];
  let batchBytes = 0;
  for (const file of files) {
    const current = batches.at(-1);
    if (current && current.length < MAX_DISCORD_FILES_PER_MESSAGE && batchBytes + file.size <= DISCORD_FILE_BATCH_BYTES) {
      current.push(file);
      batchBytes += file.size;
    } else {
      batches.push([file]);
      batchBytes = file.size;
    }
  }
  return batches;
}

export function loadOutboundFile(file: OutboundFileRef): OutboundDiscordAttachment {
  return { filename: file.filename, contentType: file.contentType, data: fs.readFileSync(file.filePath) };
}
