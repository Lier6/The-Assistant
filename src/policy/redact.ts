import os from 'node:os';

export const USER_HOME_TOKEN = '<USER_HOME>';

const DISCORD_TOKEN_RE = /\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{4,10}\.[A-Za-z0-9_-]{20,}\b/g;
const AUTH_SCHEME_RE = /\b(Bot|Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const KNOWN_PREFIX_RE = /\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/g;
const KV_SECRET_RE = /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*)\s*([=:])\s*([^\s"'`,;]+)/gi;
const NON_SECRET_KV_KEY_RE = /^(?:token_?(?:count|budget|limit|usage)s?|(?:max|min|prompt|completion|input|output|total)_?tokens?)$/i;
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const EXTRA_SECRET_PREFIX_RE = /\b(?:pk|ghu|ghs|glpat|xoxb|xoxp)[-_A-Za-z0-9]{12,}\b/g;
const COOKIE_HEADER_RE = /\b(Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi;
const FB_COOKIE_KV_RE = /\b(c_user|xs|datr|fr|sb|i_user)\s*=\s*[^;\s"'`,]+/gi;

function hasSecretKvAssignment(input: string): boolean {
  KV_SECRET_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = KV_SECRET_RE.exec(input)) !== null) {
    const key = match[1] ?? '';
    if (!NON_SECRET_KV_KEY_RE.test(key)) {
      return true;
    }
  }
  return false;
}

const ENV_SECRET_LINE_RE =
  /^\s*(?:export\s+)?[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*=["']?(?![<$"'\s])[^\s"']{8,}/m;

/**
 * Stricter than {@link containsSecretMaterial}: matches real credential formats and
 * `NAME_TOKEN=value` lines, so ordinary source code that mentions tokens passes.
 */
export function containsCredential(input: string): boolean {
  return [PRIVATE_KEY_BLOCK_RE, DISCORD_TOKEN_RE, KNOWN_PREFIX_RE, EXTRA_SECRET_PREFIX_RE]
    .some((re) => input.search(re) >= 0) || ENV_SECRET_LINE_RE.test(input);
}

export function containsSecretMaterial(input: string): boolean {
  if (!input) return false;
  const patterns: readonly RegExp[] = [
    PRIVATE_KEY_BLOCK_RE,
    DISCORD_TOKEN_RE,
    AUTH_SCHEME_RE,
    KNOWN_PREFIX_RE,
    EXTRA_SECRET_PREFIX_RE,
  ];
  for (const re of patterns) {
    re.lastIndex = 0;
    if (re.test(input)) {
      return true;
    }
  }
  return hasSecretKvAssignment(input);
}

export function redactHomePath(input: string, homeDir: string = os.homedir()): string {
  if (!input) return input;
  const trimmed = homeDir.trim().replace(/[\\/]+$/, '');
  if (!trimmed || trimmed === '/' || /^[a-z]:$/i.test(trimmed)) {
    return input;
  }

  const isWinDrive = /^[a-z]:/i.test(trimmed);
  const rawSegments = trimmed.split(/[\\/]+/).filter(Boolean);
  if (rawSegments.length === 0) {
    return input;
  }

  const escapeRe = (seg: string): string => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const joined = rawSegments.map(escapeRe).join('[\\\\/]{1,2}');
  const body = isWinDrive ? joined : `[\\\\/]{1,2}${joined}`;
  const prefix = isWinDrive ? '(?<![A-Za-z0-9_])' : '(?<![A-Za-z0-9_.-])';
  const suffix = '(?=$|[\\\\/:"\'\\s,)}\\]])';
  const re = new RegExp(`${prefix}${body}${suffix}`, isWinDrive ? 'gi' : 'g');
  return input.replace(re, USER_HOME_TOKEN);
}

export function redactSecrets(input: string): string {
  if (!input) return input;
  const scrubbed = input
    .replace(PRIVATE_KEY_BLOCK_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(DISCORD_TOKEN_RE, '[REDACTED_TOKEN]')
    .replace(AUTH_SCHEME_RE, '$1 [REDACTED]')
    .replace(KNOWN_PREFIX_RE, '[REDACTED_SECRET]')
    .replace(EXTRA_SECRET_PREFIX_RE, '[REDACTED_SECRET]')
    .replace(KV_SECRET_RE, (full, key: string, sep: string) =>
      NON_SECRET_KV_KEY_RE.test(key) ? full : `${key}${sep}[REDACTED]`,
    )
    .replace(COOKIE_HEADER_RE, '$1: [REDACTED]')
    .replace(FB_COOKIE_KV_RE, '$1=[REDACTED]');
  return redactHomePath(scrubbed);
}

export function redactUnknown<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === 'string') {
    return redactSecrets(value) as T;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[CIRCULAR]' as T;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, seen)) as T;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (/(?:token|secret|password|api_?key|private_?key|authorization|cookie)/i.test(k) && typeof v === 'string') {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactUnknown(v, seen);
    }
  }
  return out as T;
}
