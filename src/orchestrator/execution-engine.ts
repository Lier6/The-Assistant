import fs from 'node:fs';
import path from 'node:path';
import type { CoreCliAdapter } from '../adapters/core-cli-adapter.ts';
import {
  resolveRelevantUsageBuckets,
  type AgyUsageEvaluation,
} from '../adapters/quota-classifier.ts';
import type { AdapterRegistry } from '../adapters/registry.ts';
import { AdapterError, type WorkerAdapter } from '../adapters/types.ts';
import { redactSecrets } from '../policy/redact.ts';
import {
  isPathInsideRoot,
  resolveContainedWorkdir,
  validateAgyCliBin,
  validateClaudeCliBin,
  validateCodexCliBin,
  type WorkdirPolicy,
} from '../policy/workdir.ts';
import {
  WorktreeError,
  parseIsolationMode,
  type IsolationMode,
} from '../policy/worktree.ts';
import type { AssistantStore, ProjectHarness } from '../store/sqlite-store.ts';
import type { TheAssistantOrchestrator, StepOutcome } from './orchestrator.ts';
import type { PreparedWorktree, WorktreeManager, WorktreeSummary } from './worktree-manager.ts';

export type TaskTier = 'auto' | 'fast' | 'low' | 'medium' | 'high';
export type ConcreteTaskTier = 'fast' | 'low' | 'medium' | 'high';
export type ExecutionMode = 'plan' | 'accept-edits' | 'turbo';

export interface RouteDecisionSummary {
  source: 'core' | 'default';
  driver: string;
  groupId: string;
  modelId?: string;
  resolvedModel?: string;
  modelResolutionSource?: string;
  provider?: string;
  effort?: string;
  requestedTier?: TaskTier;
  effectiveTier: string;
  autoScore?: number;
  autoConfidence?: number;
  autoReason?: string;
  excludedGroups?: string[];
}

export interface ExecuteTaskInput {
  runId?: string;
  prompt: string;
  workdir?: string;
  extraDirs?: readonly string[];
  mode?: string;
  allowEdits?: boolean;
  tier?: TaskTier;
  model?: string;
  effort?: string;
  conversationId?: string;
  disableSlashCommands?: boolean;
  contextBlock?: string;
  conversational?: boolean;
  allowPlainTextChatFallback?: boolean;
  onProgress?: (detail: string) => void;
  notifyChannelId?: string;
  dryRun?: boolean;
  signal?: AbortSignal;
  onRunCreated?: (runId: string) => void;
  isolation?: IsolationMode;
  projectId?: string | null;
  projectName?: string | null;
  threadId?: string | null;
  taskId?: string | null;
  taskSource?: string;
  harness?: ProjectHarness;
  perHarnessWorktree?: boolean;
  onWorktreePrepared?: (wt: PreparedWorktree) => void;
}

export interface ExecuteTaskResult {
  dryRun: boolean;
  runId?: string;
  workdir: string;
  effectiveCwd?: string;
  workerName: string;
  mode: ExecutionMode;
  isolation: IsolationMode;
  preparedWorktree?: PreparedWorktree;
  worktree?: WorktreeSummary;
  routeDecision: RouteDecisionSummary;
  fallbackUsed: boolean;
  stepOutcome?: StepOutcome;
}

export interface TaskExecutionEngineOptions {
  store: AssistantStore;
  orchestrator: TheAssistantOrchestrator;
  adapterRegistry: AdapterRegistry;
  workdirPolicy: WorkdirPolicy;
  radarSandboxRoot?: string;
  worktreeManager?: WorktreeManager;
  defaultIsolation?: IsolationMode;
  agyCliBin?: string;
  claudeCliBin?: string;
  codexCliBin?: string;
  coreAdapter?: CoreCliAdapter;
  skipBinaryExistsCheck?: boolean;
  nowFn?: () => number;
  onLog?: (level: 'info' | 'warn' | 'error', eventType: string, message: string) => void;
}

