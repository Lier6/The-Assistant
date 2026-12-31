import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { containsSecretMaterial, redactSecrets } from '../policy/redact.ts';

export const MAX_PERSONAL_MEMORY_CHARS = 6000;
const MAX_ENTRY_CHARS = 320;
const PROJECT_ARCHIVE_FILE = 'MEMORY.archive.md';
export const MEMORY_NEAR_CAP_RATIO = 0.8;

const PERSONAL_MEMORY_HEADER = '# MEMORY';
const SENSITIVE_NAME_RE =
  /(^|[\\/])(\.env(\..+)?|id_rsa|id_ed25519|id_ecdsa|credentials\.json|secrets?\.(json|ya?ml|toml)|.*\.(pem|key|p12|pfx|jks))$/i;

const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\b(?:sk|pk|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|AKIA)[-_A-Za-z0-9]{12,}\b/,
];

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

export type PersonalMemoryErrorCode =
  | 'MEMORY_FULL'
  | 'SECRET_BLOCKED'
  | 'INJECTION_BLOCKED'
  | 'INVALID_INPUT'
  | 'MATCH_NOT_FOUND'
  | 'AMBIGUOUS_MATCH'
  | 'SENSITIVE_PATH';

export class PersonalMemoryError extends Error {
  readonly code: PersonalMemoryErrorCode;
  readonly currentChars?: number;
  readonly attemptedChars?: number;
  readonly maxChars?: number;

  constructor(
    code: PersonalMemoryErrorCode,
    message: string,
    meta?: { currentChars?: number; attemptedChars?: number; maxChars?: number },
  ) {
    super(redactSecrets(message));
    this.name = 'PersonalMemoryError';
    this.code = code;
    this.currentChars = meta?.currentChars;
    this.attemptedChars = meta?.attemptedChars;
    this.maxChars = meta?.maxChars;
  }
}

export interface PersonalMemoryPathOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface PersonalMemorySnapshot {
  path: string;
  content: string;
  charCount: number;
  maxChars: number;
  entries: string[];
}

export interface AddPersonalMemoryEntryResult {
  added: boolean;
  duplicate: boolean;
  entry: string;
  path: string;
  charCount: number;
  maxChars: number;
  nearCap: boolean;
}

export interface PersonalMemoryHealthEntry {
  index: number;
  chars: number;
  preview: string;
}

export interface PersonalMemoryDuplicatePair {
  kept: string;
  redundant: string;
}

export interface PersonalMemoryHealth {
  path: string;
  charCount: number;
  maxChars: number;
  usedPercent: number;
  nearCap: boolean;
  entryCount: number;
  longestEntries: PersonalMemoryHealthEntry[];
  duplicatePairs: PersonalMemoryDuplicatePair[];
}

export interface CompactPersonalMemoryResult {
  changed: boolean;
  path: string;
  beforeChars: number;
  afterChars: number;
  savedChars: number;
  removedCount: number;
  removedEntries: string[];
  remainingCount: number;
  maxChars: number;
}

export interface MutatePersonalMemoryEntryResult {
  updated: boolean;
  removedEntry?: string;
  entry?: string;
  path: string;
  charCount: number;
  maxChars: number;
}

function expandHome(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

const SAVED_DATE_RE = / \(\d{4}-\d{2}-\d{2}\)$/;

function normalizeForSimilarity(entry: string): string {
  return entry
    .replace(SAVED_DATE_RE, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s.,;:!?]+$/g, '');
}

function isRedundantPair(longerNorm: string, shorterNorm: string): boolean {
  if (!longerNorm || !shorterNorm) return false;
  if (longerNorm === shorterNorm) return true;
  return shorterNorm.length >= 20 && longerNorm.includes(shorterNorm);
}

function clipPreview(text: string, max = 90): string {
  const clean = text.trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function formatMemoryDocument(entries: readonly string[]): string {
  if (entries.length === 0) {
    return `${PERSONAL_MEMORY_HEADER}\n`;
  }
  return `${PERSONAL_MEMORY_HEADER}\n${entries.map((entry) => `- ${entry}`).join('\n')}\n`;
}

function parseMemoryEntries(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, '\n');
  const entries: string[] = [];
  for (const line of normalized.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const item = trimmed.replace(/^[-*]\s+/, '').trim();
    if (item) entries.push(item);
  }
  return entries;
}

