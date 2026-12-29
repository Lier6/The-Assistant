import { AdapterError, type CooldownSignal } from './types.ts';

export const AGY_USAGE_BUCKETS = [
  'gemini-5h',
  'gemini-weekly',
  '3p-5h',
  '3p-weekly',
] as const;

export type AgyUsageBucketName = (typeof AGY_USAGE_BUCKETS)[number];

export interface AgyUsageBucketReading {
  bucket: AgyUsageBucketName;
  remainingPercent: number;
  usedPercent: number;
  resetHint: string | null;
  resetAtMs: number | null;
}

export interface AgyUsageEvaluation {
  ok: boolean;
  buckets: AgyUsageBucketReading[];
  checkedBuckets: AgyUsageBucketName[];
  blockedBucket?: AgyUsageBucketReading;
  cooldown?: CooldownSignal;
}

export interface QuotaClassificationInput {
  stdout?: string;
  stderr?: string;
  errorObjects?: readonly unknown[];
  exitCode?: number;
  groupId: string;
  provider: string;
  nowMs?: number;
  defaultRateLimitCooldownMs?: number;
  defaultQuotaCooldownMs?: number;
}

export interface QuotaClassificationResult {
  reason: '429_rate_limit' | 'quota_exhausted';
  matchedPattern: string;
  cooldown: CooldownSignal;
}

export interface AuthErrorClassificationInput {
  stdout?: string;
  stderr?: string;
  errorObjects?: readonly unknown[];
}

export interface AuthErrorClassificationResult {
  matchedPattern: string;
  detail: string;
}

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_QUOTA_COOLDOWN_MS = 60 * 60_000;
const DEFAULT_5H_USAGE_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_WEEKLY_USAGE_COOLDOWN_MS = 60 * 60_000;
const MAX_COOLDOWN_DURATION_MS = 30 * 24 * 60 * 60_000;

const RESETS_IN_PREFIX_RE = /(?:(?:resets?|refresh(?:es)?)\s+in|try\s+again\s+in|retry\s+after)\s+([^\r\n.;()]{1,64})/i;
const MAX_PURE_DURATION_CHARS = 64;
const DURATION_PART_RE = /(?<![\d.])(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?![a-z_])/gi;

const QUOTA_EXHAUSTED_PATTERNS: readonly { label: string; re: RegExp }[] = [
  { label: 'RESOURCE_EXHAUSTED', re: /\bRESOURCE_EXHAUSTED\b/i },
  { label: 'quota_exceeded', re: /\bquota[\s_-]*exceeded\b/i },
  { label: 'exceeded_current_quota', re: /\bexceeded\s+your\s+(?:current\s+)?quota\b/i },
  { label: 'insufficient_quota', re: /\binsufficient[\s_-]*quota\b/i },
  { label: 'out_of_quota', re: /\bout\s+of\s+quota\b/i },
  { label: 'usage_limit_reached', re: /\busage\s+limit\s+(?:reached|exceeded)\b/i },
  { label: 'hit_your_limit', re: /\bhit\s+your\s+(?:usage\s+|5[- ]?hour\s+|weekly\s+|session\s+)?limit\b/i },
  { label: 'claude_window_limit', re: /\b(?:5[- ]?hour|weekly|claude(?:\s+ai)?)\s+(?:usage\s+)?limit(?:\s+(?:reached|exceeded))?\b/i },
  { label: 'model_capacity_exhausted', re: /\bmodel[\s_-]*capacity[\s_-]*exhausted\b/i },
];

