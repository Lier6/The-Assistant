import type { ExpireHandoffCardInput, HitlNotifier } from '../discord/gateway.ts';
import { redactSecrets } from '../policy/redact.ts';
import type { AssistantStore } from '../store/sqlite-store.ts';
import type { TheAssistantOrchestrator } from './orchestrator.ts';

export const DEFAULT_HITL_TIMEOUT_SEC = 1800;
export const DEFAULT_HITL_SWEEP_INTERVAL_SEC = 30;
export const DEFAULT_HITL_SWEEP_BATCH_LIMIT = 25;

export class HitlSchedulerConfigError extends Error {
  readonly code = 'INVALID_ENV';

  constructor(message: string) {
    super(message);
    this.name = 'HitlSchedulerConfigError';
  }
}

export interface HitlSchedulerConfig {
  timeoutSec: number;
  timeoutMs: number;
  sweepIntervalSec: number;
  sweepIntervalMs: number;
}

function parsePositiveIntEnv(
  env: Record<string, string | undefined>,
  key: string,
  defaultValue: number,
): number {
  const raw = env[key]?.trim();
  if (!raw) return defaultValue;
  if (!/^\d+$/.test(raw)) {
    throw new HitlSchedulerConfigError(`${key} must be a positive integer >= 1, got "${raw}".`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new HitlSchedulerConfigError(`${key} must be a positive integer >= 1, got "${raw}".`);
  }
  return parsed;
}

export function parseHitlSchedulerConfig(
  env: Record<string, string | undefined>,
): HitlSchedulerConfig {
  const timeoutSec = parsePositiveIntEnv(
    env,
    'THE_ASSISTANT_HITL_TIMEOUT_SEC',
    DEFAULT_HITL_TIMEOUT_SEC,
  );
  const sweepIntervalSec = parsePositiveIntEnv(
    env,
    'THE_ASSISTANT_HITL_SWEEP_INTERVAL_SEC',
    DEFAULT_HITL_SWEEP_INTERVAL_SEC,
  );
  return {
    timeoutSec,
    timeoutMs: timeoutSec * 1000,
    sweepIntervalSec,
    sweepIntervalMs: sweepIntervalSec * 1000,
  };
}

export interface HitlSweepResult {
  skipped: boolean;
  scanned: number;
  expired: number;
  patched: number;
  patchFailed: number;
}

export interface HitlTimeoutSchedulerOptions {
  store: AssistantStore;
  orchestrator: TheAssistantOrchestrator;
  notifier?: HitlNotifier;
  timeoutMs: number;
  intervalMs: number;
  batchLimit?: number;
  now?: () => number;
  onLog?: (level: 'info' | 'warn' | 'error', eventType: string, message: string) => void;
  patchRetryOptions?: Pick<
    ExpireHandoffCardInput,
    'maxAttempts' | 'baseBackoffMs' | 'maxRetryAfterMs' | 'sleepImpl'
  >;
}

export class HitlTimeoutScheduler {
  private readonly store: AssistantStore;
  private readonly orchestrator: TheAssistantOrchestrator;
  private readonly notifier?: HitlNotifier;
  private readonly timeoutMs: number;
  private readonly intervalMs: number;
  private readonly batchLimit: number;
  private readonly now: () => number;
  private readonly onLog: NonNullable<HitlTimeoutSchedulerOptions['onLog']>;
  private readonly patchRetryOptions?: HitlTimeoutSchedulerOptions['patchRetryOptions'];

  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController | null = null;
  private inFlight: Promise<HitlSweepResult> | null = null;

  constructor(options: HitlTimeoutSchedulerOptions) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 1) {
      throw new Error(`timeoutMs must be >= 1, got ${String(options.timeoutMs)}`);
    }
    if (!Number.isFinite(options.intervalMs) || options.intervalMs < 1) {
      throw new Error(`intervalMs must be >= 1, got ${String(options.intervalMs)}`);
    }
    const batchLimit = options.batchLimit ?? DEFAULT_HITL_SWEEP_BATCH_LIMIT;
    if (!Number.isInteger(batchLimit) || batchLimit < 1) {
      throw new Error(`batchLimit must be a positive integer, got ${String(batchLimit)}`);
    }

    this.store = options.store;
    this.orchestrator = options.orchestrator;
    this.notifier = options.notifier;
    this.timeoutMs = options.timeoutMs;
    this.intervalMs = options.intervalMs;
    this.batchLimit = batchLimit;
    this.now = options.now ?? (() => Date.now());
    this.onLog = options.onLog ?? (() => {});
    this.patchRetryOptions = options.patchRetryOptions;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abortController = new AbortController();
    // Run an immediate sweep on startup to clear overdue items accumulated during downtime/restart.
    void this.runScheduledTick();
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
        // Swallow sweep errors during shutdown so caller proceeds to close store cleanly.
      }
    }
    this.abortController = null;
  }

  sweepOnce(nowMs?: number): Promise<HitlSweepResult> {
    if (this.inFlight) {
      return Promise.resolve({
        skipped: true,
        scanned: 0,
        expired: 0,
        patched: 0,
        patchFailed: 0,
      });
    }

    const promise = this.executeSweep(nowMs).finally(() => {
      this.inFlight = null;
    });
    this.inFlight = promise;
    return promise;
  }

  private async runScheduledTick(): Promise<void> {
    try {
      await this.sweepOnce();
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.onLog('error', 'hitl_sweep_error', `HITL timeout sweep failed: ${msg}`);
    } finally {
      if (this.running) {
        const timer = setTimeout(() => {
          this.timer = null;
          void this.runScheduledTick();
        }, this.intervalMs);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
        this.timer = timer;
      }
    }
  }

  private async executeSweep(nowMs?: number): Promise<HitlSweepResult> {
    const referenceNow = nowMs ?? this.now();
    const cutoffIso = new Date(referenceNow - this.timeoutMs).toISOString();
    const overdue = this.store.listExpiredPendingHitl(cutoffIso, this.batchLimit);

    let expired = 0;
    let patched = 0;
    let patchFailed = 0;

    for (const item of overdue) {
      if (this.abortController?.signal.aborted) {
        break;
      }

      const exp = this.orchestrator.expireHitlItem(item.id, 'HITL request expired (timeout)');
      if (!exp) {
        // Another actor (e.g. Discord button click) resolved this item first.
        continue;
      }
      expired++;

      if (!exp.discordChannelId || !exp.discordMessageId || !this.notifier?.expireHandoffCard) {
        continue;
      }

      let originalEmbed: ExpireHandoffCardInput['originalEmbed'];
      try {
        const run = this.store.getRun(exp.runId);
        const handoffs = this.store.listHandoffs(exp.runId);
        const handoff = (exp.handoffId ? handoffs.find((h) => h.id === exp.handoffId) : undefined)
          ?? (handoffs.length > 0 ? handoffs[handoffs.length - 1] : undefined);
        if (run || handoff) {
          const payload = handoff?.payload && typeof handoff.payload === 'object'
            ? (handoff.payload as { verifyStatus?: unknown })
            : undefined;
          const verifyStatus = typeof payload?.verifyStatus === 'string' && payload.verifyStatus.trim()
            ? payload.verifyStatus.trim()
            : 'UNKNOWN';
          const reasonText = handoff && handoff.reasons.length > 0
            ? handoff.reasons.map((r) => `- ${r}`).join('\n')
            : exp.reason;
          originalEmbed = {
            ...(run?.taskTitle ? { title: `[HITL ${handoff?.riskLevel ?? 'HIGH'}] ${run.taskTitle}` } : {}),
            ...(handoff?.summary ? { description: handoff.summary } : {}),
            fields: [
              { name: 'Run ID', value: exp.runId, inline: true },
              { name: 'Verify', value: verifyStatus, inline: true },
              ...(run ? [{ name: 'Errors', value: String(run.consecutiveErrors), inline: true }] : []),
              { name: 'Reasons', value: reasonText || 'No policy flags' },
            ],
          };
        }
      } catch {
        // Non-fatal: still expire the card even if context reconstruction fails.
      }

      try {
        const outcome = await this.notifier.expireHandoffCard({
          channelId: exp.discordChannelId,
          messageId: exp.discordMessageId,
          hitlId: exp.id,
          note: 'HITL request expired (timeout).',
          ...(originalEmbed ? { originalEmbed } : {}),
          ...(this.abortController ? { signal: this.abortController.signal } : {}),
          ...this.patchRetryOptions,
        });
        if (outcome.ok) {
          patched++;
        } else if (outcome.kind !== 'aborted') {
          patchFailed++;
          this.onLog(
            'warn',
            'hitl_expire_patch_incomplete',
            `Card PATCH for ${exp.id} ended with ${outcome.kind} after ${outcome.attempts} attempt(s): ${redactSecrets(outcome.error)}`,
          );
        }
      } catch (err) {
        patchFailed++;
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        this.onLog('error', 'hitl_expire_patch_error', `Unexpected PATCH error for ${exp.id}: ${msg}`);
      }
    }

    return {
      skipped: false,
      scanned: overdue.length,
      expired,
      patched,
      patchFailed,
    };
  }
}
