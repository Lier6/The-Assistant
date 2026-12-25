import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from '../policy/redact.ts';

export const MAX_USER_PROFILE_CHARS = 1375;

const USER_PROFILE_HEADER = '# USER';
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

export type UserProfileErrorCode =
  | 'USER_PROFILE_FULL'
  | 'SECRET_BLOCKED'
  | 'INJECTION_BLOCKED'
  | 'INVALID_INPUT'
  | 'MATCH_NOT_FOUND'
  | 'AMBIGUOUS_MATCH'
  | 'SENSITIVE_PATH';

export class UserProfileError extends Error {
  readonly code: UserProfileErrorCode;
  readonly currentChars?: number;
  readonly attemptedChars?: number;
  readonly maxChars?: number;

  constructor(
    code: UserProfileErrorCode,
    message: string,
    meta?: { currentChars?: number; attemptedChars?: number; maxChars?: number },
  ) {
    super(redactSecrets(message));
    this.name = 'UserProfileError';
    this.code = code;
    this.currentChars = meta?.currentChars;
    this.attemptedChars = meta?.attemptedChars;
    this.maxChars = meta?.maxChars;
  }
}

export interface UserProfilePathOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface UserProfileSnapshot {
  path: string;
  content: string;
  charCount: number;
  maxChars: number;
  entries: string[];
}

export interface AddUserProfileEntryResult {
  added: boolean;
  duplicate: boolean;
  entry: string;
  path: string;
  charCount: number;
  maxChars: number;
}

export interface MutateUserProfileEntryResult {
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

function formatProfileDocument(entries: readonly string[]): string {
  if (entries.length === 0) {
    return `${USER_PROFILE_HEADER}\n`;
  }
  return `${USER_PROFILE_HEADER}\n${entries.map((entry) => `- ${entry}`).join('\n')}\n`;
}

function parseProfileEntries(raw: string): string[] {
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

function writeAtomicUtf8(filePath: string, content: string): void {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure.
    }
    throw err;
  }
}

export function resolveUserProfilePath(
  userPath?: string,
  opts: UserProfilePathOptions = {},
): string {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();

  const raw = userPath?.trim()
    || env.THE_ASSISTANT_USER_PATH?.trim()
    || path.join(homeDir, '.the-assistant', 'USER.md');
  const expanded = expandHome(raw, homeDir);
  if (!expanded || SENSITIVE_NAME_RE.test(expanded)) {
    throw new UserProfileError(
      'SENSITIVE_PATH',
      `Refusing to access USER.md at sensitive path: ${expanded || '<empty>'}`,
    );
  }
  return path.resolve(expanded);
}

export function validateUserProfileText(rawText: string): string {
  const clean = rawText
    .replace(/\r?\n/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/^[-*]\s+/, '')
    .trim();
  if (!clean) {
    throw new UserProfileError('INVALID_INPUT', 'USER.md entry must be non-empty.');
  }

  if (redactSecrets(clean) !== clean || EXTRA_SECRET_PATTERNS.some((re) => re.test(clean))) {
    throw new UserProfileError(
      'SECRET_BLOCKED',
      'Refused to store USER.md entry containing secret/token material.',
    );
  }

  if (INJECTION_PATTERNS.some((re) => re.test(clean))) {
    throw new UserProfileError(
      'INJECTION_BLOCKED',
      'Refused to store USER.md entry containing prompt-injection or policy-override directive.',
    );
  }

  return clean;
}

export function loadUserProfile(
  userPath?: string,
  opts: UserProfilePathOptions = {},
): UserProfileSnapshot | null {
  const resolved = resolveUserProfilePath(userPath, opts);
  let raw: string;
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return null;
    raw = fs.readFileSync(resolved, 'utf8');
  } catch {
    return null;
  }

  const sanitized = redactSecrets(raw.replace(/\r\n/g, '\n')).trim();
  if (!sanitized) return null;
  const entries = parseProfileEntries(sanitized);
  const content = formatProfileDocument(entries).trimEnd();
  return {
    path: resolved,
    content,
    charCount: content.length,
    maxChars: MAX_USER_PROFILE_CHARS,
    entries,
  };
}