const RATE_LIMIT_PATTERNS: readonly { label: string; re: RegExp }[] = [
  { label: 'http_429', re: /(?:http(?:\/[\d.]+)?\s+|status(?:code)?["']?\s*[:=]\s*|\berror\s+)429\b|\b429\b(?=[\s:_-]*(?:too\s+many|rate|quota|resource))/i },
  { label: 'standalone_429', re: /\b429\b/ },
  { label: 'too_many_requests', re: /\btoo\s+many\s+requests\b/i },
  { label: 'rate_limit', re: /\brate[\s_-]*limit(?:ed|s|ing)?\b/i },
  { label: 'overloaded_529', re: /\b(?:overloaded_error|api\s+is\s+overloaded|(?:http(?:\/[\d.]+)?\s+|status(?:code)?["']?\s*[:=]\s*|\berror\s+)529)\b/i },
];

const AGY_AUTH_ERROR_PATTERNS: readonly { label: string; re: RegExp }[] = [
  { label: 'please_sign_in', re: /\bplease\s+sign\s+in\b/i },
  { label: 'not_signed_in', re: /\bnot\s+(?:signed|logged)\s+in\b/i },
  { label: 'not_authenticated', re: /\b(?:not\s+authenticated|unauthenticated)\b/i },
  { label: 'auth_required', re: /\b(?:authentication|auth|login|sign[\s-]?in)\s+required\b/i },
  {
    label: 'interactive_sign_in',
    re: /\b(?:interactive\s+(?:sign[\s-]?in|login|auth)|open\s+(?:this\s+url|your\s+browser)\s+to\s+(?:sign\s+in|log\s+in|authenticate))\b/i,
  },
  { label: 'run_agy_login', re: /\brun\s+[`'"]?agy\s+(?:auth\s+)?login\b/i },
  { label: 'auth_token_expired', re: /\b(?:oauth|auth|access|refresh)\s+token\s+(?:expired|invalid|missing|revoked)\b/i },
  {
    label: 'keyring_unavailable',
    re: /\b(?:keyring|secret\s+service|gnome-keyring|keychain)\b.*\b(?:unavailable|locked|failed|not\s+found|cannot|dbus)\b/i,
  },
];

const THIRD_PARTY_MODEL_RE = /\b(claude|opus|sonnet|haiku|gpt|codex|openai|anthropic|3p|o1|o3)\b/i;
const GEMINI_NATIVE_MODEL_RE = /\b(gemini|flash|pro|neon|carbon|helium|hydrogen|orchestrator|heavy|light|fast)\b/i;

/** True when the whole text is a duration, so ids and hashes inside a log never count as one. */
function isPureDuration(text: string): boolean {
  if (text.length > MAX_PURE_DURATION_CHARS) return false;
  return text.replace(DURATION_PART_RE, ' ').replace(/\band\b|[\s,]/gi, '') === '';
}

export function parseResetsInMs(text: string): { durationMs: number; hint: string } | null {
  if (!text) return null;
  const prefixMatch = RESETS_IN_PREFIX_RE.exec(text);
  const trimmed = text.trim();
  const candidate = prefixMatch
    ? prefixMatch[1].trim()
    : (isPureDuration(trimmed) ? trimmed : '');
  if (!candidate) return null;

  let totalMs = 0;
  let matchedAny = false;
  DURATION_PART_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DURATION_PART_RE.exec(candidate)) !== null) {
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount < 0) continue;
    const unit = match[2].toLowerCase();
    matchedAny = true;
    if (unit === 'd' || unit.startsWith('day')) {
      totalMs += amount * 24 * 60 * 60_000;
    } else if (unit === 'h' || unit.startsWith('hr') || unit.startsWith('hour')) {
      totalMs += amount * 60 * 60_000;
    } else if (unit === 'm' || unit.startsWith('min')) {
      totalMs += amount * 60_000;
    } else if (unit === 's' || unit.startsWith('sec')) {
      totalMs += amount * 1_000;
    }
  }

  const rounded = Math.round(totalMs);
  if (!matchedAny || !Number.isSafeInteger(rounded) || rounded <= 0 || rounded > MAX_COOLDOWN_DURATION_MS) {
    return null;
  }

  return {
    durationMs: rounded,
    hint: prefixMatch ? prefixMatch[0].trim() : candidate,
  };
}

function collectErrorTextFromObjects(objects: readonly unknown[]): string {
  const parts: string[] = [];
  for (const obj of objects) {
    if (obj === null || obj === undefined) continue;
    if (typeof obj === 'string') {
      parts.push(obj);
      continue;
    }
    try {
      parts.push(JSON.stringify(obj));
    } catch {
      parts.push(String(obj));
    }
  }
  return parts.join('\n');
}

function pushErrorValueFragment(fragments: string[], value: unknown): void {
  if (typeof value === 'string') {
    fragments.push(value);
  } else if (value && typeof value === 'object') {
    fragments.push(JSON.stringify(value));
  }
}

function extractJsonFragments(rawText: string): string[] {
  const fragments: string[] = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{') && !line.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        pushErrorValueFragment(fragments, parsed.error);
        if (typeof parsed.message === 'string') fragments.push(parsed.message);
        if (typeof parsed.detail === 'string') fragments.push(parsed.detail);
        if (typeof parsed.status === 'string') fragments.push(parsed.status);
        if (typeof parsed.code === 'string' || typeof parsed.code === 'number') {
          fragments.push(String(parsed.code));
        }
        const cmd = parsed.command;
        if (cmd && typeof cmd === 'object' && !Array.isArray(cmd)) {
          const cmdRec = cmd as Record<string, unknown>;
          pushErrorValueFragment(fragments, cmdRec.error);
          if (typeof cmdRec.message === 'string') fragments.push(cmdRec.message);
          const cmdData = cmdRec.data;
          if (cmdData && typeof cmdData === 'object' && !Array.isArray(cmdData)) {
            pushErrorValueFragment(fragments, (cmdData as Record<string, unknown>).error);
          }
        }
      }
    } catch {
      // Plain-text line — handled via raw combined text.
    }
  }
  return fragments;
}

/**
 * Classifies headless/interactive authentication and keyring errors from agy CLI
 * so callers can fail fast without wasting retries or recording quota cooldowns.
 */
export function classifyAgyAuthError(
  input: AuthErrorClassificationInput,
): AuthErrorClassificationResult | null {
  const stdout = input.stdout ?? '';
  const stderr = input.stderr ?? '';
  const objectText = input.errorObjects ? collectErrorTextFromObjects(input.errorObjects) : '';
  const jsonFragments = [
    ...extractJsonFragments(stdout),
    ...extractJsonFragments(stderr),
  ].join('\n');
  const combined = [objectText, jsonFragments, stderr, stdout].filter(Boolean).join('\n');
  if (!combined.trim()) return null;

  const hit = AGY_AUTH_ERROR_PATTERNS.find((entry) => entry.re.test(combined));
  if (!hit) {
    return null;
  }

  return {
    matchedPattern: hit.label,
    detail: (stderr || stdout || objectText).trim().slice(0, 400),
  };
}

/**
 * Classifies structured JSON/NDJSON and plain-text errors into 429 rate-limit
 * or quota exhaustion cooldown signals (multi-CLI #63235 pattern).
 */
export function classifyQuotaOrRateLimitError(
  input: QuotaClassificationInput,
): QuotaClassificationResult | null {
  const nowMs = input.nowMs ?? Date.now();
  const stdout = input.stdout ?? '';
  const stderr = input.stderr ?? '';
  const objectText = input.errorObjects ? collectErrorTextFromObjects(input.errorObjects) : '';
  const jsonFragments = [
    ...extractJsonFragments(stdout),
    ...extractJsonFragments(stderr),
  ].join('\n');
  const combined = [objectText, jsonFragments, stderr, stdout].filter(Boolean).join('\n');
  if (!combined.trim()) return null;

  const quotaHit = QUOTA_EXHAUSTED_PATTERNS.find((entry) => entry.re.test(combined));
  const rateHit = RATE_LIMIT_PATTERNS.find((entry) => entry.re.test(combined));

  if (!quotaHit && !rateHit) {
    return null;
  }

  const parsedReset = parseResetsInMs(combined);
  if (quotaHit) {
    const fallbackMs = input.defaultQuotaCooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS;
    const durationMs = parsedReset?.durationMs ?? fallbackMs;
    return {
      reason: 'quota_exhausted',
      matchedPattern: quotaHit.label,
      cooldown: {
        groupId: input.groupId,
        provider: input.provider,
        reason: 'quota_exhausted',
        cooldownUntilMs: nowMs + durationMs,
        resetHint: parsedReset?.hint ?? null,
      },
    };
  }

  const fallbackMs = input.defaultRateLimitCooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS;
  const durationMs = Math.min(parsedReset?.durationMs ?? fallbackMs, MAX_RATE_LIMIT_COOLDOWN_MS);
  return {
    reason: '429_rate_limit',
    matchedPattern: rateHit!.label,
    cooldown: {
      groupId: input.groupId,
      provider: input.provider,
      reason: '429_rate_limit',
      cooldownUntilMs: nowMs + durationMs,
      resetHint: parsedReset?.hint ?? null,
    },
  };
}

export function resolveRelevantUsageBuckets(
  modelId?: string,
  groupId?: string,
  explicitBuckets?: readonly string[],
): AgyUsageBucketName[] {
  if (explicitBuckets && explicitBuckets.length > 0) {
    const valid = explicitBuckets.filter((b): b is AgyUsageBucketName =>
      (AGY_USAGE_BUCKETS as readonly string[]).includes(b),
    );
    if (valid.length > 0) {
      return [...new Set(valid)];
    }
  }

  const probe = `${modelId ?? ''} ${groupId ?? ''}`.trim();
  if (!probe) {
    return [...AGY_USAGE_BUCKETS];
  }
  // The plain agy group names no model and runs on Gemini, so an empty third-party quota must not block it.
  if (probe === 'agy-cli') {
    return ['gemini-5h', 'gemini-weekly'];
  }
  if (THIRD_PARTY_MODEL_RE.test(probe)) {
    return ['3p-5h', '3p-weekly'];
  }
  if (GEMINI_NATIVE_MODEL_RE.test(probe)) {
    return ['gemini-5h', 'gemini-weekly'];
  }
  return [...AGY_USAGE_BUCKETS];
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim().replace(/%$/, ''));
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

const NUMERIC_RESET_RE = /^[+-]?\d+(?:\.\d+)?$/;

function hasNonPositiveResetTime(rec: Record<string, unknown>): boolean {
  const candidates = [
    rec.reset_time,
    rec.resetTime,
    rec.resetAt,
    rec.reset_at,
    rec.resetAtMs,
    rec.reset_at_ms,
  ];
  for (const val of candidates) {
    if (val === undefined || val === null) continue;
    if (typeof val === 'number') {
      if (!Number.isFinite(val) || val <= 0) return true;
      continue;
    }
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed) continue;
      if (NUMERIC_RESET_RE.test(trimmed)) {
        const num = Number(trimmed);
        if (!Number.isFinite(num) || num <= 0) return true;
        continue;
      }
      const ts = Date.parse(trimmed);
      if (Number.isFinite(ts) && ts <= 0) return true;
      continue;
    }
    if (isPlainObject(val)) {
      const seconds = asFiniteNumber(val.seconds);
      if (seconds !== null && seconds <= 0) return true;
    }
  }
  return false;
}

function isValidResetMs(ms: number, nowMs: number): boolean {
  return Number.isSafeInteger(ms) && ms > 0 && ms <= nowMs + MAX_COOLDOWN_DURATION_MS;
}

function parseResetTimestampMs(rec: Record<string, unknown>, nowMs: number): {
  resetAtMs: number | null;
  resetHint: string | null;
} {
  const rawHint =
    (typeof rec.resetsIn === 'string' && rec.resetsIn.trim()) ||
    (typeof rec.resets_in === 'string' && rec.resets_in.trim()) ||
    (typeof rec.resetHint === 'string' && rec.resetHint.trim()) ||
    (typeof rec.reset_hint === 'string' && rec.reset_hint.trim()) ||
    (typeof rec.description === 'string' && rec.description.trim()) ||
    null;

  const rawResetAtMs = asFiniteNumber(rec.resetAtMs ?? rec.reset_at_ms);
  if (rawResetAtMs !== null && rawResetAtMs > 0) {
    const ms = Math.round(rawResetAtMs);
    if (isValidResetMs(ms, nowMs)) {
      return {
        resetAtMs: ms,
        resetHint: rawHint ?? new Date(ms).toISOString(),
      };
    }
  }

  const rawResetAt = rec.reset_time ?? rec.resetTime ?? rec.resetAt ?? rec.reset_at;
  if (typeof rawResetAt === 'number' && Number.isFinite(rawResetAt) && rawResetAt > 0) {
    const ms = Math.round(rawResetAt < 1e12 ? rawResetAt * 1000 : rawResetAt);
    if (isValidResetMs(ms, nowMs)) {
      return {
        resetAtMs: ms,
        resetHint: rawHint ?? new Date(ms).toISOString(),
      };
    }
  }
  if (typeof rawResetAt === 'string' && rawResetAt.trim()) {
    const trimmed = rawResetAt.trim();
    if (NUMERIC_RESET_RE.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        const ms = Math.round(num < 1e12 ? num * 1000 : num);
        if (isValidResetMs(ms, nowMs)) {
          return {
            resetAtMs: ms,
            resetHint: rawHint ?? new Date(ms).toISOString(),
          };
        }
      }
    } else {
      const ts = Date.parse(trimmed);
      if (Number.isFinite(ts) && ts > 0) {
        const ms = Math.round(ts);
        if (isValidResetMs(ms, nowMs)) {
          return {
            resetAtMs: ms,
            resetHint: rawHint ?? trimmed,
          };
        }
      }
    }
  }

  if (rawHint) {
    const parsed = parseResetsInMs(rawHint);
    if (parsed) {
      const ms = nowMs + parsed.durationMs;
      if (isValidResetMs(ms, nowMs)) {
        return {
          resetAtMs: ms,
          resetHint: parsed.hint,
        };
      }
    }
  }

  return { resetAtMs: null, resetHint: rawHint };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseBucketRecord(
  bucket: AgyUsageBucketName,
  raw: unknown,
  nowMs: number,
): AgyUsageBucketReading | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  if (hasNonPositiveResetTime(raw)) {
    return null;
  }
  const rec = raw;
  const remainingFractionRaw = asFiniteNumber(rec.remaining_fraction ?? rec.remainingFraction);
  const usedRaw = asFiniteNumber(
    rec.usedPercent ?? rec.usedPct ?? rec.used_pct ?? rec.used_percent ?? rec.used,
  );

  let remainingPercent: number;
  let usedPercent: number;

  if (remainingFractionRaw !== null) {
    remainingPercent = clampPercent(remainingFractionRaw * 100);
    usedPercent = clampPercent(usedRaw !== null ? usedRaw : 100 - remainingPercent);
  } else {
    const remainingRaw = asFiniteNumber(
      rec.remainingPercent ?? rec.remainingPct ?? rec.remaining_pct ?? rec.remaining_percent ?? rec.remaining,
    );
    if (remainingRaw === null && usedRaw === null) {
      return null;
    }
    remainingPercent = clampPercent(
      remainingRaw !== null ? remainingRaw : 100 - usedRaw!,
    );
    usedPercent = clampPercent(
      usedRaw !== null ? usedRaw : 100 - remainingRaw!,
    );
  }

  const { resetAtMs, resetHint } = parseResetTimestampMs(rec, nowMs);

  return {
    bucket,
    remainingPercent,
    usedPercent,
    resetHint,
    resetAtMs,
  };
}

export function evaluateAgyUsageJson(
  rawStdout: string,
  opts: {
    groupId: string;
    provider: string;
    modelId?: string;
    explicitBuckets?: readonly string[];
    minRemainingPercent?: number;
    nowMs?: number;
  },
): AgyUsageEvaluation {
  const nowMs = opts.nowMs ?? Date.now();
  const minRemainingPercent = opts.minRemainingPercent ?? 5;
  const maxUsedPercent = 100 - minRemainingPercent;

  const trimmed = rawStdout.trim();
  if (!trimmed) {
    throw new AdapterError('INVALID_JSON', 'agy usage --json returned empty stdout.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AdapterError('INVALID_JSON', `Failed to parse agy usage --json: ${msg}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AdapterError('INVALID_JSON', 'agy usage --json must return a JSON object.');
  }

  const root = parsed as Record<string, unknown>;
  const byName = new Map<AgyUsageBucketName, AgyUsageBucketReading>();

  const commandObj = isPlainObject(root.command) ? root.command : null;
  const commandData = commandObj && isPlainObject(commandObj.data) ? commandObj.data : null;
  const nestedGroups = commandData && Array.isArray(commandData.groups) ? commandData.groups : null;

  if (nestedGroups) {
    for (const group of nestedGroups) {
      if (!isPlainObject(group) || !Array.isArray(group.buckets)) continue;
      for (const item of group.buckets) {
        if (!isPlainObject(item)) continue;
        const rawName = String(item.id ?? item.bucket ?? item.name ?? '').trim().toLowerCase();
        if (!(AGY_USAGE_BUCKETS as readonly string[]).includes(rawName)) continue;
        const bucketName = rawName as AgyUsageBucketName;
        const reading = parseBucketRecord(bucketName, item, nowMs);
        if (reading) byName.set(bucketName, reading);
      }
    }
  } else {
    const bucketSource = root.buckets ?? root;
    if (Array.isArray(bucketSource)) {
      for (const item of bucketSource) {
        if (!isPlainObject(item)) continue;
        const rawName = String(item.bucket ?? item.name ?? item.id ?? '').trim().toLowerCase();
        if (!(AGY_USAGE_BUCKETS as readonly string[]).includes(rawName)) continue;
        const bucketName = rawName as AgyUsageBucketName;
        const reading = parseBucketRecord(bucketName, item, nowMs);
        if (reading) byName.set(bucketName, reading);
      }
    } else if (isPlainObject(bucketSource)) {
      for (const bucketName of AGY_USAGE_BUCKETS) {
        const reading = parseBucketRecord(bucketName, bucketSource[bucketName], nowMs);
        if (reading) byName.set(bucketName, reading);
      }
    }
  }

  const readings = AGY_USAGE_BUCKETS
    .map((name) => byName.get(name))
    .filter((item): item is AgyUsageBucketReading => item !== undefined);

  const checkedBuckets = resolveRelevantUsageBuckets(
    opts.modelId,
    opts.groupId,
    opts.explicitBuckets,
  );

  let blockedBucket: AgyUsageBucketReading | undefined;
  for (const name of checkedBuckets) {
    const reading = byName.get(name);
    if (!reading) continue;
    if (reading.remainingPercent <= minRemainingPercent || reading.usedPercent >= maxUsedPercent) {
      if (!blockedBucket || reading.remainingPercent < blockedBucket.remainingPercent) {
        blockedBucket = reading;
      }
    }
  }

  if (!blockedBucket) {
    return {
      ok: true,
      buckets: readings,
      checkedBuckets,
    };
  }

  const fallbackMs = blockedBucket.bucket.endsWith('-weekly')
    ? DEFAULT_WEEKLY_USAGE_COOLDOWN_MS
    : DEFAULT_5H_USAGE_COOLDOWN_MS;
  const cooldownUntilMs =
    blockedBucket.resetAtMs !== null && blockedBucket.resetAtMs > nowMs
      ? blockedBucket.resetAtMs
      : nowMs + fallbackMs;

  return {
    ok: false,
    buckets: readings,
    checkedBuckets,
    blockedBucket,
    cooldown: {
      groupId: opts.groupId,
      provider: opts.provider,
      reason: 'usage_threshold',
      cooldownUntilMs,
      resetHint: blockedBucket.resetHint,
      bucket: blockedBucket.bucket,
      remainingPercent: blockedBucket.remainingPercent,
      usedPercent: blockedBucket.usedPercent,
    },
  };
}