function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function resolvePersonalMemoryPath(
  memoryPath?: string,
  opts: PersonalMemoryPathOptions = {},
): string {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  const raw =
    memoryPath?.trim()
    || env.THE_ASSISTANT_MEMORY_PATH?.trim()
    || path.join(homeDir, '.the-assistant', 'MEMORY.md');
  const resolved = path.resolve(expandHome(raw, homeDir));
  if (SENSITIVE_NAME_RE.test(resolved)) {
    throw new PersonalMemoryError(
      'SENSITIVE_PATH',
      `Refusing to use sensitive path for MEMORY.md: ${resolved}`,
    );
  }
  return resolved;
}

/** One project's own notes, stored next to the shared MEMORY.md so they outlive tasks and worktrees. */
export function resolveProjectMemoryPath(
  projectId: string,
  memoryPath?: string,
  opts: PersonalMemoryPathOptions = {},
): string {
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(projectId)) {
    throw new PersonalMemoryError('INVALID_INPUT', `Invalid project id for MEMORY.md: ${projectId}`);
  }
  return path.join(path.dirname(resolvePersonalMemoryPath(memoryPath, opts)), 'projects', projectId, 'MEMORY.md');
}

export function validatePersonalMemoryText(rawText: string): string {
  const cleaned = rawText.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    throw new PersonalMemoryError('INVALID_INPUT', 'MEMORY.md entry cannot be empty.');
  }
  if (cleaned.length > MAX_ENTRY_CHARS) {
    throw new PersonalMemoryError(
      'INVALID_INPUT',
      `Single MEMORY.md entry is too long (${cleaned.length} chars; max ${MAX_ENTRY_CHARS}).`,
    );
  }
  if (containsSecretMaterial(cleaned) || EXTRA_SECRET_PATTERNS.some((re) => re.test(cleaned))) {
    throw new PersonalMemoryError(
      'SECRET_BLOCKED',
      'Blocked secret or credential material from being stored in MEMORY.md.',
    );
  }
  if (INJECTION_PATTERNS.some((re) => re.test(cleaned))) {
    throw new PersonalMemoryError(
      'INJECTION_BLOCKED',
      'Blocked prompt-injection or policy-override directive from being stored in MEMORY.md.',
    );
  }
  return cleaned;
}

export function loadPersonalMemory(
  memoryPath?: string,
  opts: PersonalMemoryPathOptions = {},
): PersonalMemorySnapshot | null {
  const resolved = resolvePersonalMemoryPath(memoryPath, opts);
  try {
    if (!fs.existsSync(resolved)) return null;
    const raw = fs.readFileSync(resolved, 'utf8');
    const entries = parseMemoryEntries(raw);
    const content = raw.trim();
    return {
      path: resolved,
      content,
      charCount: content.length,
      maxChars: MAX_PERSONAL_MEMORY_CHARS,
      entries,
    };
  } catch (err) {
    if (err instanceof PersonalMemoryError) throw err;
    return null;
  }
}

export function inspectPersonalMemoryHealth(
  memoryPath?: string,
  opts: PersonalMemoryPathOptions = {},
): PersonalMemoryHealth {
  const resolved = resolvePersonalMemoryPath(memoryPath, opts);
  const exists = fs.existsSync(resolved);
  const raw = exists ? fs.readFileSync(resolved, 'utf8') : '';
  const entries = exists ? parseMemoryEntries(raw) : [];
  const content = raw.trim();
  const charCount = content.length;
  const usedPercent = Math.round((charCount / MAX_PERSONAL_MEMORY_CHARS) * 1000) / 10;
  const nearCap = charCount / MAX_PERSONAL_MEMORY_CHARS >= MEMORY_NEAR_CAP_RATIO;

  const longestEntries = entries
    .map((entry, idx) => ({ index: idx + 1, chars: entry.length, preview: clipPreview(entry, 90) }))
    .sort((a, b) => b.chars - a.chars || a.index - b.index)
    .slice(0, 5);

  const duplicatePairs: PersonalMemoryDuplicatePair[] = [];
  const normalized = entries.map((e) => normalizeForSimilarity(e));
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = normalized[i]!;
      const b = normalized[j]!;
      if (a === b) {
        duplicatePairs.push({ kept: entries[i]!, redundant: entries[j]! });
      } else if (a.length >= b.length && isRedundantPair(a, b)) {
        duplicatePairs.push({ kept: entries[i]!, redundant: entries[j]! });
      } else if (b.length > a.length && isRedundantPair(b, a)) {
        duplicatePairs.push({ kept: entries[j]!, redundant: entries[i]! });
      }
    }
  }

  return {
    path: resolved,
    charCount,
    maxChars: MAX_PERSONAL_MEMORY_CHARS,
    usedPercent,
    nearCap,
    entryCount: entries.length,
    longestEntries,
    duplicatePairs,
  };
}

