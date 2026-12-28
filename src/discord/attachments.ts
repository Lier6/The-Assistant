import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets, USER_HOME_TOKEN } from '../policy/redact.ts';
import type { FetchLike } from './gateway.ts';

export const ALLOWED_DISCORD_ATTACHMENT_HOSTS: ReadonlySet<string> = new Set([
  'cdn.discordapp.com',
  'media.discordapp.com',
]);

export const MAX_DISCORD_IMAGES_PER_MESSAGE = 4;
export const MAX_DISCORD_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_DISCORD_PRINT_FILES_PER_REPLY = 10;
export const MAX_DISCORD_PRINT_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB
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
}

export interface CollectOutboundImagesOptions {
  text: string;
  allowedRoots: readonly string[];
  homeDir?: string;
  maxImages?: number;
  maxBytes?: number;
}

export interface CollectOutboundPrintFilesOptions {
  text: string;
  allowedRoots: readonly string[];
  homeDir?: string;
  maxFiles?: number;
  maxBytes?: number;
}

export interface CollectOutboundPrintFilesResult {
  attachments: OutboundDiscordAttachment[];
  /** Files inside an allowed root that could not be attached. */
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
const PRINT_FILE_EXT_PATTERN = '\\.(?:stl|3mf)(?![A-Za-z0-9])';

/** Markdown `file:` links, bare `file:` URIs, then bare absolute paths. */
function buildLocalPathPatterns(extPattern: string): readonly RegExp[] {
  return [
    new RegExp(`!?\\[[^\\]]*\\]\\((file:/+[^)\\s]+${extPattern})\\)`, 'gi'),
    new RegExp(`file:/+[^\\s'"\`()<>,;]+${extPattern}`, 'gi'),
    new RegExp(`(?:${USER_HOME_TOKEN}|/(?:[A-Za-z0-9._-]+/)+)[A-Za-z0-9._-]+${extPattern}`, 'gi'),
  ];
}

const IMAGE_PATH_PATTERNS = buildLocalPathPatterns(IMAGE_EXT_PATTERN);
const PRINT_FILE_PATH_PATTERNS = buildLocalPathPatterns(PRINT_FILE_EXT_PATTERN);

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

/** Same as {@link extractCandidateLocalImagePaths}, for `.stl` and `.3mf` files. */
export function extractCandidateLocalPrintFilePaths(
  text: string,
  homeDir: string = os.homedir(),
): string[] {
  return extractCandidateLocalPaths(text, homeDir, PRINT_FILE_PATH_PATTERNS);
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
  const maxImages = Math.max(1, options.maxImages ?? MAX_DISCORD_IMAGES_PER_MESSAGE);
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

/**
 * Collects validated 3D print files (`.stl`, `.3mf`) referenced in agent markdown output.
 * Fail-closed like {@link collectOutboundDiscordImages}. Problems with files inside an
 * allowed root are reported in `skipped`; paths outside are ignored without a trace.
 */
export function collectOutboundPrintFiles(
  options: CollectOutboundPrintFilesOptions,
): CollectOutboundPrintFilesResult {
  const maxFiles = Math.max(1, options.maxFiles ?? MAX_DISCORD_PRINT_FILES_PER_REPLY);
  const maxBytes = Math.max(1024, options.maxBytes ?? MAX_DISCORD_PRINT_FILE_BYTES);
  const result: CollectOutboundPrintFilesResult = { attachments: [], skipped: [] };
  const resolvedRoots = resolveExistingRoots(options.allowedRoots);
  if (resolvedRoots.length === 0) return result;

  const usedFilenames = new Set<string>();
  const seenRealPaths = new Set<string>();
  for (const candidate of extractCandidateLocalPrintFilePaths(options.text, options.homeDir)) {
    try {
      const lst = fs.lstatSync(candidate);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      const realTarget = fs.realpathSync(candidate);
      if (seenRealPaths.has(realTarget)) continue;
      if (!isStrictlyContainedInAnyRoot(realTarget, resolvedRoots)) continue;
      seenRealPaths.add(realTarget);

      const ext = path.extname(realTarget).toLowerCase();
      const base = sanitizeFilenameBase(candidate);
      const skip = (reason: string): void => {
        result.skipped.push({ filename: `${base}${ext}`, reason });
      };
      if (result.attachments.length >= maxFiles) {
        skip(`quá ${maxFiles} file trong một câu trả lời`);
        continue;
      }
      if (lst.size > maxBytes) {
        skip(`${formatMiB(lst.size)}, vượt giới hạn ${formatMiB(maxBytes)} của Discord`);
        continue;
      }
      const data = fs.readFileSync(realTarget);
      const format = data.length <= maxBytes ? detectPrintFileFormat(data) : null;
      if (!format || format.ext !== ext) {
        skip(`nội dung không phải file ${ext} hợp lệ`);
        continue;
      }
      result.attachments.push({
        filename: claimUniqueFilename(base, ext, usedFilenames),
        contentType: format.mime,
        data,
      });
    } catch {
      // Ignore missing, unreadable, or disallowed paths.
    }
  }
  return result;
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** Groups files so that each Discord message stays within `maxBytes` in total. */
export function batchOutboundAttachments(
  files: readonly OutboundDiscordAttachment[],
  maxBytes: number = MAX_DISCORD_PRINT_FILE_BYTES,
): OutboundDiscordAttachment[][] {
  const batches: OutboundDiscordAttachment[][] = [];
  let batchBytes = 0;
  for (const file of files) {
    const current = batches.at(-1);
    if (current && batchBytes + file.data.length <= maxBytes) {
      current.push(file);
      batchBytes += file.data.length;
    } else {
      batches.push([file]);
      batchBytes = file.data.length;
    }
  }
  return batches;
}
