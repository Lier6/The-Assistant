import fs from 'node:fs';
import path from 'node:path';
import type { CoreCliAdapter, CoreLearningRecordInput } from '../adapters/core-cli-adapter.ts';
import {
  AdapterError,
  type WorkerUsage,
  type WorkerAdapter,
  type WorkerHandoff,
  type WorkerTaskInput,
} from '../adapters/types.ts';
import type {
  HitlDecisionEvent,
  HitlDecisionOutcome,
  HitlNotifier,
} from '../discord/gateway.ts';
import {
  LessonValidationError,
  extractHandoffLessons,
  validateLessonProposal,
} from '../context/lesson-validator.ts';
import type { PolicyGate } from '../policy/policy-gate.ts';
import { redactSecrets } from '../policy/redact.ts';
import type { AssistantStore } from '../store/sqlite-store.ts';
import { TRUSTED_HEADER, wrapWorkerPrompt } from './prompt-envelope.ts';
import { resolveRunOrigin } from './project-origin.ts';
import { DefaultHandoffReviewer, type HandoffReviewer } from './reviewer.ts';

export const MAX_LESSONS_PER_SESSION = 2;

export interface SessionLearningResult {
  recorded: Array<Record<string, unknown>>;
  newlySavedCount: number;
  verifiedSavedCount: number;
  duplicateCount: number;
  rejectedCount: number;
  skippedCount: number;
  recordedIds: string[];
  totalRecordedForRun: number;
  cap: number;
}

export interface RecordSessionLessonsOptions {
  verifyStatus?: WorkerHandoff['verifyStatus'];
  hitlApproved?: boolean;
  projectScope?: string;
  /** Project the run belongs to; saved with each lesson so skill proposals know their source. */
  projectId?: string;
}

export interface OrchestratorOptions {
  store: AssistantStore;
  policyGate: PolicyGate;
  hitlNotifier: HitlNotifier;
  reviewer?: HandoffReviewer;
  coreAdapter?: CoreCliAdapter;
  logDir?: string;
  onHitlStateChange?: (
    runId: string,
    state: 'approved' | 'rejected' | 'paused' | 'expired',
    note?: string,
  ) => void;
}

export type StepOutcome =
  | {
      outcome: 'auto_approved';
      riskLevel: 'LOW';
      handoffId: string;
      consecutiveErrors: 0;
      reasons: string[];
      summary?: string;
      reply?: string;
      verifyFailed?: boolean;
      habitProposals?: string[];
      memoryProposals?: string[];
      usedNotes?: string[];
      proposedLessons?: CoreLearningRecordInput[];
      learning?: {
        newlySavedCount: number;
        verifiedSavedCount: number;
        recordedIds: string[];
      };
      conversationId?: string;
      resolvedModel?: string;
      modelResolutionSource?: string;
    }
  | {
      outcome: 'hitl_required';
      riskLevel: 'HIGH';
      handoffId: string;
      hitlId: string;
      consecutiveErrors: number;
      reasons: string[];
      notified: boolean;
      summary?: string;
      reply?: string;
      error?: string;
      conversationId?: string;
      resolvedModel?: string;
      modelResolutionSource?: string;
    }
  | {
      outcome: 'step_failed';
      handoffId: string;
      consecutiveErrors: number;
      canRetry: true;
      error: string;
    }
  | {
      outcome: 'cancelled';
      reason: string;
    };

export class TheAssistantOrchestrator {
  private readonly store: AssistantStore;
  private readonly policyGate: PolicyGate;
  private readonly hitlNotifier: HitlNotifier;
  private readonly reviewer: HandoffReviewer;
  private readonly coreAdapter?: CoreCliAdapter;
  private readonly logDir?: string;
  private readonly onHitlStateChange?: OrchestratorOptions['onHitlStateChange'];