export function compactPersonalMemory(
  memoryPath?: string,
  opts: PersonalMemoryPathOptions = {},
): CompactPersonalMemoryResult {
  const resolved = resolvePersonalMemoryPath(memoryPath, opts);
  if (!fs.existsSync(resolved)) {
    return {
      changed: false,
      path: resolved,
      beforeChars: 0,
      afterChars: 0,
      savedChars: 0,
      removedCount: 0,
      removedEntries: [],
      remainingCount: 0,
      maxChars: MAX_PERSONAL_MEMORY_CHARS,
    };
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  const beforeChars = raw.trim().length;
  const rawEntries = parseMemoryEntries(raw);
  if (rawEntries.length === 0) {
    return {
      changed: false,
      path: resolved,
      beforeChars,
      afterChars: beforeChars,
      savedChars: 0,
      removedCount: 0,
      removedEntries: [],
      remainingCount: 0,
      maxChars: MAX_PERSONAL_MEMORY_CHARS,
    };
  }

  const cleanedEntries = rawEntries.map((entry) => entry.replace(/\s+/g, ' ').trim());
  const norms = cleanedEntries.map((entry) => normalizeForSimilarity(entry));
  const dropIndices = new Set<number>();
  const removedEntries: string[] = [];

  for (let i = 0; i < cleanedEntries.length; i += 1) {
    if (dropIndices.has(i)) continue;
    for (let j = i + 1; j < cleanedEntries.length; j += 1) {
      if (dropIndices.has(j)) continue;
      const a = norms[i]!;
      const b = norms[j]!;
      if (a === b) {
        dropIndices.add(j);
        removedEntries.push(cleanedEntries[j]!);
      } else if (a.length > b.length && isRedundantPair(a, b)) {
        dropIndices.add(j);
        removedEntries.push(cleanedEntries[j]!);
      } else if (b.length > a.length && isRedundantPair(b, a)) {
        dropIndices.add(i);
        removedEntries.push(cleanedEntries[i]!);
        break;
      }
    }
  }

  const keptEntries = cleanedEntries.filter((_, idx) => !dropIndices.has(idx));
  const nextDoc = formatMemoryDocument(keptEntries);
  const afterChars = nextDoc.trim().length;
  const changed = nextDoc !== raw && (removedEntries.length > 0 || nextDoc.trim() !== raw.trim());
  if (changed) {
    writeFileAtomic(resolved, nextDoc);
  }
  return {
    changed,
    path: resolved,
    beforeChars,
    afterChars,
    savedChars: Math.max(0, beforeChars - afterChars),
    removedCount: removedEntries.length,
    removedEntries,
    remainingCount: keptEntries.length,
    maxChars: MAX_PERSONAL_MEMORY_CHARS,
  };
}

export function addPersonalMemoryEntry(
  rawText: string,
  memoryPath?: string,
  opts: PersonalMemoryPathOptions = {},
): AddPersonalMemoryEntryResult {
  const resolved = resolvePersonalMemoryPath(memoryPath, opts);
  const entry = validatePersonalMemoryText(rawText);
  const existingEntries = fs.existsSync(resolved)
    ? parseMemoryEntries(fs.readFileSync(resolved, 'utf8'))
    : [];
  const existingDoc = formatMemoryDocument(existingEntries).trim();
  const entryNorm = normalizeForSimilarity(entry);
  const duplicate = existingEntries.some((item) => normalizeForSimilarity(item) === entryNorm);
  if (duplicate) {
    return {
      added: false,
      duplicate: true,
      entry,
      path: resolved,
      charCount: existingDoc.length,
      maxChars: MAX_PERSONAL_MEMORY_CHARS,
      nearCap: existingDoc.length / MAX_PERSONAL_MEMORY_CHARS >= MEMORY_NEAR_CAP_RATIO,
    };
  }
  const nextEntries = [...existingEntries, entry];
  const nextDoc = formatMemoryDocument(nextEntries);
  const nextCharCount = nextDoc.trim().length;
  if (nextCharCount > MAX_PERSONAL_MEMORY_CHARS) {
    throw new PersonalMemoryError(
      'MEMORY_FULL',
      `MEMORY.md is full (${existingDoc.length}/${MAX_PERSONAL_MEMORY_CHARS} chars; adding this entry would reach ${nextCharCount}). Use /memory action:compact, /memory action:remove, or /memory action:patch to make room.`,
      {
        currentChars: existingDoc.length,
        attemptedChars: nextCharCount,
        maxChars: MAX_PERSONAL_MEMORY_CHARS,
      },
    );
  }
  writeFileAtomic(resolved, nextDoc);
  return {
    added: true,
    duplicate: false,
    entry,
    path: resolved,
    charCount: nextCharCount,
    maxChars: MAX_PERSONAL_MEMORY_CHARS,
    nearCap: nextCharCount / MAX_PERSONAL_MEMORY_CHARS >= MEMORY_NEAR_CAP_RATIO,
  };
}

/**
 * Adds a note to a project's MEMORY.md and never refuses for lack of room: duplicates are merged
 * first, then the oldest notes move to MEMORY.archive.md beside it.
 */
export function addProjectMemoryEntry(
  rawText: string,
  projectMemoryPath: string,
  now: Date = new Date(),
): AddPersonalMemoryEntryResult & { archivedCount: number } {
  // Dated, so a reader can tell which of two conflicting notes is current.
  const clean = validatePersonalMemoryText(rawText);
  const dated = `${clean} (${now.toLocaleDateString('sv-SE')})`;
  const text = SAVED_DATE_RE.test(clean) || dated.length > MAX_ENTRY_CHARS ? clean : dated;
  const isFull = (err: unknown) => err instanceof PersonalMemoryError && err.code === 'MEMORY_FULL';
  try {
    return { ...addPersonalMemoryEntry(text, projectMemoryPath), archivedCount: 0 };
  } catch (err) {
    if (!isFull(err)) throw err;
  }
  compactPersonalMemory(projectMemoryPath);
  const entry = validatePersonalMemoryText(text);
  const entries = loadPersonalMemory(projectMemoryPath)?.entries ?? [];
  let drop = 0;
  while (
    drop < entries.length
    && formatMemoryDocument([...entries.slice(drop), entry]).trim().length > MAX_PERSONAL_MEMORY_CHARS
  ) drop += 1;
  if (drop > 0) {
    // Archived before they leave MEMORY.md, so a crash in between duplicates notes instead of losing them.
    const archivePath = path.join(path.dirname(projectMemoryPath), PROJECT_ARCHIVE_FILE);
    fs.appendFileSync(archivePath, entries.slice(0, drop).map((e) => `- ${e}\n`).join(''), 'utf8');
    writeFileAtomic(projectMemoryPath, formatMemoryDocument(entries.slice(drop)));
  }
  return { ...addPersonalMemoryEntry(text, projectMemoryPath), archivedCount: drop };
}

/** A worker marks a note that applies everywhere with a leading `[global]`; the rest belong to the project. */
export function splitGlobalNote(raw: string): { text: string; global: boolean } {
  const text = raw.replace(/^\s*(\[rule\]\s*)?\[global\]\s*/i, '$1');
  return { text, global: text !== raw };
}

/** Up to this size a project's notes are sent whole; above it only the ones that fit the request. */
export const PROJECT_NOTES_PROMPT_CHARS = 2500;
const ALWAYS_SENT_NEWEST_NOTES = 5;
/** Room kept for rules, which rarely share a word with the request they apply to. */
const RULES_PROMPT_CHARS = 1200;
const FOLLOW_UP_PROMPT_CHARS = 1000;
const RULE_RE = /^\[rule\]|^không được |không bao giờ|tuyệt đối|cấm |\b(?:never|must not|do not)\b/i;

function noteWords(text: string): Set<string> {
  const plain = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');
  const words = plain.match(/[a-z0-9]+/g) ?? [];
  // Pairs matter in Vietnamese: "bộ" and "nhớ" are common, "bộ nhớ" is a topic.
  const pairs = words.slice(1).map((word, i) => `${words[i]} ${word}`);
  return new Set([...words.filter((w) => w.length > 1), ...pairs]);
}

/**
 * Picks the project notes worth sending for this request, archived ones included: rules, the newest
 * few, then those sharing the rarest words with it. When some are left out, says where to read them.
 *
 * `seen` holds the notes the CLI session already has and gains the ones returned. Once it is not
 * empty, only unseen notes are picked, and only rules or clear matches when there are many.
 */
export function selectProjectNotes(
  projectMemoryPath: string,
  prompt: string,
  seen: Set<string> = new Set(),
): string | null {
  const archivePath = path.join(path.dirname(projectMemoryPath), PROJECT_ARCHIVE_FILE);
  const current = loadPersonalMemory(projectMemoryPath)?.entries ?? [];
  const archived = loadPersonalMemory(archivePath)?.entries ?? [];
  const notes = [...new Set([...archived, ...current])];
  const followUp = seen.size > 0;
  const unseen = notes.filter((e) => !seen.has(e));
  if (unseen.length === 0) return null;
  const size = (list: readonly string[]) => list.reduce((n, e) => n + e.length + 3, 0);
  if (size(notes) <= PROJECT_NOTES_PROMPT_CHARS) {
    for (const note of unseen) seen.add(note);
    return unseen.map((e) => `- ${e}`).join('\n');
  }

  const rules = new Set<string>();
  // Newest first, so the cap drops the oldest rules; those still compete as ordinary notes.
  for (const note of notes.filter((e) => RULE_RE.test(e)).reverse()) {
    if (size([...rules, note]) <= RULES_PROMPT_CHARS) rules.add(note);
  }

  const words = notes.map(noteWords);
  const weights = [...noteWords(prompt)].map((word) => {
    const seen = words.filter((w) => w.has(word)).length;
    return { word, weight: seen > 0 ? Math.log(notes.length / seen) : 0 };
  });
  const ranked = notes
    .map((note, index) => ({
      note,
      index,
      score: weights.reduce((sum, { word, weight }) => sum + (words[index]!.has(word) ? weight : 0), 0),
      first: rules.has(note) ? 2 : Number(!followUp && index >= notes.length - ALWAYS_SENT_NEWEST_NOTES),
    }))
    // In a running session a match must be worth at least one word found in no other note.
    .filter((n) => !seen.has(n.note) && (n.first > 0 || (followUp ? n.score >= Math.log(notes.length) : n.score > 0)))
    .sort((a, b) => b.first - a.first || b.score - a.score || b.index - a.index);
  if (ranked.length === 0) return null;
  const budget = followUp ? FOLLOW_UP_PROMPT_CHARS : PROJECT_NOTES_PROMPT_CHARS;
  const picked: typeof ranked = [];
  let used = 0;
  for (const item of ranked) {
    const cost = item.note.length + 3;
    if (used + cost > budget) continue;
    picked.push(item);
    used += cost;
  }
  picked.sort((a, b) => a.index - b.index);
  for (const { note } of picked) seen.add(note);
  const files = [projectMemoryPath, ...(archived.length > 0 ? [archivePath] : [])].join(' and ');
  return [
    `Showing ${picked.length}${followUp ? ' more' : ''} of ${notes.length} notes. If past decisions may matter here, read the rest (never edit): ${files}`,
    ...picked.map((n) => `- ${n.note}`),
  ].join('\n');
}

export function patchPersonalMemoryEntry(
  matchSubstring: string,
  newRawText: string,
  memoryPath?: string,
  opts: PersonalMemoryPathOptions = {},
): MutatePersonalMemoryEntryResult {
  const resolved = resolvePersonalMemoryPath(memoryPath, opts);
  const needle = matchSubstring.trim().toLowerCase();
  if (!needle) {
    throw new PersonalMemoryError('INVALID_INPUT', 'Patch match text cannot be empty.');
  }
  const replacement = validatePersonalMemoryText(newRawText);
  const existingEntries = fs.existsSync(resolved)
    ? parseMemoryEntries(fs.readFileSync(resolved, 'utf8'))
    : [];
  const matches = existingEntries
    .map((entry, idx) => ({ entry, idx }))
    .filter(({ entry }) => entry.toLowerCase().includes(needle));
  if (matches.length === 0) {
    throw new PersonalMemoryError(
      'MATCH_NOT_FOUND',
      `No MEMORY.md entry matched "${matchSubstring.trim()}".`,
    );
  }
  if (matches.length > 1) {
    throw new PersonalMemoryError(
      'AMBIGUOUS_MATCH',
      `Multiple (${matches.length}) MEMORY.md entries matched "${matchSubstring.trim()}". Provide a more specific substring.`,
    );
  }
  const target = matches[0]!;
  const nextEntries = [...existingEntries];
  nextEntries[target.idx] = replacement;
  const nextDoc = formatMemoryDocument(nextEntries);
  const nextCharCount = nextDoc.trim().length;
  if (nextCharCount > MAX_PERSONAL_MEMORY_CHARS) {
    const existingLen = formatMemoryDocument(existingEntries).trim().length;
    throw new PersonalMemoryError(
      'MEMORY_FULL',
      `Patching MEMORY.md would exceed ${MAX_PERSONAL_MEMORY_CHARS} chars (${nextCharCount}/${MAX_PERSONAL_MEMORY_CHARS}).`,
      {
        currentChars: existingLen,
        attemptedChars: nextCharCount,
        maxChars: MAX_PERSONAL_MEMORY_CHARS,
      },
    );
  }
  writeFileAtomic(resolved, nextDoc);
  return {
    updated: true,
    removedEntry: target.entry,
    entry: replacement,
    path: resolved,
    charCount: nextCharCount,
    maxChars: MAX_PERSONAL_MEMORY_CHARS,
  };
}

export function removePersonalMemoryEntry(
  matchSubstring: string,
  memoryPath?: string,
  opts: PersonalMemoryPathOptions = {},
): MutatePersonalMemoryEntryResult {
  const resolved = resolvePersonalMemoryPath(memoryPath, opts);
  const needle = matchSubstring.trim().toLowerCase();
  if (!needle) {
    throw new PersonalMemoryError('INVALID_INPUT', 'Remove match text cannot be empty.');
  }
  const existingEntries = fs.existsSync(resolved)
    ? parseMemoryEntries(fs.readFileSync(resolved, 'utf8'))
    : [];
  const matches = existingEntries
    .map((entry, idx) => ({ entry, idx }))
    .filter(({ entry }) => entry.toLowerCase().includes(needle));
  if (matches.length === 0) {
    throw new PersonalMemoryError(
      'MATCH_NOT_FOUND',
      `No MEMORY.md entry matched "${matchSubstring.trim()}".`,
    );
  }
  if (matches.length > 1) {
    throw new PersonalMemoryError(
      'AMBIGUOUS_MATCH',
      `Multiple (${matches.length}) MEMORY.md entries matched "${matchSubstring.trim()}". Provide a more specific substring.`,
    );
  }
  const target = matches[0]!;
  const nextEntries = existingEntries.filter((_, idx) => idx !== target.idx);
  const nextDoc = formatMemoryDocument(nextEntries);
  const nextCharCount = nextDoc.trim().length;
  writeFileAtomic(resolved, nextDoc);
  return {
    updated: true,
    removedEntry: target.entry,
    path: resolved,
    charCount: nextCharCount,
    maxChars: MAX_PERSONAL_MEMORY_CHARS,
  };
}
