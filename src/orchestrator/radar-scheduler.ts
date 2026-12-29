import { redactSecrets } from '../policy/redact.ts';
import type { AssistantStore } from '../store/sqlite-store.ts';
import { RADAR_LANG_RE } from './radar-localize.ts';

export const DEFAULT_RADAR_INTERVAL_HOURS = 72; // 3 days
export const DEFAULT_RADAR_CHECK_INTERVAL_SEC = 3600; // 1 hour
export const DEFAULT_RADAR_FORUM_NAME = 'radar';
export const DEFAULT_RADAR_MAX_ITEMS = 5;
export const DEFAULT_RADAR_SANDBOX_ENABLED = true;
export const DEFAULT_RADAR_SANDBOX_MAX_COUNT = 8;
export const DEFAULT_RADAR_SANDBOX_TTL_HOURS = 48;

export class RadarConfigError extends Error {
  readonly code = 'INVALID_ENV';

  constructor(message: string) {
    super(message);
    this.name = 'RadarConfigError';
  }
}

export interface RadarSchedulerConfig {
  enabled: boolean;
  intervalHours: number;
  intervalMs: number;
  checkIntervalSec: number;
  checkIntervalMs: number;
  forumName: string;
  forumChannelId?: string;
  fallbackChannelId?: string;
  configPath?: string;
  maxItems: number;
  /** Card language; unset follows the owner's Discord language. */
  lang?: string;
  sandboxEnabled: boolean;
  sandboxRoot?: string;
  sandboxMaxCount: number;
  sandboxTtlHours: number;
}

function parseBoolEnv(raw: string | undefined, defaultValue: boolean, key: string): boolean {
  const v = raw?.trim().toLowerCase();
  if (!v) return defaultValue;
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  throw new RadarConfigError(`${key} must be a boolean (true/false), got "${raw}".`);
}

function parseBoundedIntEnv(
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
  key: string,
): number {
  const v = raw?.trim();
  if (!v) return defaultValue;
  if (!/^\d+$/.test(v)) {
    throw new RadarConfigError(`${key} must be an integer between ${min} and ${max}, got "${v}".`);
  }
  const parsed = Number(v);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new RadarConfigError(`${key} must be an integer between ${min} and ${max}, got "${v}".`);
  }
  return parsed;
}

function parseOptionalSnowflake(raw: string | undefined, key: string): string | undefined {
  const v = raw?.trim();
  if (!v) return undefined;
  if (!/^\d{15,22}$/.test(v)) {
    throw new RadarConfigError(`${key} must be a 15-22 digit Discord snowflake, got "${v}".`);
  }
  return v;
}

export function parseRadarSchedulerConfig(
  env: Record<string, string | undefined>,
): RadarSchedulerConfig {
  const enabled = parseBoolEnv(env.THE_ASSISTANT_RADAR_ENABLED, true, 'THE_ASSISTANT_RADAR_ENABLED');
  const intervalHours = parseBoundedIntEnv(
    env.THE_ASSISTANT_RADAR_INTERVAL_HOURS,
    DEFAULT_RADAR_INTERVAL_HOURS,
    1,
    720,
    'THE_ASSISTANT_RADAR_INTERVAL_HOURS',
  );
  const checkIntervalSec = parseBoundedIntEnv(
    env.THE_ASSISTANT_RADAR_CHECK_INTERVAL_SEC,
    DEFAULT_RADAR_CHECK_INTERVAL_SEC,
    10,
    86_400,
    'THE_ASSISTANT_RADAR_CHECK_INTERVAL_SEC',
  );
  const maxItems = parseBoundedIntEnv(
    env.THE_ASSISTANT_RADAR_MAX_ITEMS,
    DEFAULT_RADAR_MAX_ITEMS,
    1,
    10,
    'THE_ASSISTANT_RADAR_MAX_ITEMS',
  );
  const forumName = env.THE_ASSISTANT_RADAR_FORUM_NAME?.trim() || DEFAULT_RADAR_FORUM_NAME;
  const forumChannelId = parseOptionalSnowflake(
    env.THE_ASSISTANT_RADAR_FORUM_ID,
    'THE_ASSISTANT_RADAR_FORUM_ID',
  );
  const fallbackChannelId = parseOptionalSnowflake(
    env.THE_ASSISTANT_RADAR_FALLBACK_CHANNEL_ID,
    'THE_ASSISTANT_RADAR_FALLBACK_CHANNEL_ID',
  );
  const configPath = env.THE_ASSISTANT_RADAR_CONFIG_PATH?.trim() || undefined;
  const lang = env.THE_ASSISTANT_RADAR_LANG?.trim() || undefined;
  if (lang && !RADAR_LANG_RE.test(lang)) {
    throw new RadarConfigError(`THE_ASSISTANT_RADAR_LANG must be a language tag such as vi, en or ja, got "${lang}".`);
  }
  const sandboxEnabled = parseBoolEnv(
    env.THE_ASSISTANT_RADAR_SANDBOX_ENABLED,
    DEFAULT_RADAR_SANDBOX_ENABLED,
    'THE_ASSISTANT_RADAR_SANDBOX_ENABLED',
  );
  const rawSandboxRoot = env.THE_ASSISTANT_RADAR_SANDBOX_ROOT?.trim() || undefined;
  if (rawSandboxRoot && (rawSandboxRoot.includes('\0') || rawSandboxRoot.split(/[/\\]+/).some((s) => s === '..'))) {
    throw new RadarConfigError('THE_ASSISTANT_RADAR_SANDBOX_ROOT must not contain NUL bytes or ".." segments.');
  }
  const sandboxMaxCount = parseBoundedIntEnv(
    env.THE_ASSISTANT_RADAR_SANDBOX_MAX_COUNT,
    DEFAULT_RADAR_SANDBOX_MAX_COUNT,
    1,
    50,
    'THE_ASSISTANT_RADAR_SANDBOX_MAX_COUNT',
  );
  const sandboxTtlHours = parseBoundedIntEnv(
    env.THE_ASSISTANT_RADAR_SANDBOX_TTL_HOURS,
    DEFAULT_RADAR_SANDBOX_TTL_HOURS,
    1,
    720,
    'THE_ASSISTANT_RADAR_SANDBOX_TTL_HOURS',
  );

  return {
    enabled,
    intervalHours,
    intervalMs: intervalHours * 3_600_000,
    checkIntervalSec,
    checkIntervalMs: checkIntervalSec * 1000,
    forumName,
    ...(forumChannelId ? { forumChannelId } : {}),
    ...(fallbackChannelId ? { fallbackChannelId } : {}),
    ...(configPath ? { configPath } : {}),
    maxItems,
    ...(lang ? { lang } : {}),
    sandboxEnabled,
    ...(rawSandboxRoot ? { sandboxRoot: rawSandboxRoot } : {}),
    sandboxMaxCount,
    sandboxTtlHours,
  };
}