  constructor(options: OrchestratorOptions) {
    this.store = options.store;
    this.policyGate = options.policyGate;
    this.hitlNotifier = options.hitlNotifier;
    this.reviewer = options.reviewer ?? new DefaultHandoffReviewer();
    this.coreAdapter = options.coreAdapter;
    this.logDir = options.logDir;
    this.onHitlStateChange = options.onHitlStateChange;
  }

  async runStep(input: {
    /** Called whenever the worker reports token usage, on success and on failure. */
    onUsage?: (usage: WorkerUsage, worker: string) => void;
    runId: string;
    worker: WorkerAdapter;
    task: WorkerTaskInput;
    signal?: AbortSignal;
    notifyChannelId?: string;
    deferLessonPersistence?: boolean;
    /** Nobody asked for this run, so it fails where another would wait for approval. */
    unattended?: boolean;
    getWorktreeCardInfo?: () => Promise<{
      branch: string;
      aheadCommits: number;
      dirty: boolean;
      untrackedCount?: number;
      diffStat: string;
    } | null>;
  }): Promise<StepOutcome> {
    const run = this.store.getRun(input.runId);
    if (!run) {
      throw new Error(`Run not found: ${input.runId}`);
    }

    const effectiveSignal = input.signal ?? input.task.signal;
    if (effectiveSignal?.aborted) {
      const reason = 'Step aborted before execution.';
      this.store.updateRunStatus(run.id, 'cancelled', reason);
      this.logEvent(run.id, 'info', 'step_cancelled', reason);
      return { outcome: 'cancelled', reason };
    }

    this.store.updateRunStatus(run.id, 'running');
    this.logEvent(run.id, 'info', 'step_started', `Executing step with ${input.worker.name}`);

    const shouldWrapPrompt =
      input.task.skipPromptEnvelope !== true &&
      input.worker.name !== 'the-core-cli' &&
      !input.task.prompt.trimStart().startsWith(TRUSTED_HEADER);

    const preparedTask: WorkerTaskInput = shouldWrapPrompt
      ? {
          ...input.task,
          ...(effectiveSignal ? { signal: effectiveSignal } : {}),
          // Adapters wrap on their own too; mark this prompt as already enveloped.
          skipPromptEnvelope: true,
          prompt: wrapWorkerPrompt({
            runId: run.id,
            taskInstruction: input.task.prompt,
            allowedMode: input.task.mode ?? 'plan',
            worktreeBranch: input.task.worktreeBranch,
            contextBlock: input.task.contextBlock,
            conversational: input.task.conversational,
            untrustedInputs: input.task.untrustedInputs,
          }),
        }
      : {
          ...input.task,
          ...(effectiveSignal ? { signal: effectiveSignal } : {}),
        };

    let executionResult;
    try {
      executionResult = await input.worker.execute(preparedTask);
      if (executionResult.usage) input.onUsage?.(executionResult.usage, input.worker.name);
    } catch (err) {
      if (err instanceof AdapterError && err.usage) input.onUsage?.(err.usage, input.worker.name);
      const isCancelled =
        (err instanceof AdapterError && err.code === 'CANCELLED')
        || (err instanceof Error && err.name === 'AbortError')
        || effectiveSignal?.aborted === true;
      if (isCancelled) {
        const reason = redactSecrets(
          err instanceof Error && err.message ? err.message : 'Step cancelled by AbortSignal.',
        );
        this.store.updateRunStatus(run.id, 'cancelled', reason);
        this.logEvent(run.id, 'info', 'step_cancelled', `Step cancelled: ${reason}`);
        return { outcome: 'cancelled', reason };
      }

      if (err instanceof AdapterError && err.cooldown) {
        this.store.setCooldown({
          groupId: err.cooldown.groupId,
          provider: err.cooldown.provider,
          reason: err.cooldown.reason,
          cooldownUntilMs: err.cooldown.cooldownUntilMs,
          resetHint: err.cooldown.resetHint,
        });
        this.logEvent(
          run.id,
          'warn',
          'group_cooldown_recorded',
          `Cooldown recorded for group "${err.cooldown.groupId}" (${err.cooldown.reason}).`,
        );
      }
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      const consecutiveErrors = this.store.incrementConsecutiveErrors(run.id, errMsg);
      const policy = this.policyGate.evaluate({ handoff: null, consecutiveErrors });
      const askOwner = consecutiveErrors >= this.policyGate.maxConsecutiveErrors && !input.unattended;

      const handoffRecord = this.store.recordHandoff({
        runId: run.id,
        summary: `Worker execution error: ${errMsg}`,
        riskLevel: policy.riskLevel,
        decision: askOwner ? 'hitl_required' : 'step_failed',
        reasons: policy.reasons,
        payload: { error: errMsg, worker: input.worker.name },
      });

      if (askOwner) {
        const hitlItem = this.store.enqueueHitl({
          runId: run.id,
          handoffId: handoffRecord.id,
          reason: `Consecutive errors ${consecutiveErrors}/${this.policyGate.maxConsecutiveErrors}: ${errMsg}`,
        });
        this.store.updateRunStatus(run.id, 'waiting_hitl', errMsg);
        const worktreeInfo = await this.resolveWorktreeCardInfoSafe(input.getWorktreeCardInfo);
        const notified = await this.notifyHitlSafe({
          hitlId: hitlItem.id,
          runId: run.id,
          taskTitle: run.taskTitle,
          riskLevel: 'HIGH',
          summary: `Worker failed ${consecutiveErrors} consecutive times: ${errMsg}`,
          reasons: policy.reasons,
          consecutiveErrors,
          verifyStatus: 'FAIL',
          ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
        }, input.notifyChannelId);
        this.logEvent(
          run.id,
          'warn',
          'hitl_enqueued_errors',
          `Paused for HITL after ${consecutiveErrors} consecutive errors (notified=${String(notified)}).`,
        );
        return {
          outcome: 'hitl_required',
          riskLevel: 'HIGH',
          handoffId: handoffRecord.id,
          hitlId: hitlItem.id,
          consecutiveErrors,
          reasons: policy.reasons,
          notified,
          error: errMsg,
        };
      }

      this.store.updateRunStatus(run.id, 'failed', errMsg);
      this.logEvent(
        run.id,
        'error',
        'step_failed',
        `Step failed (${consecutiveErrors}/${this.policyGate.maxConsecutiveErrors}): ${errMsg}`,
      );
      return {
        outcome: 'step_failed',
        handoffId: handoffRecord.id,
        consecutiveErrors,
        canRetry: true,
        error: errMsg,
      };
    }

    if (effectiveSignal?.aborted) {
      const reason = 'Step cancelled during execution.';
      this.store.updateRunStatus(run.id, 'cancelled', reason);
      this.logEvent(run.id, 'info', 'step_cancelled', reason);
      return { outcome: 'cancelled', reason };
    }

    const { handoff } = executionResult;
    let consecutiveErrors = this.store.getRun(run.id)?.consecutiveErrors ?? 0;

    if (handoff.status === 'error') {
      consecutiveErrors = this.store.incrementConsecutiveErrors(
        run.id,
        handoff.verifySummary ?? handoff.summary,
      );
    }

    const reviewerVerdict = await this.reviewer.review(handoff);
    const policy = this.policyGate.evaluate({
      handoff,
      consecutiveErrors,
      reviewerVerdict,
    });

    if (policy.decision === 'AUTO_APPROVE') {
      this.store.resetConsecutiveErrors(run.id);
      const handoffRecord = this.store.recordHandoff({
        runId: run.id,
        summary: handoff.summary,
        riskLevel: 'LOW',
        decision: 'auto_approved',
        reasons: [],
        payload: handoff,
      });
      this.store.updateRunStatus(run.id, handoff.done ? 'completed' : 'approved', null);
      this.logEvent(run.id, 'info', 'step_auto_approved', `Auto-approved LOW risk handoff ${handoffRecord.id}`);
      const verifyFailed = handoff.verifyStatus === 'FAIL';
      if (verifyFailed) {
        this.logEvent(run.id, 'warn', 'verify_failed_no_hitl', 'Worker reported verifyStatus=FAIL; warned without HITL card.');
      }
      const warnings = [
        ...(handoff.status === 'blocked'
          ? ['⚠️ **Chưa xong (blocked)**: còn bước worker không được phép chạy, xem bên dưới.']
          : []),
        ...(verifyFailed ? ['⚠️ **Verify FAIL**: test/build chưa đạt, hãy kiểm tra trước khi dùng kết quả.'] : []),
      ];
      const reply = warnings.length > 0
        ? `${warnings.join('\n')}\n\n${handoff.reply ?? handoff.summary}`
        : handoff.reply;
      const handoffLessons = extractHandoffLessons(handoff);
      let learningSummary:
        | { newlySavedCount: number; verifiedSavedCount: number; recordedIds: string[] }
        | undefined;
      if (!input.deferLessonPersistence && this.coreAdapter && handoffLessons.length > 0) {
        try {
          const origin = resolveRunOrigin(this.store, run.id, input.task.cwd);
          const learningRes = await this.recordSessionLessons(run.id, handoffLessons, {
            verifyStatus: handoff.verifyStatus,
            ...(origin.scope ? { projectScope: origin.scope } : {}),
            ...(origin.project ? { projectId: origin.project.id } : {}),
          });
          learningSummary = {
            newlySavedCount: learningRes.newlySavedCount,
            verifiedSavedCount: learningRes.verifiedSavedCount,
            recordedIds: learningRes.recordedIds,
          };
        } catch (err) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err));
          this.logEvent(run.id, 'warn', 'session_lesson_record_failed', `Failed to record lessons: ${msg}`);
        }
      }
      return {
        outcome: 'auto_approved',
        riskLevel: 'LOW',
        handoffId: handoffRecord.id,
        consecutiveErrors: 0,
        reasons: [],
        summary: handoff.summary,
        ...(reply ? { reply } : {}),
        ...(verifyFailed ? { verifyFailed } : {}),
        ...(handoff.habitProposals && handoff.habitProposals.length > 0
          ? { habitProposals: handoff.habitProposals }
          : {}),
        ...(handoff.memoryProposals && handoff.memoryProposals.length > 0
          ? { memoryProposals: handoff.memoryProposals }
          : {}),
        ...(handoff.usedNotes ? { usedNotes: handoff.usedNotes } : {}),
        ...(input.deferLessonPersistence && handoffLessons.length > 0
          ? { proposedLessons: handoffLessons }
          : {}),
        ...(learningSummary ? { learning: learningSummary } : {}),
        ...(executionResult.conversationId ? { conversationId: executionResult.conversationId } : {}),
        ...(executionResult.resolvedModel ? { resolvedModel: executionResult.resolvedModel } : {}),
        ...(executionResult.modelResolutionSource
          ? { modelResolutionSource: executionResult.modelResolutionSource }
          : {}),
      };
    }

    const handoffRecord = this.store.recordHandoff({
      runId: run.id,
      summary: handoff.summary,
      riskLevel: 'HIGH',
      decision: input.unattended ? 'step_failed' : 'hitl_required',
      reasons: policy.reasons,
      payload: handoff,
    });
    if (input.unattended) {
      const error = `Needs approval, but nobody asked for this run: ${policy.reasons.join('; ')}`;
      this.store.updateRunStatus(run.id, 'failed', error);
      this.logEvent(run.id, 'info', 'unattended_step_dropped', error);
      return { outcome: 'step_failed', handoffId: handoffRecord.id, consecutiveErrors, canRetry: true, error };
    }
    const hitlItem = this.store.enqueueHitl({
      runId: run.id,
      handoffId: handoffRecord.id,
      reason: policy.reasons.join('; '),
    });
    this.store.updateRunStatus(run.id, 'waiting_hitl');

    const worktreeInfo = await this.resolveWorktreeCardInfoSafe(input.getWorktreeCardInfo);
    const notified = await this.notifyHitlSafe({
      hitlId: hitlItem.id,
      runId: run.id,
      taskTitle: run.taskTitle,
      riskLevel: 'HIGH',
      summary: handoff.summary,
      reasons: policy.reasons,
      consecutiveErrors,
      verifyStatus: handoff.verifyStatus,
      ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
    }, input.notifyChannelId);
    this.logEvent(
      run.id,
      'warn',
      'hitl_enqueued_policy',
      `Paused for HITL (${policy.matchedRules.join(',')}; notified=${String(notified)}).`,
    );

    return {
      outcome: 'hitl_required',
      riskLevel: 'HIGH',
      handoffId: handoffRecord.id,
      hitlId: hitlItem.id,
      consecutiveErrors,
      reasons: policy.reasons,
      notified,
      summary: handoff.summary,
      ...(handoff.reply ? { reply: handoff.reply } : {}),
      ...(executionResult.conversationId ? { conversationId: executionResult.conversationId } : {}),
      ...(executionResult.resolvedModel ? { resolvedModel: executionResult.resolvedModel } : {}),
      ...(executionResult.modelResolutionSource
        ? { modelResolutionSource: executionResult.modelResolutionSource }
        : {}),
    };
  }

  async handleHitlDecision(event: HitlDecisionEvent): Promise<HitlDecisionOutcome> {
    const status = event.action === 'approve'
      ? 'approved'
      : event.action === 'reject'
        ? 'rejected'
        : 'paused';

    const resolved = this.store.resolveHitl(
      event.hitlId,
      status,
      event.userId,
      event.username ? `Resolved via Discord by ${event.username}` : 'Resolved via Discord',
    );
    if (!resolved) {
      const existing = this.store.getHitlItem(event.hitlId);
      if (existing?.status === 'expired') {
        return {
          accepted: false,
          reason: 'HITL_EXPIRED',
        };
      }
      return {
        accepted: false,
        reason: 'HITL_NOT_PENDING',
      };
    }

    if (status === 'approved') {
      this.store.resetConsecutiveErrors(resolved.runId);
    }
    this.store.updateRunStatus(resolved.runId, status);
    this.logEvent(
      resolved.runId,
      'info',
      'hitl_resolved',
      `HITL ${resolved.id} -> ${status} by ${event.userId}`,
    );
    this.onHitlStateChange?.(resolved.runId, status, resolved.decisionNote ?? undefined);
    return {
      accepted: true,
      decision: status,
    };
  }

  expireHitlItem(
    hitlId: string,
    reason = 'HITL request expired (timeout)',
  ) {
    const expired = this.store.expireHitl(hitlId, reason);
    if (!expired) {
      return null;
    }
    this.store.transitionRunStatusIf(expired.runId, 'waiting_hitl', 'paused', 'HITL_EXPIRED');
    this.logEvent(
      expired.runId,
      'warn',
      'hitl_expired',
      `HITL ${expired.id} expired: ${redactSecrets(reason)}`,
    );
    this.onHitlStateChange?.(expired.runId, 'expired', reason);
    return expired;
  }

  async fetchCoreContext(query?: string, tier: 'fast' | 'low' | 'medium' | 'high' = 'medium') {
    if (!this.coreAdapter) {
      throw new Error('CoreCliAdapter is not configured on orchestrator.');
    }
    return this.coreAdapter.fetchHandoff({ query, tier });
  }

  async recordSessionLessons(
    runId: string,
    lessons: readonly CoreLearningRecordInput[],
    opts: RecordSessionLessonsOptions = {},
  ): Promise<SessionLearningResult> {
    if (!this.coreAdapter) {
      throw new Error('CoreCliAdapter is not configured on orchestrator.');
    }
    const existingLogs = this.store.listLogs(runId, 1000);
    const alreadyRecorded = existingLogs.filter(
      (entry) => entry.eventType === 'session_lesson_recorded',
    ).length;
    let remainingBudget = Math.max(0, MAX_LESSONS_PER_SESSION - alreadyRecorded);

    const recorded: Array<Record<string, unknown>> = [];
    const recordedIds: string[] = [];
    const seenInBatch = new Set<string>();
    let newlySavedCount = 0;
    let verifiedSavedCount = 0;
    let duplicateCount = 0;
    let rejectedCount = 0;
    let skippedCount = 0;

    for (const rawLesson of lessons) {
      let validated;
      try {
        validated = validateLessonProposal(rawLesson);
      } catch (err) {
        rejectedCount += 1;
        const code = err instanceof LessonValidationError ? err.code : 'INVALID_INPUT';
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        this.logEvent(
          runId,
          'warn',
          'session_lesson_rejected',
          `Rejected lesson proposal [${code}]: ${msg}`,
        );
        continue;
      }

      if (seenInBatch.has(validated.contentHash) || this.store.hasRecentLessonHash(validated.contentHash)) {
        duplicateCount += 1;
        this.logEvent(
          runId,
          'info',
          'session_lesson_duplicate',
          `Skipped duplicate lesson "${redactSecrets(validated.title)}".`,
        );
        continue;
      }
      seenInBatch.add(validated.contentHash);

      if (remainingBudget <= 0) {
        skippedCount += 1;
        continue;
      }

      let effectiveVerified: boolean;
      if (opts.verifyStatus === 'FAIL') {
        effectiveVerified = false;
      } else if (validated.verified === false) {
        effectiveVerified = false;
      } else if (validated.verified === true) {
        effectiveVerified = true;
      } else {
        effectiveVerified = opts.verifyStatus === 'PASS' || opts.hitlApproved === true;
      }

      const source = opts.hitlApproved ? 'the-assistant:hitl' : 'the-assistant';
      const claimedScope =
        typeof (rawLesson as { scope?: unknown }).scope === 'string'
          ? (rawLesson as { scope?: string }).scope!.trim()
          : '';
      // A worker may mark a lesson global, but cannot assign it to another project.
      // Nobody approves these, so one that was not verified stays with its project.
      const shared = claimedScope.toLowerCase() === 'global' && effectiveVerified;
      const resolvedScope = shared
        ? 'global'
        : (opts.projectScope?.trim() || undefined);
      try {
        const res = await this.coreAdapter.recordLearning({
          title: validated.title,
          content: validated.content,
          tags: validated.tags,
          verified: effectiveVerified,
          ...(resolvedScope ? { scope: resolvedScope } : {}),
          source,
        });
        const isDuplicate = res.status === 'duplicate';
        const isSkipped = res.status === 'skipped' || (res.saved === false && !isDuplicate);
        const isNewlySaved =
          res.saved === true
          || (res.saved === undefined && res.ok !== false && !isDuplicate && !isSkipped);

        if (isDuplicate) {
          this.store.rememberLessonHash(validated.contentHash);
          duplicateCount += 1;
          this.logEvent(
            runId,
            'info',
            'session_lesson_duplicate',
            `Core reported duplicate lesson "${redactSecrets(validated.title)}".`,
          );
          continue;
        }
        if (isSkipped) {
          skippedCount += 1;
          this.logEvent(
            runId,
            'info',
            'session_lesson_skipped',
            `Core skipped lesson "${redactSecrets(validated.title)}": ${redactSecrets(String(res.reason ?? 'below threshold'))}`,
          );
          continue;
        }
        if (isNewlySaved) {
          this.store.rememberLessonHash(validated.contentHash);
          recorded.push(res);
          newlySavedCount += 1;
          if (effectiveVerified) {
            verifiedSavedCount += 1;
          }
          if (typeof res.entry?.id === 'string' && res.entry.id.trim()) {
            recordedIds.push(res.entry.id.trim());
            if (opts.projectId && !shared) this.store.setLessonProject(res.entry.id, opts.projectId);
          }
          remainingBudget -= 1;
          this.logEvent(
            runId,
            'info',
            'session_lesson_recorded',
            `Recorded lesson "${redactSecrets(validated.title)}" (verified=${String(effectiveVerified)}) via the-core.`,
          );
        }
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        this.logEvent(
          runId,
          'warn',
          'session_lesson_record_failed',
          `Failed to record lesson "${redactSecrets(validated.title)}": ${msg}`,
        );
      }
    }

    if (skippedCount > 0 && remainingBudget <= 0) {
      this.logEvent(
        runId,
        'warn',
        'session_lesson_cap_reached',
        `Skipped ${skippedCount} lesson(s): session cap is ${MAX_LESSONS_PER_SESSION}.`,
      );
    }

    return {
      recorded,
      newlySavedCount,
      verifiedSavedCount,
      duplicateCount,
      rejectedCount,
      skippedCount,
      recordedIds,
      totalRecordedForRun: alreadyRecorded + recorded.length,
      cap: MAX_LESSONS_PER_SESSION,
    };
  }

  async recordHitlApprovedLessons(runId: string): Promise<SessionLearningResult | null> {
    if (!this.coreAdapter) return null;
    try {
      const handoffs = this.store.listHandoffs(runId);
      if (handoffs.length === 0) return null;
      const latest = handoffs[handoffs.length - 1];
      const payload = latest.payload as { verifyStatus?: unknown } | null;
      const lessons = extractHandoffLessons(payload);
      if (lessons.length === 0) return null;
      const rawVerify = typeof payload?.verifyStatus === 'string'
        ? payload.verifyStatus.toUpperCase()
        : undefined;
      const verifyStatus =
        rawVerify === 'PASS' || rawVerify === 'FAIL' || rawVerify === 'SKIPPED' || rawVerify === 'UNKNOWN'
          ? rawVerify
          : undefined;
      const origin = resolveRunOrigin(this.store, runId);
      return await this.recordSessionLessons(runId, lessons, {
        verifyStatus,
        hitlApproved: true,
        ...(origin.scope ? { projectScope: origin.scope } : {}),
        ...(origin.project ? { projectId: origin.project.id } : {}),
      });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.logEvent(
        runId,
        'warn',
        'session_lesson_record_failed',
        `Failed to record HITL-approved lessons: ${msg}`,
      );
      return null;
    }
  }

  private async resolveWorktreeCardInfoSafe(
    getter?: () => Promise<{
      branch: string;
      aheadCommits: number;
      dirty: boolean;
      untrackedCount?: number;
      diffStat: string;
    } | null>,
  ) {
    if (!getter) return null;
    try {
      return await getter();
    } catch {
      return null;
    }
  }

  private async notifyHitlSafe(card: {
    hitlId: string;
    runId: string;
    taskTitle: string;
    riskLevel: 'LOW' | 'HIGH';
    summary: string;
    reasons: readonly string[];
    consecutiveErrors: number;
    verifyStatus: string;
    worktree?: {
      branch: string;
      aheadCommits: number;
      dirty: boolean;
      untrackedCount?: number;
      diffStat: string;
    };
  }, targetChannelId?: string): Promise<boolean> {
    try {
      const sent = targetChannelId
        ? await this.hitlNotifier.sendHandoffCard(card, targetChannelId)
        : await this.hitlNotifier.sendHandoffCard(card);
      this.store.attachDiscordMessage(card.hitlId, sent.channelId, sent.messageId);
      return true;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.logEvent(
        card.runId,
        'error',
        'hitl_notify_failed',
        `Failed to send Discord HITL card (fail-closed, staying in waiting_hitl): ${msg}`,
      );
      return false;
    }
  }

  private logEvent(
    runId: string,
    level: 'info' | 'warn' | 'error',
    eventType: string,
    message: string,
  ): void {
    this.store.appendLog({ runId, level, eventType, message });
    if (!this.logDir) return;
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      const logFile = path.join(this.logDir, 'orchestrator.jsonl');
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        runId,
        level,
        eventType,
        message: redactSecrets(message),
      });
      fs.appendFileSync(logFile, `${line}\n`, 'utf8');
    } catch {
      // Do not break fail-closed orchestration if auxiliary file logging fails.
    }
  }
}
