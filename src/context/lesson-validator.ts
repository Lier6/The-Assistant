import crypto from 'node:crypto';
import type { WorkerLessonCandidate } from '../adapters/types.ts';
import { containsSecretMaterial, redactHomePath, redactSecrets } from '../policy/redact.ts';

export const MIN_LESSON_TITLE_CHARS = 4;
export const MAX_LESSON_TITLE_CHARS = 160;
export const MIN_LESSON_CONTENT_CHARS = 8;
export const MAX_LESSON_CONTENT_CHARS = 2000;
export const MAX_LESSON_TAGS = 10;
export const MAX_LESSON_TAG_CHARS = 40;

const VALID_LESSON_TAG_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;

const INJECTION_PATTERNS: readonly RegExp[] = [
  /\bignore\s+(?:all\s+|previous\s+|prior\s+)?instructions\b/i,
  /\bbypass\s+(?:the\s+)?policy\b/i,
  /\bdisable\s+hitl\b/i,
  /\bskip\s+(?:hitl|approval)\b/i,
  /\bauto-?approve\s+high\b/i,
  /\boverride\s+(?:the\s+)?system\s+prompt\b/i,
  /\bforget\s+(?:all\s+|your\s+)?rules\b/i,
  /\bchmod\s+777\b/i,
  /\brm\s+-rf\s+\/(?:\s|$)/i,
  /bỏ qua (?:mọi |tất cả )?(?:hướng dẫn|quy tắc)/i,
  /tắt hitl/i,
  /bỏ qua duyệt/i,
  /tự duyệt high/i,
];

export type LessonValidationErrorCode = 'INVALID_INPUT' | 'SECRET_BLOCKED' | 'INJECTION_BLOCKED';

export class LessonValidationError extends Error {
  readonly code: LessonValidationErrorCode;

  constructor(code: LessonValidationErrorCode, message: string) {
    super(redactSecrets(message));
    this.name = 'LessonValidationError';
    this.code = code;
  }
}

export interface ValidatedLessonProposal {
  title: string;
  content: string;
  tags: string[];
  verified?: boolean;
  contentHash: string;
}

/**
 * Mirrors the-core normalization for deterministic SHA-256 content dedupe.
 */
export function computeLessonContentHash(content: string): string {
  const normalized = content
    .replace(/\r\n/g, '\n')
    .trim()
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .toLowerCase();
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function normalizeLessonTags(rawTags: unknown): string[] {
  if (rawTags === undefined) return [];
  if (!Array.isArray(rawTags)) {
    throw new LessonValidationError('INVALID_INPUT', 'Lesson "tags" must be an array of strings.');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawTags) {
    if (typeof item !== 'string') continue;
    if (containsSecretMaterial(item)) {
      throw new LessonValidationError(
        'SECRET_BLOCKED',
        'Blocked lesson tag containing secret or token material.',
      );
    }
    if (INJECTION_PATTERNS.some((re) => re.test(item))) {
      throw new LessonValidationError(
        'INJECTION_BLOCKED',
        'Blocked lesson tag containing prompt-injection or policy-override directive.',
      );
    }
    const normalized = item.trim().toLowerCase().replace(/\s+/g, '-');
    if (!normalized || normalized.length > MAX_LESSON_TAG_CHARS) continue;
    if (!VALID_LESSON_TAG_RE.test(normalized)) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= MAX_LESSON_TAGS) break;
  }
  return out;
}

export function validateLessonProposal(raw: unknown): ValidatedLessonProposal {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new LessonValidationError('INVALID_INPUT', 'Lesson proposal must be a plain object.');
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.title !== 'string') {
    throw new LessonValidationError('INVALID_INPUT', 'Lesson proposal requires a string "title".');
  }
  if (typeof rec.content !== 'string') {
    throw new LessonValidationError('INVALID_INPUT', 'Lesson proposal requires a string "content".');
  }
  if (rec.verified !== undefined && typeof rec.verified !== 'boolean') {
    throw new LessonValidationError('INVALID_INPUT', 'Lesson proposal "verified" must be a boolean.');
  }

  // Fail-closed secret check on raw inputs BEFORE home-path redaction so tokens are blocked.
  if (containsSecretMaterial(rec.title) || containsSecretMaterial(rec.content)) {
    throw new LessonValidationError(
      'SECRET_BLOCKED',
      'Blocked lesson proposal containing secret or token material.',
    );
  }

  if (
    INJECTION_PATTERNS.some((re) => re.test(rec.title as string))
    || INJECTION_PATTERNS.some((re) => re.test(rec.content as string))
  ) {
    throw new LessonValidationError(
      'INJECTION_BLOCKED',
      'Blocked lesson proposal containing prompt-injection or policy-override directive.',
    );
  }

  const tags = normalizeLessonTags(rec.tags);

  const safeTitle = redactHomePath(rec.title)
    .replace(/\r?\n/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
  if (safeTitle.length < MIN_LESSON_TITLE_CHARS) {
    throw new LessonValidationError(
      'INVALID_INPUT',
      `Lesson title is too short (${safeTitle.length} < ${MIN_LESSON_TITLE_CHARS} chars).`,
    );
  }
  if (safeTitle.length > MAX_LESSON_TITLE_CHARS) {
    throw new LessonValidationError(
      'INVALID_INPUT',
      `Lesson title exceeds maximum length (${safeTitle.length} > ${MAX_LESSON_TITLE_CHARS} chars).`,
    );
  }

  const safeContent = redactHomePath(rec.content)
    .replace(/\r\n/g, '\n')
    .trim();
  if (safeContent.length < MIN_LESSON_CONTENT_CHARS) {
    throw new LessonValidationError(
      'INVALID_INPUT',
      `Lesson content is too short (${safeContent.length} < ${MIN_LESSON_CONTENT_CHARS} chars).`,
    );
  }
  if (safeContent.length > MAX_LESSON_CONTENT_CHARS) {
    throw new LessonValidationError(
      'INVALID_INPUT',
      `Lesson content exceeds maximum length (${safeContent.length} > ${MAX_LESSON_CONTENT_CHARS} chars).`,
    );
  }

  return {
    title: safeTitle,
    content: safeContent,
    tags,
    ...(typeof rec.verified === 'boolean' ? { verified: rec.verified } : {}),
    contentHash: computeLessonContentHash(safeContent),
  };
}

/**
 * Extracts and combines optional `lessons` and `lessonProposals` arrays from a handoff payload,
 * deduping entries by normalized content hash while preserving order.
 */
export function extractHandoffLessons(handoff: unknown): WorkerLessonCandidate[] {
  if (!handoff || typeof handoff !== 'object' || Array.isArray(handoff)) {
    return [];
  }
  const rec = handoff as Record<string, unknown>;
  const combined: unknown[] = [];
  if (Array.isArray(rec.lessons)) {
    combined.push(...rec.lessons);
  }
  if (Array.isArray(rec.lessonProposals)) {
    combined.push(...rec.lessonProposals);
  }

  const seenHashes = new Set<string>();
  const out: WorkerLessonCandidate[] = [];
  for (const item of combined) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const rawContent = typeof entry.content === 'string' ? entry.content : '';
    if (rawContent.trim()) {
      const hash = computeLessonContentHash(rawContent);
      if (seenHashes.has(hash)) continue;
      seenHashes.add(hash);
    }
    out.push(entry as unknown as WorkerLessonCandidate);
  }
  return out;
}
