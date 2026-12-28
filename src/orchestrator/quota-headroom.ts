/** Keeps a recent reading of the quota left per provider, so routing never waits for a CLI probe. */
export interface QuotaReading {
  bucket: string;
  remainingPercent: number;
}

export type QuotaSource = () => Promise<readonly QuotaReading[]>;

const REFRESH_AFTER_MS = 5 * 60_000;
const DROP_AFTER_MS = 30 * 60_000;

/** agy groups run Gemini models, so its third-party buckets do not count. */
export const isAgyNativeBucket = (bucket: string): boolean => bucket.startsWith('gemini-');
/** Skips limits that cover a single model, e.g. "Claude tuần (Opus)". */
export const isClaudeSharedBucket = (bucket: string): boolean => !/\((?!all models\))/i.test(bucket);

export class QuotaHeadroom {
  private readonly readings = new Map<string, { percent: number; atMs: number }>();
  private lastAttemptMs = Number.NEGATIVE_INFINITY;
  private pending: Promise<void> | null = null;
  private readonly sources: Readonly<Record<string, QuotaSource>>;
  private readonly nowFn: () => number;

  constructor(sources: Readonly<Record<string, QuotaSource>>, nowFn: () => number = Date.now) {
    this.sources = sources;
    this.nowFn = nowFn;
  }

  /** Latest readings, or undefined until at least two providers can be compared. */
  snapshot(): Record<string, number> | undefined {
    const now = this.nowFn();
    if (now - this.lastAttemptMs >= REFRESH_AFTER_MS) void this.refresh();
    const fresh = [...this.readings].filter(([, r]) => now - r.atMs < DROP_AFTER_MS);
    return fresh.length >= 2 ? Object.fromEntries(fresh.map(([p, r]) => [p, r.percent])) : undefined;
  }

  refresh(): Promise<void> {
    this.lastAttemptMs = this.nowFn();
    this.pending ??= Promise.all(
      Object.entries(this.sources).map(async ([provider, read]) => {
        try {
          const left = (await read()).map((r) => r.remainingPercent).filter(Number.isFinite);
          // The tightest window decides: a full weekly quota is no use when the 5h one is empty.
          if (left.length > 0) this.readings.set(provider, { percent: Math.max(0, Math.min(100, ...left)), atMs: this.nowFn() });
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
