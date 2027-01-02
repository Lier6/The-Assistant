import fs from 'node:fs';
import path from 'node:path';
import type { CoreCliAdapter } from '../adapters/core-cli-adapter.ts';
import {
  resolveRelevantUsageBuckets,
  type AgyUsageEvaluation,
} from '../adapters/quota-classifier.ts';
import { normalizeClaudeModel } from '../adapters/claude-code-cli-adapter.ts';
import type { AdapterRegistry } from '../adapters/registry.ts';
import { AdapterError, type UntrustedTaskInput, type WorkerAdapter, type WorkerUsage } from '../adapters/types.ts';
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
import type {
  AssistantStore,
  PinnedModelPolicy,
  ProjectHarness,
  ProjectSplitStrategy,
  RoutingCapabilityMode,
} from '../store/sqlite-store.ts';
import type { TheAssistantOrchestrator, StepOutcome } from './orchestrator.ts';
import type { PreparedWorktree, WorktreeManager, WorktreeSummary } from './worktree-manager.ts';
import { buildThreadHistory, threadHistoryNote } from './thread-history.ts';

export type TaskTier = 'auto' | 'fast' | 'low' | 'medium' | 'high';
export type ConcreteTaskTier = 'fast' | 'low' | 'medium' | 'high';
export type ExecutionMode = 'plan' | 'accept-edits' | 'turbo';
export type SplitStrategy = ProjectSplitStrategy;

export interface RouteFallbackCandidateSummary {
  tier: string;
  groupId: string;
  provider: string;
  modelId: string;
}

export interface RouteDecompositionSummary {
  shouldDecompose: boolean;
  strategy: string;
  coordinatorTier: string;
  workerTier: string;
  coordinatorCapabilities?: string[];
  workerCapabilities?: string[];
  escalateToTier?: string;
  quotaOptimizationNote?: string;
}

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
  loadLevel?: 'NHE' | 'VUA' | 'NANG';
  category?: string;
  workloadRole?: string;
  preferredCapabilities?: string[];
  autoScore?: number;
  autoConfidence?: number;
  autoAmbiguous?: boolean;
  autoReason?: string;
  tierAdjustmentReason?: string;
  excludedGroups?: string[];
  excludedModels?: string[];
  fallbackCandidates?: RouteFallbackCandidateSummary[];
  decomposition?: RouteDecompositionSummary;
  phasedSplitUsed?: boolean;
  phaseTrace?: string[];
  escalatedFromTier?: string;
}

export type WorkerCli = 'agy' | 'claude' | 'codex';

/** What a CLI says when the session to resume is gone: cleaned up, or made in a folder that no longer exists. */
const LOST_SESSION_RE = /no conversation found with session id|no rollout found for (?:thread|conversation) id/i;

export interface ExecuteTaskInput {
  /** This thread's session per CLI, for when the CLI is chosen per turn. Replaces `conversationId`. */
  threadSessions?: Partial<Record<WorkerCli, string>>;
  /** Context for one step: everything for a new session, only what is new for a resumed one. Replaces `contextBlock`. */
  contextFor?: (cli: WorkerCli, resumed: boolean) => Promise<string | undefined>;
  runId?: string;
  prompt: string;
  workdir?: string;
  extraDirs?: readonly string[];
  hasAttachments?: boolean;
  mode?: string;
  allowEdits?: boolean;
  tier?: TaskTier;
  model?: string;
  effort?: string;
  splitStrategy?: SplitStrategy;
  conversationId?: string;
  disableSlashCommands?: boolean;
  deferLessonPersistence?: boolean;
  /** Started by the bot itself: a step that would need approval fails instead of holding the queue. */
  unattended?: boolean;
  /** Limits the thread history to turns after this, naming the worker of each. */
  historySince?: string;
  contextBlock?: string;
  /** Data for the worker to read, never instructions. */
  untrustedInputs?: readonly UntrustedTaskInput[];
  conversational?: boolean;
  allowPlainTextChatFallback?: boolean;
  onProgress?: (detail: string, full?: string) => void;
  notifyChannelId?: string;
  dryRun?: boolean;
  signal?: AbortSignal;
  onRunCreated?: (runId: string) => void;
  /** Fired once a route/worker is resolved (and again on phase/failover switches). */
  onRouteResolved?: (info: { routeDecision: RouteDecisionSummary; workerName: string }) => void;
  /** Fired after every worker step (incl. failed ones) so callers can attribute usage per CLI. */
  onStepUsage?: (info: StepUsageInfo) => void;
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

export interface StepUsageInfo {
  worker: string;
  tier: string;
  model?: string;
  usage?: WorkerUsage;
}

function isClaudeDriver(driver?: string | null): boolean {
  const norm = (driver ?? '').trim().toLowerCase();
  return norm === 'claude' || norm === 'claude-cli' || norm === 'claude-code-cli';
}

function isClaudeOpusRoute(route: { driver: string; modelId?: string }): boolean {
  return isClaudeDriver(route.driver) && normalizeClaudeModel(route.modelId) === 'opus';
}

function buildArchitectPrompt(prompt: string): string {
  return [
    '[PHASE 1/2 — ARCHITECT BLUEPRINT (READ-ONLY PLAN MODE)]',
    'Inspect only the essential files, resolve design trade-offs, and produce a concise surgical implementation blueprint (<1800 chars):',
    '1) Target files & exact changes to make',
    '2) Edge cases & safety/compatibility invariants',
    '3) Exact verification commands to run',
    'Do NOT modify any files in Phase 1.',
    '',
    prompt,
  ].join('\n');
}

function buildImplementationPrompt(blueprint: string, prompt: string): string {
  return [
    '[PHASE 2/2 — WORKER IMPLEMENTATION FROM ARCHITECT BLUEPRINT]',
    'Follow the approved Phase-1 blueprint below surgically, apply the edits, and run verification commands:',
    '<architect_blueprint>',
    blueprint,
    '</architect_blueprint>',
    '',
    '[ORIGINAL TASK REQUEST]',
    prompt,
  ].join('\n');
}

function extractBlueprint(outcome: StepOutcome): string {
  return outcome.outcome === 'auto_approved'
    ? (outcome.reply ?? outcome.summary ?? '').trim().slice(0, 2400)
    : '';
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
  /** Quota left per provider, so the core can balance work between CLIs. */
  quotaHeadroom?: () => Record<string, number> | undefined;
  defaultPinnedModelPolicy?: PinnedModelPolicy;
  defaultCapabilityMode?: RoutingCapabilityMode;
  skipBinaryExistsCheck?: boolean;
  nowFn?: () => number;
  onLog?: (level: 'info' | 'warn' | 'error', eventType: string, message: string) => void;
}

export interface EffectiveRoutingSettings {
  pinnedModelPolicy: PinnedModelPolicy;
  pinnedModelPolicySource: 'runtime' | 'env' | 'default';
  capabilityMode: RoutingCapabilityMode;
  capabilityModeSource: 'runtime' | 'env' | 'default';
}

export interface PromptStructuralSignals {
  hasCodeBlock: boolean;
  hasStackTraceOrError: boolean;
  multiFileRefCount: number;
  stepBulletCount: number;
  isLongMultiPart: boolean;
  reasons: string[];
  suggestsMedium: boolean;
}

const STACK_TRACE_OR_ERROR_RE =
  /(?:\b(?:TypeError|ReferenceError|SyntaxError|RangeError|Error|Exception|ENOENT|EACCES|ECONNREFUSED|SIGSYS|SIGKILL|Traceback|AssertionError)\b[:\s]|exit code [1-9]\d*|\bat\s+\S+\([^)]*:\d+:\d+\)|\bline\s+\d+\b.*\berror\b)/i;