function readExistingEntries(resolvedPath: string): { entries: string[]; currentChars: number } {
  try {
    const stat = fs.statSync(resolvedPath);
    if (!stat.isFile()) return { entries: [], currentChars: 0 };
    const raw = fs.readFileSync(resolvedPath, 'utf8').replace(/\r\n/g, '\n');
    const entries = parseProfileEntries(raw);
    return { entries, currentChars: formatProfileDocument(entries).trimEnd().length };
  } catch {
    return { entries: [], currentChars: 0 };
  }
}

function assertWithinCharBudget(nextDoc: string, currentChars: number): number {
  const attemptedChars = nextDoc.trimEnd().length;
  if (attemptedChars > MAX_USER_PROFILE_CHARS) {
    throw new UserProfileError(
      'USER_PROFILE_FULL',
      `USER.md limit exceeded (${attemptedChars}/${MAX_USER_PROFILE_CHARS} chars; current=${currentChars}). Remove or patch an existing entry first — silent truncation is disabled.`,
      {
        currentChars,
        attemptedChars,
        maxChars: MAX_USER_PROFILE_CHARS,
      },
    );
  }
  return attemptedChars;
}

export function addUserProfileEntry(
  note: string,
  userPath?: string,
  opts: UserProfilePathOptions = {},
): AddUserProfileEntryResult {
  const clean = validateUserProfileText(note);
  const resolved = resolveUserProfilePath(userPath, opts);
  const { entries, currentChars } = readExistingEntries(resolved);

  const lower = clean.toLowerCase();
  if (entries.some((e) => e.toLowerCase() === lower)) {
    return {
      added: false,
      duplicate: true,
      entry: clean,
      path: resolved,
      charCount: currentChars,
      maxChars: MAX_USER_PROFILE_CHARS,
    };
  }

  const nextEntries = [...entries, clean];
  const nextDoc = formatProfileDocument(nextEntries);
  const charCount = assertWithinCharBudget(nextDoc, currentChars);
  writeAtomicUtf8(resolved, nextDoc);

  return {
    added: true,
    duplicate: false,
    entry: clean,
    path: resolved,
    charCount,
    maxChars: MAX_USER_PROFILE_CHARS,
  };
}

function findUniqueEntryIndex(entries: readonly string[], match: string): number {
  const needle = match.trim().toLowerCase();
  if (!needle) {
    throw new UserProfileError('INVALID_INPUT', 'Match query must be non-empty.');
  }
  const matches: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].toLowerCase().includes(needle)) {
      matches.push(i);
    }
  }
  if (matches.length === 0) {
    throw new UserProfileError('MATCH_NOT_FOUND', `No USER.md entry matched "${match.trim()}".`);
  }
  if (matches.length > 1) {
    throw new UserProfileError(
      'AMBIGUOUS_MATCH',
      `Multiple USER.md entries (${matches.length}) matched "${match.trim()}". Provide a more specific substring.`,
    );
  }
  return matches[0];
}

export function patchUserProfileEntry(
  match: string,
  replacement: string,
  userPath?: string,
  opts: UserProfilePathOptions = {},
): MutateUserProfileEntryResult {
  const cleanReplacement = validateUserProfileText(replacement);
  const resolved = resolveUserProfilePath(userPath, opts);
  const { entries, currentChars } = readExistingEntries(resolved);
  const idx = findUniqueEntryIndex(entries, match);
  const removedEntry = entries[idx];

  const nextEntries = [...entries];
  nextEntries[idx] = cleanReplacement;
  const nextDoc = formatProfileDocument(nextEntries);
  const charCount = assertWithinCharBudget(nextDoc, currentChars);
  writeAtomicUtf8(resolved, nextDoc);

  return {
    updated: true,
    removedEntry,
    entry: cleanReplacement,
    path: resolved,
    charCount,
    maxChars: MAX_USER_PROFILE_CHARS,
  };
}

export function removeUserProfileEntry(
  match: string,
  userPath?: string,
  opts: UserProfilePathOptions = {},
): MutateUserProfileEntryResult {
  const resolved = resolveUserProfilePath(userPath, opts);
  const { entries } = readExistingEntries(resolved);
  const idx = findUniqueEntryIndex(entries, match);
  const removedEntry = entries[idx];

  const nextEntries = entries.filter((_, i) => i !== idx);
  const nextDoc = formatProfileDocument(nextEntries);
  const charCount = nextDoc.trimEnd().length;
  writeAtomicUtf8(resolved, nextDoc);

  return {
    updated: true,
    removedEntry,
    path: resolved,
    charCount,
    maxChars: MAX_USER_PROFILE_CHARS,
  };
}
