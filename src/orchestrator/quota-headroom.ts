/** Keeps a recent reading of the quota left per provider, so routing never waits for a CLI probe. */
export interface QuotaReading {
  bucket: string;
  remainingPercent: number;
  resetAtMs?: number | null;
}

export type QuotaSource = () => Promise<readonly QuotaReading[]>;

const REFRESH_AFTER_MS = 5 * 60_000;
const DROP_AFTER_MS = 30 * 60_000;
const WEEK_MS = 7 * 24 * 3_600_000;
/** The core sends work elsewhere below this, so quota that really is this low is passed on unchanged. */
const LOW_PERCENT = 20;
/** Lowest score a provider gets only for having less weekly quota to spare than another one. */
const MIN_PACED_PERCENT = 25;

/** agy groups run Gemini models, so its third-party buckets do not count. */
export const isAgyNativeBucket = (bucket: string): boolean => bucket.startsWith('gemini-');
/** Skips limits that cover a single model, e.g. "Claude tuần (Opus)". */
export const isClaudeSharedBucket = (bucket: string): boolean => !/\((?!all models\))/i.test(bucket);

const isWeekly = (r: QuotaReading): boolean => /weekly|tuần/i.test(r.bucket);
const tightest = (list: readonly QuotaReading[]): number =>
  Math.max(0, Math.min(100, ...list.map((r) => r.remainingPercent)));

/** Weekly quota left relative to the time left: 1 is on pace, 3 means most of it would expire unused. */
function weeklyPace(readings: readonly QuotaReading[], nowMs: number): number | undefined {
  const paces = readings
    .filter((r) => isWeekly(r) && r.resetAtMs != null && r.resetAtMs > nowMs)
    .map((r) => r.remainingPercent / 100 / Math.min(1, Math.max(0.02, (r.resetAtMs! - nowMs) / WEEK_MS)));
  return paces.length > 0 ? Math.min(...paces) : undefined;
}

export class QuotaHeadroom {
  private readonly readings = new Map<string, { list: readonly QuotaReading[]; atMs: number }>();
  private lastAttemptMs = Number.NEGATIVE_INFINITY;
  private pending: Promise<void> | null = null;
  private readonly sources: Readonly<Record<string, QuotaSource>>;
  private readonly nowFn: () => number;

  constructor(sources: Readonly<Record<string, QuotaSource>>, nowFn: () => number = Date.now) {
    this.sources = sources;
    this.nowFn = nowFn;
  }

  /**
   * Quota to spare per provider (0-100), or undefined until at least two providers can be compared.
   * Weekly quota is weighed against its reset, so what expires tomorrow is spent before what lasts all week.
   */
  snapshot(): Record<string, number> | undefined {
    const now = this.nowFn();
    if (now - this.lastAttemptMs >= REFRESH_AFTER_MS) void this.refresh();
    const fresh = [...this.readings].filter(([, r]) => now - r.atMs < DROP_AFTER_MS);
    if (fresh.length < 2) return undefined;
    const paces = fresh.map(([, r]) => weeklyPace(r.list, now));
    // Comparing a pace with a plain percentage would be meaningless.
    const best = paces.every((p) => p !== undefined) ? Math.max(...(paces as number[])) : 0;
    return Object.fromEntries(fresh.map(([provider, { list }], i) => {
      const left = tightest(list);
      if (best <= 0 || left < LOW_PERCENT) return [provider, left];
      const paced = Math.max(MIN_PACED_PERCENT, (100 * paces[i]!) / best);
      return [provider, Math.min(paced, tightest(list.filter((r) => !isWeekly(r))))];
    }));
  }

  refresh(): Promise<void> {
    this.lastAttemptMs = this.nowFn();
    this.pending ??= Promise.all(
      Object.entries(this.sources).map(async ([provider, read]) => {
        try {
          const list = (await read()).filter((r) => Number.isFinite(r.remainingPercent));
          if (list.length > 0) this.readings.set(provider, { list, atMs: this.nowFn() });
        } catch {
          // Keep the previous reading until it is too old.
        }
      }),
    ).then(() => {
      this.pending = null;
    });
    return this.pending;
  }
}