const MULTI_FILE_REF_RE = /(?:^|[\s`'"(])((?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,8})\b/g;
const STEP_BULLET_RE = /^\s*(?:[-*•]|\d+[.)])\s+\S/gm;

const TIER_RANK: Readonly<Record<string, number>> = {
  fast: 0,
  low: 1,
  medium: 2,
  high: 3,
};

/**
 * Assistant-side structural complexity detector complementing Core's regex heuristic classifier.
 * Normalizes decomposed NFD Vietnamese before analysis so accents never obscure patterns.
 */
export function analyzePromptStructuralSignals(prompt: string): PromptStructuralSignals {
  const nfc = (prompt ?? '').normalize('NFC');
  const trimmed = nfc.trim();
  const lines = trimmed ? trimmed.split(/\r?\n/) : [];
  const hasCodeBlock = /```/.test(nfc);
  const hasStackTraceOrError = STACK_TRACE_OR_ERROR_RE.test(nfc);

  const uniqueFiles = new Set<string>();
  let match: RegExpExecArray | null;
  MULTI_FILE_REF_RE.lastIndex = 0;
  while ((match = MULTI_FILE_REF_RE.exec(nfc)) !== null) {
    if (match[1]) uniqueFiles.add(match[1].toLowerCase());
  }
  const multiFileRefCount = uniqueFiles.size;

  const stepMatches = nfc.match(STEP_BULLET_RE);
  const stepBulletCount = stepMatches ? stepMatches.length : 0;
  const isLongMultiPart = trimmed.length >= 600 && lines.length >= 4;

  const reasons: string[] = [];
  if (hasStackTraceOrError) reasons.push('stack_trace');
  if (multiFileRefCount >= 2) reasons.push(`multi_file(${multiFileRefCount})`);
  if (hasCodeBlock && stepBulletCount >= 3) reasons.push('code_block+steps');
  if (isLongMultiPart) reasons.push('long_multipart');

  return {
    hasCodeBlock,
    hasStackTraceOrError,
    multiFileRefCount,
    stepBulletCount,
    isLongMultiPart,
    reasons,
    suggestsMedium: reasons.length > 0,
  };
}

export interface ResolveRouteOptions {
  allowEdits?: boolean;
  hasAttachments?: boolean;
  hasThreadHistory?: boolean;
  recentThreadFailure?: boolean;
  minTierFloor?: ConcreteTaskTier;
  excludeModels?: readonly string[];
  preferredModel?: string;
  preferredProvider?: string;
  capabilities?: readonly string[];
  preferredCapabilities?: readonly string[];
  capabilityMode?: RoutingCapabilityMode;
  dryRun?: boolean;
}

const AGY_PROVIDER_ALIASES = new Set(['google', 'gemini', 'antigravity', 'agy', 'agy-cli']);
const HARNESS_TO_DRIVER: Readonly<Record<'agy' | 'claude' | 'codex', string>> = {
  agy: 'agy',
  claude: 'claude-cli',
  codex: 'codex-cli',
};
const HARNESS_TO_PROVIDER: Readonly<Record<'agy' | 'claude' | 'codex', string>> = {
  agy: 'agy-cli',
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
const CLAUDE_TIER_MODEL_MAP: Readonly<Record<ConcreteTaskTier, string>> = {
  high: 'claude-heavy-high',
  medium: 'claude-heavy-medium',
  low: 'claude-heavy-medium',
  fast: 'claude-light-low',
};
const EFFORT_SUFFIX_SET = new Set(['xhigh', 'high', 'medium', 'low', 'lite']);
const VERSION_SEGMENT_RE = /^v?\d+(?:\.\d+)*$/i;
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

const ORCHESTRATOR_MODEL_RE = /\borchestrator\b/i;

export function isNativeAgyOrchestratorModel(modelId?: string, driver?: string): boolean {
  if (!modelId || !ORCHESTRATOR_MODEL_RE.test(modelId)) {
    return false;
  }
  const normalizedDriver = (driver ?? '').trim().toLowerCase();
  return !normalizedDriver || normalizedDriver === 'agy' || normalizedDriver === 'agy-cli';
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function toConcreteTier(tier?: string, fallback: ConcreteTaskTier = 'medium'): ConcreteTaskTier {
  if (tier === 'fast' || tier === 'low' || tier === 'medium' || tier === 'high') {
    return tier;
  }
  return fallback;
}

function tierToLoadLevel(tier: string): 'NHE' | 'VUA' | 'NANG' {
  if (tier === 'high') return 'NANG';
  if (tier === 'medium') return 'VUA';
  return 'NHE';
}

function extractQuotaFamily(modelId?: string): string | undefined {
  if (!modelId) return undefined;
  const parts = modelId
    .toLowerCase()
    .replace(/[()[\]/_.:-]+/g, ' ')
    .split(/\s+/)
    .filter((tok) => Boolean(tok) && !VERSION_SEGMENT_RE.test(tok) && !EFFORT_SUFFIX_SET.has(tok));
  return parts.length > 0 ? parts.join('-') : undefined;
}

function parseFallbackCandidates(raw: unknown): RouteFallbackCandidateSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: RouteFallbackCandidateSummary[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const tier = asNonEmptyString(rec.tier);
    const groupId = asNonEmptyString(rec.groupId);
    const provider = asNonEmptyString(rec.provider);
    const modelId = asNonEmptyString(rec.modelId);
    if (tier && groupId && provider && modelId) {
      out.push({ tier, groupId, provider, modelId });
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseDecomposition(raw: unknown): RouteDecompositionSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.shouldDecompose !== 'boolean') return undefined;
  const strategy = asNonEmptyString(rec.strategy) ?? 'single_pass';
  const coordinatorTier = asNonEmptyString(rec.coordinatorTier) ?? 'high';
  const workerTier = asNonEmptyString(rec.workerTier) ?? 'medium';
  const coordinatorCapabilities = asStringArray(rec.coordinatorCapabilities);
  const workerCapabilities = asStringArray(rec.workerCapabilities);
  const escalateToTier = asNonEmptyString(rec.escalateToTier);
  const quotaOptimizationNote = asNonEmptyString(rec.quotaOptimizationNote);
  return {
    shouldDecompose: rec.shouldDecompose,
    strategy,
    coordinatorTier,
    workerTier,
    ...(coordinatorCapabilities && coordinatorCapabilities.length > 0
      ? { coordinatorCapabilities }
      : {}),
    ...(workerCapabilities && workerCapabilities.length > 0 ? { workerCapabilities } : {}),
    ...(escalateToTier ? { escalateToTier } : {}),
    ...(quotaOptimizationNote ? { quotaOptimizationNote } : {}),
  };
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
  private readonly quotaHeadroom?: () => Record<string, number> | undefined;
  private readonly claudeCliBin?: string;
  private readonly codexCliBin?: string;
  private readonly coreAdapter?: CoreCliAdapter;
  private readonly defaultPinnedModelPolicy?: PinnedModelPolicy;
  private readonly defaultCapabilityMode?: RoutingCapabilityMode;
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
    this.quotaHeadroom = options.quotaHeadroom;
    this.claudeCliBin = options.claudeCliBin;
    this.codexCliBin = options.codexCliBin;
    this.coreAdapter = options.coreAdapter;
    this.defaultPinnedModelPolicy = options.defaultPinnedModelPolicy;
    this.defaultCapabilityMode = options.defaultCapabilityMode;
    this.skipBinaryExistsCheck = options.skipBinaryExistsCheck ?? false;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onLog = options.onLog ?? (() => {});
  }

  getEffectiveRoutingSettings(): EffectiveRoutingSettings {
    const runtimePin = this.store.getPinnedModelPolicyOverride();
    const pinnedModelPolicy: PinnedModelPolicy = runtimePin ?? this.defaultPinnedModelPolicy ?? 'flexible';
    const pinnedModelPolicySource: EffectiveRoutingSettings['pinnedModelPolicySource'] = runtimePin
      ? 'runtime'
      : this.defaultPinnedModelPolicy
        ? 'env'
        : 'default';

    const runtimeCap = this.store.getRoutingCapabilityModeOverride();
    const capabilityMode: RoutingCapabilityMode = runtimeCap ?? this.defaultCapabilityMode ?? 'tier_first';
    const capabilityModeSource: EffectiveRoutingSettings['capabilityModeSource'] = runtimeCap
      ? 'runtime'
      : this.defaultCapabilityMode
        ? 'env'
        : 'default';

    return {
      pinnedModelPolicy,
      pinnedModelPolicySource,
      capabilityMode,
      capabilityModeSource,
    };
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

  /** CLI that `auto` falls back to: the first enabled one, never a disabled CLI. */
  defaultHarness(): 'agy' | 'claude' | 'codex' {
    return this.listEnabledHarnesses()[0] ?? 'agy';
  }

  getCoreAdapter(): CoreCliAdapter | undefined {
    return this.coreAdapter;
  }

  async inspectAvailableModels(): Promise<Array<{ slug: string; displayName: string }>> {
    if (!this.adapterRegistry.isDriverEnabled('agy')) return [];
    const worker = this.adapterRegistry.resolve('agy') as WorkerAdapter & {
      listAvailableModels?: (opts?: { timeoutMs?: number }) => Promise<Array<{ slug: string; displayName: string }>>;
    };
    if (typeof worker.listAvailableModels !== 'function') return [];
    try {
      return await worker.listAvailableModels({ timeoutMs: 15_000 });
    } catch {
      return [];
    }
  }

  private driverForHarness(harness?: ProjectHarness | null): string | undefined {
    if (!harness || harness === 'auto') return undefined;
    return HARNESS_TO_DRIVER[harness];
  }

  private providerForHarness(harness?: ProjectHarness | null): string | undefined {
    if (!harness || harness === 'auto') return undefined;
    return HARNESS_TO_PROVIDER[harness];
  }

  private resolveQuotaFailoverProvider(
    failedRoute: RouteDecisionSummary,
    cooledEntry: { provider?: string; reason?: string } | undefined,
    explicitPreferredProvider?: string,
  ): string | undefined {
    if (explicitPreferredProvider) return explicitPreferredProvider;
    const isAgy =
      AGY_PROVIDER_ALIASES.has((cooledEntry?.provider ?? '').toLowerCase()) ||
      AGY_PROVIDER_ALIASES.has((failedRoute.driver ?? '').toLowerCase());
    const isQuotaBlock =
      cooledEntry?.reason === 'quota_exhausted' ||
      cooledEntry?.reason === 'usage_threshold';
    if (isAgy && isQuotaBlock && this.listEnabledHarnesses().includes('claude')) {
      return 'claude-cli';
    }
    return undefined;
  }

  private async resolveClaudeWorkerRoute(
    architect: RouteDecisionSummary,
    capabilities: readonly string[],
    hasAttachments: boolean,
    workerTier: ConcreteTaskTier,
  ): Promise<RouteDecisionSummary> {
    // Opus delegated it: light work goes to Haiku, everything else to Sonnet.
    const tier: ConcreteTaskTier = workerTier === 'low' || workerTier === 'fast' ? 'fast' : 'medium';
    if (this.coreAdapter) {
      try {
        const resolved = await this.resolveRoute(tier, undefined, undefined, {
          allowEdits: true,
          hasAttachments,
          preferredProvider: 'claude-cli',
          preferredCapabilities: capabilities,
        });
        if (isClaudeDriver(resolved.driver) && !isClaudeOpusRoute(resolved)) {
          return resolved;
        }
      } catch {
        // Fall through to the static tier mapping.
      }
    }
    return {
      ...architect,
      driver: 'claude-cli',
      provider: 'claude-cli',
      groupId: 'claude-sonnet',
      modelId: CLAUDE_TIER_MODEL_MAP[tier],
      effectiveTier: tier,
      loadLevel: tierToLoadLevel(tier),
      effort: undefined,
      resolvedModel: undefined,
    };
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
    if (activeCooldowns.length === 0 || !this.adapterRegistry.isDriverEnabled('agy')) {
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
    routeOpts?: ResolveRouteOptions,
  ): Promise<Record<string, unknown>> {
    const effectiveCapabilityMode =
      routeOpts?.capabilityMode ?? this.getEffectiveRoutingSettings().capabilityMode;
    const providerHeadroom = this.quotaHeadroom?.();
    const coreOpts = {
      nowMs,
      ...(providerHeadroom ? { providerHeadroom } : {}),
      capabilityMode: effectiveCapabilityMode,
      ...(routeOpts?.dryRun === true ? { dryRun: true } : {}),
      ...(targetTier === 'auto' && routeOpts?.minTierFloor ? { minTier: routeOpts.minTierFloor } : {}),
      ...(routeOpts?.excludeModels && routeOpts.excludeModels.length > 0
        ? { excludeModels: routeOpts.excludeModels }
        : {}),
      ...(routeOpts?.preferredModel?.trim()
        ? { preferredModel: routeOpts.preferredModel.trim() }
        : {}),
      ...(routeOpts?.preferredProvider?.trim()
        ? { provider: routeOpts.preferredProvider.trim() }
        : {}),
      ...(routeOpts?.capabilities && routeOpts.capabilities.length > 0
        ? { capabilities: routeOpts.capabilities }
        : {}),
      ...(routeOpts?.preferredCapabilities && routeOpts.preferredCapabilities.length > 0
        ? { preferredCapabilities: routeOpts.preferredCapabilities }
        : {}),
    };
    const res = targetTier === 'auto'
      ? await this.coreAdapter!.routeAuto(prompt!, coreOpts)
      : await this.coreAdapter!.route(targetTier, coreOpts);
    if (res.ok === false) {
      const errObj = res.error as { message?: unknown; code?: unknown } | undefined;
      const code = typeof errObj?.code === 'string' ? `${errObj.code}: ` : '';
      const msg = typeof errObj?.message === 'string' ? errObj.message : 'route returned ok=false';
      throw new AdapterError('CLI_FAILED', `the-core route failed: ${redactSecrets(`${code}${msg}`)}`);
    }
    return res;
  }

  /** Routes a task. Without an explicit provider, the result always lands on an enabled CLI. */
  async resolveRoute(
    tier: TaskTier = 'medium',
    nowMs = this.nowFn(),
    prompt?: string,
    opts?: ResolveRouteOptions,
  ): Promise<RouteDecisionSummary> {
    if (opts?.preferredProvider?.trim()) return this.routeTask(tier, nowMs, prompt, opts);
    const harness = this.defaultHarness();
    const route = await this.routeTask(
      tier,
      nowMs,
      prompt,
      harness === 'agy' ? opts : { ...opts, preferredProvider: HARNESS_TO_PROVIDER[harness] },
    );
    if (!this.adapterRegistry.has(route.driver) || this.adapterRegistry.isDriverEnabled(route.driver)) return route;
    const pinned = opts?.preferredModel?.trim();
    // A pinned model that belongs to a disabled CLI must fail there, not run on another CLI.
    if (pinned && pinned.toLowerCase() === route.modelId?.toLowerCase()) return route;
    return this.mapHarnessRoute(route, harness, pinned);
  }

  private async routeTask(
    tier: TaskTier,
    nowMs: number,
    prompt?: string,
    opts?: ResolveRouteOptions,
  ): Promise<RouteDecisionSummary> {
    this.store.clearExpiredCooldowns(nowMs);

    if (!this.coreAdapter) {
      const eff = tier === 'auto' ? 'medium' : tier;
      return {
        source: 'default',
        driver: 'agy',
        groupId: 'agy-cli',
        ...(tier === 'auto' ? { requestedTier: 'auto' } : {}),
        effectiveTier: eff,
        loadLevel: tierToLoadLevel(eff),
      };
    }

    if (tier === 'auto' && !prompt?.trim()) {
      return {
        source: 'default',
        driver: 'agy',
        groupId: 'agy-cli',
        requestedTier: 'auto',
        effectiveTier: 'medium',
        loadLevel: 'VUA',
      };
    }

    let routeRes: Record<string, unknown> | undefined;
    let lastErr: unknown;
    try {
      routeRes = await this.invokeCoreRoute(tier, nowMs, prompt, opts);
    } catch (err) {
      if (!this.isRouterExhaustedError(err)) {
        throw err;
      }
      lastErr = err;
      const healed = await this.tryAutoHealCooldowns(nowMs);
      if (healed.length > 0) {
        try {
          routeRes = await this.invokeCoreRoute(tier, nowMs, prompt, opts);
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
            const escalated = await this.invokeCoreRoute(candidateTier, nowMs, undefined, opts);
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
    const excludedModels = asStringArray(nestedDecision?.excludedModels ?? routeRes.excludedModels);
    const fallbackCandidates = parseFallbackCandidates(
      nestedDecision?.fallbackCandidates ?? routeRes.fallbackCandidates,
    );
    const decomposition = parseDecomposition(routeRes.decomposition);

    const autoScore = typeof classification?.score === 'number' && Number.isFinite(classification.score)
      ? classification.score
      : undefined;
    const autoConfidence =
      typeof classification?.confidence === 'number' && Number.isFinite(classification.confidence)
        ? classification.confidence
        : undefined;
    const autoAmbiguous =
      classification?.ambiguous === true ||
      (autoConfidence !== undefined && autoConfidence < 0.6);
    const autoReason = asNonEmptyString(classification?.reason);
    const autoSignals = asStringArray(classification?.signals) ?? [];
    const autoTaskKind = asNonEmptyString(classification?.taskKind);
    const rawLoadLevel = asNonEmptyString(classification?.loadLevel);
    const autoCategory = asNonEmptyString(classification?.category);
    const autoWorkloadRole = asNonEmptyString(classification?.workloadRole);
    const autoPreferredCapabilities = asStringArray(classification?.preferredCapabilities);

    let effectiveRouteRes = routeRes;
    let effectiveNestedDecision = nestedDecision;
    let resolvedGroupId = groupId;
    let resolvedModelId = modelId;
    let resolvedProvider = provider;
    let resolvedExplicitDriver = explicitDriver;
    let resolvedEffort = effort;
    let resolvedEffectiveTier = effectiveTier;
    let resolvedExcludedGroups = excludedGroups;
    let resolvedFallbackCandidates = fallbackCandidates;
    let tierAdjustmentReason: string | undefined;

    if (tier === 'auto') {
      this.onLog(
        'info',
        'COMPLEXITY_DETECTED',
        `auto-route tier=${effectiveTier} group=${groupId}${autoScore !== undefined ? ` score=${autoScore}` : ''}${autoConfidence !== undefined ? ` confidence=${autoConfidence}` : ''}${autoAmbiguous ? ' ambiguous=true' : ''}${autoSignals.length > 0 ? ` signals=${autoSignals.join(',')}` : ''}`,
      );

      const structural = analyzePromptStructuralSignals(prompt ?? '');
      let floorTarget: ConcreteTaskTier | null = null;
      let floorReason = '';
      if (effectiveTier === 'fast' && opts?.allowEdits === true && autoTaskKind && autoTaskKind !== 'simple_qa') {
        floorTarget = 'medium';
        floorReason = `taskKind=${autoTaskKind}`;
      } else if (opts?.recentThreadFailure === true && (effectiveTier === 'fast' || effectiveTier === 'low')) {
        floorTarget = 'medium';
        floorReason = 'reason=recent_thread_failure';
      } else if (effectiveTier === 'fast' && opts?.allowEdits === true && autoAmbiguous) {
        floorTarget = 'medium';
        floorReason = 'reason=ambiguous_auto_route';
      } else if (
        (effectiveTier === 'fast' || (effectiveTier === 'low' && autoAmbiguous)) &&
        structural.suggestsMedium
      ) {
        floorTarget = 'medium';
        floorReason = `reason=structural:${structural.reasons.join('+')}`;
      } else if (effectiveTier === 'fast' && opts?.hasAttachments === true) {
        floorTarget = 'low';
        floorReason = 'reason=has_attachments';
      } else if (effectiveTier === 'fast' && opts?.hasThreadHistory === true) {
        floorTarget = 'low';
        floorReason = 'reason=thread_history';
      }

      if (opts?.minTierFloor) {
        const currentRank = TIER_RANK[floorTarget ?? effectiveTier] ?? 0;
        const minRank = TIER_RANK[opts.minTierFloor] ?? 0;
        if (minRank > currentRank) {
          floorTarget = opts.minTierFloor;
          floorReason = floorReason ? `${floorReason}+min_tier_floor` : 'reason=min_tier_floor';
        }
      }

      if (floorTarget) {
        try {
          const bumpPreferredCaps =
            effectiveTier === 'fast' && floorTarget !== 'fast'
              ? (autoPreferredCapabilities ?? []).filter((c) => c !== 'fast')
              : (autoPreferredCapabilities ?? []);
          const bumpOpts: ResolveRouteOptions = {
            ...opts,
            ...(bumpPreferredCaps.length > 0 && !opts?.preferredCapabilities?.length
              ? { preferredCapabilities: bumpPreferredCaps }
              : {}),
          };
          const bumpedRes = await this.invokeCoreRoute(floorTarget, nowMs, undefined, bumpOpts);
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
          resolvedFallbackCandidates =
            parseFallbackCandidates(
              effectiveNestedDecision?.fallbackCandidates ?? effectiveRouteRes.fallbackCandidates,
            ) ?? resolvedFallbackCandidates;
          tierAdjustmentReason = `${effectiveTier}->${floorTarget} (${floorReason})`;
          this.onLog(
            'info',
            'COMPLEXITY_FLOOR_BUMP',
            `auto-route floor bump ${effectiveTier}->${floorTarget} group=${resolvedGroupId} ${floorReason}`,
          );
        } catch (err) {
          if (!this.isRouterExhaustedError(err)) {
            throw err;
          }
          this.onLog(
            'warn',
            'complexity_floor_bump_skipped',
            `Floor bump ${effectiveTier}->${floorTarget} unavailable (${floorReason}); keeping group=${resolvedGroupId}.`,
          );
        }
      }
    }

    const driver = this.mapDriverKey(resolvedProvider, resolvedExplicitDriver);
    const loadLevel: 'NHE' | 'VUA' | 'NANG' =
      !tierAdjustmentReason && (rawLoadLevel === 'NHE' || rawLoadLevel === 'VUA' || rawLoadLevel === 'NANG')
        ? rawLoadLevel
        : tierToLoadLevel(resolvedEffectiveTier);
    const effectivePreferredCapabilities =
      tierAdjustmentReason && effectiveTier === 'fast' && resolvedEffectiveTier !== 'fast'
        ? (autoPreferredCapabilities ?? []).filter((c) => c !== 'fast')
        : autoPreferredCapabilities;

    return {
      source: 'core',
      driver,
      groupId: resolvedGroupId,
      ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
      ...(resolvedProvider ? { provider: resolvedProvider } : {}),
      ...(resolvedEffort ? { effort: resolvedEffort } : {}),
      ...(tier === 'auto' ? { requestedTier: 'auto' } : {}),
      effectiveTier: resolvedEffectiveTier,
      loadLevel,
      ...(autoCategory ? { category: autoCategory } : {}),
      ...(autoWorkloadRole ? { workloadRole: autoWorkloadRole } : {}),
      ...(effectivePreferredCapabilities && effectivePreferredCapabilities.length > 0
        ? { preferredCapabilities: effectivePreferredCapabilities }
        : opts?.preferredCapabilities && opts.preferredCapabilities.length > 0
          ? { preferredCapabilities: [...opts.preferredCapabilities] }
          : {}),
      ...(autoScore !== undefined ? { autoScore } : {}),
      ...(autoConfidence !== undefined ? { autoConfidence } : {}),
      ...(autoAmbiguous ? { autoAmbiguous: true } : {}),
      ...(autoReason ? { autoReason } : {}),
      ...(tierAdjustmentReason ? { tierAdjustmentReason } : {}),
      ...(resolvedExcludedGroups.length > 0 ? { excludedGroups: resolvedExcludedGroups } : {}),
      ...(excludedModels && excludedModels.length > 0 ? { excludedModels } : {}),
      ...(resolvedFallbackCandidates ? { fallbackCandidates: resolvedFallbackCandidates } : {}),
      ...(decomposition ? { decomposition } : {}),
    };
  }

  /** Route a chat turn actually runs on: resolveRoute plus the no-Haiku raise. */
  async resolveChatRoute(
    tier: TaskTier,
    nowMs?: number,
    prompt?: string,
    opts?: ResolveRouteOptions,
  ): Promise<RouteDecisionSummary> {
    const route = await this.resolveRoute(tier, nowMs, prompt, opts);
    return this.applyExplicitHarnessOverride(route, undefined, opts?.preferredModel);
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

  /** Haiku only serves as a delegated worker, so a routed Claude turn is raised to low. */
  private applyExplicitHarnessOverride(
    routeDecision: RouteDecisionSummary,
    harness: ProjectHarness | undefined,
    explicitModel?: string,
  ): RouteDecisionSummary {
    const mapped = this.mapHarnessRoute(routeDecision, harness, explicitModel);
    if (
      explicitModel?.trim() ||
      !isClaudeDriver(mapped.driver) ||
      !normalizeClaudeModel(mapped.modelId)?.includes('haiku')
    ) {
      return mapped;
    }
    const tier = mapped.effectiveTier === 'fast' ? 'low' : mapped.effectiveTier;
    return {
      ...mapped,
      modelId: CLAUDE_TIER_MODEL_MAP.medium,
      effectiveTier: tier,
      loadLevel: tierToLoadLevel(tier),
      effort: undefined,
    };
  }

  private mapHarnessRoute(
    routeDecision: RouteDecisionSummary,
    harness: ProjectHarness | undefined,
    explicitModel?: string,
  ): RouteDecisionSummary {
    const trimmedExplicitModel = explicitModel?.trim();
    const targetDriver = this.driverForHarness(harness);
    if (!targetDriver || harness === 'auto' || !harness) {
      return trimmedExplicitModel
        ? { ...routeDecision, modelId: trimmedExplicitModel }
        : routeDecision;
    }
    if (routeDecision.driver === targetDriver) {
      return trimmedExplicitModel
        ? { ...routeDecision, modelId: trimmedExplicitModel }
        : routeDecision;
    }
    const nextGroupId = HARNESS_TO_GROUP[harness];
    const concreteTier = toConcreteTier(routeDecision.effectiveTier);
    const mappedHarnessModel = trimmedExplicitModel
      ? trimmedExplicitModel
      : harness === 'claude'
        ? CLAUDE_TIER_MODEL_MAP[concreteTier]
        : undefined;
    return {
      ...routeDecision,
      driver: targetDriver,
      groupId: nextGroupId,
      provider: targetDriver === 'agy' ? 'agy-cli' : targetDriver,
      ...(mappedHarnessModel ? { modelId: mappedHarnessModel } : { modelId: undefined }),
    };
  }

  private collectRetryExcludedModels(route: RouteDecisionSummary, nowMs: number): string[] {
    const out = new Set<string>(route.excludedModels ?? []);
    if (route.modelId) {
      out.add(route.modelId);
    }
    const groupCooldown = this.store
      .getActiveCooldownGroups(nowMs)
      .find((c) => c.groupId === route.groupId);
    const exhaustedFamily =
      groupCooldown && (groupCooldown.reason === 'quota_exhausted' || groupCooldown.reason === 'usage_threshold')
        ? extractQuotaFamily(route.modelId)
        : undefined;
    if (exhaustedFamily && route.fallbackCandidates) {
      const hasAlternateFamily = route.fallbackCandidates.some(
        (cand) => extractQuotaFamily(cand.modelId) !== exhaustedFamily,
      );
      if (hasAlternateFamily) {
        for (const cand of route.fallbackCandidates) {
          if (extractQuotaFamily(cand.modelId) === exhaustedFamily) {
            out.add(cand.modelId);
          }
        }
      }
    }
    return [...out];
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
    const hasAttachments = input.hasAttachments ?? Boolean(input.extraDirs && input.extraDirs.length > 0);
    const isNonAgyHarness = Boolean(
      input.harness && input.harness !== 'auto' && input.harness !== 'agy',
    );
    const preferredProvider = this.providerForHarness(input.harness);

    const recentTurns = input.threadId
      ? this.store.listThreadTurns(input.threadId, input.taskId ?? undefined, 2)
      : [];
    const hasThreadHistory = Boolean(
      input.threadId && buildThreadHistory(this.store, input.threadId, input.taskId ?? undefined, undefined),
    );
    const recentThreadFailure = recentTurns[0]?.status === 'failed';

    let baseRoute: RouteDecisionSummary;
    try {
      baseRoute = await this.resolveRoute(tier, undefined, prompt, {
        allowEdits,
        hasAttachments,
        hasThreadHistory,
        recentThreadFailure,
        ...(preferredProvider ? { preferredProvider } : {}),
        ...(input.model?.trim() ? { preferredModel: input.model.trim() } : {}),
      });
    } catch (err) {
      if (isNonAgyHarness && err instanceof AdapterError && err.code === 'QUOTA_EXHAUSTED') {
        const eff = tier === 'auto' ? 'medium' : tier;
        baseRoute = {
          source: 'default',
          driver: HARNESS_TO_DRIVER[input.harness as 'claude' | 'codex'],
          groupId: HARNESS_TO_GROUP[input.harness as 'claude' | 'codex'],
          provider: HARNESS_TO_DRIVER[input.harness as 'claude' | 'codex'],
          ...(tier === 'auto' ? { requestedTier: 'auto' } : {}),
          effectiveTier: eff,
          loadLevel: tierToLoadLevel(eff),
        };
      } else {
        throw err;
      }
    }

    const routeDecision = this.applyExplicitHarnessOverride(baseRoute, input.harness, input.model);
    const worker = this.resolveWorker(routeDecision);
    const effectiveHarness = this.harnessFromDriver(routeDecision.driver);
    if (!input.dryRun) {
      input.onRouteResolved?.({ routeDecision, workerName: worker.name });
    }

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

    // Session IDs are CLI-specific: the caller looked this one up for the requested harness
    // (the default CLI when auto), so never hand it to another CLI after a failover.
    const conversationOwner =
      input.harness && input.harness !== 'auto' ? input.harness : this.defaultHarness();
    const conversationIdFor = (route: RouteDecisionSummary): string | undefined => {
      const cli = this.harnessFromDriver(route.driver);
      if (input.threadSessions) return input.threadSessions[cli];
      return cli === conversationOwner ? input.conversationId : undefined;
    };

    interface StepOverrides {
      prompt?: string;
      mode?: ExecutionMode;
      allowEdits?: boolean;
      conversationId?: string | null;
      /** The resumed session already received the history in an earlier step. */
      skipHistory?: boolean;
    }
    const buildWorkerTask = async (route: RouteDecisionSummary, overrides?: StepOverrides) => {
      const effectiveModel = route.modelId;
      const effectiveEffort = input.effort?.trim() || route.effort;
      const concreteTier = toConcreteTier(route.effectiveTier);
      const stepMode = overrides?.mode ?? effectiveMode;
      const stepAllowEdits = overrides?.allowEdits ?? allowEdits;
      const stepConvId =
        overrides && 'conversationId' in overrides
          ? (overrides.conversationId ?? undefined)
          : conversationIdFor(route);
      // A new session (e.g. after failover) or a stale one misses turns handled elsewhere.
      const history = input.threadId && !overrides?.skipHistory
        ? buildThreadHistory(this.store, input.threadId, input.taskId ?? undefined, stepConvId,
          input.historySince ? { sinceIso: input.historySince } : undefined)
        : undefined;
      const stepPrompt = overrides?.prompt ?? prompt;
      const stepContext = input.contextFor
        ? await input.contextFor(this.harnessFromDriver(route.driver), Boolean(stepConvId))
        : input.contextBlock;
      return {
        runId: runId!,
        prompt: history ? `${stepPrompt}\n\n${threadHistoryNote(history)}` : stepPrompt,
        ...(history || input.untrustedInputs
          ? { untrustedInputs: [...(input.untrustedInputs ?? []), ...(history ? [history] : [])] }
          : {}),
        cwd: effectiveCwd,
        ...(preparedWorktree ? { worktreeBranch: preparedWorktree.branch } : {}),
        ...(input.extraDirs && input.extraDirs.length > 0 ? { extraDirs: input.extraDirs } : {}),
        tier: concreteTier,
        groupId: route.groupId,
        mode: stepMode,
        allowEdits: stepAllowEdits,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        ...(stepConvId ? { conversationId: stepConvId } : {}),
        ...(input.disableSlashCommands !== undefined
          ? { disableSlashCommands: input.disableSlashCommands }
          : {}),
        ...(stepContext ? { contextBlock: stepContext } : {}),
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

    const runTrackedStep = async (
      route: RouteDecisionSummary,
      stepWorker: WorkerAdapter,
      overrides?: StepOverrides,
    ): Promise<StepOutcome> => {
      const task = await buildWorkerTask(route, overrides);
      const resilientWorker: WorkerAdapter = !task.conversationId ? stepWorker : {
        name: stepWorker.name,
        execute: async (prepared) => {
          try {
            return await stepWorker.execute(prepared);
          } catch (err) {
            // Without output no model ran, so starting over repeats nothing.
            const lost = err instanceof AdapterError && !err.usage?.outputTokens && LOST_SESSION_RE.test(err.message);
            if (!lost || prepared.signal?.aborted) throw err;
            this.onLog('info', 'session_lost_restarted', `The ${stepWorker.name} session of run ${runId} is gone; starting a new one.`);
            const fresh = await buildWorkerTask(route, { ...overrides, conversationId: null, skipHistory: false });
            return stepWorker.execute({ ...fresh, ...(prepared.signal ? { signal: prepared.signal } : {}) });
          }
        },
      };
      input.onRouteResolved?.({ routeDecision: route, workerName: stepWorker.name });
      let usage: WorkerUsage | undefined;
      try {
        return await this.orchestrator.runStep({
          runId: runId!,
          worker: resilientWorker,
          task,
          signal: input.signal,
          notifyChannelId: input.notifyChannelId,
          ...(input.deferLessonPersistence ? { deferLessonPersistence: true } : {}),
          ...(input.unattended ? { unattended: true } : {}),
          ...(getWorktreeCardInfo ? { getWorktreeCardInfo } : {}),
          onUsage: (reported) => {
            usage = reported;
          },
        });
      } finally {
        const model = usage?.model ?? route.modelId;
        input.onStepUsage?.({
          worker: stepWorker.name,
          tier: route.effectiveTier,
          ...(model ? { model } : {}),
          ...(usage ? { usage } : {}),
        });
      }
    };

    let activeRoute = routeDecision;
    let activeWorker = worker;
    let claudeArchitectFailed = false;
    let activeTaskPrompt = prompt;
    let phasedSplitUsed = false;
    let fallbackUsed = false;
    const phaseTrace: string[] = [];

    const { pinnedModelPolicy } = this.getEffectiveRoutingSettings();
    const hasPinnedModel = Boolean(input.model?.trim());
    const strictPinActive = pinnedModelPolicy === 'strict' && hasPinnedModel;

    const effectiveSplit: SplitStrategy = input.splitStrategy ?? 'auto';
    const nativeOrchestratorActive = isNativeAgyOrchestratorModel(
      activeRoute.modelId,
      activeRoute.driver,
    );
    if (
      (effectiveSplit === 'auto' || effectiveSplit === 'phased') &&
      nativeOrchestratorActive &&
      activeRoute.decomposition?.shouldDecompose === true
    ) {
      this.onLog(
        'info',
        'native_orchestrator_single_session',
        `Skipping external 2-phase split for native orchestrator model "${activeRoute.modelId}".`,
      );
    }
    const shouldRunPhasedSplit =
      !input.signal?.aborted &&
      allowEdits &&
      !strictPinActive &&
      !nativeOrchestratorActive &&
      (effectiveSplit === 'phased' ||
        (effectiveSplit === 'auto' &&
          tier === 'auto' &&
          activeRoute.decomposition?.shouldDecompose === true));

    // Phase 1 may resume the thread's session; a same-CLI phase 2 then continues it.
    let phasedSession: { harness: string; conversationId: string } | undefined;

    if (shouldRunPhasedSplit) {
      const coordTier = toConcreteTier(activeRoute.decomposition?.coordinatorTier, 'high');
      const targetWorkerTier = toConcreteTier(activeRoute.decomposition?.workerTier, 'medium');
      const coordCaps =
        activeRoute.decomposition?.coordinatorCapabilities ??
        ['architecture', 'agentic_coding', 'reasoning', 'code'];
      let coordRoute = activeRoute;
      if (
        this.coreAdapter &&
        (toConcreteTier(activeRoute.effectiveTier) !== coordTier ||
          (!hasPinnedModel &&
            activeRoute.workloadRole !== 'deep_architect' &&
            activeRoute.workloadRole !== 'system_architect'))
      ) {
        try {
          const resolvedCoord = await this.resolveRoute(coordTier, undefined, undefined, {
            allowEdits: false,
            hasAttachments,
            ...(preferredProvider ? { preferredProvider } : {}),
            preferredCapabilities: coordCaps,
          });
          coordRoute = this.applyExplicitHarnessOverride(resolvedCoord, input.harness);
        } catch {
          coordRoute = activeRoute;
        }
      }
      const coordWorker = this.resolveWorker(coordRoute);
      const coordModelLabel = coordRoute.modelId ?? coordRoute.groupId;
      input.onProgress?.(
        `📐 Phase 1/2 [${coordRoute.effectiveTier.toUpperCase()} • ${coordModelLabel}]: Phân tích kiến trúc & lập đặc tả triển khai...`,
      );

      const phase1Outcome = await runTrackedStep(
        coordRoute,
        coordWorker,
        {
          prompt: buildArchitectPrompt(prompt),
          mode: 'plan',
          allowEdits: false,
          conversationId: conversationIdFor(coordRoute) ?? null,
        },
      );

      if (phase1Outcome.outcome === 'cancelled' || phase1Outcome.outcome === 'hitl_required') {
        const finalCoordRoute = attachResolution(coordRoute, phase1Outcome);
        return {
          dryRun: false,
          runId,
          workdir: safeWorkdir,
          effectiveCwd,
          workerName: coordWorker.name,
          mode: effectiveMode,
          isolation: effectiveIsolation,
          ...(preparedWorktree ? { preparedWorktree } : {}),
          routeDecision: finalCoordRoute,
          fallbackUsed: false,
          stepOutcome: phase1Outcome,
        };
      }

      if (phase1Outcome.outcome === 'step_failed') {
        const phase1NowMs = this.nowFn();
        const phase1CooledEntry = this.store
          .getActiveCooldownGroups(phase1NowMs)
          .find((item) => item.groupId === coordRoute.groupId);
        if (phase1CooledEntry) {
          if (strictPinActive || !this.coreAdapter) {
            return {
              dryRun: false,
              runId,
              workdir: safeWorkdir,
              effectiveCwd,
              workerName: coordWorker.name,
              mode: effectiveMode,
              isolation: effectiveIsolation,
              ...(preparedWorktree ? { preparedWorktree } : {}),
              routeDecision: attachResolution(coordRoute, phase1Outcome),
              fallbackUsed: false,
              stepOutcome: phase1Outcome,
            };
          }
          const retryTier = toConcreteTier(coordRoute.effectiveTier);
          const retryExcludedModels = this.collectRetryExcludedModels(coordRoute, phase1NowMs);
          const fallbackProvider = this.resolveQuotaFailoverProvider(
            coordRoute,
            phase1CooledEntry,
            preferredProvider,
          );
          let phase1Fallback: RouteDecisionSummary | undefined;
          try {
            let resolvedFallback: RouteDecisionSummary;
            try {
              resolvedFallback = await this.resolveRoute(retryTier, phase1NowMs, prompt, {
                allowEdits,
                hasAttachments,
                ...(fallbackProvider ? { preferredProvider: fallbackProvider } : {}),
                ...(retryExcludedModels.length > 0 ? { excludeModels: retryExcludedModels } : {}),
              });
            } catch (err) {
              if (fallbackProvider && fallbackProvider !== preferredProvider) {
                resolvedFallback = await this.resolveRoute(retryTier, phase1NowMs, prompt, {
                  allowEdits,
                  hasAttachments,
                  ...(preferredProvider ? { preferredProvider } : {}),
                  ...(retryExcludedModels.length > 0 ? { excludeModels: retryExcludedModels } : {}),
                });
              } else {
                throw err;
              }
            }
            const candidate = this.applyExplicitHarnessOverride(resolvedFallback, input.harness);
            if (
              candidate.groupId !== coordRoute.groupId ||
              (candidate.modelId && candidate.modelId !== coordRoute.modelId)
            ) {
              phase1Fallback = candidate;
            }
          } catch {
            phase1Fallback = undefined;
          }
          if (!phase1Fallback) {
            return {
              dryRun: false,
              runId,
              workdir: safeWorkdir,
              effectiveCwd,
              workerName: coordWorker.name,
              mode: effectiveMode,
              isolation: effectiveIsolation,
              ...(preparedWorktree ? { preparedWorktree } : {}),
              routeDecision: attachResolution(coordRoute, phase1Outcome),
              fallbackUsed: false,
              stepOutcome: phase1Outcome,
            };
          }
          this.onLog(
            'warn',
            'phase1_quota_fallback',
            `Phase 1 group/model "${coordRoute.groupId}/${coordRoute.modelId ?? 'default'}" entered cooldown; falling back once to "${phase1Fallback.groupId}/${phase1Fallback.modelId ?? 'default'}".`,
          );
          activeRoute = phase1Fallback;
          activeWorker = this.resolveWorker(activeRoute);
          fallbackUsed = true;
        }
      }

      const blueprintText = extractBlueprint(phase1Outcome);
      if (!blueprintText && !fallbackUsed && isClaudeOpusRoute(coordRoute)) {
        claudeArchitectFailed = true;
      }

      if (blueprintText) {
        const resolvedPhase1Route = attachResolution(coordRoute, phase1Outcome);
        phaseTrace.push(
          `architect:${resolvedPhase1Route.effectiveTier}(${resolvedPhase1Route.resolvedModel ?? resolvedPhase1Route.modelId ?? resolvedPhase1Route.groupId})`,
        );

        let workerRoute = activeRoute;
        const workerCaps =
          activeRoute.decomposition?.workerCapabilities ??
          (targetWorkerTier === 'medium' ? ['agentic_coding', 'code'] : ['code']);
        if (isClaudeOpusRoute(coordRoute)) {
          workerRoute = await this.resolveClaudeWorkerRoute(
            coordRoute,
            workerCaps,
            hasAttachments,
            targetWorkerTier,
          );
        } else if (this.coreAdapter) {
          try {
            const resolvedWorker = await this.resolveRoute(targetWorkerTier, undefined, undefined, {
              allowEdits: true,
              hasAttachments,
              ...(preferredProvider ? { preferredProvider } : {}),
              preferredCapabilities: workerCaps,
            });
            workerRoute = this.applyExplicitHarnessOverride(resolvedWorker, input.harness);
          } catch {
            workerRoute = this.applyExplicitHarnessOverride(
              { ...activeRoute, modelId: undefined },
              input.harness,
            );
          }
        } else {
          workerRoute = this.applyExplicitHarnessOverride(
            {
              ...activeRoute,
              effectiveTier: targetWorkerTier,
              loadLevel: tierToLoadLevel(targetWorkerTier),
              modelId: undefined,
            },
            input.harness,
          );
        }

        activeRoute = {
          ...workerRoute,
          ...(activeRoute.requestedTier ? { requestedTier: activeRoute.requestedTier } : {}),
          ...(activeRoute.decomposition ? { decomposition: activeRoute.decomposition } : {}),
          phasedSplitUsed: true,
        };
        activeWorker = this.resolveWorker(activeRoute);
        phasedSplitUsed = true;
        activeTaskPrompt = buildImplementationPrompt(blueprintText, prompt);
        const resumedId = conversationIdFor(coordRoute);
        if (resumedId && phase1Outcome.outcome === 'auto_approved') {
          phasedSession = {
            harness: this.harnessFromDriver(coordRoute.driver),
            conversationId: phase1Outcome.conversationId ?? resumedId,
          };
        }
        const workerModelLabel = activeRoute.modelId ?? activeRoute.groupId;
        input.onProgress?.(
          `🛠️ Phase 2/2 [${activeRoute.effectiveTier.toUpperCase()} • ${workerModelLabel}]: Triển khai code & chạy kiểm chứng...`,
        );
        this.onLog(
          'info',
          'LOAD_SPLIT_PHASED',
          `Phased load split architect=${resolvedPhase1Route.effectiveTier} -> worker=${activeRoute.effectiveTier} (${workerModelLabel}).`,
        );
      }
    }

    // Runs activeRoute. An Opus route with edits (primary or failover) only plans,
    // then hands implementation to a worker.
    const executeActiveRoute = async (): Promise<StepOutcome> => {
      const architectRoute = activeRoute;
      if (
        !allowEdits
        || phasedSplitUsed
        || claudeArchitectFailed
        || strictPinActive
        || effectiveSplit === 'single'
        || input.signal?.aborted
        || !isClaudeOpusRoute(architectRoute)
      ) {
        const resume =
          phasedSession && this.harnessFromDriver(activeRoute.driver) === phasedSession.harness
            ? { conversationId: phasedSession.conversationId, skipHistory: true }
            : {};
        return runTrackedStep(
          activeRoute,
          activeWorker,
          { prompt: activeTaskPrompt, ...resume },
        );
      }

      // A resumed Opus session plans with its own memory; the worker then continues that session.
      const resumedId = conversationIdFor(architectRoute);
      input.onProgress?.(
        `📐 Phase 1/2 [${architectRoute.effectiveTier.toUpperCase()} • ${architectRoute.modelId}]: Phân tích kiến trúc & lập đặc tả triển khai...`,
      );
      const planOutcome = await runTrackedStep(
        architectRoute,
        activeWorker,
        {
          prompt: buildArchitectPrompt(prompt),
          mode: 'plan',
          allowEdits: false,
          conversationId: resumedId ?? null,
        },
      );
      const blueprint = extractBlueprint(planOutcome);
      if (!blueprint) {
        // hitl/cancel/failure stop here; Opus never edits directly.
        return planOutcome;
      }

      const architect = attachResolution(architectRoute, planOutcome);
      phaseTrace.push(
        `architect:${architect.effectiveTier}(${architect.resolvedModel ?? architect.modelId ?? architect.groupId})`,
      );
      const workerRoute = await this.resolveClaudeWorkerRoute(
        architectRoute,
        architectRoute.decomposition?.workerCapabilities ?? ['agentic_coding', 'code'],
        hasAttachments,
        toConcreteTier(architectRoute.decomposition?.workerTier, 'medium'),
      );
      activeRoute = {
        ...workerRoute,
        ...(architectRoute.requestedTier ? { requestedTier: architectRoute.requestedTier } : {}),
        ...(architectRoute.decomposition ? { decomposition: architectRoute.decomposition } : {}),
        phasedSplitUsed: true,
      };
      activeWorker = this.resolveWorker(activeRoute);
      phasedSplitUsed = true;
      activeTaskPrompt = buildImplementationPrompt(blueprint, prompt);
      input.onProgress?.(
        `🛠️ Phase 2/2 [${activeRoute.effectiveTier.toUpperCase()} • ${activeRoute.modelId}]: Triển khai code & chạy kiểm chứng...`,
      );
      const plannedSessionId = resumedId && planOutcome.outcome === 'auto_approved'
        ? (planOutcome.conversationId ?? resumedId)
        : undefined;
      return runTrackedStep(
        activeRoute,
        activeWorker,
        {
          prompt: activeTaskPrompt,
          ...(plannedSessionId ? { conversationId: plannedSessionId, skipHistory: true } : {}),
        },
      );
    };

    let stepOutcome = await executeActiveRoute();
    activeRoute = attachResolution(activeRoute, stepOutcome);

    if (
      !fallbackUsed &&
      !strictPinActive &&
      this.coreAdapter &&
      stepOutcome.outcome === 'step_failed' &&
      !input.signal?.aborted
    ) {
      const nowMs = this.nowFn();
      const cooledEntry = this.store
        .getActiveCooldownGroups(nowMs)
        .find((item) => item.groupId === activeRoute.groupId);
      if (cooledEntry) {
        const retryTier: TaskTier = toConcreteTier(activeRoute.effectiveTier);
        const retryExcludedModels = this.collectRetryExcludedModels(activeRoute, nowMs);
        const fallbackProvider = this.resolveQuotaFailoverProvider(
          activeRoute,
          cooledEntry,
          preferredProvider,
        );
        let resolvedFallback: RouteDecisionSummary;
        try {
          resolvedFallback = await this.resolveRoute(retryTier, nowMs, prompt, {
            allowEdits,
            hasAttachments,
            ...(fallbackProvider ? { preferredProvider: fallbackProvider } : {}),
            ...(retryExcludedModels.length > 0 ? { excludeModels: retryExcludedModels } : {}),
          });
        } catch (err) {
          if (fallbackProvider && fallbackProvider !== preferredProvider) {
            resolvedFallback = await this.resolveRoute(retryTier, nowMs, prompt, {
              allowEdits,
              hasAttachments,
              ...(preferredProvider ? { preferredProvider } : {}),
              ...(retryExcludedModels.length > 0 ? { excludeModels: retryExcludedModels } : {}),
            });
          } else {
            throw err;
          }
        }
        const fallbackRoute = this.applyExplicitHarnessOverride(resolvedFallback, input.harness);
        if (
          fallbackRoute.groupId !== activeRoute.groupId ||
          (fallbackRoute.modelId && fallbackRoute.modelId !== activeRoute.modelId)
        ) {
          this.onLog(
            'warn',
            'core_route_fallback',
            `Group/model "${activeRoute.groupId}/${activeRoute.modelId ?? 'default'}" entered cooldown; retrying once via "${fallbackRoute.groupId}/${fallbackRoute.modelId ?? 'default'}".`,
          );
          activeRoute = {
            ...fallbackRoute,
            ...(phasedSplitUsed ? { phasedSplitUsed: true } : {}),
          };
          activeWorker = this.resolveWorker(activeRoute);
          fallbackUsed = true;
          stepOutcome = await executeActiveRoute();
          activeRoute = attachResolution(activeRoute, stepOutcome);
        }
      } else if (
        (phasedSplitUsed || (tier === 'auto' && effectiveSplit !== 'single')) &&
        toConcreteTier(activeRoute.effectiveTier) !== 'high'
      ) {
        const prevTier = toConcreteTier(activeRoute.effectiveTier);
        const nextTier = TIER_ESCALATION_ORDER[prevTier][0];
        if (nextTier) {
          try {
            const escalatedBase = await this.resolveRoute(nextTier, nowMs, undefined, {
              allowEdits,
              hasAttachments,
              ...(preferredProvider ? { preferredProvider } : {}),
            });
            const escalatedRoute = this.applyExplicitHarnessOverride(escalatedBase, input.harness);
            this.onLog(
              'warn',
              'worker_failure_tier_escalated',
              `Worker failed on tier "${prevTier}"; escalating once to tier "${nextTier}" (${escalatedRoute.modelId ?? escalatedRoute.groupId}).`,
            );
            input.onProgress?.(
              `⬆️ Tự nâng bậc tải ${prevTier.toUpperCase()} -> ${nextTier.toUpperCase()} sau lỗi bước đầu...`,
            );
            activeRoute = {
              ...escalatedRoute,
              ...(phasedSplitUsed ? { phasedSplitUsed: true } : {}),
              escalatedFromTier: prevTier,
            };
            activeWorker = this.resolveWorker(activeRoute);
            fallbackUsed = true;
            stepOutcome = await executeActiveRoute();
            activeRoute = attachResolution(activeRoute, stepOutcome);
          } catch {
            // Keep original stepOutcome if escalation tier is unavailable.
          }
        }
      }
    }

    if (phasedSplitUsed) {
      phaseTrace.push(
        `implement:${activeRoute.effectiveTier}(${activeRoute.resolvedModel ?? activeRoute.modelId ?? activeRoute.groupId})`,
      );
      activeRoute = {
        ...activeRoute,
        phasedSplitUsed: true,
        phaseTrace,
      };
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