const AGY_PROVIDER_ALIASES = new Set(['google', 'gemini', 'antigravity', 'agy', 'agy-cli']);
const HARNESS_TO_DRIVER: Readonly<Record<'agy' | 'claude' | 'codex', string>> = {
  agy: 'agy',
  claude: 'claude-cli',
  codex: 'codex-cli',
};
const HARNESS_TO_GROUP: Readonly<Record<'agy' | 'claude' | 'codex', string>> = {
  agy: 'agy-cli',
  claude: 'claude',
  codex: 'codex',
};
const TIER_ESCALATION_ORDER: Record<ConcreteTaskTier, readonly ConcreteTaskTier[]> = {
  fast: ['low', 'medium', 'high'],
  low: ['medium', 'high'],
  medium: ['high'],
  high: [],
};
const FRESH_RATE_LIMIT_PROTECT_MS = 5 * 60_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 15 * 60_000;
const HEALTHY_BUCKET_MIN_REMAINING_PERCENT = 10;

function formatRemainingDuration(remainingMs: number): string {
  if (remainingMs <= 0) return '0m';
  const totalMin = Math.ceil(remainingMs / 60_000);
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

export class TaskExecutionEngine {
  private readonly store: AssistantStore;
  private readonly orchestrator: TheAssistantOrchestrator;
  private readonly adapterRegistry: AdapterRegistry;
  private readonly workdirPolicy: WorkdirPolicy;
  private readonly radarSandboxRoot?: string;
  private readonly worktreeManager?: WorktreeManager;
  private readonly defaultIsolation: IsolationMode;
  private readonly agyCliBin?: string;
  private readonly claudeCliBin?: string;
  private readonly codexCliBin?: string;
  private readonly coreAdapter?: CoreCliAdapter;
  private readonly skipBinaryExistsCheck: boolean;
  private readonly nowFn: () => number;
  private readonly onLog: NonNullable<TaskExecutionEngineOptions['onLog']>;

  constructor(options: TaskExecutionEngineOptions) {
    this.store = options.store;
    this.orchestrator = options.orchestrator;
    this.adapterRegistry = options.adapterRegistry;
    this.workdirPolicy = options.workdirPolicy;
    this.radarSandboxRoot = options.radarSandboxRoot;
    this.worktreeManager = options.worktreeManager;
    this.defaultIsolation = options.defaultIsolation ?? 'none';
    this.agyCliBin = options.agyCliBin;
    this.claudeCliBin = options.claudeCliBin;
    this.codexCliBin = options.codexCliBin;
    this.coreAdapter = options.coreAdapter;
    this.skipBinaryExistsCheck = options.skipBinaryExistsCheck ?? false;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onLog = options.onLog ?? (() => {});
  }

  listEnabledHarnesses(): Array<'agy' | 'claude' | 'codex'> {
    const out: Array<'agy' | 'claude' | 'codex'> = [];
    for (const h of ['agy', 'claude', 'codex'] as const) {
      if (this.adapterRegistry.isDriverEnabled(HARNESS_TO_DRIVER[h])) {
        out.push(h);
      }
    }
    return out;
  }

  private driverForHarness(harness?: ProjectHarness | null): string | undefined {
    if (!harness || harness === 'auto') return undefined;
    return HARNESS_TO_DRIVER[harness];
  }

  private harnessFromDriver(driver?: string | null): 'agy' | 'claude' | 'codex' {
    const norm = (driver ?? '').trim().toLowerCase();
    if (norm === 'claude' || norm === 'claude-cli' || norm === 'claude-code-cli') return 'claude';
    if (norm === 'codex' || norm === 'codex-cli') return 'codex';
    return 'agy';
  }

  private mapDriverKey(provider?: string, explicitDriver?: string): string {
    if (explicitDriver) return explicitDriver;
    if (!provider) return 'agy';
    if (this.adapterRegistry.has(provider)) return provider;
    if (AGY_PROVIDER_ALIASES.has(provider.toLowerCase())) return 'agy';
    return provider;
  }

  private isRouterExhaustedError(err: unknown): boolean {
    return err instanceof Error && err.message.includes('ROUTER_EXHAUSTED');
  }

  private extractExhaustedTier(err: unknown, fallbackTier: ConcreteTaskTier): ConcreteTaskTier {
    if (err instanceof Error) {
      const m = err.message.match(/"tier"\s*:\s*"(fast|low|medium|high)"/)
        ?? err.message.match(/\btier\s+"(fast|low|medium|high)"/i);
      if (m) {
        return m[1].toLowerCase() as ConcreteTaskTier;
      }
    }
    return fallbackTier;
  }

  private async tryAutoHealCooldowns(nowMs: number): Promise<string[]> {
    const activeCooldowns = this.store.getActiveCooldownGroups(nowMs);
    if (activeCooldowns.length === 0 || !this.adapterRegistry.has('agy')) {
      return [];
    }
    const worker = this.adapterRegistry.resolve('agy') as WorkerAdapter & {
      inspectUsage?: (opts?: { timeoutMs?: number }) => Promise<AgyUsageEvaluation>;
    };
    if (typeof worker.inspectUsage !== 'function') {
      return [];
    }

    let usage: AgyUsageEvaluation;
    try {
      usage = await worker.inspectUsage({ timeoutMs: 15_000 });
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.onLog('warn', 'cooldown_auto_heal_probe_failed', `Live usage probe failed during cooldown reconciliation: ${safeMsg}`);
      return [];
    }

    const remainingByBucket = new Map<string, number>();
    for (const bucket of usage.buckets) {
      remainingByBucket.set(bucket.bucket, bucket.remainingPercent);
    }

    const healed: string[] = [];
    for (const cd of activeCooldowns) {
      if (!AGY_PROVIDER_ALIASES.has(cd.provider.toLowerCase())) {
        continue;
      }
      if (cd.reason === '429_rate_limit') {
        const updatedMs = Date.parse(cd.updatedAt);
        const isFresh = Number.isFinite(updatedMs) && (nowMs - updatedMs) < FRESH_RATE_LIMIT_PROTECT_MS;
        const isShort = (cd.cooldownUntilMs - nowMs) <= MAX_RATE_LIMIT_COOLDOWN_MS;
        if (isFresh && isShort) {
          continue;
        }
      }
      const relevant = resolveRelevantUsageBuckets(undefined, cd.groupId);
      if (relevant.length === 0) continue;
      const allHealthy = relevant.every((bucketName) => {
        const rem = remainingByBucket.get(bucketName);
        return rem !== undefined && rem > HEALTHY_BUCKET_MIN_REMAINING_PERCENT;
      });
      if (allHealthy) {
        this.store.clearCooldown(cd.groupId);
        healed.push(cd.groupId);
      }
    }

    if (healed.length > 0) {
      this.onLog(
        'warn',
        'cooldown_auto_healed',
        `Cleared stale cooldown(s) after live usage check confirmed healthy quota: ${healed.join(', ')}.`,
      );
    }
    return healed;
  }

  private buildExhaustedError(requestedTier: TaskTier, nowMs: number, rawErr: unknown): AdapterError {
    const activeCooldowns = this.store.getActiveCooldownGroups(nowMs);
    if (activeCooldowns.length > 0) {
      const summary = activeCooldowns
        .map((c) => {
          const rem = formatRemainingDuration(c.cooldownUntilMs - nowMs);
          const hint = c.resetHint ? `, reset=${c.resetHint}` : '';
          return `${c.groupId} (${c.reason}, ${rem} remaining${hint})`;
        })
        .join('; ');
      return new AdapterError(
        'QUOTA_EXHAUSTED',
        redactSecrets(`No eligible model group available for tier "${requestedTier}". Active cooldowns: ${summary}.`),
      );
    }
    const rawMsg = rawErr instanceof Error ? rawErr.message : String(rawErr);
    return new AdapterError(
      'QUOTA_EXHAUSTED',
      redactSecrets(`No eligible model group available for tier "${requestedTier}": ${rawMsg}`),
    );
  }

  private async invokeCoreRoute(
    targetTier: TaskTier,
    nowMs: number,
    prompt?: string,
  ): Promise<Record<string, unknown>> {
    const res = targetTier === 'auto'
      ? await this.coreAdapter!.routeAuto(prompt!, { nowMs })
      : await this.coreAdapter!.route(targetTier, { nowMs });
    if (res.ok === false) {
      const errObj = res.error as { message?: unknown; code?: unknown } | undefined;
      const code = typeof errObj?.code === 'string' ? `${errObj.code}: ` : '';
      const msg = typeof errObj?.message === 'string' ? errObj.message : 'route returned ok=false';
      throw new AdapterError('CLI_FAILED', `the-core route failed: ${redactSecrets(`${code}${msg}`)}`);
    }
    return res;
  }

  async resolveRoute(
    tier: TaskTier = 'medium',
    nowMs = this.nowFn(),
    prompt?: string,
    opts?: { allowEdits?: boolean; hasAttachments?: boolean },
  ): Promise<RouteDecisionSummary> {
    this.store.clearExpiredCooldowns(nowMs);

    if (!this.coreAdapter) {
      return {
        source: 'default',
        driver: 'agy',
        groupId: 'agy-cli',
        ...(tier === 'auto' ? { requestedTier: 'auto' } : {}),
        effectiveTier: tier === 'auto' ? 'medium' : tier,
      };
    }

    if (tier === 'auto' && !prompt?.trim()) {
      return {
        source: 'default',
        driver: 'agy',
        groupId: 'agy-cli',
        requestedTier: 'auto',
        effectiveTier: 'medium',
      };
    }

    let routeRes: Record<string, unknown> | undefined;
    let lastErr: unknown;
    try {
      routeRes = await this.invokeCoreRoute(tier, nowMs, prompt);
    } catch (err) {
      if (!this.isRouterExhaustedError(err)) {
        throw err;
      }
      lastErr = err;
      const healed = await this.tryAutoHealCooldowns(nowMs);
      if (healed.length > 0) {
        try {
          routeRes = await this.invokeCoreRoute(tier, nowMs, prompt);
        } catch (retryErr) {
          if (!this.isRouterExhaustedError(retryErr)) {
            throw retryErr;
          }
          lastErr = retryErr;
        }
      }

      if (!routeRes) {
        const exhaustedTier = this.extractExhaustedTier(
          lastErr,
          tier === 'auto' ? 'fast' : tier,
        );
        for (const candidateTier of TIER_ESCALATION_ORDER[exhaustedTier]) {
          try {
            const escalated = await this.invokeCoreRoute(candidateTier, nowMs);
            routeRes = escalated;
            this.onLog(
              'warn',
              'core_route_tier_escalated',
              `All groups for tier "${exhaustedTier}" are unavailable; escalated route to tier "${candidateTier}".`,
            );
            break;
          } catch (escErr) {
            if (!this.isRouterExhaustedError(escErr)) {
              throw escErr;
            }
            lastErr = escErr;
          }
        }
      }

      if (!routeRes) {
        throw this.buildExhaustedError(tier, nowMs, lastErr);
      }
    }

    const activeCooldowns = this.store.getActiveCooldownGroups(nowMs);

    const classification = (
      routeRes.classification && typeof routeRes.classification === 'object' && !Array.isArray(routeRes.classification)
        ? routeRes.classification
        : undefined
    ) as Record<string, unknown> | undefined;

    const nestedDecision = (
      routeRes.decision && typeof routeRes.decision === 'object' && !Array.isArray(routeRes.decision)
        ? routeRes.decision
        : undefined
    ) as Record<string, unknown> | undefined;

    const groupId = asNonEmptyString(nestedDecision?.groupId ?? routeRes.groupId) ?? 'agy-cli';
    const modelId = asNonEmptyString(nestedDecision?.modelId ?? routeRes.modelId);
    const provider = asNonEmptyString(nestedDecision?.provider ?? routeRes.provider);
    const explicitDriver = asNonEmptyString(nestedDecision?.driver ?? routeRes.driver);
    const effort = asNonEmptyString(nestedDecision?.effort ?? routeRes.effort);
    const recommendedTier = asNonEmptyString(classification?.recommendedTier);
    const effectiveTier =
      asNonEmptyString(nestedDecision?.effectiveTier ?? routeRes.effectiveTier)
      ?? recommendedTier
      ?? (tier === 'auto' ? 'medium' : tier);
    const excludedGroups = asStringArray(routeRes.excludedGroups)
      ?? activeCooldowns.map((c) => c.groupId);

    const autoScore = typeof classification?.score === 'number' && Number.isFinite(classification.score)
      ? classification.score
      : undefined;
    const autoConfidence =
      typeof classification?.confidence === 'number' && Number.isFinite(classification.confidence)
        ? classification.confidence
        : undefined;
    const autoReason = asNonEmptyString(classification?.reason);
    const autoSignals = asStringArray(classification?.signals) ?? [];
    const autoTaskKind = asNonEmptyString(classification?.taskKind);

    let effectiveRouteRes = routeRes;
    let effectiveNestedDecision = nestedDecision;
    let resolvedGroupId = groupId;
    let resolvedModelId = modelId;
    let resolvedProvider = provider;
    let resolvedExplicitDriver = explicitDriver;
    let resolvedEffort = effort;
    let resolvedEffectiveTier = effectiveTier;
    let resolvedExcludedGroups = excludedGroups;

    if (tier === 'auto') {
      this.onLog(
        'info',
        'COMPLEXITY_DETECTED',
        `auto-route tier=${effectiveTier} group=${groupId}${autoScore !== undefined ? ` score=${autoScore}` : ''}${autoConfidence !== undefined ? ` confidence=${autoConfidence}` : ''}${autoSignals.length > 0 ? ` signals=${autoSignals.join(',')}` : ''}`,
      );

      let floorTarget: 'medium' | 'low' | null = null;
      let floorReason = '';
      if (effectiveTier === 'fast' && opts?.allowEdits === true && autoTaskKind && autoTaskKind !== 'simple_qa') {
        floorTarget = 'medium';
        floorReason = `taskKind=${autoTaskKind}`;
      } else if (effectiveTier === 'fast' && opts?.hasAttachments === true) {
        floorTarget = 'low';
        floorReason = 'reason=has_attachments';
      }

      if (floorTarget) {
        try {
          const bumpedRes = await this.invokeCoreRoute(floorTarget, nowMs);
          effectiveRouteRes = bumpedRes;
          effectiveNestedDecision = (
            bumpedRes.decision && typeof bumpedRes.decision === 'object' && !Array.isArray(bumpedRes.decision)
              ? bumpedRes.decision
              : undefined
          ) as Record<string, unknown> | undefined;
          resolvedGroupId = asNonEmptyString(effectiveNestedDecision?.groupId ?? effectiveRouteRes.groupId) ?? 'agy-cli';
          resolvedModelId = asNonEmptyString(effectiveNestedDecision?.modelId ?? effectiveRouteRes.modelId);
          resolvedProvider = asNonEmptyString(effectiveNestedDecision?.provider ?? effectiveRouteRes.provider);
          resolvedExplicitDriver = asNonEmptyString(effectiveNestedDecision?.driver ?? effectiveRouteRes.driver);
          resolvedEffort = asNonEmptyString(effectiveNestedDecision?.effort ?? effectiveRouteRes.effort);
          resolvedEffectiveTier = asNonEmptyString(effectiveNestedDecision?.effectiveTier ?? effectiveRouteRes.effectiveTier) ?? floorTarget;
          resolvedExcludedGroups = asStringArray(effectiveRouteRes.excludedGroups) ?? activeCooldowns.map((c) => c.groupId);
          this.onLog(
            'info',
            'COMPLEXITY_FLOOR_BUMP',
            `auto-route floor bump fast->${floorTarget} group=${resolvedGroupId} ${floorReason}`,
          );
        } catch (err) {
          if (!this.isRouterExhaustedError(err)) {
            throw err;
          }
          this.onLog(
            'warn',
            'complexity_floor_bump_skipped',
            `Floor bump fast->${floorTarget} unavailable (${floorReason}); keeping group=${resolvedGroupId}.`,
          );
        }
      }
    }

    const driver = this.mapDriverKey(resolvedProvider, resolvedExplicitDriver);

    return {
      source: 'core',
      driver,
      groupId: resolvedGroupId,
      ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
      ...(resolvedProvider ? { provider: resolvedProvider } : {}),
      ...(resolvedEffort ? { effort: resolvedEffort } : {}),
      ...(tier === 'auto' ? { requestedTier: 'auto' } : {}),
      effectiveTier: resolvedEffectiveTier,
      ...(autoScore !== undefined ? { autoScore } : {}),
      ...(autoConfidence !== undefined ? { autoConfidence } : {}),
      ...(autoReason ? { autoReason } : {}),
      ...(resolvedExcludedGroups.length > 0 ? { excludedGroups: resolvedExcludedGroups } : {}),
    };
  }

  private resolveWorker(routeDecision: RouteDecisionSummary): WorkerAdapter {
    const driver = routeDecision.driver.trim().toLowerCase();
    if (driver === 'agy' || driver === 'agy-cli') {
      validateAgyCliBin(this.agyCliBin, {
        required: true,
        checkExists: !this.skipBinaryExistsCheck,
      });
    } else if (driver === 'claude' || driver === 'claude-cli' || driver === 'claude-code-cli') {
      if (!this.skipBinaryExistsCheck && this.claudeCliBin) {
        validateClaudeCliBin(this.claudeCliBin, { required: false, checkExists: true });
      }
    } else if (driver === 'codex' || driver === 'codex-cli') {
      if (!this.skipBinaryExistsCheck && this.codexCliBin) {
        validateCodexCliBin(this.codexCliBin, { required: false, checkExists: true });
      }
    }
    return this.adapterRegistry.resolve(routeDecision.driver);
  }

  private applyExplicitHarnessOverride(
    routeDecision: RouteDecisionSummary,
    harness: ProjectHarness | undefined,
    explicitModel?: string,
  ): RouteDecisionSummary {
    const targetDriver = this.driverForHarness(harness);
    if (!targetDriver || harness === 'auto' || !harness) {
      return routeDecision;
    }
    if (routeDecision.driver === targetDriver) {
      return routeDecision;
    }
    const nextGroupId = HARNESS_TO_GROUP[harness];
    return {
      ...routeDecision,
      driver: targetDriver,
      groupId: nextGroupId,
      provider: targetDriver === 'agy' ? 'agy-cli' : targetDriver,
      ...(explicitModel?.trim() ? { modelId: explicitModel.trim() } : { modelId: undefined }),
    };
  }

  async executeTask(input: ExecuteTaskInput): Promise<ExecuteTaskResult> {
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new AdapterError('INVALID_INPUT', 'Task prompt must be non-empty.');
    }

    const requestedMode = (input.mode ?? 'plan').trim().toLowerCase();
    if (requestedMode !== 'plan' && requestedMode !== 'accept-edits' && requestedMode !== 'turbo') {
      throw new AdapterError(
        'INVALID_INPUT',
        `Unsupported execution mode "${requestedMode}". Allowed modes: plan, accept-edits, turbo.`,
      );
    }
    if (requestedMode !== 'plan' && input.allowEdits !== true) {
      throw new AdapterError(
        'INVALID_INPUT',
        `Execution mode "${requestedMode}" requires explicit allowEdits=true.`,
      );
    }
    const effectiveMode = requestedMode as ExecutionMode;
    const allowEdits = effectiveMode !== 'plan' && input.allowEdits === true;

    let safeWorkdir: string;
    let inRadarSandbox = false;
    if (
      effectiveMode === 'plan'
      && !allowEdits
      && (input.taskSource === 'hot-repo-radar' || input.taskSource === 'hot_repo_chat')
      && this.radarSandboxRoot
      && input.workdir?.trim()
    ) {
      try {
        const rootReal = fs.realpathSync(path.resolve(this.radarSandboxRoot));
        const candidateReal = fs.realpathSync(path.resolve(input.workdir));
        if (isPathInsideRoot(candidateReal, rootReal) && candidateReal !== rootReal && fs.statSync(candidateReal).isDirectory()) {
          safeWorkdir = candidateReal;
          inRadarSandbox = true;
        } else {
          safeWorkdir = resolveContainedWorkdir(input.workdir, this.workdirPolicy);
        }
      } catch {
        safeWorkdir = resolveContainedWorkdir(input.workdir, this.workdirPolicy);
      }
    } else {
      safeWorkdir = resolveContainedWorkdir(input.workdir, this.workdirPolicy);
    }

    const effectiveIsolation: IsolationMode = inRadarSandbox
      ? 'none'
      : input.isolation !== undefined
        ? parseIsolationMode(input.isolation)
        : this.defaultIsolation;

    const tier: TaskTier = input.tier ?? 'medium';
    const baseRoute = input.harness && input.harness !== 'auto'
      ? {
          source: 'default' as const,
          driver: HARNESS_TO_DRIVER[input.harness],
          groupId: HARNESS_TO_GROUP[input.harness],
          provider: input.harness === 'agy' ? 'agy-cli' : HARNESS_TO_DRIVER[input.harness],
          effectiveTier: tier === 'auto' ? 'medium' : tier,
        }
      : await this.resolveRoute(tier, undefined, prompt, {
          allowEdits,
          hasAttachments: Boolean(input.extraDirs && input.extraDirs.length > 0),
        });
    const routeDecision = this.applyExplicitHarnessOverride(baseRoute, input.harness, input.model);
    const worker = this.resolveWorker(routeDecision);
    const effectiveHarness = this.harnessFromDriver(routeDecision.driver);

    let preparedWorktree: PreparedWorktree | undefined;
    if (effectiveIsolation === 'worktree') {
      if (!this.worktreeManager) {
        throw new WorktreeError(
          'WORKTREE_CONFIG_INVALID',
          'Worktree isolation requested, but WorktreeManager is not configured.',
        );
      }
      preparedWorktree = await this.worktreeManager.prepareWorktree({
        repoWorkdir: safeWorkdir,
        projectId: input.projectId ?? null,
        projectName: input.projectName ?? null,
        threadId: input.threadId ?? null,
        taskId: input.taskId ?? null,
        harness: effectiveHarness,
        perHarnessWorktree: input.perHarnessWorktree,
        dryRun: input.dryRun,
      });
      if (!input.dryRun) {
        input.onWorktreePrepared?.(preparedWorktree);
      }
    }

    const effectiveCwd = preparedWorktree ? preparedWorktree.effectiveCwd : safeWorkdir;

    if (input.dryRun) {
      return {
        dryRun: true,
        workdir: safeWorkdir,
        effectiveCwd,
        workerName: worker.name,
        mode: effectiveMode,
        isolation: effectiveIsolation,
        ...(preparedWorktree ? { preparedWorktree } : {}),
        routeDecision,
        fallbackUsed: false,
      };
    }

    let runId = input.runId;
    if (!runId) {
      const created = this.store.createRun({
        taskTitle: redactSecrets(prompt.slice(0, 120)),
        workerName: worker.name,
      });
      runId = created.id;
    }
    input.onRunCreated?.(runId);

    const buildWorkerTask = (route: RouteDecisionSummary) => {
      const effectiveModel = input.model?.trim() || route.modelId;
      const effectiveEffort = input.effort?.trim() || route.effort;
      const concreteTier: ConcreteTaskTier =
        route.effectiveTier === 'fast'
        || route.effectiveTier === 'low'
        || route.effectiveTier === 'medium'
        || route.effectiveTier === 'high'
          ? route.effectiveTier
          : 'medium';
      return {
        runId: runId!,
        prompt,
        cwd: effectiveCwd,
        ...(preparedWorktree ? { worktreeBranch: preparedWorktree.branch } : {}),
        ...(input.extraDirs && input.extraDirs.length > 0 ? { extraDirs: input.extraDirs } : {}),
        tier: concreteTier,
        groupId: route.groupId,
        mode: effectiveMode,
        allowEdits,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        ...(input.disableSlashCommands !== undefined
          ? { disableSlashCommands: input.disableSlashCommands }
          : {}),
        ...(input.contextBlock ? { contextBlock: input.contextBlock } : {}),
        ...(input.conversational !== undefined ? { conversational: input.conversational } : {}),
        ...(input.allowPlainTextChatFallback !== undefined
          ? { allowPlainTextChatFallback: input.allowPlainTextChatFallback }
          : {}),
        ...(input.onProgress ? { onProgress: input.onProgress } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      };
    };

    const attachResolution = (route: RouteDecisionSummary, outcome: StepOutcome): RouteDecisionSummary => {
      if (outcome.outcome === 'step_failed' || outcome.outcome === 'cancelled') return route;
      if (!outcome.resolvedModel && !outcome.modelResolutionSource) return route;
      return {
        ...route,
        ...(outcome.resolvedModel ? { resolvedModel: outcome.resolvedModel } : {}),
        ...(outcome.modelResolutionSource ? { modelResolutionSource: outcome.modelResolutionSource } : {}),
      };
    };

    const getWorktreeCardInfo = preparedWorktree && this.worktreeManager
      ? async () => {
          const wt = await this.worktreeManager!.inspectWorktree(
            preparedWorktree!.worktreeId,
            preparedWorktree!.reused,
          );
          return {
            branch: wt.branch,
            aheadCommits: wt.aheadCommits,
            dirty: wt.dirty,
            untrackedCount: wt.untrackedCount,
            diffStat: wt.diffStat,
          };
        }
      : undefined;

    let activeRoute = routeDecision;
    let activeWorker = worker;
    let stepOutcome = await this.orchestrator.runStep({
      runId,
      worker: activeWorker,
      task: buildWorkerTask(activeRoute),
      signal: input.signal,
      notifyChannelId: input.notifyChannelId,
      ...(getWorktreeCardInfo ? { getWorktreeCardInfo } : {}),
    });
    activeRoute = attachResolution(activeRoute, stepOutcome);

    let fallbackUsed = false;
    if (this.coreAdapter && stepOutcome.outcome === 'step_failed' && !input.signal?.aborted) {
      const nowMs = this.nowFn();
      const cooled = this.store
        .getActiveCooldownGroups(nowMs)
        .some((item) => item.groupId === activeRoute.groupId);
      if (cooled) {
        const retryTier: TaskTier =
          activeRoute.effectiveTier === 'fast'
          || activeRoute.effectiveTier === 'low'
          || activeRoute.effectiveTier === 'medium'
          || activeRoute.effectiveTier === 'high'
            ? activeRoute.effectiveTier
            : tier;
        const fallbackRoute = await this.resolveRoute(retryTier, nowMs, prompt);
        if (fallbackRoute.groupId !== activeRoute.groupId) {
          this.onLog(
            'warn',
            'core_route_fallback',
            `Group "${activeRoute.groupId}" entered cooldown; retrying once via "${fallbackRoute.groupId}".`,
          );
          activeRoute = fallbackRoute;
          activeWorker = this.resolveWorker(fallbackRoute);
          fallbackUsed = true;
          stepOutcome = await this.orchestrator.runStep({
            runId,
            worker: activeWorker,
            task: buildWorkerTask(activeRoute),
            signal: input.signal,
            notifyChannelId: input.notifyChannelId,
            ...(getWorktreeCardInfo ? { getWorktreeCardInfo } : {}),
          });
          activeRoute = attachResolution(activeRoute, stepOutcome);
        }
      }
    }

    let worktreeSummary: WorktreeSummary | undefined;
    if (preparedWorktree && this.worktreeManager) {
      try {
        worktreeSummary = await this.worktreeManager.inspectWorktree(
          preparedWorktree.worktreeId,
          preparedWorktree.reused,
        );
        worktreeSummary = { ...worktreeSummary, effectiveCwd };
      } catch (err) {
        const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
        this.onLog('warn', 'worktree_inspect_failed', `Failed inspecting worktree ${preparedWorktree.worktreeId}: ${safeMsg}`);
      }
    }

    return {
      dryRun: false,
      runId,
      workdir: safeWorkdir,
      effectiveCwd,
      workerName: activeWorker.name,
      mode: effectiveMode,
      isolation: effectiveIsolation,
      ...(preparedWorktree ? { preparedWorktree } : {}),
      ...(worktreeSummary ? { worktree: worktreeSummary } : {}),
      routeDecision: activeRoute,
      fallbackUsed,
      stepOutcome,
    };
  }
}