export interface RadarTickResult {
  skipped: boolean;
  triggered: boolean;
  reason?: 'disabled' | 'in_flight' | 'not_due' | 'triggered' | 'error';
  lastScanMs?: number;
  nextDueMs?: number;
}

export interface HotRepoRadarSchedulerOptions {
  store: AssistantStore;
  config: RadarSchedulerConfig;
  onTriggerScan?: () => Promise<unknown>;
  /** Per-project mode: scan one due project per tick (returns false when none is due). Replaces the global schedule. */
  onProjectTick?: (nowMs: number) => Promise<boolean>;
  now?: () => number;
  onLog?: (level: 'info' | 'warn' | 'error', eventType: string, message: string) => void;
}

export class HotRepoRadarScheduler {
  private readonly store: AssistantStore;
  private readonly config: RadarSchedulerConfig;
  private readonly onTriggerScan?: () => Promise<unknown>;
  private readonly onProjectTick?: (nowMs: number) => Promise<boolean>;
  private readonly now: () => number;
  private readonly onLog: NonNullable<HotRepoRadarSchedulerOptions['onLog']>;

  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController | null = null;
  private inFlight: Promise<RadarTickResult> | null = null;

  constructor(options: HotRepoRadarSchedulerOptions) {
    this.store = options.store;
    this.config = options.config;
    this.onTriggerScan = options.onTriggerScan;
    this.onProjectTick = options.onProjectTick;
    this.now = options.now ?? (() => Date.now());
    this.onLog = options.onLog ?? (() => {});
  }

  start(): void {
    if (this.running || !this.config.enabled) return;
    this.running = true;
    this.abortController = new AbortController();
    this.scheduleNextTick();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.abortController) {
      this.abortController.abort();
    }
    if (this.inFlight) {
      try {
        await this.inFlight;
      } catch {
        // Swallow scan errors during shutdown so store closes cleanly.
      }
    }
    this.abortController = null;
  }

  tickOnce(nowMs?: number): Promise<RadarTickResult> {
    if (!this.config.enabled) {
      return Promise.resolve({ skipped: true, triggered: false, reason: 'disabled' });
    }
    if (this.inFlight) {
      return Promise.resolve({ skipped: true, triggered: false, reason: 'in_flight' });
    }

    const promise = this.executeTick(nowMs).finally(() => {
      this.inFlight = null;
    });
    this.inFlight = promise;
    return promise;
  }

  private scheduleNextTick(): void {
    if (!this.running) return;
    const timer = setTimeout(() => {
      this.timer = null;
      void this.runScheduledTick();
    }, this.config.checkIntervalMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.timer = timer;
  }

  private async runScheduledTick(): Promise<void> {
    try {
      await this.tickOnce();
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.onLog('error', 'radar_weekly_scan_error', `Weekly radar tick failed: ${msg}`);
    } finally {
      this.scheduleNextTick();
    }
  }

  private async executeTick(nowMs?: number): Promise<RadarTickResult> {
    const referenceNow = nowMs ?? this.now();
    if (this.onProjectTick) {
      const triggered = await this.onProjectTick(referenceNow);
      return { skipped: !triggered, triggered, reason: triggered ? 'triggered' : 'not_due' };
    }
    const lastScanMs = this.store.getRadarLastScanMs();
    const nextDueMs = lastScanMs > 0 ? lastScanMs + this.config.intervalMs : referenceNow;

    if (lastScanMs > 0 && referenceNow < nextDueMs) {
      return {
        skipped: true,
        triggered: false,
        reason: 'not_due',
        lastScanMs,
        nextDueMs,
      };
    }

    try {
      await this.onTriggerScan?.();
      const updatedLastScanMs = this.store.getRadarLastScanMs();
      return {
        skipped: false,
        triggered: true,
        reason: 'triggered',
        lastScanMs: updatedLastScanMs || referenceNow,
      };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.onLog('error', 'radar_weekly_scan_error', `Weekly hot-repo radar scan failed: ${msg}`);
      return {
        skipped: false,
        triggered: true,
        reason: 'error',
        lastScanMs,
      };
    }
  }
}
