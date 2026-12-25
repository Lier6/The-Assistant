import crypto from 'node:crypto';
import type { HitlButtonAction } from './cards.ts';
import type { DiscordConfig } from './config.ts';
import {
  DiscordGatewayClient,
  type DiscordGatewayClientOptions,
  type FetchLike,
  type HitlDecisionEvent,
  type WebSocketFactory,
} from './gateway.ts';

export interface SmokeHitlOptions {
  config: DiscordConfig;
  timeoutMs?: number;
  readyTimeoutMs?: number;
  hitlId?: string;
  runId?: string;
  webSocketFactory?: WebSocketFactory;
  fetchImpl?: FetchLike;
  onLog?: DiscordGatewayClientOptions['onLog'];
  signal?: AbortSignal;
}

export interface SmokeHitlResolvedResult {
  ok: true;
  status: 'resolved';
  hitlId: string;
  runId: string;
  channelId: string;
  messageId: string;
  action: HitlButtonAction;
  decision: 'approved' | 'rejected' | 'paused';
  userId: string;
  username?: string;
  elapsedMs: number;
}

export interface SmokeHitlTimeoutResult {
  ok: false;
  status: 'timeout';
  hitlId: string;
  runId: string;
  channelId: string;
  messageId: string;
  timeoutMs: number;
  error: {
    code: 'SMOKE_HITL_TIMEOUT';
    message: string;
  };
}

export type SmokeHitlResult = SmokeHitlResolvedResult | SmokeHitlTimeoutResult;

function actionToDecision(action: HitlButtonAction): 'approved' | 'rejected' | 'paused' {
  if (action === 'approve') return 'approved';
  if (action === 'reject') return 'rejected';
  return 'paused';
}

export async function runSmokeHitl(options: SmokeHitlOptions): Promise<SmokeHitlResult> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`timeoutMs must be a positive finite number, got ${String(timeoutMs)}.`);
  }

  const readyTimeoutMs = options.readyTimeoutMs ?? Math.min(15_000, timeoutMs);
  if (!Number.isFinite(readyTimeoutMs) || readyTimeoutMs <= 0) {
    throw new Error(
      `readyTimeoutMs must be a positive finite number, got ${String(readyTimeoutMs)}.`,
    );
  }

  const hitlId = options.hitlId ?? `smoke_${crypto.randomBytes(6).toString('hex')}`;
  const runId = options.runId ?? `smoke_run_${crypto.randomBytes(4).toString('hex')}`;

  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  let decisionTimer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;
  let accepted = false;

  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  let resolveDecision!: (value: {
    event: HitlDecisionEvent;
    decision: 'approved' | 'rejected' | 'paused';
  }) => void;
  let rejectDecision!: (err: Error) => void;
  const decisionPromise = new Promise<{
    event: HitlDecisionEvent;
    decision: 'approved' | 'rejected' | 'paused';
  }>((resolve, reject) => {
    resolveDecision = resolve;
    rejectDecision = reject;
  });

  // Prevent unhandled rejection if readyPromise fails before decisionPromise is awaited.
  decisionPromise.catch(() => {});

  const gateway = new DiscordGatewayClient({
    config: options.config,
    webSocketFactory: options.webSocketFactory,
    fetchImpl: options.fetchImpl,
    onLog: options.onLog,
    onReady: () => {
      resolveReady();
    },
    onHitlDecision: (event) => {
      if (event.hitlId !== hitlId) {
        return { accepted: false, reason: 'Not the active smoke-hitl card.' };
      }
      if (accepted) {
        return { accepted: false, reason: 'Smoke HITL already resolved.' };
      }
      accepted = true;
      return { accepted: true, decision: actionToDecision(event.action) };
    },
    onHitlResolved: (event, outcome) => {
      if (event.hitlId === hitlId && outcome.accepted && outcome.decision) {
        resolveDecision({ event, decision: outcome.decision });
      }
    },
  });

  if (options.signal) {
    if (options.signal.aborted) {
      throw new Error('smoke-hitl aborted before connecting.');
    }
    abortListener = () => {
      const err = new Error('smoke-hitl aborted by signal.');
      rejectReady(err);
      rejectDecision(err);
    };
    options.signal.addEventListener('abort', abortListener, { once: true });
  }

  try {
    gateway.connect();

    await Promise.race([
      readyPromise,
      new Promise<never>((_, reject) => {
        readyTimer = setTimeout(() => {
          reject(new Error(`Timed out waiting for Discord Gateway READY after ${readyTimeoutMs}ms.`));
        }, readyTimeoutMs);
        if (typeof readyTimer.unref === 'function') {
          readyTimer.unref();
        }
      }),
    ]);

    if (readyTimer) {
      clearTimeout(readyTimer);
      readyTimer = undefined;
    }

    const sent = await gateway.sendHandoffCard({
      hitlId,
      runId,
      taskTitle: 'Discord HITL Smoke Test',
      riskLevel: 'HIGH',
      summary: 'Click Approve, Reject, or Pause to verify outbound Gateway HITL round-trip.',
      reasons: ['Manual smoke-hitl verification'],
      consecutiveErrors: 0,
      verifyStatus: 'SMOKE',
    });

    options.onLog?.(
      'info',
      'smoke_hitl_sent',
      `Sent smoke-hitl card (hitlId=${hitlId}, messageId=${sent.messageId}). Waiting up to ${timeoutMs}ms...`,
    );

    const sentAt = Date.now();
    const outcome = await Promise.race([
      decisionPromise.then((resolved) => ({ kind: 'resolved' as const, resolved })),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        decisionTimer = setTimeout(() => {
          resolve({ kind: 'timeout' });
        }, timeoutMs);
        if (typeof decisionTimer.unref === 'function') {
          decisionTimer.unref();
        }
      }),
    ]);

    if (outcome.kind === 'timeout') {
      return {
        ok: false,
        status: 'timeout',
        hitlId,
        runId,
        channelId: sent.channelId,
        messageId: sent.messageId,
        timeoutMs,
        error: {
          code: 'SMOKE_HITL_TIMEOUT',
          message: `No HITL button click received within ${timeoutMs}ms.`,
        },
      };
    }

    return {
      ok: true,
      status: 'resolved',
      hitlId,
      runId,
      channelId: sent.channelId,
      messageId: sent.messageId,
      action: outcome.resolved.event.action,
      decision: outcome.resolved.decision,
      userId: outcome.resolved.event.userId,
      ...(outcome.resolved.event.username ? { username: outcome.resolved.event.username } : {}),
      elapsedMs: Date.now() - sentAt,
    };
  } finally {
    if (readyTimer) clearTimeout(readyTimer);
    if (decisionTimer) clearTimeout(decisionTimer);
    if (options.signal && abortListener) {
      options.signal.removeEventListener('abort', abortListener);
    }
    gateway.disconnect();
  }
}
