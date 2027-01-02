import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { watchChanges, type ChangeReport } from './change-log.ts';
import { redactSecrets, redactUnknown } from '../policy/redact.ts';
import { SCHEMA_SQL } from './schema.ts';

const MAX_SAFE_SQLITE_INT = Number.MAX_SAFE_INTEGER;
const MAX_COOLDOWN_HORIZON_MS = 30 * 24 * 60 * 60_000;
const DEFAULT_FALLBACK_COOLDOWN_MS = 60 * 60_000;

export type RunStatus =
  | 'pending'
  | 'running'
  | 'waiting_hitl'
  | 'approved'
  | 'rejected'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type HitlStatus = 'pending' | 'approved' | 'rejected' | 'paused' | 'expired';
export type LogLevel = 'info' | 'warn' | 'error';
export type CooldownReason = '429_rate_limit' | 'quota_exhausted' | 'usage_threshold';
export type TaskQueueStatus =
  | 'queued'
  | 'running'
  | 'waiting_hitl'
  | 'completed'
  | 'failed'
  | 'cancelled';
export type BusyInputMode = 'queue' | 'steer';
export type ProjectDefaultMode = 'plan' | 'accept-edits' | 'turbo';
export type ProjectDefaultTier = 'auto' | 'fast' | 'low' | 'medium' | 'high';
export type ProjectIsolationMode = 'none' | 'worktree';
export type ProjectHarness = 'auto' | 'agy' | 'claude' | 'codex';
export type ProjectSplitStrategy = 'auto' | 'single' | 'phased';
export type ProjectUsagePeriod = 'all' | '7d' | '24h';
export interface RecordProjectUsageMeta {
  taskId?: string | null;
  runId?: string | null;
  threadId?: string | null;
  tier?: string | null;
  model?: string | null;
  harness?: string | null;
  phasedSplit?: boolean;
  durationMs?: number | null;
  recordedAt?: string;
}
export interface ProjectUsageBucketDetail {
  projectId: string;
  projectName: string;
  bucket: string;
  usedPercentTotal: number;
  shareOfBucketPercent: number;
  runCount: number;
  avgPerRunPercent: number;
  maxRunPercent: number | null;
  last24hPercent: number | null;
  last7dPercent: number | null;
  lastUpdatedAt: string;
}
export interface ProjectUsageRankingRow {
  projectId: string;
  projectName: string;
  usedPercentTotal: number;
  sharePercent: number;
  runCount: number;
  avgPerRunPercent: number;
  last24hPercent: number | null;
  last7dPercent: number | null;
  lastUpdatedAt: string;
}
export interface ProjectUsageTierRow {
  tier: string;
  usedPercentTotal: number;
  sharePercent: number;
  runCount: number;
  avgPerRunPercent: number;
}
export interface ProjectUsageModelRow {
  model: string;
  harness: string | null;
  usedPercentTotal: number;
  sharePercent: number;
  runCount: number;
}
export interface ClaudeUsageEvent {
  projectId?: string | null;
  taskId?: string | null;
  runId?: string | null;
  threadId?: string | null;
  model?: string | null;
  tier?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number | null;
  recordedAt?: string;
}

export interface ClaudeUsageSummaryRow {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number | null;
}

export interface ClaudeProjectUsageRow {
  projectId: string;
  projectName: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number | null;
  sharePercent: number;
}

export interface ProjectUsageAnalytics {
  period: ProjectUsagePeriod;
  focusedProjectId: string | null;
  focusedProjectName: string | null;
  focusedProjectRank: number | null;
  totalProjects: number;
  totalRuns: number;
  totalUsedPercent: number;
  primaryBucketBasis: '5h_primary' | 'all_buckets';
  phasedSplitRuns: number;
  rankings: ProjectUsageRankingRow[];
  bucketDetails: ProjectUsageBucketDetail[];
  tierBreakdown: ProjectUsageTierRow[];
  modelBreakdown: ProjectUsageModelRow[];
  lastUpdatedAt: string | null;
}
/** Outcomes of user tasks. A "job" is one Discord thread, or a lone task outside threads. */
export interface TaskStats {
  finished: number;
  completed: number;
  failed: number;
  cancelled: number;
  jobs: number;
  /** Jobs whose only task completed: no follow-up was needed. */
  oneShotJobs: number;
  /** From start to finish, including time spent waiting for approval. */
  medianDurationMs: number | null;
  totalDurationMs: number;
  workers: Array<{ worker: string; finished: number; completed: number }>;
}

/** How the branches a model wrote did in checks: CI runs, or the checks before a merge or PR. */
export interface CheckStats {
  model: string;
  source: 'local' | 'ci';
  branches: number;
  /** Branches whose first checked commit passed everything. */
  firstPass: number;
  /** Failing commits over all branches: each one cost a fix. */
  failedCommits: number;
}

export interface ThreadUsageBucketDetail {
  bucket: string;
  usedPercentTotal: number;
  runCount: number;
  avgPerRunPercent: number;
  maxRunPercent: number;
  lastUpdatedAt: string;
}
export interface ThreadUsageAnalytics {
  threadId: string;
  period: ProjectUsagePeriod;
  totalRuns: number;
  totalUsedPercent: number;
  primaryBucketBasis: '5h_primary' | 'all_buckets';
  phasedSplitRuns: number;
  bucketDetails: ThreadUsageBucketDetail[];
  tierBreakdown: ProjectUsageTierRow[];
  modelBreakdown: ProjectUsageModelRow[];
  lastUpdatedAt: string | null;
}
export type PinnedModelPolicy = 'flexible' | 'strict';
export type RoutingCapabilityMode = 'tier_first' | 'capability_first';
export type WorktreeStatus = 'active' | 'cleaned' | 'orphaned' | 'failed';
export type ProposalKind = 'user_habit' | 'skill_candidate' | 'hot_repo';
export type ProposalStatus = 'pending' | 'approved' | 'rejected';

export interface ProposalRecord {
  id: string;
  kind: ProposalKind;
  status: ProposalStatus;
  title: string;
  payload: unknown;
  source: string;
  reason: string | null;
  discordChannelId: string | null;
  discordMessageId: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProposalInput {
  id?: string;
  kind: ProposalKind;
  title: string;
  payload: unknown;
  source: string;
  reason?: string | null;
}
export type ThreadStatus = 'active' | 'archived';
export type KanbanColumnStatus = 'todo' | 'in_progress' | 'review' | 'done' | 'blocked';

export interface ProjectRecord {
  id: string;
  name: string;
  discordChannelId: string;
  workdir: string;
  busyInputMode: BusyInputMode;
  defaultMode: ProjectDefaultMode;
  defaultTier: ProjectDefaultTier;
  isolationMode: ProjectIsolationMode;
  defaultHarness: ProjectHarness;
  preferredModel: string | null;
  splitStrategy: ProjectSplitStrategy;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertProjectInput {
  id?: string;
  name: string;
  discordChannelId: string;
  workdir: string;
  busyInputMode?: BusyInputMode;
  defaultMode?: ProjectDefaultMode;
  defaultTier?: ProjectDefaultTier;
  isolationMode?: ProjectIsolationMode;
  defaultHarness?: ProjectHarness;
  preferredModel?: string | null;
  splitStrategy?: ProjectSplitStrategy;
}

/** What the last auto-review of one worktree, or of one thread's repositories, said and covered. */
export interface ReviewState {
  /** FAIL verdicts in a row. */
  failures: number;
  review: string;
  /** Git tree the review covered; null when it did not see everything. */
  reviewedTree: string | null;
}

export interface WorktreeRecord {
  id: string;
  projectId: string | null;
  threadId: string | null;
  taskQueueId: string | null;
  repoWorkdir: string;
  worktreePath: string;
  branchName: string;
  baseRef: string | null;
  baseSha: string;
  status: WorktreeStatus;
  isDirty: boolean;
  aheadCommits: number;
  lastDiffStat: string | null;
  harness: string | null;
  /** GitHub pull request opened from this branch, once known. */
  prNumber: number | null;
  /** Made by a person or another tool, then registered; does not count toward the limit. */
  external: boolean;
  createdAt: string;
  lastUsedAt: string;
  cleanedAt: string | null;
  updatedAt: string;
}

export interface CreateWorktreeInput {
  id?: string;
  projectId?: string | null;
  threadId?: string | null;
  taskQueueId?: string | null;
  repoWorkdir: string;
  worktreePath: string;
  branchName: string;
  baseRef?: string | null;
  baseSha: string;
  status?: WorktreeStatus;
  harness?: string | null;
  lastUsedAt?: string;
}

export interface UpdateWorktreeInput {
  taskQueueId?: string | null;
  status?: WorktreeStatus;
  isDirty?: boolean;
  aheadCommits?: number;
  lastDiffStat?: string | null;
  harness?: string | null;
  lastUsedAt?: string;
  cleanedAt?: string | null;
  prNumber?: number | null;
}

export interface LearnBundleLessonItem {
  title: string;
  content: string;
  tags: string[];
  verified: boolean;
  /** `global`: code knowledge for every project. Anything else stays with the bundle's project. */
  scope?: string;
}

export interface LearnBundleRecord {
  id: string;
  projectId: string | null;
  threadId: string | null;
  channelId: string;
  status: 'pending' | 'applied' | 'rejected';
  memoryItems: string[];
  userItems: string[];
  lessonItems: LearnBundleLessonItem[];
  sourceTaskId: string | null;
  decidedBy?: string | null;
  decidedAt?: string | null;
  summaryNote?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ThreadRecord {
  threadId: string;
  projectId: string;
  conversationId: string | null;
  conversationsJson?: string | null;
  compactSummary?: string | null;
  compactedAt?: string | null;
  title: string | null;
  status: ThreadStatus;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertThreadInput {
  threadId: string;
  projectId: string;
  conversationId?: string | null;
  title?: string | null;
  status?: ThreadStatus;
}

export interface KanbanTaskRecord {
  id: string;
  projectId: string;
  threadId: string | null;
  taskQueueId: string | null;
  title: string;
  columnStatus: KanbanColumnStatus;
  position: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateKanbanTaskInput {
  id?: string;
  projectId: string;
  threadId?: string | null;
  taskQueueId?: string | null;
  title: string;
  columnStatus?: KanbanColumnStatus;
  position?: number;
}

export interface TaskQueueRecord {
  id: string;
  runId: string | null;
  prompt: string;
  workdir: string;
  mode: ProjectDefaultMode;
  source: string;
  requestedBy: string;
  status: TaskQueueStatus;
  resultSummary: string | null;
  lastError: string | null;
  threadId: string | null;
  channelId: string | null;
  conversationId: string | null;
  progressMessageId: string | null;
  isolationMode: ProjectIsolationMode | null;
  worktreeId: string | null;
  worktreeBranch: string | null;
  worktreePath: string | null;
  harness: ProjectHarness | null;
  perHarnessWorktree: boolean;
  requestedTier: ProjectDefaultTier | null;
  preferredModel: string | null;
  splitStrategy: ProjectSplitStrategy | null;
  /** Queued, but not runnable before this time (every model was out of quota). */
  resumeAfterMs: number | null;
  /** Times this task was parked for quota. */
  quotaResumes: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

export interface EnqueueTaskInput {
  id?: string;
  prompt: string;
  workdir: string;
  mode?: ProjectDefaultMode;
  source: string;
  requestedBy: string;
  threadId?: string | null;
  channelId?: string | null;
  conversationId?: string | null;
  progressMessageId?: string | null;
  isolationMode?: ProjectIsolationMode | null;
  worktreeId?: string | null;
  worktreeBranch?: string | null;
  worktreePath?: string | null;
  harness?: ProjectHarness | null;
  perHarnessWorktree?: boolean;
  requestedTier?: ProjectDefaultTier | null;
  preferredModel?: string | null;
  splitStrategy?: ProjectSplitStrategy | null;
}

export interface AutoLearningState {
  pendingVerifiedLessons: number;
  lastProposeAtMs: number;
  recentHashes: string[];
}

const AUTO_LEARNING_PENDING_KEY = 'auto_learning:pending_verified_lessons';
const AUTO_LEARNING_LAST_PROPOSE_KEY = 'auto_learning:last_propose_at_ms';
const AUTO_LEARNING_RECENT_HASHES_KEY = 'auto_learning:recent_hashes';
const AUTO_LEARNING_SKILL_FORUM_ID_KEY = 'auto_learning:skill_forum_channel_id';
const RADAR_FORUM_ID_KEY = 'radar.forum_channel_id';
const RADAR_LAST_SCAN_MS_KEY = 'radar.last_scan_ms';
const ROUTING_PINNED_MODEL_POLICY_KEY = 'routing.pinned_model_policy';
const ROUTING_CAPABILITY_MODE_KEY = 'routing.capability_mode';
const DEFAULT_MAX_RECENT_LESSON_HASHES = 200;

export interface GroupCooldownRecord {
  groupId: string;
  provider: string;
  reason: CooldownReason;
  cooldownUntilMs: number;
  resetHint: string | null;
  consecutiveHits: number;
  updatedAt: string;
}

export interface SetCooldownInput {
  groupId: string;
  provider: string;
  reason: CooldownReason;
  cooldownUntilMs: number;
  resetHint?: string | null;
  nowMs?: number;
}

export interface RunRecord {
  id: string;
  taskTitle: string;
  workerName: string;
  status: RunStatus;
  consecutiveErrors: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HandoffRecord {
  id: string;
  runId: string;
  stepIndex: number;
  summary: string;
  riskLevel: 'LOW' | 'HIGH';
  decision: string;
  reasons: string[];
  payload: unknown;
  createdAt: string;
}

export function shouldRequeueTaskOnHitlApproval(handoffs: readonly HandoffRecord[]): boolean {
  if (handoffs.length === 0) return true;
  const latest = handoffs[handoffs.length - 1];
  const payload = latest?.payload;
  if (!payload || typeof payload !== 'object') return true;
  const record = payload as Record<string, unknown>;
  if (typeof record.error === 'string') return true;
  // Only unfinished work is re-run. A finished `ok` handoff (workers often omit `done`) is just
  // acknowledged; re-running it would raise the same card again.
  if (record.status === 'error' || record.status === 'blocked') return true;
  return record.done === false;
}

export interface HitlQueueRecord {
  id: string;
  runId: string;
  handoffId: string | null;
  status: HitlStatus;
  reason: string;
  discordChannelId: string | null;
  discordMessageId: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  createdAt: string;
}

export interface EventLogRecord {
  id: number;
  runId: string | null;
  level: LogLevel;
  eventType: string;
  message: string;
  meta: unknown;
  createdAt: string;
}

export type FleetNodeStatus = 'online' | 'offline';
export type FleetNodeSource = 'agent' | 'ping';

export interface FleetNodeRecord {
  nodeId: string;
  displayName: string | null;
  platform: string | null;
  tailscaleIp: string | null;
  lanIp: string | null;
  source: FleetNodeSource;
  status: FleetNodeStatus;
  offlineAlerted: boolean;
  lastSeenMs: number;
  lastAlertMs: number | null;
  metricsJson: string;
  updatedAt: string;
}

export interface UpsertFleetNodeInput {
  nodeId: string;
  displayName?: string | null;
  platform?: string | null;
  tailscaleIp?: string | null;
  lanIp?: string | null;
  source?: FleetNodeSource;
  status?: FleetNodeStatus;
  offlineAlerted?: boolean;
  lastSeenMs: number;
  lastAlertMs?: number | null;
  metricsJson: string;
}

export interface AssistantStoreOptions {
  dbPath: string;
  busyTimeoutMs?: number;
}

interface RunRow {
  id: string;
  task_title: string;
  worker_name: string;
  status: RunStatus;
  consecutive_errors: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

interface HandoffRow {
  id: string;
  run_id: string;
  step_index: number;
  summary: string;
  risk_level: 'LOW' | 'HIGH';
  decision: string;
  reasons_json: string;
  payload_json: string;
  created_at: string;
}

interface HitlRow {
  id: string;
  run_id: string;
  handoff_id: string | null;
  status: HitlStatus;
  reason: string;
  discord_channel_id: string | null;
  discord_message_id: string | null;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  created_at: string;
}

interface EventLogRow {
  id: number;
  run_id: string | null;
  level: LogLevel;
  event_type: string;
  message: string;
  meta_json: string | null;
  created_at: string;
}

interface GroupCooldownRow {
  group_id: string;
  provider: string;
  reason: CooldownReason;
  cooldown_until_ms: number;
  reset_hint: string | null;
  consecutive_hits: number;
  updated_at: string;
}

interface TaskQueueRow {
  id: string;
  run_id: string | null;
  prompt: string;
  workdir: string;
  mode: ProjectDefaultMode;
  source: string;
  requested_by: string;
  status: TaskQueueStatus;
  result_summary: string | null;
  last_error: string | null;
  thread_id: string | null;
  channel_id: string | null;
  conversation_id: string | null;
  progress_message_id: string | null;
  isolation_mode?: ProjectIsolationMode | null;
  worktree_id?: string | null;
  worktree_branch?: string | null;
  worktree_path?: string | null;
  harness?: ProjectHarness | null;
  per_harness_worktree?: number | null;
  requested_tier?: ProjectDefaultTier | null;
  preferred_model?: string | null;
  split_strategy?: ProjectSplitStrategy | null;
  resume_after_ms?: number | null;
  quota_resumes?: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

interface ProjectRow {
  id: string;
  name: string;
  discord_channel_id: string;
  workdir: string;
  busy_input_mode: BusyInputMode;
  default_mode: ProjectDefaultMode;
  default_tier?: ProjectDefaultTier;
  isolation_mode?: ProjectIsolationMode;
  default_harness?: ProjectHarness;
  preferred_model?: string | null;
  split_strategy?: ProjectSplitStrategy | null;
  created_at: string;
  updated_at: string;
}

interface WorktreeRow {
  id: string;
  project_id: string | null;
  thread_id: string | null;
  task_queue_id: string | null;
  repo_workdir: string;
  worktree_path: string;
  branch_name: string;
  base_ref: string | null;
  base_sha: string;
  status: WorktreeStatus;
  is_dirty: number;
  ahead_commits: number;
  last_diff_stat: string | null;
  harness?: string | null;
  pr_number?: number | null;
  external?: number | null;
  created_at: string;
  last_used_at: string;
  cleaned_at: string | null;
  updated_at: string;
}

interface ThreadRow {
  thread_id: string;
  project_id: string;
  conversation_id: string | null;
  conversations_json?: string | null;
  compact_summary?: string | null;
  compacted_at?: string | null;
  title: string | null;
  status: ThreadStatus;
  created_at: string;
  updated_at: string;
}

interface KanbanTaskRow {
  id: string;
  project_id: string;
  thread_id: string | null;
  task_queue_id: string | null;
  title: string;
  column_status: KanbanColumnStatus;
  position: number;
  created_at: string;
  updated_at: string;
}

interface ProposalRow {
  id: string;
  kind: ProposalKind;
  status: ProposalStatus;
  title: string;
  payload_json: string;
  source: string;
  reason: string | null;
  discord_channel_id?: string | null;
  discord_message_id?: string | null;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  created_at: string;
  updated_at: string;
}

const TERMINAL_TASK_STATUSES = new Set<TaskQueueStatus>(['completed', 'failed', 'cancelled']);
const VALID_BUSY_INPUT_MODES = new Set<BusyInputMode>(['queue', 'steer']);
const VALID_PROJECT_DEFAULT_MODES = new Set<ProjectDefaultMode>(['plan', 'accept-edits', 'turbo']);
const VALID_PROJECT_DEFAULT_TIERS = new Set<ProjectDefaultTier>(['auto', 'fast', 'low', 'medium', 'high']);
const VALID_PROJECT_ISOLATION_MODES = new Set<ProjectIsolationMode>(['none', 'worktree']);
export const VALID_PROJECT_HARNESSES = new Set<ProjectHarness>(['auto', 'agy', 'claude', 'codex']);
export const VALID_PROJECT_SPLIT_STRATEGIES = new Set<ProjectSplitStrategy>(['auto', 'single', 'phased']);
export const VALID_PINNED_MODEL_POLICIES = new Set<PinnedModelPolicy>(['flexible', 'strict']);
export const VALID_ROUTING_CAPABILITY_MODES = new Set<RoutingCapabilityMode>(['tier_first', 'capability_first']);
const VALID_WORKTREE_STATUSES = new Set<WorktreeStatus>(['active', 'cleaned', 'orphaned', 'failed']);
const VALID_PROPOSAL_KINDS = new Set<ProposalKind>(['user_habit', 'skill_candidate', 'hot_repo']);
const VALID_THREAD_STATUSES = new Set<ThreadStatus>(['active', 'archived']);
const VALID_KANBAN_COLUMNS = new Set<KanbanColumnStatus>([
  'todo',
  'in_progress',
  'review',
  'done',
  'blocked',
]);

const VALID_COOLDOWN_REASONS = new Set<CooldownReason>([
  '429_rate_limit',
  'quota_exhausted',
  'usage_threshold',
]);

function nowIso(): string {
  return new Date().toISOString();
}

function mapRun(row: RunRow): RunRecord {
  return {
    id: row.id,
    taskTitle: row.task_title,
    workerName: row.worker_name,
    status: row.status,
    consecutiveErrors: row.consecutive_errors,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapHandoff(row: HandoffRow): HandoffRecord {
  return {
    id: row.id,
    runId: row.run_id,
    stepIndex: row.step_index,
    summary: row.summary,
    riskLevel: row.risk_level,
    decision: row.decision,
    reasons: JSON.parse(row.reasons_json) as string[],
    payload: JSON.parse(row.payload_json) as unknown,
    createdAt: row.created_at,
  };
}

function mapHitl(row: HitlRow): HitlQueueRecord {
  return {
    id: row.id,
    runId: row.run_id,
    handoffId: row.handoff_id,
    status: row.status,
    reason: row.reason,
    discordChannelId: row.discord_channel_id,
    discordMessageId: row.discord_message_id,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    decisionNote: row.decision_note,
    createdAt: row.created_at,
  };
}

function mapLog(row: EventLogRow): EventLogRecord {
  return {
    id: row.id,
    runId: row.run_id,
    level: row.level,
    eventType: row.event_type,
    message: row.message,
    meta: row.meta_json ? (JSON.parse(row.meta_json) as unknown) : null,
    createdAt: row.created_at,
  };
}

function mapCooldown(row: GroupCooldownRow): GroupCooldownRecord {
  return {
    groupId: row.group_id,
    provider: row.provider,
    reason: row.reason,
    cooldownUntilMs: row.cooldown_until_ms,
    resetHint: row.reset_hint,
    consecutiveHits: row.consecutive_hits,
    updatedAt: row.updated_at,
  };
}

function mapTask(row: TaskQueueRow): TaskQueueRecord {
  return {
    id: row.id,
    runId: row.run_id,
    prompt: row.prompt,
    workdir: row.workdir,
    mode: row.mode,
    source: row.source,
    requestedBy: row.requested_by,
    status: row.status,
    resultSummary: row.result_summary,
    lastError: row.last_error,
    threadId: row.thread_id ?? null,
    channelId: row.channel_id ?? null,
    conversationId: row.conversation_id ?? null,
    progressMessageId: row.progress_message_id ?? null,
    isolationMode: row.isolation_mode ?? null,
    worktreeId: row.worktree_id ?? null,
    worktreeBranch: row.worktree_branch ?? null,
    worktreePath: row.worktree_path ?? null,
    harness: row.harness ?? null,
    perHarnessWorktree: Boolean(row.per_harness_worktree),
    requestedTier: row.requested_tier ?? null,
    preferredModel: row.preferred_model ?? null,
    splitStrategy: row.split_strategy ?? null,
    resumeAfterMs: row.resume_after_ms ?? null,
    quotaResumes: row.quota_resumes ?? 0,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
  };
}

function mapProject(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    name: row.name,
    discordChannelId: row.discord_channel_id,
    workdir: row.workdir,
    busyInputMode: row.busy_input_mode,
    defaultMode: row.default_mode,
    defaultTier: row.default_tier ?? 'medium',
    isolationMode: row.isolation_mode ?? 'none',
    defaultHarness: row.default_harness ?? 'auto',
    preferredModel: row.preferred_model ?? null,
    splitStrategy: row.split_strategy ?? 'auto',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapWorktree(row: WorktreeRow): WorktreeRecord {
  return {
    id: row.id,
    projectId: row.project_id ?? null,
    threadId: row.thread_id ?? null,
    taskQueueId: row.task_queue_id ?? null,
    repoWorkdir: row.repo_workdir,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    baseRef: row.base_ref ?? null,
    baseSha: row.base_sha,
    status: row.status,
    isDirty: Boolean(row.is_dirty),
    aheadCommits: Number(row.ahead_commits ?? 0),
    lastDiffStat: row.last_diff_stat ?? null,
    harness: row.harness ?? null,
    prNumber: row.pr_number ?? null,
    external: Boolean(row.external),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    cleanedAt: row.cleaned_at ?? null,
    updatedAt: row.updated_at,
  };
}

function mapThread(row: ThreadRow): ThreadRecord {
  return {
    threadId: row.thread_id,
    projectId: row.project_id,
    conversationId: row.conversation_id ?? null,
    conversationsJson: row.conversations_json ?? null,
    compactSummary: row.compact_summary ?? null,
    compactedAt: row.compacted_at ?? null,
    title: row.title ?? null,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapKanbanTask(row: KanbanTaskRow): KanbanTaskRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    threadId: row.thread_id ?? null,
    taskQueueId: row.task_queue_id ?? null,
    title: row.title,
    columnStatus: row.column_status,
    position: Number(row.position),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapProposal(row: ProposalRow): ProposalRecord {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    title: row.title,
    payload: JSON.parse(row.payload_json) as unknown,
    source: row.source,
    reason: row.reason ?? null,
    discordChannelId: row.discord_channel_id ?? null,
    discordMessageId: row.discord_message_id ?? null,
    decidedBy: row.decided_by ?? null,
    decidedAt: row.decided_at ?? null,
    decisionNote: row.decision_note ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface SessionRecallInput {
  id?: string;
  taskId?: string | null;
  runId?: string | null;
  projectId?: string | null;
  threadId?: string | null;
  prompt: string;
  summary: string;
  replyExcerpt?: string;
  createdAt?: string;
}

export interface SessionRecallRecord {
  id: string;
  taskId: string | null;
  runId: string | null;
  projectId: string | null;
  threadId: string | null;
  prompt: string;
  summary: string;
  replyExcerpt: string;
  createdAt: string;
}

export interface SessionRecallHit {
  entry: SessionRecallRecord;
  score: number;
}

export type SessionRecallStrategy = 'fts5' | 'fts5_or' | 'like_fallback' | 'recent';

export interface SessionRecallResult {
  query: string;
  strategy: SessionRecallStrategy;
  hits: SessionRecallHit[];
}

interface SessionRecallRow {
  id: string;
  task_id: string | null;
  run_id: string | null;
  project_id: string | null;
  thread_id: string | null;
  prompt: string;
  summary: string;
  reply_excerpt: string;
  created_at: string;
  rank?: number;
}

function extractRecallTokens(rawQuery: string): string[] {
  const matches = rawQuery.match(/[\p{L}\p{N}_]+/gu);
  if (!matches) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of matches) {
    const lower = tok.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(tok);
    }
  }
  return out;
}

function buildSafeRecallFtsQuery(rawQuery: string, operator: 'AND' | 'OR' = 'AND'): string | null {
  const tokens = extractRecallTokens(rawQuery);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(` ${operator} `);
}

function escapeRecallLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&');
}

function mapSessionRecallRow(row: SessionRecallRow): SessionRecallRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    runId: row.run_id,
    projectId: row.project_id,
    threadId: row.thread_id,
    prompt: row.prompt,
    summary: row.summary,
    replyExcerpt: row.reply_excerpt,
    createdAt: row.created_at,
  };
}

export interface ThreadTurnRecord {
  /** Worker that ran the turn. */
  worker?: string | null;
  prompt: string;
  status: string;
  conversationId: string | null;
  lastError: string | null;
  reply: string | null;
  /** The worker's handoff as stored, for the facts its reply may leave out. */
  handoff?: Record<string, unknown> | null;
  /** Where the turn's diff is and what auto-review said about it, posted after the reply. */
  review?: string | null;
}

export class AssistantStore {
  readonly dbPath: string;
  readonly busyTimeoutMs: number;
  private readonly db: DatabaseSync;

  constructor(options: AssistantStoreOptions) {
    this.dbPath = options.dbPath;
    const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
    if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new Error(`busyTimeoutMs must be a non-negative integer, got ${String(busyTimeoutMs)}`);
    }
    this.busyTimeoutMs = busyTimeoutMs;
    if (this.dbPath !== ':memory:') {
      const parentDir = path.dirname(path.resolve(this.dbPath));
      fs.mkdirSync(parentDir, { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs};`);
    this.db.exec('PRAGMA foreign_keys = ON;');
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec(SCHEMA_SQL);
    this.migrateTaskQueueColumns();
    this.sanitizeUnsafeTimestamps();
    this.migrateProjectsSchema();
    this.migrateThreadsColumns();
    this.migrateWorktreesColumns();
    this.migrateProposalsColumns();
    this.migrateProjectUsageEventsColumns();
    this.ensureSessionRecallBackfill();
  }

  /** Reports every log entry and state change of this connection from now on. */
  watchChanges(report: ChangeReport): void {
    watchChanges(this.db, report);
  }

  private sanitizeUnsafeTimestamps(): void {
    // Use integer literals so SQLite evaluates the bounds without converting poisoned 64-bit values to JS Number.
    this.db.exec(
      `DELETE FROM group_cooldowns WHERE cooldown_until_ms > ${MAX_SAFE_SQLITE_INT} OR cooldown_until_ms <= 0;`,
    );
    this.db.exec(
      `UPDATE task_queue SET resume_after_ms = NULL WHERE resume_after_ms > ${MAX_SAFE_SQLITE_INT} OR resume_after_ms < 0;`,
    );
  }

  private ensureSessionRecallBackfill(): void {
    const existingRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM session_recall_entries')
      .get() as { cnt: number } | undefined;
    if ((existingRow?.cnt ?? 0) > 0) return;

    const tasks = this.db
      .prepare(`
        SELECT t.id AS task_id, t.run_id, t.prompt, t.result_summary, t.thread_id, t.created_at,
               th.project_id
        FROM task_queue t
        LEFT JOIN threads th ON th.thread_id = t.thread_id
        WHERE t.status = 'completed' AND COALESCE(t.result_summary, '') <> ''
        ORDER BY t.created_at DESC
        LIMIT 200
      `)
      .all() as unknown as Array<{
      task_id: string;
      run_id: string | null;
      prompt: string;
      result_summary: string;
      thread_id: string | null;
      created_at: string;
      project_id: string | null;
    }>;

    for (const row of tasks) {
      this.indexSessionRecall({
        id: `recall_${row.task_id}`,
        taskId: row.task_id,
        runId: row.run_id,
        projectId: row.project_id,
        threadId: row.thread_id,
        prompt: row.prompt,
        summary: row.result_summary,
        createdAt: row.created_at,
      });
    }
  }

  private migrateThreadsColumns(): void {
    const columns = this.db
      .prepare('PRAGMA table_info(threads)')
      .all() as unknown as Array<{ name: string }>;
    const existing = new Set(columns.map((col) => col.name));
    if (!existing.has('conversations_json')) {
      this.db.exec('ALTER TABLE threads ADD COLUMN conversations_json TEXT;');
    }
    if (!existing.has('compact_summary')) {
      this.db.exec('ALTER TABLE threads ADD COLUMN compact_summary TEXT;');
    }
    if (!existing.has('compacted_at')) {
      this.db.exec('ALTER TABLE threads ADD COLUMN compacted_at TEXT;');
    }
  }

  private migrateWorktreesColumns(): void {
    const columns = this.db
      .prepare('PRAGMA table_info(worktrees)')
      .all() as unknown as Array<{ name: string }>;
    const existing = new Set(columns.map((col) => col.name));
    if (!existing.has('harness')) {
      this.db.exec('ALTER TABLE worktrees ADD COLUMN harness TEXT;');
    }
    if (!existing.has('pr_number')) {
      this.db.exec('ALTER TABLE worktrees ADD COLUMN pr_number INTEGER;');
    }
    if (!existing.has('external')) {
      this.db.exec('ALTER TABLE worktrees ADD COLUMN external INTEGER NOT NULL DEFAULT 0;');
    }
  }

  private migrateProposalsColumns(): void {
    const columns = this.db
      .prepare('PRAGMA table_info(proposals)')
      .all() as unknown as Array<{ name: string }>;
    const existing = new Set(columns.map((col) => col.name));
    if (!existing.has('discord_channel_id')) {
      this.db.exec('ALTER TABLE proposals ADD COLUMN discord_channel_id TEXT;');
    }
    if (!existing.has('discord_message_id')) {
      this.db.exec('ALTER TABLE proposals ADD COLUMN discord_message_id TEXT;');
    }
  }

  private migrateProjectUsageEventsColumns(): void {
    const columns = this.db
      .prepare('PRAGMA table_info(project_usage_events)')
      .all() as unknown as Array<{ name: string }>;
    const existing = new Set(columns.map((col) => col.name));
    if (!existing.has('thread_id')) {
      this.db.exec('ALTER TABLE project_usage_events ADD COLUMN thread_id TEXT;');
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_project_usage_events_thread_time
       ON project_usage_events(thread_id, recorded_at DESC);`,
    );
  }

  private migrateTaskQueueColumns(): void {
    const columns = this.db
      .prepare('PRAGMA table_info(task_queue)')
      .all() as unknown as Array<{ name: string }>;
    const existing = new Set(columns.map((col) => col.name));
    const requiredNullableColumns = [
      'thread_id',
      'channel_id',
      'conversation_id',
      'progress_message_id',
      'isolation_mode',
      'worktree_id',
      'worktree_branch',
      'worktree_path',
      'harness',
      'requested_tier',
      'preferred_model',
      'split_strategy',
      'review',
    ] as const;
    for (const columnName of requiredNullableColumns) {
      if (!existing.has(columnName)) {
        this.db.exec(`ALTER TABLE task_queue ADD COLUMN ${columnName} TEXT;`);
      }
    }
    if (!existing.has('per_harness_worktree')) {
      this.db.exec('ALTER TABLE task_queue ADD COLUMN per_harness_worktree INTEGER;');
    }
    for (const columnName of ['resume_after_ms', 'quota_resumes'] as const) {
      if (!existing.has(columnName)) {
        this.db.exec(`ALTER TABLE task_queue ADD COLUMN ${columnName} INTEGER;`);
      }
    }
  }

  private migrateProjectsSchema(): void {
    const tableInfo = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'projects'")
      .get() as unknown as { sql?: string } | undefined;
    const tableSql = tableInfo?.sql ?? '';

    const columns = this.db
      .prepare('PRAGMA table_info(projects)')
      .all() as unknown as Array<{ name: string }>;
    const existing = new Set(columns.map((col) => col.name));
    const needsModeCheckUpgrade = tableSql.length > 0 && !tableSql.includes("'accept-edits'");
    const needsTierAutoUpgrade = tableSql.length > 0 && !tableSql.includes("'auto'");
    const needsTierCol = !existing.has('default_tier');
    const needsIsolationCol = !existing.has('isolation_mode');
    const needsHarnessCol = !existing.has('default_harness');

    if (needsModeCheckUpgrade || needsTierAutoUpgrade) {
      const hasTier = existing.has('default_tier');
      const hasIsolation = existing.has('isolation_mode');
      const hasHarness = existing.has('default_harness');
      this.db.exec('PRAGMA foreign_keys = OFF;');
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.exec(`
          CREATE TABLE projects_v2 (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            discord_channel_id TEXT NOT NULL UNIQUE,
            workdir TEXT NOT NULL,
            busy_input_mode TEXT NOT NULL DEFAULT 'queue' CHECK (busy_input_mode IN ('queue', 'steer')),
            default_mode TEXT NOT NULL DEFAULT 'turbo' CHECK (default_mode IN ('plan', 'accept-edits', 'turbo')),
            default_tier TEXT NOT NULL DEFAULT 'medium' CHECK (default_tier IN ('auto', 'fast', 'low', 'medium', 'high')),
            isolation_mode TEXT NOT NULL DEFAULT 'none' CHECK (isolation_mode IN ('none', 'worktree')),
            default_harness TEXT NOT NULL DEFAULT 'auto' CHECK (default_harness IN ('auto', 'agy', 'claude', 'codex')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
        `);
        const tierExpr = hasTier ? 'default_tier' : "'medium'";
        const isolationExpr = hasIsolation ? 'isolation_mode' : "'none'";
        const harnessExpr = hasHarness ? 'default_harness' : "'auto'";
        this.db.exec(`
          INSERT INTO projects_v2 (
            id, name, discord_channel_id, workdir, busy_input_mode, default_mode, default_tier, isolation_mode, default_harness, created_at, updated_at
          )
          SELECT id, name, discord_channel_id, workdir, busy_input_mode, default_mode, ${tierExpr}, ${isolationExpr}, ${harnessExpr}, created_at, updated_at
          FROM projects;
        `);
        this.db.exec('DROP TABLE projects;');
        this.db.exec('ALTER TABLE projects_v2 RENAME TO projects;');
        this.db.exec('ALTER TABLE projects ADD COLUMN preferred_model TEXT;');
        this.db.exec("ALTER TABLE projects ADD COLUMN split_strategy TEXT NOT NULL DEFAULT 'auto';");
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_projects_channel_id ON projects(discord_channel_id);');
        this.db.exec('COMMIT;');
      } catch (err) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // Ignore rollback failure.
        }
        throw err;
      } finally {
        this.db.exec('PRAGMA foreign_keys = ON;');
      }
      return;
    }

    if (needsTierCol) {
      this.db.exec(
        "ALTER TABLE projects ADD COLUMN default_tier TEXT NOT NULL DEFAULT 'medium' CHECK (default_tier IN ('auto', 'fast', 'low', 'medium', 'high'));",
      );
    }
    if (needsIsolationCol) {
      this.db.exec(
        "ALTER TABLE projects ADD COLUMN isolation_mode TEXT NOT NULL DEFAULT 'none' CHECK (isolation_mode IN ('none', 'worktree'));",
      );
    }
    if (needsHarnessCol) {
      this.db.exec(
        "ALTER TABLE projects ADD COLUMN default_harness TEXT NOT NULL DEFAULT 'auto' CHECK (default_harness IN ('auto', 'agy', 'claude', 'codex'));",
      );
    }
    if (!existing.has('preferred_model')) {
      this.db.exec('ALTER TABLE projects ADD COLUMN preferred_model TEXT;');
    }
    if (!existing.has('split_strategy')) {
      this.db.exec("ALTER TABLE projects ADD COLUMN split_strategy TEXT NOT NULL DEFAULT 'auto';");
    }
  }

  getBusyTimeoutMs(): number {
    const row = this.db.prepare('PRAGMA busy_timeout;').get() as unknown as
      | { timeout?: number; busy_timeout?: number }
      | undefined;
    return Number(row?.timeout ?? row?.busy_timeout ?? this.busyTimeoutMs);
  }

  setCooldown(input: SetCooldownInput): GroupCooldownRecord {
    const groupId = input.groupId.trim();
    const provider = input.provider.trim();
    if (!groupId) {
      throw new Error('setCooldown requires a non-empty groupId.');
    }
    if (!provider) {
      throw new Error('setCooldown requires a non-empty provider.');
    }
    if (!VALID_COOLDOWN_REASONS.has(input.reason)) {
      throw new Error(`Invalid cooldown reason: ${String(input.reason)}`);
    }
    if (!Number.isFinite(input.cooldownUntilMs)) {
      throw new Error(`cooldownUntilMs must be a finite number, got ${String(input.cooldownUntilMs)}`);
    }

    const now = input.nowMs ?? Date.now();
    const rawUntil = Math.floor(input.cooldownUntilMs);
    const clampedUntil = Math.min(rawUntil, now + MAX_COOLDOWN_HORIZON_MS);
    const untilMs = Number.isSafeInteger(clampedUntil) && clampedUntil > 0
      ? clampedUntil
      : now + DEFAULT_FALLBACK_COOLDOWN_MS;
    const resetHint =
      typeof input.resetHint === 'string' && input.resetHint.trim()
        ? redactSecrets(input.resetHint.trim())
        : null;
    const updatedAt = new Date(now).toISOString();

    const existing = this.db
      .prepare('SELECT * FROM group_cooldowns WHERE group_id = ?')
      .get(groupId) as unknown as GroupCooldownRow | undefined;

    if (existing && existing.cooldown_until_ms > now) {
      const nextHits = existing.consecutive_hits + 1;
      const nextUntil = Math.max(existing.cooldown_until_ms, untilMs);
      this.db
        .prepare(
          `UPDATE group_cooldowns
           SET provider = ?, reason = ?, cooldown_until_ms = ?, reset_hint = ?, consecutive_hits = ?, updated_at = ?
           WHERE group_id = ?`,
        )
        .run(provider, input.reason, nextUntil, resetHint ?? existing.reset_hint, nextHits, updatedAt, groupId);
    } else {
      this.db
        .prepare(
          `INSERT INTO group_cooldowns (group_id, provider, reason, cooldown_until_ms, reset_hint, consecutive_hits, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT(group_id) DO UPDATE SET
             provider = excluded.provider,
             reason = excluded.reason,
             cooldown_until_ms = excluded.cooldown_until_ms,
             reset_hint = excluded.reset_hint,
             consecutive_hits = 1,
             updated_at = excluded.updated_at`,
        )
        .run(groupId, provider, input.reason, untilMs, resetHint, updatedAt);
    }

    const row = this.db
      .prepare('SELECT * FROM group_cooldowns WHERE group_id = ?')
      .get(groupId) as unknown as GroupCooldownRow;
    return mapCooldown(row);
  }

  getActiveCooldownGroups(nowMs = Date.now()): GroupCooldownRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM group_cooldowns
         WHERE cooldown_until_ms > ?
         ORDER BY cooldown_until_ms ASC, group_id ASC`,
      )
      .all(Math.floor(nowMs)) as unknown as GroupCooldownRow[];
    return rows.map(mapCooldown);
  }

  clearExpiredCooldowns(nowMs = Date.now()): number {
    const result = this.db
      .prepare('DELETE FROM group_cooldowns WHERE cooldown_until_ms <= ?')
      .run(Math.floor(nowMs));
    return Number(result.changes);
  }

  clearCooldown(groupId?: string): number {
    const trimmed = groupId?.trim();
    if (trimmed) {
      const result = this.db
        .prepare('DELETE FROM group_cooldowns WHERE group_id = ?')
        .run(trimmed);
      return Number(result.changes);
    }
    const result = this.db.prepare('DELETE FROM group_cooldowns').run();
    return Number(result.changes);
  }

  getDaemonState(key: string): string | null {
    const trimmed = key.trim();
    if (!trimmed) return null;
    const row = this.db
      .prepare('SELECT value FROM daemon_state WHERE key = ?')
      .get(trimmed) as unknown as { value: string } | undefined;
    return row ? row.value : null;
  }

  setDaemonState(key: string, value: string): void {
    const trimmed = key.trim();
    if (!trimmed) {
      throw new Error('setDaemonState requires a non-empty key.');
    }
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO daemon_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(trimmed, value, ts);
  }

  deleteDaemonState(key: string): void {
    const trimmed = key.trim();
    if (!trimmed) return;
    this.db.prepare('DELETE FROM daemon_state WHERE key = ?').run(trimmed);
  }

  getDaemonPaused(): boolean {
    return this.getDaemonState('paused') === 'true';
  }

  setDaemonPaused(paused: boolean): void {
    this.setDaemonState('paused', paused ? 'true' : 'false');
  }

  getAutoLearningState(): AutoLearningState {
    const rawPending = Number(this.getDaemonState(AUTO_LEARNING_PENDING_KEY) ?? '0');
    const pendingVerifiedLessons = Number.isInteger(rawPending) && rawPending > 0 ? rawPending : 0;

    const rawLast = Number(this.getDaemonState(AUTO_LEARNING_LAST_PROPOSE_KEY) ?? '0');
    const lastProposeAtMs = Number.isFinite(rawLast) && rawLast > 0 ? Math.floor(rawLast) : 0;

    let recentHashes: string[] = [];
    const rawHashes = this.getDaemonState(AUTO_LEARNING_RECENT_HASHES_KEY);
    if (rawHashes) {
      try {
        const parsed = JSON.parse(rawHashes) as unknown;
        if (Array.isArray(parsed)) {
          recentHashes = parsed.filter((h): h is string => typeof h === 'string' && h.trim().length > 0);
        }
      } catch {
        recentHashes = [];
      }
    }

    return {
      pendingVerifiedLessons,
      lastProposeAtMs,
      recentHashes,
    };
  }

  setAutoLearningPendingCount(count: number): void {
    const safe = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    this.setDaemonState(AUTO_LEARNING_PENDING_KEY, String(safe));
  }

  incrementAutoLearningPendingCount(delta: number): number {
    const safeDelta = Number.isFinite(delta) && delta > 0 ? Math.floor(delta) : 0;
    const current = this.getAutoLearningState().pendingVerifiedLessons;
    const next = current + safeDelta;
    this.setAutoLearningPendingCount(next);
    return next;
  }

  setAutoLearningLastProposeAtMs(timestampMs: number): void {
    const safe = Number.isFinite(timestampMs) && timestampMs > 0 ? Math.floor(timestampMs) : 0;
    this.setDaemonState(AUTO_LEARNING_LAST_PROPOSE_KEY, String(safe));
  }

  hasRecentLessonHash(hash: string): boolean {
    const target = hash.trim().toLowerCase();
    if (!target) return false;
    return this.getAutoLearningState().recentHashes.includes(target);
  }

  rememberLessonHash(hash: string, maxEntries = DEFAULT_MAX_RECENT_LESSON_HASHES): void {
    const target = hash.trim().toLowerCase();
    if (!target) return;
    const cap = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_RECENT_LESSON_HASHES;
    const existing = this.getAutoLearningState().recentHashes.filter((h) => h !== target);
    existing.push(target);
    const trimmed = existing.length > cap ? existing.slice(existing.length - cap) : existing;
    this.setDaemonState(AUTO_LEARNING_RECENT_HASHES_KEY, JSON.stringify(trimmed));
  }

  getSkillForumChannelId(): string | null {
    const raw = this.getDaemonState(AUTO_LEARNING_SKILL_FORUM_ID_KEY)?.trim() ?? '';
    return raw || null;
  }

  setSkillForumChannelId(channelId: string | null): void {
    const trimmed = channelId?.trim() ?? '';
    if (!trimmed) {
      this.deleteDaemonState(AUTO_LEARNING_SKILL_FORUM_ID_KEY);
      return;
    }
    this.setDaemonState(AUTO_LEARNING_SKILL_FORUM_ID_KEY, trimmed);
  }

  getRadarForumChannelId(): string | null {
    const raw = this.getDaemonState(RADAR_FORUM_ID_KEY)?.trim() ?? '';
    return raw || null;
  }

  setRadarForumChannelId(channelId: string | null): void {
    const trimmed = channelId?.trim() ?? '';
    if (!trimmed) {
      this.deleteDaemonState(RADAR_FORUM_ID_KEY);
      return;
    }
    this.setDaemonState(RADAR_FORUM_ID_KEY, trimmed);
  }

  getRadarLastScanMs(): number {
    const raw = Number(this.getDaemonState(RADAR_LAST_SCAN_MS_KEY) ?? '0');
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  }

  setRadarLastScanMs(timestampMs: number): void {
    const safe = Number.isFinite(timestampMs) && timestampMs > 0 ? Math.floor(timestampMs) : 0;
    this.setDaemonState(RADAR_LAST_SCAN_MS_KEY, String(safe));
  }

  getPinnedModelPolicyOverride(): PinnedModelPolicy | null {
    const raw = this.getDaemonState(ROUTING_PINNED_MODEL_POLICY_KEY)?.trim().toLowerCase() ?? '';
    return VALID_PINNED_MODEL_POLICIES.has(raw as PinnedModelPolicy) ? (raw as PinnedModelPolicy) : null;
  }

  setPinnedModelPolicyOverride(policy: PinnedModelPolicy | null): void {
    if (policy === null) {
      this.deleteDaemonState(ROUTING_PINNED_MODEL_POLICY_KEY);
      return;
    }
    if (!VALID_PINNED_MODEL_POLICIES.has(policy)) {
      throw new Error(`Invalid pinnedModelPolicy: ${String(policy)}`);
    }
    this.setDaemonState(ROUTING_PINNED_MODEL_POLICY_KEY, policy);
  }

  getRoutingCapabilityModeOverride(): RoutingCapabilityMode | null {
    const raw = this.getDaemonState(ROUTING_CAPABILITY_MODE_KEY)?.trim().toLowerCase() ?? '';
    return VALID_ROUTING_CAPABILITY_MODES.has(raw as RoutingCapabilityMode)
      ? (raw as RoutingCapabilityMode)
      : null;
  }

  setRoutingCapabilityModeOverride(mode: RoutingCapabilityMode | null): void {
    if (mode === null) {
      this.deleteDaemonState(ROUTING_CAPABILITY_MODE_KEY);
      return;
    }
    if (!VALID_ROUTING_CAPABILITY_MODES.has(mode)) {
      throw new Error(`Invalid routing capabilityMode: ${String(mode)}`);
    }
    this.setDaemonState(ROUTING_CAPABILITY_MODE_KEY, mode);
  }

  enqueueTask(input: EnqueueTaskInput): TaskQueueRecord {
    const mode = input.mode ?? 'plan';
    if (!VALID_PROJECT_DEFAULT_MODES.has(mode)) {
      throw new Error(
        `Unsupported task queue mode "${String(mode)}". Allowed values: plan, accept-edits, turbo.`,
      );
    }
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new Error('enqueueTask requires a non-empty prompt.');
    }
    const workdir = input.workdir.trim();
    if (!workdir) {
      throw new Error('enqueueTask requires a non-empty workdir.');
    }
    const id = input.id ?? `task_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const ts = nowIso();
    const safePrompt = redactSecrets(prompt);
    const source = redactSecrets(input.source.trim() || 'unknown');
    const requestedBy = redactSecrets(input.requestedBy.trim() || 'unknown');

    const threadId = input.threadId?.trim() || null;
    const channelId = input.channelId?.trim() || null;
    const conversationId = input.conversationId?.trim() || null;
    const progressMessageId = input.progressMessageId?.trim() || null;
    const isolationMode = input.isolationMode ?? null;
    if (isolationMode !== null && !VALID_PROJECT_ISOLATION_MODES.has(isolationMode)) {
      throw new Error(`Invalid isolationMode: ${String(isolationMode)}`);
    }
    const worktreeId = input.worktreeId?.trim() || null;
    const worktreeBranch = input.worktreeBranch?.trim() || null;
    const worktreePath = input.worktreePath?.trim() || null;
    const harness = input.harness ?? null;
    if (harness !== null && !VALID_PROJECT_HARNESSES.has(harness)) {
      throw new Error(`Invalid harness: ${String(harness)}`);
    }
    const perHarnessWorktree = input.perHarnessWorktree ? 1 : 0;
    const requestedTier = input.requestedTier ?? null;
    if (requestedTier !== null && !VALID_PROJECT_DEFAULT_TIERS.has(requestedTier)) {
      throw new Error(`Invalid requestedTier: ${String(requestedTier)}`);
    }
    const preferredModel = input.preferredModel?.trim() || null;
    const splitStrategy = input.splitStrategy ?? null;
    if (splitStrategy !== null && !VALID_PROJECT_SPLIT_STRATEGIES.has(splitStrategy)) {
      throw new Error(`Invalid splitStrategy: ${String(splitStrategy)}`);
    }

    // Intentionally keep validated workdir unredacted so the worker receives a usable cwd.
    this.db
      .prepare(
        `INSERT INTO task_queue (
           id, run_id, prompt, workdir, mode, source, requested_by, status,
           result_summary, last_error, thread_id, channel_id, conversation_id, progress_message_id,
           isolation_mode, worktree_id, worktree_branch, worktree_path, harness, per_harness_worktree,
           requested_tier, preferred_model, split_strategy,
           created_at, started_at, finished_at, updated_at
         ) VALUES (?, NULL, ?, ?, ?, ?, ?, 'queued', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      )
      .run(
        id,
        safePrompt,
        workdir,
        mode,
        source,
        requestedBy,
        threadId,
        channelId,
        conversationId,
        progressMessageId,
        isolationMode,
        worktreeId,
        worktreeBranch,
        worktreePath,
        harness,
        perHarnessWorktree,
        requestedTier,
        preferredModel,
        splitStrategy,
        ts,
        ts,
      );
    return this.getTask(id)!;
  }

  getTask(taskId: string): TaskQueueRecord | null {
    const row = this.db
      .prepare('SELECT * FROM task_queue WHERE id = ?')
      .get(taskId) as unknown as TaskQueueRow | undefined;
    return row ? mapTask(row) : null;
  }

  getTaskByRunId(runId: string): TaskQueueRecord | null {
    const row = this.db
      .prepare('SELECT * FROM task_queue WHERE run_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(runId) as unknown as TaskQueueRow | undefined;
    return row ? mapTask(row) : null;
  }

  getRunningTask(): TaskQueueRecord | null {
    const row = this.db
      .prepare("SELECT * FROM task_queue WHERE status = 'running' ORDER BY started_at ASC, rowid ASC LIMIT 1")
      .get() as unknown as TaskQueueRow | undefined;
    return row ? mapTask(row) : null;
  }

  getRunningTaskForThread(threadId: string): TaskQueueRecord | null {
    const row = this.db
      .prepare("SELECT * FROM task_queue WHERE status = 'running' AND thread_id = ? ORDER BY started_at ASC, rowid ASC LIMIT 1")
      .get(threadId) as unknown as TaskQueueRow | undefined;
    return row ? mapTask(row) : null;
  }

  listQueuedTasks(limit = 50): TaskQueueRecord[] {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 50;
    const rows = this.db
      .prepare("SELECT * FROM task_queue WHERE status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT ?")
      .all(safeLimit) as unknown as TaskQueueRow[];
    return rows.map(mapTask);
  }

  /** Keeps a review posted after the run, so later turns of the thread can refer to it. */
  appendTaskReview(runId: string, text: string): void {
    this.db
      .prepare("UPDATE task_queue SET review = CASE WHEN review IS NULL THEN ? ELSE review || char(10) || ? END WHERE run_id = ?")
      .run(text, text, runId);
  }

  getReviewState(subject: string): ReviewState | null {
    const row = this.db
      .prepare('SELECT failures, review, reviewed_tree FROM review_state WHERE subject = ?')
      .get(subject) as { failures: number; review: string; reviewed_tree: string | null } | undefined;
    return row ? { failures: row.failures, review: row.review, reviewedTree: row.reviewed_tree } : null;
  }

  saveReviewState(subject: string, state: ReviewState): void {
    this.db
      .prepare('INSERT OR REPLACE INTO review_state (subject, failures, review, reviewed_tree, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(subject, state.failures, state.review, state.reviewedTree, new Date().toISOString());
  }

  /** Finished turns of a thread, newest first, with the reply from each run's last handoff. */
  listThreadTurns(
    threadId: string,
    excludeTaskId?: string,
    limit = 8,
    sinceIso?: string,
  ): ThreadTurnRecord[] {
    const clauses = [
      't.thread_id = ?',
      't.id != ?',
      "t.status IN ('completed', 'waiting_hitl', 'failed')",
      "t.source NOT IN ('discord:compact', 'discord:learn', 'memory:tidy')",
    ];
    const params: Array<string | number> = [threadId, excludeTaskId ?? ''];
    if (sinceIso?.trim()) {
      clauses.push('t.created_at > ?');
      params.push(sinceIso.trim());
    }
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT t.prompt, t.status, t.conversation_id, t.last_error, t.review,
           (SELECT r.worker_name FROM runs r WHERE r.id = t.run_id) AS worker,
           (SELECT h.payload_json FROM handoffs h WHERE h.run_id = t.run_id ORDER BY h.step_index DESC LIMIT 1) AS payload_json
         FROM task_queue t
         WHERE ${clauses.join(' AND ')}
         ORDER BY t.created_at DESC, t.rowid DESC LIMIT ?`,
      )
      .all(...params) as unknown as Array<{
        prompt: string;
        status: string;
        conversation_id: string | null;
        last_error: string | null;
        review: string | null;
        payload_json: string | null;
        worker: string | null;
      }>;
    return rows.map((row) => {
      let reply: string | null = null;
      let handoff: Record<string, unknown> | null = null;
      try {
        handoff = JSON.parse(row.payload_json ?? 'null') as Record<string, unknown> | null;
        const raw = handoff?.reply || handoff?.summary;
        if (typeof raw === 'string') reply = raw;
      } catch {
        // An unreadable handoff leaves the turn without a reply.
      }
      return {
        prompt: row.prompt,
        status: row.status,
        conversationId: row.conversation_id,
        lastError: row.last_error,
        reply,
        handoff,
        review: row.review,
        worker: row.worker,
      };
    });
  }

  /** Open tasks of a thread, when it was last active, when its last finished /learn started and its last failed one ended. */
  getThreadActivity(threadId: string): {
    open: number;
    lastAt: string | null;
    learnedAt: string | null;
    learnFailedAt: string | null;
  } {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(status IN ('queued', 'running', 'waiting_hitl')), 0) AS open,
                MAX(COALESCE(finished_at, updated_at)) AS lastAt,
                MAX(CASE WHEN source = 'discord:learn' AND status = 'completed' THEN started_at END) AS learnedAt,
                MAX(CASE WHEN source = 'discord:learn' AND status = 'failed' THEN finished_at END) AS learnFailedAt
           FROM task_queue WHERE thread_id = ?`,
      )
      .get(threadId) as unknown as {
        open: number;
        lastAt: string | null;
        learnedAt: string | null;
        learnFailedAt: string | null;
      };
    return { ...row, open: Number(row.open) };
  }

  countTasksBy(source: string, requestedBy: string, sinceIso: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM task_queue WHERE source = ? AND requested_by = ? AND created_at >= ?')
      .get(source, requestedBy, sinceIso) as unknown as { n: number };
    return Number(row.n);
  }

  listTasks(limit = 50): TaskQueueRecord[] {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 50;
    const rows = this.db
      .prepare('SELECT * FROM task_queue ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(safeLimit) as unknown as TaskQueueRow[];
    return rows.map(mapTask);
  }

  /** Tasks created since `sinceIso` with the reviews posted after them, newest first. */
  listTasksSince(sinceIso: string, limit = 5_000): Array<TaskQueueRecord & { review: string | null }> {
    const rows = this.db
      .prepare('SELECT * FROM task_queue WHERE created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(sinceIso, limit) as unknown as Array<TaskQueueRow & { review: string | null }>;
    return rows.map((row) => ({ ...mapTask(row), review: row.review }));
  }

  countTasksByStatus(): Record<TaskQueueStatus, number> {
    const counts: Record<TaskQueueStatus, number> = {
      queued: 0,
      running: 0,
      waiting_hitl: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS cnt FROM task_queue GROUP BY status')
      .all() as unknown as Array<{ status: TaskQueueStatus; cnt: number }>;
    for (const row of rows) {
      if (row.status in counts) {
        counts[row.status] = Number(row.cnt);
      }
    }
    return counts;
  }

  /**
   * Atomically claims the oldest queued task (or preferred queued task if specified)
   * only if no task is currently running.
   * Enforces persistent single-flight execution across daemon restarts.
   */
  claimNextQueuedTask(
    preferredTaskId?: string,
    opts: {
      /** Upper bound of tasks in `running` state (default 1). */
      maxRunning?: number;
      /** Clock for tasks parked until a quota reset (default: now). */
      nowMs?: number;
      /** Called in queue order; return false to leave the task queued for now. */
      canClaim?: (task: TaskQueueRecord) => boolean;
    } = {},
  ): TaskQueueRecord | null {
    const nowMs = Math.floor(opts.nowMs ?? Date.now());
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const running = this.db
        .prepare("SELECT COUNT(*) AS n FROM task_queue WHERE status = 'running'")
        .get() as unknown as { n: number };
      if (Number(running.n) >= (opts.maxRunning ?? 1)) {
        this.db.exec('COMMIT;');
        return null;
      }

      let candidate: TaskQueueRow | undefined;
      if (preferredTaskId) {
        candidate = this.db
          .prepare("SELECT * FROM task_queue WHERE id = ? AND status = 'queued' AND COALESCE(resume_after_ms, 0) <= ? LIMIT 1")
          .get(preferredTaskId, nowMs) as unknown as TaskQueueRow | undefined;
      }
      if (candidate && opts.canClaim && !opts.canClaim(mapTask(candidate))) {
        candidate = undefined;
      }
      if (!candidate) {
        const queued = this.db
          .prepare("SELECT * FROM task_queue WHERE status = 'queued' AND COALESCE(resume_after_ms, 0) <= ? ORDER BY created_at ASC, rowid ASC LIMIT 100")
          .all(nowMs) as unknown as TaskQueueRow[];
        candidate = queued.find((row) => !opts.canClaim || opts.canClaim(mapTask(row)));
      }
      if (!candidate) {
        this.db.exec('COMMIT;');
        return null;
      }

      const ts = nowIso();
      const updated = this.db
        .prepare(
          `UPDATE task_queue
           SET status = 'running', started_at = ?, updated_at = ?, resume_after_ms = NULL
           WHERE id = ? AND status = 'queued'`,
        )
        .run(ts, ts, candidate.id);
      if (Number(updated.changes) === 0) {
        this.db.exec('COMMIT;');
        return null;
      }

      const claimed = this.db
        .prepare('SELECT * FROM task_queue WHERE id = ?')
        .get(candidate.id) as unknown as TaskQueueRow;
      this.db.exec('COMMIT;');
      return mapTask(claimed);
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure if transaction already closed.
      }
      throw err;
    }
  }

  /** Puts a running task back in the queue until `resumeAfterMs`; its next attempt gets a fresh run. */
  parkTaskForQuota(taskId: string, resumeAfterMs: number, lastError: string): TaskQueueRecord | null {
    const now = Date.now();
    const rawResume = Math.floor(resumeAfterMs);
    const clampedResume = Number.isFinite(rawResume)
      ? Math.min(rawResume, now + MAX_COOLDOWN_HORIZON_MS)
      : now + DEFAULT_FALLBACK_COOLDOWN_MS;
    const safeResume = Number.isSafeInteger(clampedResume) && clampedResume > 0
      ? clampedResume
      : now + DEFAULT_FALLBACK_COOLDOWN_MS;
    const res = this.db
      .prepare(
        `UPDATE task_queue
         SET status = 'queued', run_id = NULL, started_at = NULL, finished_at = NULL,
             resume_after_ms = ?, quota_resumes = COALESCE(quota_resumes, 0) + 1,
             last_error = ?, updated_at = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(safeResume, redactSecrets(lastError), nowIso(), taskId);
    return Number(res.changes) === 0 ? null : this.getTask(taskId);
  }

  /** Queued tasks parked for quota, soonest first. */
  listQuotaParkedTasks(): TaskQueueRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM task_queue WHERE status = 'queued' AND resume_after_ms IS NOT NULL ORDER BY resume_after_ms ASC, rowid ASC")
      .all() as unknown as TaskQueueRow[];
    return rows.map(mapTask);
  }

  attachTaskRun(taskId: string, runId: string): void {
    const ts = nowIso();
    this.db
      .prepare('UPDATE task_queue SET run_id = ?, updated_at = ? WHERE id = ?')
      .run(runId, ts, taskId);
  }

  updateTaskMetadata(
    taskId: string,
    patch: {
      threadId?: string | null;
      channelId?: string | null;
      conversationId?: string | null;
      progressMessageId?: string | null;
      isolationMode?: ProjectIsolationMode | null;
      worktreeId?: string | null;
      worktreeBranch?: string | null;
      worktreePath?: string | null;
      harness?: ProjectHarness | null;
      perHarnessWorktree?: boolean;
      requestedTier?: ProjectDefaultTier | null;
      preferredModel?: string | null;
      splitStrategy?: ProjectSplitStrategy | null;
    },
  ): TaskQueueRecord | null {
    const ts = nowIso();
    const sets: string[] = ['updated_at = ?'];
    const params: Array<string | number | null> = [ts];

    if (patch.threadId !== undefined) {
      sets.push('thread_id = ?');
      params.push(patch.threadId === null ? null : patch.threadId.trim() || null);
    }
    if (patch.channelId !== undefined) {
      sets.push('channel_id = ?');
      params.push(patch.channelId === null ? null : patch.channelId.trim() || null);
    }
    if (patch.conversationId !== undefined) {
      sets.push('conversation_id = ?');
      params.push(patch.conversationId === null ? null : patch.conversationId.trim() || null);
    }
    if (patch.progressMessageId !== undefined) {
      sets.push('progress_message_id = ?');
      params.push(patch.progressMessageId === null ? null : patch.progressMessageId.trim() || null);
    }
    if (patch.isolationMode !== undefined) {
      if (patch.isolationMode !== null && !VALID_PROJECT_ISOLATION_MODES.has(patch.isolationMode)) {
        throw new Error(`Invalid isolationMode: ${String(patch.isolationMode)}`);
      }
      sets.push('isolation_mode = ?');
      params.push(patch.isolationMode);
    }
    if (patch.worktreeId !== undefined) {
      sets.push('worktree_id = ?');
      params.push(patch.worktreeId === null ? null : patch.worktreeId.trim() || null);
    }
    if (patch.worktreeBranch !== undefined) {
      sets.push('worktree_branch = ?');
      params.push(patch.worktreeBranch === null ? null : patch.worktreeBranch.trim() || null);
    }
    if (patch.worktreePath !== undefined) {
      sets.push('worktree_path = ?');
      params.push(patch.worktreePath === null ? null : patch.worktreePath.trim() || null);
    }
    if (patch.harness !== undefined) {
      if (patch.harness !== null && !VALID_PROJECT_HARNESSES.has(patch.harness)) {
        throw new Error(`Invalid harness: ${String(patch.harness)}`);
      }
      sets.push('harness = ?');
      params.push(patch.harness);
    }
    if (patch.perHarnessWorktree !== undefined) {
      sets.push('per_harness_worktree = ?');
      params.push(patch.perHarnessWorktree ? 1 : 0);
    }
    if (patch.requestedTier !== undefined) {
      if (patch.requestedTier !== null && !VALID_PROJECT_DEFAULT_TIERS.has(patch.requestedTier)) {
        throw new Error(`Invalid requestedTier: ${String(patch.requestedTier)}`);
      }
      sets.push('requested_tier = ?');
      params.push(patch.requestedTier);
    }
    if (patch.preferredModel !== undefined) {
      sets.push('preferred_model = ?');
      params.push(patch.preferredModel === null ? null : patch.preferredModel.trim() || null);
    }
    if (patch.splitStrategy !== undefined) {
      if (patch.splitStrategy !== null && !VALID_PROJECT_SPLIT_STRATEGIES.has(patch.splitStrategy)) {
        throw new Error(`Invalid splitStrategy: ${String(patch.splitStrategy)}`);
      }
      sets.push('split_strategy = ?');
      params.push(patch.splitStrategy);
    }
    if (sets.length === 1) {
      return this.getTask(taskId);
    }
    params.push(taskId);

    const res = this.db
      .prepare(`UPDATE task_queue SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
    if (Number(res.changes) === 0) return null;
    return this.getTask(taskId);
  }

  upsertProject(input: UpsertProjectInput): ProjectRecord {
    const name = redactSecrets(input.name.trim());
    if (!name) {
      throw new Error('upsertProject requires a non-empty name.');
    }
    const discordChannelId = input.discordChannelId.trim();
    if (!discordChannelId) {
      throw new Error('upsertProject requires a non-empty discordChannelId.');
    }
    const workdir = input.workdir.trim();
    if (!workdir) {
      throw new Error('upsertProject requires a non-empty workdir.');
    }
    const busyInputMode = input.busyInputMode ?? 'queue';
    if (!VALID_BUSY_INPUT_MODES.has(busyInputMode)) {
      throw new Error(`Invalid busyInputMode: ${String(busyInputMode)}`);
    }
    const defaultMode = input.defaultMode ?? 'plan';
    if (!VALID_PROJECT_DEFAULT_MODES.has(defaultMode)) {
      throw new Error(`Invalid defaultMode: ${String(defaultMode)}`);
    }
    const defaultTier = input.defaultTier ?? 'medium';
    if (!VALID_PROJECT_DEFAULT_TIERS.has(defaultTier)) {
      throw new Error(`Invalid defaultTier: ${String(defaultTier)}`);
    }
    const isolationMode = input.isolationMode ?? 'none';
    if (!VALID_PROJECT_ISOLATION_MODES.has(isolationMode)) {
      throw new Error(`Invalid isolationMode: ${String(isolationMode)}`);
    }
    const defaultHarness = input.defaultHarness ?? 'auto';
    if (!VALID_PROJECT_HARNESSES.has(defaultHarness)) {
      throw new Error(`Invalid defaultHarness: ${String(defaultHarness)}`);
    }
    const hasExplicitPreferredModel = input.preferredModel !== undefined;
    const preferredModel = hasExplicitPreferredModel
      ? (input.preferredModel?.trim() || null)
      : null;
    const hasExplicitSplitStrategy = input.splitStrategy !== undefined;
    const splitStrategy = input.splitStrategy ?? 'auto';
    if (!VALID_PROJECT_SPLIT_STRATEGIES.has(splitStrategy)) {
      throw new Error(`Invalid splitStrategy: ${String(splitStrategy)}`);
    }

    const id = input.id ?? `proj_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const ts = nowIso();
    // Preserve existing project id and unset preferred_model/split_strategy when re-binding the same channel.
    const preferredModelUpdateExpr = hasExplicitPreferredModel
      ? 'excluded.preferred_model'
      : 'projects.preferred_model';
    const splitStrategyUpdateExpr = hasExplicitSplitStrategy
      ? 'excluded.split_strategy'
      : 'projects.split_strategy';
    this.db
      .prepare(
        `INSERT INTO projects (
           id, name, discord_channel_id, workdir, busy_input_mode, default_mode, default_tier, isolation_mode, default_harness, preferred_model, split_strategy, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(discord_channel_id) DO UPDATE SET
           name = excluded.name,
           workdir = excluded.workdir,
           busy_input_mode = excluded.busy_input_mode,
           default_mode = excluded.default_mode,
           default_tier = excluded.default_tier,
           isolation_mode = excluded.isolation_mode,
           default_harness = excluded.default_harness,
           preferred_model = ${preferredModelUpdateExpr},
           split_strategy = ${splitStrategyUpdateExpr},
           updated_at = excluded.updated_at`,
      )
      .run(id, name, discordChannelId, workdir, busyInputMode, defaultMode, defaultTier, isolationMode, defaultHarness, preferredModel, splitStrategy, ts, ts);
    return this.getProjectByChannelId(discordChannelId)!;
  }

  getProject(projectId: string): ProjectRecord | null {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(projectId) as unknown as ProjectRow | undefined;
    return row ? mapProject(row) : null;
  }

  getProjectByChannelId(discordChannelId: string): ProjectRecord | null {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE discord_channel_id = ?')
      .get(discordChannelId) as unknown as ProjectRow | undefined;
    return row ? mapProject(row) : null;
  }

  listProjects(limit = 50): ProjectRecord[] {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 50;
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY updated_at DESC, created_at DESC LIMIT ?')
      .all(safeLimit) as unknown as ProjectRow[];
    return rows.map(mapProject);
  }

  updateProject(
    projectId: string,
    patch: {
      name?: string;
      workdir?: string;
      busyInputMode?: BusyInputMode;
      defaultMode?: ProjectDefaultMode;
      defaultTier?: ProjectDefaultTier;
      isolationMode?: ProjectIsolationMode;
      defaultHarness?: ProjectHarness;
      preferredModel?: string | null;
      splitStrategy?: ProjectSplitStrategy;
    },
  ): ProjectRecord | null {
    const ts = nowIso();
    const sets: string[] = ['updated_at = ?'];
    const params: Array<string | null> = [ts];

    if (patch.name !== undefined) {
      const safeName = redactSecrets(patch.name.trim());
      if (!safeName) throw new Error('Project name must be non-empty.');
      sets.push('name = ?');
      params.push(safeName);
    }
    if (patch.workdir !== undefined) {
      const wd = patch.workdir.trim();
      if (!wd) throw new Error('Project workdir must be non-empty.');
      sets.push('workdir = ?');
      params.push(wd);
    }
    if (patch.busyInputMode !== undefined) {
      if (!VALID_BUSY_INPUT_MODES.has(patch.busyInputMode)) {
        throw new Error(`Invalid busyInputMode: ${String(patch.busyInputMode)}`);
      }
      sets.push('busy_input_mode = ?');
      params.push(patch.busyInputMode);
    }
    if (patch.defaultMode !== undefined) {
      if (!VALID_PROJECT_DEFAULT_MODES.has(patch.defaultMode)) {
        throw new Error(`Invalid defaultMode: ${String(patch.defaultMode)}`);
      }
      sets.push('default_mode = ?');
      params.push(patch.defaultMode);
    }
    if (patch.defaultTier !== undefined) {
      if (!VALID_PROJECT_DEFAULT_TIERS.has(patch.defaultTier)) {
        throw new Error(`Invalid defaultTier: ${String(patch.defaultTier)}`);
      }
      sets.push('default_tier = ?');
      params.push(patch.defaultTier);
    }
    if (patch.isolationMode !== undefined) {
      if (!VALID_PROJECT_ISOLATION_MODES.has(patch.isolationMode)) {
        throw new Error(`Invalid isolationMode: ${String(patch.isolationMode)}`);
      }
      sets.push('isolation_mode = ?');
      params.push(patch.isolationMode);
    }
    if (patch.defaultHarness !== undefined) {
      if (!VALID_PROJECT_HARNESSES.has(patch.defaultHarness)) {
        throw new Error(`Invalid defaultHarness: ${String(patch.defaultHarness)}`);
      }
      sets.push('default_harness = ?');
      params.push(patch.defaultHarness);
    }
    if (patch.preferredModel !== undefined) {
      sets.push('preferred_model = ?');
      params.push(patch.preferredModel === null ? null : patch.preferredModel.trim() || null);
    }
    if (patch.splitStrategy !== undefined) {
      if (!VALID_PROJECT_SPLIT_STRATEGIES.has(patch.splitStrategy)) {
        throw new Error(`Invalid splitStrategy: ${String(patch.splitStrategy)}`);
      }
      sets.push('split_strategy = ?');
      params.push(patch.splitStrategy);
    }

    if (sets.length === 1) return this.getProject(projectId);
    params.push(projectId);
    const res = this.db
      .prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
    if (Number(res.changes) === 0) return null;
    return this.getProject(projectId);
  }

  updateProjectSettings(
    projectId: string,
    patch: {
      defaultMode?: ProjectDefaultMode;
      busyInputMode?: BusyInputMode;
      defaultTier?: ProjectDefaultTier;
      isolationMode?: ProjectIsolationMode;
      defaultHarness?: ProjectHarness;
      preferredModel?: string | null;
      splitStrategy?: ProjectSplitStrategy;
    },
  ): ProjectRecord | null {
    return this.updateProject(projectId, patch);
  }

  createWorktree(input: CreateWorktreeInput): WorktreeRecord {
    const repoWorkdir = input.repoWorkdir.trim();
    const worktreePath = input.worktreePath.trim();
    const branchName = input.branchName.trim();
    const baseSha = input.baseSha.trim();
    if (!repoWorkdir || !worktreePath || !branchName || !baseSha) {
      throw new Error('createWorktree requires repoWorkdir, worktreePath, branchName, and baseSha.');
    }
    const status = input.status ?? 'active';
    if (!VALID_WORKTREE_STATUSES.has(status)) {
      throw new Error(`Invalid worktree status: ${String(status)}`);
    }
    const id = input.id ?? `wt_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const ts = nowIso();
    const lastUsedAt = input.lastUsedAt ?? ts;

    this.db
      .prepare(
        `INSERT INTO worktrees (
           id, project_id, thread_id, task_queue_id, repo_workdir, worktree_path,
           branch_name, base_ref, base_sha, status, is_dirty, ahead_commits,
           last_diff_stat, harness, created_at, last_used_at, cleaned_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?, ?, NULL, ?)`,
      )
      .run(
        id,
        input.projectId?.trim() || null,
        input.threadId?.trim() || null,
        input.taskQueueId?.trim() || null,
        repoWorkdir,
        worktreePath,
        branchName,
        input.baseRef?.trim() || null,
        baseSha,
        status,
        input.harness?.trim() || null,
        ts,
        lastUsedAt,
        ts,
      );
    return this.getWorktree(id)!;
  }

  /**
   * Registers a worktree found on disk, or refreshes the record it already has. A record keeps
   * its id, thread, origin and the later of the two last-used times.
   */
  adoptWorktree(input: {
    projectId: string | null;
    taskQueueId: string | null;
    repoWorkdir: string;
    worktreePath: string;
    branchName: string;
    baseSha: string;
    external: boolean;
    lastUsedAt: string;
  }): WorktreeRecord {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO worktrees (
           id, project_id, task_queue_id, repo_workdir, worktree_path, branch_name, base_sha,
           status, external, created_at, last_used_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
         ON CONFLICT(worktree_path) DO UPDATE SET
           status = 'active', cleaned_at = NULL,
           repo_workdir = excluded.repo_workdir, branch_name = excluded.branch_name, base_sha = excluded.base_sha,
           last_used_at = MAX(last_used_at, excluded.last_used_at), updated_at = excluded.updated_at`,
      )
      .run(
        `wt_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`,
        input.projectId, input.taskQueueId, input.repoWorkdir, input.worktreePath, input.branchName, input.baseSha,
        input.external ? 1 : 0, ts, input.lastUsedAt, ts,
      );
    return this.getWorktreeByPath(input.worktreePath)!;
  }

  getWorktree(id: string): WorktreeRecord | null {
    const row = this.db
      .prepare('SELECT * FROM worktrees WHERE id = ?')
      .get(id) as unknown as WorktreeRow | undefined;
    return row ? mapWorktree(row) : null;
  }

  getWorktreeByPath(worktreePath: string): WorktreeRecord | null {
    const row = this.db
      .prepare('SELECT * FROM worktrees WHERE worktree_path = ?')
      .get(worktreePath.trim()) as unknown as WorktreeRow | undefined;
    return row ? mapWorktree(row) : null;
  }

  getActiveWorktreeForThread(threadId: string, projectId?: string | null): WorktreeRecord | null {
    const trimmedThread = threadId.trim();
    if (!trimmedThread) return null;
    if (projectId && projectId.trim()) {
      const row = this.db
        .prepare(
          `SELECT * FROM worktrees
           WHERE thread_id = ? AND project_id = ? AND status = 'active'
           ORDER BY last_used_at DESC, created_at DESC LIMIT 1`,
        )
        .get(trimmedThread, projectId.trim()) as unknown as WorktreeRow | undefined;
      return row ? mapWorktree(row) : null;
    }
    const row = this.db
      .prepare(
        `SELECT * FROM worktrees
         WHERE thread_id = ? AND status = 'active'
         ORDER BY last_used_at DESC, created_at DESC LIMIT 1`,
      )
      .get(trimmedThread) as unknown as WorktreeRow | undefined;
    return row ? mapWorktree(row) : null;
  }

  listActiveWorktreesForThread(threadId: string, projectId?: string | null): WorktreeRecord[] {
    const trimmedThread = threadId.trim();
    if (!trimmedThread) return [];
    if (projectId && projectId.trim()) {
      const rows = this.db
        .prepare(
          `SELECT * FROM worktrees
           WHERE thread_id = ? AND project_id = ? AND status = 'active'
           ORDER BY last_used_at DESC, created_at DESC`,
        )
        .all(trimmedThread, projectId.trim()) as unknown as WorktreeRow[];
      return rows.map(mapWorktree);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM worktrees
         WHERE thread_id = ? AND status = 'active'
         ORDER BY last_used_at DESC, created_at DESC`,
      )
      .all(trimmedThread) as unknown as WorktreeRow[];
    return rows.map(mapWorktree);
  }

  listWorktreesByBranch(repoWorkdir: string, branchName: string): WorktreeRecord[] {
    const trimmedRepo = repoWorkdir.trim();
    const trimmedBranch = branchName.trim();
    if (!trimmedRepo || !trimmedBranch) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM worktrees
         WHERE repo_workdir = ? AND branch_name = ?
         ORDER BY last_used_at DESC, created_at DESC`,
      )
      .all(trimmedRepo, trimmedBranch) as unknown as WorktreeRow[];
    return rows.map(mapWorktree);
  }

  findWorktreeByIdentifier(idOrBranchOrThread: string): WorktreeRecord | null {
    const target = idOrBranchOrThread.trim();
    if (!target) return null;
    const byId = this.getWorktree(target);
    if (byId) return byId;
    const byBranch = this.db
      .prepare(
        `SELECT * FROM worktrees
         WHERE branch_name = ?
         ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, last_used_at DESC LIMIT 1`,
      )
      .get(target) as unknown as WorktreeRow | undefined;
    if (byBranch) return mapWorktree(byBranch);
    return this.getActiveWorktreeForThread(target);
  }

  listWorktrees(
    opts: { status?: WorktreeStatus | 'all'; projectId?: string; limit?: number } = {},
  ): WorktreeRecord[] {
    const safeLimit = Number.isInteger(opts.limit) && (opts.limit ?? 0) > 0 ? opts.limit! : 100;
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (opts.status && opts.status !== 'all') {
      if (!VALID_WORKTREE_STATUSES.has(opts.status)) {
        throw new Error(`Invalid worktree status: ${String(opts.status)}`);
      }
      conditions.push('status = ?');
      params.push(opts.status);
    }
    if (opts.projectId?.trim()) {
      conditions.push('project_id = ?');
      params.push(opts.projectId.trim());
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(safeLimit);

    const rows = this.db
      .prepare(`SELECT * FROM worktrees ${whereClause} ORDER BY last_used_at DESC, created_at DESC LIMIT ?`)
      .all(...params) as unknown as WorktreeRow[];
    return rows.map(mapWorktree);
  }

  /** Worktrees that count toward the limit, so not the external ones. */
  countActiveWorktrees(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM worktrees WHERE status = 'active' AND external = 0")
      .get() as unknown as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  updateWorktree(id: string, patch: UpdateWorktreeInput): WorktreeRecord | null {
    const ts = nowIso();
    const sets: string[] = ['updated_at = ?'];
    const params: Array<string | number | null> = [ts];

    if (patch.taskQueueId !== undefined) {
      sets.push('task_queue_id = ?');
      params.push(patch.taskQueueId === null ? null : patch.taskQueueId.trim() || null);
    }
    if (patch.status !== undefined) {
      if (!VALID_WORKTREE_STATUSES.has(patch.status)) {
        throw new Error(`Invalid worktree status: ${String(patch.status)}`);
      }
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.isDirty !== undefined) {
      sets.push('is_dirty = ?');
      params.push(patch.isDirty ? 1 : 0);
    }
    if (patch.aheadCommits !== undefined) {
      sets.push('ahead_commits = ?');
      params.push(Math.max(0, Math.floor(Number.isFinite(patch.aheadCommits) ? patch.aheadCommits : 0)));
    }
    if (patch.lastDiffStat !== undefined) {
      sets.push('last_diff_stat = ?');
      params.push(patch.lastDiffStat === null ? null : redactSecrets(patch.lastDiffStat));
    }
    if (patch.harness !== undefined) {
      sets.push('harness = ?');
      params.push(patch.harness === null ? null : patch.harness.trim() || null);
    }
    if (patch.prNumber !== undefined) {
      sets.push('pr_number = ?');
      params.push(patch.prNumber);
    }
    if (patch.lastUsedAt !== undefined) {
      sets.push('last_used_at = ?');
      params.push(patch.lastUsedAt);
    }
    if (patch.cleanedAt !== undefined) {
      sets.push('cleaned_at = ?');
      params.push(patch.cleanedAt);
    }

    if (sets.length === 1) return this.getWorktree(id);
    params.push(id);
    const res = this.db
      .prepare(`UPDATE worktrees SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
    if (Number(res.changes) === 0) return null;
    return this.getWorktree(id);
  }

  hasActiveTaskUsingWorktree(worktreeId: string): boolean {
    const trimmed = worktreeId.trim();
    if (!trimmed) return false;
    const row = this.db
      .prepare(
        `SELECT 1 AS found FROM task_queue
         WHERE (worktree_id = ? OR id = (SELECT task_queue_id FROM worktrees WHERE id = ?))
           AND status IN ('running', 'waiting_hitl') LIMIT 1`,
      )
      .get(trimmed, trimmed);
    return Boolean(row);
  }

  isTrackedChannelOrThread(channelId: string): boolean {
    const target = channelId.trim();
    if (!target) return false;
    const proj = this.db
      .prepare('SELECT 1 AS found FROM projects WHERE discord_channel_id = ? LIMIT 1')
      .get(target);
    if (proj) return true;
    const thr = this.db
      .prepare('SELECT 1 AS found FROM threads WHERE thread_id = ? LIMIT 1')
      .get(target);
    if (thr) return true;
    const skillForum = this.db
      .prepare('SELECT 1 AS found FROM daemon_state WHERE key = ? AND value = ? LIMIT 1')
      .get(AUTO_LEARNING_SKILL_FORUM_ID_KEY, target);
    if (skillForum) return true;
    const radarForum = this.db
      .prepare('SELECT 1 AS found FROM daemon_state WHERE key = ? AND value = ? LIMIT 1')
      .get(RADAR_FORUM_ID_KEY, target);
    if (radarForum) return true;
    const prop = this.db
      .prepare('SELECT 1 AS found FROM proposals WHERE discord_channel_id = ? LIMIT 1')
      .get(target);
    return Boolean(prop);
  }

  deleteProject(projectId: string): boolean {
    const res = this.db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
    return Number(res.changes) > 0;
  }

  upsertThread(input: UpsertThreadInput): ThreadRecord {
    const threadId = input.threadId.trim();
    if (!threadId) {
      throw new Error('upsertThread requires a non-empty threadId.');
    }
    const projectId = input.projectId.trim();
    if (!projectId) {
      throw new Error('upsertThread requires a non-empty projectId.');
    }
    const status = input.status ?? 'active';
    if (!VALID_THREAD_STATUSES.has(status)) {
      throw new Error(`Invalid thread status: ${String(status)}`);
    }
    const title = input.title === undefined
      ? undefined
      : input.title === null
        ? null
        : redactSecrets(input.title.trim()) || null;
    const conversationId = input.conversationId === undefined
      ? undefined
      : input.conversationId === null
        ? null
        : input.conversationId.trim() || null;

    const existing = this.getThread(threadId);
    const ts = nowIso();
    if (existing) {
      const nextConv = conversationId !== undefined ? conversationId : existing.conversationId;
      const nextTitle = title !== undefined ? title : existing.title;
      const nextStatus = input.status ?? existing.status;
      this.db
        .prepare(
          `UPDATE threads
           SET project_id = ?, conversation_id = ?, title = ?, status = ?, updated_at = ?
           WHERE thread_id = ?`,
        )
        .run(projectId, nextConv, nextTitle, nextStatus, ts, threadId);
    } else {
      this.db
        .prepare(
          `INSERT INTO threads (thread_id, project_id, conversation_id, title, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(threadId, projectId, conversationId ?? null, title ?? null, status, ts, ts);
    }
    return this.getThread(threadId)!;
  }

  getThread(threadId: string): ThreadRecord | null {
    const row = this.db
      .prepare('SELECT * FROM threads WHERE thread_id = ?')
      .get(threadId) as unknown as ThreadRow | undefined;
    return row ? mapThread(row) : null;
  }

  listThreadsByProject(projectId: string, limit = 50): ThreadRecord[] {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 50;
    const rows = this.db
      .prepare('SELECT * FROM threads WHERE project_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT ?')
      .all(projectId, safeLimit) as unknown as ThreadRow[];
    return rows.map(mapThread);
  }

  getThreadConversationId(threadId: string, driver?: string): string | null {
    const thread = this.getThread(threadId);
    if (!thread) return null;
    const rawDriver = driver?.trim().toLowerCase() ?? '';
    const canonical =
      rawDriver === 'claude' || rawDriver === 'claude-cli' || rawDriver === 'claude-code-cli'
        ? 'claude-cli'
        : rawDriver === 'codex' || rawDriver === 'codex-cli'
          ? 'codex-cli'
          : rawDriver === 'agy' || rawDriver === 'agy-cli'
            ? 'agy'
            : '';

    let map: Record<string, string> = {};
    if (thread.conversationsJson) {
      try {
        const parsed = JSON.parse(thread.conversationsJson) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'string' && v.trim()) {
              map[k] = v.trim();
            }
          }
        }
      } catch {
        map = {};
      }
    }

    if (canonical) {
      if (map[canonical]) {
        return map[canonical]!;
      }
      // Only fall back to legacy conversation_id for agy so claude/codex never inherit incompatible IDs.
      if (canonical === 'agy' && Object.keys(map).length === 0) {
        return thread.conversationId;
      }
      return null;
    }

    return thread.conversationId;
  }

  updateThreadConversationId(
    threadId: string,
    conversationId: string | null,
    driver?: string,
  ): ThreadRecord | null {
    const ts = nowIso();
    const norm = conversationId === null ? null : conversationId.trim() || null;
    const rawDriver = driver?.trim().toLowerCase() ?? '';
    const canonical =
      rawDriver === 'claude' || rawDriver === 'claude-cli' || rawDriver === 'claude-code-cli'
        ? 'claude-cli'
        : rawDriver === 'codex' || rawDriver === 'codex-cli'
          ? 'codex-cli'
          : rawDriver === 'agy' || rawDriver === 'agy-cli'
            ? 'agy'
            : '';

    if (norm === null && !canonical) {
      const res = this.db
        .prepare('UPDATE threads SET conversation_id = NULL, conversations_json = NULL, updated_at = ? WHERE thread_id = ?')
        .run(ts, threadId);
      if (Number(res.changes) === 0) return null;
      return this.getThread(threadId);
    }

    if (canonical) {
      const existing = this.getThread(threadId);
      if (!existing) return null;
      let map: Record<string, string> = {};
      if (existing.conversationsJson) {
        try {
          const parsed = JSON.parse(existing.conversationsJson) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const [k, v] of Object.entries(parsed)) {
              if (typeof v === 'string' && v.trim()) {
                map[k] = v.trim();
              }
            }
          }
        } catch {
          map = {};
        }
      }
      if (norm === null) {
        delete map[canonical];
      } else {
        map[canonical] = norm;
      }
      const nextJson = Object.keys(map).length > 0 ? JSON.stringify(map) : null;
      const nextLegacy = norm ?? existing.conversationId;
      const res = this.db
        .prepare('UPDATE threads SET conversation_id = ?, conversations_json = ?, updated_at = ? WHERE thread_id = ?')
        .run(nextLegacy, nextJson, ts, threadId);
      if (Number(res.changes) === 0) return null;
      return this.getThread(threadId);
    }

    const res = this.db
      .prepare('UPDATE threads SET conversation_id = ?, updated_at = ? WHERE thread_id = ?')
      .run(norm, ts, threadId);
    if (Number(res.changes) === 0) return null;
    return this.getThread(threadId);
  }

  setThreadCompactSummary(
    threadId: string,
    summary: string | null,
    compactedAt?: string | null,
  ): ThreadRecord | null {
    const ts = nowIso();
    const safeSummary = summary === null ? null : redactSecrets(summary.trim()).slice(0, 3500) || null;
    const safeAt = safeSummary === null ? null : (compactedAt?.trim() || ts);
    const res = this.db
      .prepare('UPDATE threads SET compact_summary = ?, compacted_at = ?, updated_at = ? WHERE thread_id = ?')
      .run(safeSummary, safeAt, ts, threadId);
    if (Number(res.changes) === 0) return null;
    return this.getThread(threadId);
  }

  resetThreadConversation(
    threadId: string,
    opts?: { clearCompactSummary?: boolean },
  ): ThreadRecord | null {
    const updated = this.updateThreadConversationId(threadId, null);
    if (!updated) return null;
    if (opts?.clearCompactSummary) {
      return this.setThreadCompactSummary(threadId, null, null);
    }
    return updated;
  }

  saveLearnBundle(bundle: LearnBundleRecord): void {
    const key = `learn_bundle:${bundle.id.trim()}`;
    this.setDaemonState(key, JSON.stringify(bundle));
  }

  saveDecomposePlan(plan: import('../orchestrator/decompose.ts').DecomposePlanRecord): void {
    const key = `decompose_plan:${plan.id.trim()}`;
    this.setDaemonState(key, JSON.stringify(plan));
  }

  getDecomposePlan(id: string): import('../orchestrator/decompose.ts').DecomposePlanRecord | null {
    const raw = this.getDaemonState(`decompose_plan:${id.trim()}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as import('../orchestrator/decompose.ts').DecomposePlanRecord;
      if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string' || !Array.isArray(parsed.subtasks)) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  getLearnBundle(id: string): LearnBundleRecord | null {
    const raw = this.getDaemonState(`learn_bundle:${id.trim()}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as LearnBundleRecord;
      if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  updateLearnBundleStatus(
    id: string,
    status: 'applied' | 'rejected',
    meta?: { decidedBy?: string; summaryNote?: string },
  ): LearnBundleRecord | null {
    const existing = this.getLearnBundle(id);
    if (!existing || existing.status !== 'pending') return null;
    const ts = nowIso();
    const updated: LearnBundleRecord = {
      ...existing,
      status,
      decidedBy: meta?.decidedBy ?? existing.decidedBy ?? null,
      decidedAt: ts,
      summaryNote: meta?.summaryNote ?? existing.summaryNote ?? null,
      updatedAt: ts,
    };
    this.saveLearnBundle(updated);
    return updated;
  }

  updateThread(
    threadId: string,
    patch: {
      conversationId?: string | null;
      title?: string | null;
      status?: ThreadStatus;
    },
  ): ThreadRecord | null {
    const ts = nowIso();
    const sets: string[] = ['updated_at = ?'];
    const params: Array<string | null> = [ts];

    if (patch.conversationId !== undefined) {
      sets.push('conversation_id = ?');
      params.push(patch.conversationId === null ? null : patch.conversationId.trim() || null);
    }
    if (patch.title !== undefined) {
      sets.push('title = ?');
      params.push(patch.title === null ? null : redactSecrets(patch.title.trim()) || null);
    }
    if (patch.status !== undefined) {
      if (!VALID_THREAD_STATUSES.has(patch.status)) {
        throw new Error(`Invalid thread status: ${String(patch.status)}`);
      }
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (sets.length === 1) return this.getThread(threadId);
    params.push(threadId);
    const res = this.db
      .prepare(`UPDATE threads SET ${sets.join(', ')} WHERE thread_id = ?`)
      .run(...params);
    if (Number(res.changes) === 0) return null;
    return this.getThread(threadId);
  }

  deleteThread(threadId: string): boolean {
    const res = this.db.prepare('DELETE FROM threads WHERE thread_id = ?').run(threadId);
    return Number(res.changes) > 0;
  }

  createKanbanTask(input: CreateKanbanTaskInput): KanbanTaskRecord {
    const projectId = input.projectId.trim();
    if (!projectId) {
      throw new Error('createKanbanTask requires a non-empty projectId.');
    }
    const title = redactSecrets(input.title.trim());
    if (!title) {
      throw new Error('createKanbanTask requires a non-empty title.');
    }
    const columnStatus = input.columnStatus ?? 'todo';
    if (!VALID_KANBAN_COLUMNS.has(columnStatus)) {
      throw new Error(`Invalid kanban column_status: ${String(columnStatus)}`);
    }
    let position = input.position;
    if (position === undefined) {
      const row = this.db
        .prepare(
          'SELECT COALESCE(MAX(position), -1) AS max_pos FROM kanban_tasks WHERE project_id = ? AND column_status = ?',
        )
        .get(projectId, columnStatus) as unknown as { max_pos: number } | undefined;
      position = Number(row?.max_pos ?? -1) + 1;
    }
    const id = input.id ?? `kb_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO kanban_tasks (
           id, project_id, thread_id, task_queue_id, title, column_status, position, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        projectId,
        input.threadId?.trim() || null,
        input.taskQueueId?.trim() || null,
        title,
        columnStatus,
        Math.floor(position),
        ts,
        ts,
      );
    return this.getKanbanTask(id)!;
  }

  getKanbanTask(id: string): KanbanTaskRecord | null {
    const row = this.db
      .prepare('SELECT * FROM kanban_tasks WHERE id = ?')
      .get(id) as unknown as KanbanTaskRow | undefined;
    return row ? mapKanbanTask(row) : null;
  }

  getKanbanTaskByTaskQueueId(taskQueueId: string): KanbanTaskRecord | null {
    const row = this.db
      .prepare('SELECT * FROM kanban_tasks WHERE task_queue_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(taskQueueId) as unknown as KanbanTaskRow | undefined;
    return row ? mapKanbanTask(row) : null;
  }

  listKanbanTasks(projectId: string, columnStatus?: KanbanColumnStatus): KanbanTaskRecord[] {
    if (columnStatus !== undefined) {
      if (!VALID_KANBAN_COLUMNS.has(columnStatus)) {
        throw new Error(`Invalid kanban column_status: ${String(columnStatus)}`);
      }
      const rows = this.db
        .prepare(
          `SELECT * FROM kanban_tasks
           WHERE project_id = ? AND column_status = ?
           ORDER BY position ASC, created_at ASC`,
        )
        .all(projectId, columnStatus) as unknown as KanbanTaskRow[];
      return rows.map(mapKanbanTask);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM kanban_tasks
         WHERE project_id = ?
         ORDER BY column_status ASC, position ASC, created_at ASC`,
      )
      .all(projectId) as unknown as KanbanTaskRow[];
    return rows.map(mapKanbanTask);
  }

  updateKanbanTask(
    id: string,
    patch: {
      title?: string;
      columnStatus?: KanbanColumnStatus;
      position?: number;
      threadId?: string | null;
      taskQueueId?: string | null;
    },
  ): KanbanTaskRecord | null {
    const ts = nowIso();
    const sets: string[] = ['updated_at = ?'];
    const params: Array<string | number | null> = [ts];

    if (patch.title !== undefined) {
      const safeTitle = redactSecrets(patch.title.trim());
      if (!safeTitle) throw new Error('Kanban task title must be non-empty.');
      sets.push('title = ?');
      params.push(safeTitle);
    }
    if (patch.columnStatus !== undefined) {
      if (!VALID_KANBAN_COLUMNS.has(patch.columnStatus)) {
        throw new Error(`Invalid kanban column_status: ${String(patch.columnStatus)}`);
      }
      sets.push('column_status = ?');
      params.push(patch.columnStatus);
    }
    if (patch.position !== undefined) {
      if (!Number.isFinite(patch.position)) {
        throw new Error(`Invalid kanban position: ${String(patch.position)}`);
      }
      sets.push('position = ?');
      params.push(Math.floor(patch.position));
    }
    if (patch.threadId !== undefined) {
      sets.push('thread_id = ?');
      params.push(patch.threadId === null ? null : patch.threadId.trim() || null);
    }
    if (patch.taskQueueId !== undefined) {
      sets.push('task_queue_id = ?');
      params.push(patch.taskQueueId === null ? null : patch.taskQueueId.trim() || null);
    }

    if (sets.length === 1) return this.getKanbanTask(id);
    params.push(id);
    const res = this.db
      .prepare(`UPDATE kanban_tasks SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
    if (Number(res.changes) === 0) return null;
    return this.getKanbanTask(id);
  }

  updateKanbanTaskStatusByQueueId(
    taskQueueId: string,
    columnStatus: KanbanColumnStatus,
  ): KanbanTaskRecord | null {
    if (!VALID_KANBAN_COLUMNS.has(columnStatus)) {
      throw new Error(`Invalid kanban column_status: ${String(columnStatus)}`);
    }
    const ts = nowIso();
    const res = this.db
      .prepare('UPDATE kanban_tasks SET column_status = ?, updated_at = ? WHERE task_queue_id = ?')
      .run(columnStatus, ts, taskQueueId);
    if (Number(res.changes) === 0) return null;
    return this.getKanbanTaskByTaskQueueId(taskQueueId);
  }

  deleteKanbanTask(id: string): boolean {
    const res = this.db.prepare('DELETE FROM kanban_tasks WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  updateTaskStatus(
    taskId: string,
    status: TaskQueueStatus,
    opts: { resultSummary?: string | null; lastError?: string | null } = {},
  ): TaskQueueRecord | null {
    const ts = nowIso();
    const sets: string[] = ['status = ?', 'updated_at = ?'];
    const params: Array<string | null> = [status, ts];

    if (opts.resultSummary !== undefined) {
      sets.push('result_summary = ?');
      params.push(opts.resultSummary === null ? null : redactSecrets(opts.resultSummary));
    }
    if (opts.lastError !== undefined) {
      sets.push('last_error = ?');
      params.push(opts.lastError === null ? null : redactSecrets(opts.lastError));
    }
    if (TERMINAL_TASK_STATUSES.has(status)) {
      sets.push('finished_at = ?');
      params.push(ts);
    }
    params.push(taskId);

    const res = this.db
      .prepare(`UPDATE task_queue SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
    if (Number(res.changes) === 0) return null;
    return this.getTask(taskId);
  }

  requeueTask(
    taskId: string,
    opts: { resultSummary?: string | null; lastError?: string | null } = {},
  ): TaskQueueRecord | null {
    const ts = nowIso();
    const sets: string[] = [
      "status = 'queued'",
      'started_at = NULL',
      'finished_at = NULL',
      'updated_at = ?',
    ];
    const params: Array<string | null> = [ts];

    if (opts.resultSummary !== undefined) {
      sets.push('result_summary = ?');
      params.push(opts.resultSummary === null ? null : redactSecrets(opts.resultSummary));
    }
    if (opts.lastError !== undefined) {
      sets.push('last_error = ?');
      params.push(opts.lastError === null ? null : redactSecrets(opts.lastError));
    }
    params.push(taskId);

    const res = this.db
      .prepare(`UPDATE task_queue SET ${sets.join(', ')} WHERE id = ? AND status IN ('waiting_hitl', 'running')`)
      .run(...params);
    if (Number(res.changes) === 0) return null;
    return this.getTask(taskId);
  }

  /**
   * Transitions any stale 'running' tasks (and linked 'running' runs) to 'failed'
   * on daemon startup so nothing remains stuck forever after an unclean restart.
   */
  recoverInterruptedTasks(
    reason = 'Interrupted by daemon restart before task completed.',
  ): TaskQueueRecord[] {
    const safeReason = redactSecrets(reason);
    const ts = nowIso();
    const recovered: TaskQueueRecord[] = [];

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const staleRows = this.db
        .prepare("SELECT * FROM task_queue WHERE status = 'running' ORDER BY started_at ASC, rowid ASC")
        .all() as unknown as TaskQueueRow[];

      for (const row of staleRows) {
        this.db
          .prepare(
            `UPDATE task_queue
             SET status = 'failed', last_error = ?, finished_at = ?, updated_at = ?
             WHERE id = ? AND status = 'running'`,
          )
          .run(safeReason, ts, ts, row.id);

        if (row.run_id) {
          this.db
            .prepare(
              `UPDATE runs
               SET status = 'failed', last_error = ?, updated_at = ?
               WHERE id = ? AND status = 'running'`,
            )
            .run(safeReason, ts, row.run_id);
        }

        this.db
          .prepare(
            `INSERT INTO event_logs (run_id, level, event_type, message, meta_json, created_at)
             VALUES (?, 'warn', 'task_recovered_on_startup', ?, ?, ?)`,
          )
          .run(
            row.run_id,
            `Recovered interrupted task ${row.id} -> failed on startup.`,
            JSON.stringify({ taskId: row.id, previousStatus: 'running', reason: safeReason }),
            ts,
          );

        const updated = this.db
          .prepare('SELECT * FROM task_queue WHERE id = ?')
          .get(row.id) as unknown as TaskQueueRow | undefined;
        if (updated) {
          recovered.push(mapTask(updated));
        }
      }

      this.db.exec('COMMIT;');
      return recovered;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  }

  reconcileOrphanedWaitingHitlTasks(): Array<{
    task: TaskQueueRecord;
    resolution: 'completed' | 'failed' | 'cancelled';
  }> {
    const ts = nowIso();
    const reconciled: Array<{
      task: TaskQueueRecord;
      resolution: 'completed' | 'failed' | 'cancelled';
    }> = [];

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const orphanedRows = this.db
        .prepare(
          `SELECT t.* FROM task_queue t
           WHERE t.status = 'waiting_hitl'
             AND (
               t.run_id IS NULL
               OR NOT EXISTS (
                 SELECT 1 FROM hitl_queue h
                 WHERE h.run_id = t.run_id AND h.status = 'pending'
               )
             )
           ORDER BY t.updated_at ASC, t.rowid ASC`,
        )
        .all() as unknown as TaskQueueRow[];

      for (const row of orphanedRows) {
        const latestHitl = row.run_id ? this.getLatestHitlForRun(row.run_id) : null;
        let taskStatus: 'completed' | 'failed' | 'cancelled';
        let kanbanStatus: 'done' | 'blocked';
        let resultSummary: string | null = null;
        let lastError: string | null = null;

        if (latestHitl?.status === 'paused') {
          taskStatus = 'cancelled';
          kanbanStatus = 'blocked';
          lastError = 'Reconciled on startup: HITL was paused.';
        } else if (
          latestHitl?.status === 'approved'
          && row.run_id
          && !shouldRequeueTaskOnHitlApproval(this.listHandoffs(row.run_id))
        ) {
          taskStatus = 'completed';
          kanbanStatus = 'done';
          resultSummary = 'Reconciled on startup: HITL was approved.';
        } else {
          taskStatus = 'failed';
          kanbanStatus = 'blocked';
          if (latestHitl?.status === 'approved') {
            lastError = 'Reconciled on startup: HITL was approved on incomplete/error run (not auto-executed on restart).';
          } else if (latestHitl?.status === 'rejected') {
            lastError = 'Reconciled on startup: HITL was rejected.';
          } else if (latestHitl?.status === 'expired') {
            lastError = 'Reconciled on startup: HITL was expired.';
          } else {
            lastError = 'Reconciled on startup: no pending HITL card found.';
          }
        }

        const safeSummary = resultSummary === null ? null : redactSecrets(resultSummary);
        const safeError = lastError === null ? null : redactSecrets(lastError);

        const updateRes = this.db
          .prepare(
            `UPDATE task_queue
             SET status = ?,
                 result_summary = COALESCE(?, result_summary),
                 last_error = ?,
                 finished_at = ?,
                 updated_at = ?
             WHERE id = ? AND status = 'waiting_hitl'`,
          )
          .run(taskStatus, safeSummary, safeError, ts, ts, row.id);

        if (Number(updateRes.changes) === 0) continue;

        this.db
          .prepare(
            `UPDATE kanban_tasks
             SET column_status = ?, updated_at = ?
             WHERE task_queue_id = ?`,
          )
          .run(kanbanStatus, ts, row.id);

        this.db
          .prepare(
            `INSERT INTO event_logs (run_id, level, event_type, message, meta_json, created_at)
             VALUES (?, 'warn', 'task_waiting_hitl_reconciled', ?, ?, ?)`,
          )
          .run(
            row.run_id,
            `Reconciled orphaned waiting_hitl task ${row.id} -> ${taskStatus} on startup.`,
            JSON.stringify({
              taskId: row.id,
              previousStatus: 'waiting_hitl',
              resolution: taskStatus,
              latestHitlStatus: latestHitl?.status ?? null,
            }),
            ts,
          );

        const updated = this.db
          .prepare('SELECT * FROM task_queue WHERE id = ?')
          .get(row.id) as unknown as TaskQueueRow | undefined;
        if (updated) {
          reconciled.push({ task: mapTask(updated), resolution: taskStatus });
        }
      }

      this.db.exec('COMMIT;');
      return reconciled;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  }

  createRun(input: { id?: string; taskTitle: string; workerName: string }): RunRecord {
    const id = input.id ?? `run_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const ts = nowIso();
    const taskTitle = redactSecrets(input.taskTitle);
    this.db
      .prepare(
        `INSERT INTO runs (id, task_title, worker_name, status, consecutive_errors, last_error, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', 0, NULL, ?, ?)`,
      )
      .run(id, taskTitle, input.workerName, ts, ts);
    return this.getRun(id)!;
  }

  getRun(runId: string): RunRecord | null {
    const row = this.db
      .prepare('SELECT * FROM runs WHERE id = ?')
      .get(runId) as unknown as RunRow | undefined;
    return row ? mapRun(row) : null;
  }

  listRuns(limit = 50): RunRecord[] {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 50;
    const rows = this.db
      .prepare('SELECT * FROM runs ORDER BY updated_at DESC, created_at DESC LIMIT ?')
      .all(safeLimit) as unknown as RunRow[];
    return rows.map(mapRun);
  }

  updateRunStatus(runId: string, status: RunStatus, lastError?: string | null): void {
    const ts = nowIso();
    if (lastError === undefined) {
      this.db
        .prepare('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?')
        .run(status, ts, runId);
      return;
    }
    const sanitized = lastError === null ? null : redactSecrets(lastError);
    this.db
      .prepare('UPDATE runs SET status = ?, last_error = ?, updated_at = ? WHERE id = ?')
      .run(status, sanitized, ts, runId);
  }

  transitionRunStatusIf(
    runId: string,
    expectedStatus: RunStatus,
    nextStatus: RunStatus,
    lastError?: string | null,
  ): boolean {
    const ts = nowIso();
    if (lastError === undefined) {
      const result = this.db
        .prepare('UPDATE runs SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
        .run(nextStatus, ts, runId, expectedStatus);
      return Number(result.changes) > 0;
    }
    const sanitized = lastError === null ? null : redactSecrets(lastError);
    const result = this.db
      .prepare(
        'UPDATE runs SET status = ?, last_error = ?, updated_at = ? WHERE id = ? AND status = ?',
      )
      .run(nextStatus, sanitized, ts, runId, expectedStatus);
    return Number(result.changes) > 0;
  }

  incrementConsecutiveErrors(runId: string, errorMessage: string): number {
    const ts = nowIso();
    const sanitized = redactSecrets(errorMessage);
    this.db
      .prepare(
        `UPDATE runs
         SET consecutive_errors = consecutive_errors + 1,
             last_error = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(sanitized, ts, runId);
    const run = this.getRun(runId);
    if (!run) {
      throw new Error(`Run not found: ${runId}`);
    }
    return run.consecutiveErrors;
  }

  resetConsecutiveErrors(runId: string): void {
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE runs
         SET consecutive_errors = 0,
             last_error = NULL,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(ts, runId);
  }

  recordHandoff(input: {
    id?: string;
    runId: string;
    stepIndex?: number;
    summary: string;
    riskLevel: 'LOW' | 'HIGH';
    decision: string;
    reasons: readonly string[];
    payload: unknown;
  }): HandoffRecord {
    const id = input.id ?? `hof_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const ts = nowIso();
    const stepIndex = input.stepIndex ?? this.nextStepIndex(input.runId);
    const summary = redactSecrets(input.summary);
    const reasonsJson = JSON.stringify(input.reasons.map((r) => redactSecrets(r)));
    const payloadJson = JSON.stringify(redactUnknown(input.payload));
    this.db
      .prepare(
        `INSERT INTO handoffs (id, run_id, step_index, summary, risk_level, decision, reasons_json, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.runId, stepIndex, summary, input.riskLevel, input.decision, reasonsJson, payloadJson, ts);
    const row = this.db
      .prepare('SELECT * FROM handoffs WHERE id = ?')
      .get(id) as unknown as HandoffRow;
    return mapHandoff(row);
  }

  listHandoffs(runId: string): HandoffRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM handoffs WHERE run_id = ? ORDER BY step_index ASC, created_at ASC')
      .all(runId) as unknown as HandoffRow[];
    return rows.map(mapHandoff);
  }

  enqueueHitl(input: {
    id?: string;
    runId: string;
    handoffId?: string | null;
    reason: string;
    createdAt?: string;
  }): HitlQueueRecord {
    const id = input.id ?? `hitl_${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const ts = input.createdAt ?? nowIso();
    const reason = redactSecrets(input.reason);
    this.db
      .prepare(
        `INSERT INTO hitl_queue (id, run_id, handoff_id, status, reason, created_at)
         VALUES (?, ?, ?, 'pending', ?, ?)`,
      )
      .run(id, input.runId, input.handoffId ?? null, reason, ts);
    return this.getHitlItem(id)!;
  }

  getHitlItem(hitlId: string): HitlQueueRecord | null {
    const row = this.db
      .prepare('SELECT * FROM hitl_queue WHERE id = ?')
      .get(hitlId) as unknown as HitlRow | undefined;
    return row ? mapHitl(row) : null;
  }

  getLatestHitlForRun(runId: string): HitlQueueRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM hitl_queue
         WHERE run_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(runId) as unknown as HitlRow | undefined;
    return row ? mapHitl(row) : null;
  }

  listPendingHitl(): HitlQueueRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM hitl_queue WHERE status = 'pending' ORDER BY created_at ASC")
      .all() as unknown as HitlRow[];
    return rows.map(mapHitl);
  }

  listExpiredPendingHitl(cutoffIso: string, limit = 25): HitlQueueRecord[] {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 25;
    const rows = this.db
      .prepare(
        `SELECT * FROM hitl_queue
         WHERE status = 'pending' AND created_at <= ?
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .all(cutoffIso, safeLimit) as unknown as HitlRow[];
    return rows.map(mapHitl);
  }

  attachDiscordMessage(hitlId: string, channelId: string, messageId: string): void {
    this.db
      .prepare('UPDATE hitl_queue SET discord_channel_id = ?, discord_message_id = ? WHERE id = ?')
      .run(channelId, messageId, hitlId);
  }

  resolveHitl(
    hitlId: string,
    decision: Exclude<HitlStatus, 'pending'>,
    decidedBy: string,
    note?: string,
  ): HitlQueueRecord | null {
    const ts = nowIso();
    const sanitizedNote = note ? redactSecrets(note) : null;
    const result = this.db
      .prepare(
        `UPDATE hitl_queue
         SET status = ?, decided_by = ?, decided_at = ?, decision_note = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(decision, decidedBy, ts, sanitizedNote, hitlId);
    if (result.changes === 0) {
      return null;
    }
    return this.getHitlItem(hitlId);
  }

  expireHitl(
    hitlId: string,
    reason = 'HITL request expired (timeout)',
  ): HitlQueueRecord | null {
    return this.resolveHitl(hitlId, 'expired', 'system:timeout', reason);
  }

  /** Remember which project a core lesson was learned in. */
  setLessonProject(lessonId: string, projectId: string): void {
    this.db
      .prepare(
        `INSERT INTO lesson_projects (lesson_id, project_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT(lesson_id) DO UPDATE SET project_id = excluded.project_id`,
      )
      .run(lessonId.trim(), projectId, nowIso());
  }

  /** Lesson id -> project id; lessons without a recorded project are left out. */
  getLessonProjects(lessonIds: readonly string[]): Map<string, string> {
    const stmt = this.db.prepare('SELECT project_id FROM lesson_projects WHERE lesson_id = ?');
    const out = new Map<string, string>();
    for (const id of lessonIds) {
      const row = stmt.get(id.trim()) as { project_id: string } | undefined;
      if (row) out.set(id, row.project_id);
    }
    return out;
  }

  createProposal(input: CreateProposalInput): ProposalRecord {
    if (!VALID_PROPOSAL_KINDS.has(input.kind)) {
      throw new Error(`Invalid proposal kind: ${String(input.kind)}`);
    }
    const title = redactSecrets(input.title.trim());
    const source = redactSecrets(input.source.trim());
    if (!title) {
      throw new Error('createProposal requires a non-empty title.');
    }
    if (!source) {
      throw new Error('createProposal requires a non-empty source.');
    }
    const id = input.id?.trim() || `prop_${crypto.randomUUID().slice(0, 8)}`;
    const reason = input.reason?.trim() ? redactSecrets(input.reason.trim()) : null;
    const payloadJson = JSON.stringify(redactUnknown(input.payload ?? {}));
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO proposals (
           id, kind, status, title, payload_json, source, reason, created_at, updated_at
         ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.kind, title, payloadJson, source, reason, ts, ts);
    return this.getProposal(id)!;
  }

  getProposal(id: string): ProposalRecord | null {
    const row = this.db
      .prepare('SELECT * FROM proposals WHERE id = ?')
      .get(id) as unknown as ProposalRow | undefined;
    return row ? mapProposal(row) : null;
  }

  listProposals(opts: { status?: ProposalStatus; kind?: ProposalKind; limit?: number } = {}): ProposalRecord[] {
    const safeLimit = Number.isInteger(opts.limit) && (opts.limit ?? 0) > 0 ? opts.limit! : 50;
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts.status) {
      clauses.push('status = ?');
      params.push(opts.status);
    }
    if (opts.kind) {
      clauses.push('kind = ?');
      params.push(opts.kind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(safeLimit);
    const rows = this.db
      .prepare(`SELECT * FROM proposals ${where} ORDER BY created_at ASC LIMIT ?`)
      .all(...params) as unknown as ProposalRow[];
    return rows.map(mapProposal);
  }

  resolveProposal(
    id: string,
    status: Exclude<ProposalStatus, 'pending'>,
    decidedBy: string,
    note?: string,
  ): ProposalRecord | null {
    const ts = nowIso();
    const sanitizedActor = redactSecrets(decidedBy.trim() || 'unknown');
    const sanitizedNote = note?.trim() ? redactSecrets(note.trim()) : null;
    const result = this.db
      .prepare(
        `UPDATE proposals
         SET status = ?, decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(status, sanitizedActor, ts, sanitizedNote, ts, id);
    if (result.changes === 0) {
      return null;
    }
    return this.getProposal(id);
  }

  attachProposalDiscordMessage(id: string, channelId: string, messageId: string): void {
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE proposals
         SET discord_channel_id = ?, discord_message_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(channelId.trim(), messageId.trim(), ts, id);
  }

  updateProposalPayload(id: string, payload: unknown): ProposalRecord | null {
    const ts = nowIso();
    const payloadJson = JSON.stringify(redactUnknown(payload ?? {}));
    const result = this.db
      .prepare(
        `UPDATE proposals
         SET payload_json = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(payloadJson, ts, id);
    if (result.changes === 0) {
      return null;
    }
    return this.getProposal(id);
  }

  findHotRepoProposalByDecisionNote(note: string): ProposalRecord | null {
    const trimmed = note.trim();
    if (!trimmed) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM proposals
         WHERE kind = 'hot_repo' AND status = 'approved' AND decision_note = ?
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(trimmed) as unknown as ProposalRow | undefined;
    return row ? mapProposal(row) : null;
  }

  findHotRepoProposalByTaskId(taskId: string): ProposalRecord | null {
    const trimmed = taskId.trim();
    if (!trimmed) return null;
    return this.findHotRepoProposalByDecisionNote(`task_created:${trimmed}`);
  }

  /**
   * Also matches a thread opened from a project radar card in a text channel: Discord gives such a
   * thread the ID of its card message.
   */
  findHotRepoProposalByChannelId(channelId: string): ProposalRecord | null {
    const trimmed = channelId.trim();
    if (!trimmed) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM proposals
         WHERE kind = 'hot_repo'
           AND (discord_channel_id = ?
             OR (discord_message_id = ? AND json_extract(payload_json, '$.radarProjectId') IS NOT NULL))
         ORDER BY updated_at DESC, created_at DESC
         LIMIT 1`,
      )
      .get(trimmed, trimmed) as unknown as ProposalRow | undefined;
    return row ? mapProposal(row) : null;
  }

  countHotRepoProposalsByChannelId(channelId: string): number {
    const trimmed = channelId.trim();
    if (!trimmed) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM proposals
         WHERE kind = 'hot_repo' AND discord_channel_id = ?`,
      )
      .get(trimmed) as unknown as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /** `session` records which CLI (and cwd) owns the ID, so another CLI never tries to resume it. */
  updateHotRepoConversationId(
    id: string,
    conversationId: string | null,
    session?: { driver: string; cwd?: string | null },
  ): ProposalRecord | null {
    const normalized = conversationId === null ? '' : conversationId.trim();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.db
        .prepare("SELECT * FROM proposals WHERE id = ? AND kind = 'hot_repo'")
        .get(id) as unknown as ProposalRow | undefined;
      if (!row) {
        this.db.exec('COMMIT;');
        return null;
      }
      const existing = mapProposal(row);
      const basePayload = existing.payload && typeof existing.payload === 'object' && !Array.isArray(existing.payload)
        ? { ...(existing.payload as Record<string, unknown>) }
        : {};
      delete basePayload.conversationDriver;
      delete basePayload.conversationCwd;
      if (!normalized) {
        delete basePayload.conversationId;
      } else {
        basePayload.conversationId = normalized;
        if (session) {
          basePayload.conversationDriver = session.driver;
          if (session.cwd) basePayload.conversationCwd = session.cwd;
        }
      }
      const ts = nowIso();
      const payloadJson = JSON.stringify(redactUnknown(basePayload));
      this.db
        .prepare("UPDATE proposals SET payload_json = ?, updated_at = ? WHERE id = ? AND kind = 'hot_repo'")
        .run(payloadJson, ts, id);
      const updated = this.db
        .prepare("SELECT * FROM proposals WHERE id = ? AND kind = 'hot_repo'")
        .get(id) as unknown as ProposalRow | undefined;
      this.db.exec('COMMIT;');
      return updated ? mapProposal(updated) : null;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  }

  appendHotRepoChatNote(id: string, note: string, maxNotes = 5): ProposalRecord | null {
    const safeNote = redactSecrets(note.trim()).slice(0, 400);
    if (!safeNote) {
      return this.getProposal(id);
    }
    const cap = Math.max(1, maxNotes);
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.db
        .prepare("SELECT * FROM proposals WHERE id = ? AND kind = 'hot_repo'")
        .get(id) as unknown as ProposalRow | undefined;
      if (!row) {
        this.db.exec('COMMIT;');
        return null;
      }
      const existing = mapProposal(row);
      const basePayload = existing.payload && typeof existing.payload === 'object' && !Array.isArray(existing.payload)
        ? { ...(existing.payload as Record<string, unknown>) }
        : {};
      const prevNotes = Array.isArray(basePayload.recentChatNotes)
        ? basePayload.recentChatNotes.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        : [];
      basePayload.recentChatNotes = [...prevNotes, safeNote].slice(-cap);
      const ts = nowIso();
      const payloadJson = JSON.stringify(redactUnknown(basePayload));
      this.db
        .prepare("UPDATE proposals SET payload_json = ?, updated_at = ? WHERE id = ? AND kind = 'hot_repo'")
        .run(payloadJson, ts, id);
      const updated = this.db
        .prepare("SELECT * FROM proposals WHERE id = ? AND kind = 'hot_repo'")
        .get(id) as unknown as ProposalRow | undefined;
      this.db.exec('COMMIT;');
      return updated ? mapProposal(updated) : null;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  }

  mergeHotRepoProposalPayload(
    id: string,
    patch: Record<string, unknown>,
    expectedNote?: string,
  ): ProposalRecord | null {
    const existing = this.getProposal(id);
    if (!existing || existing.kind !== 'hot_repo' || existing.status !== 'approved') {
      return null;
    }
    if (expectedNote !== undefined && existing.decisionNote !== expectedNote) {
      return null;
    }
    const basePayload = existing.payload && typeof existing.payload === 'object' && !Array.isArray(existing.payload)
      ? (existing.payload as Record<string, unknown>)
      : {};
    const updatedPayload = { ...basePayload, ...patch };
    const ts = nowIso();
    const payloadJson = JSON.stringify(redactUnknown(updatedPayload));
    const result = expectedNote !== undefined
      ? this.db
          .prepare(
            `UPDATE proposals
             SET payload_json = ?, updated_at = ?
             WHERE id = ? AND kind = 'hot_repo' AND status = 'approved' AND decision_note = ?`,
          )
          .run(payloadJson, ts, id, expectedNote)
      : this.db
          .prepare(
            `UPDATE proposals
             SET payload_json = ?, updated_at = ?
             WHERE id = ? AND kind = 'hot_repo' AND status = 'approved'`,
          )
          .run(payloadJson, ts, id);
    if (result.changes === 0) {
      return null;
    }
    return this.getProposal(id);
  }

  saveHotRepoResearchResult(id: string, taskId: string, researchSummary: string): ProposalRecord | null {
    const existing = this.getProposal(id);
    if (!existing || existing.kind !== 'hot_repo' || existing.status !== 'approved') {
      return null;
    }
    if (existing.decisionNote !== `task_created:${taskId}`) {
      return null;
    }
    const basePayload = existing.payload && typeof existing.payload === 'object' && !Array.isArray(existing.payload)
      ? (existing.payload as Record<string, unknown>)
      : {};
    const safeSummary = redactSecrets(researchSummary.trim()).slice(0, 3000);
    const updatedPayload = {
      ...basePayload,
      researchTaskId: taskId,
      researchSummary: safeSummary,
    };
    const ts = nowIso();
    const payloadJson = JSON.stringify(redactUnknown(updatedPayload));
    const result = this.db
      .prepare(
        `UPDATE proposals
         SET payload_json = ?, updated_at = ?
         WHERE id = ? AND kind = 'hot_repo' AND status = 'approved' AND decision_note = ?`,
      )
      .run(payloadJson, ts, id, `task_created:${taskId}`);
    if (result.changes === 0) {
      return null;
    }
    return this.getProposal(id);
  }

  updateApprovedHotRepoFollowup(
    id: string,
    input: { expectedNotePrefix?: string; newNote: string; payload?: unknown },
  ): ProposalRecord | null {
    const prefix = input.expectedNotePrefix ?? 'task_created:';
    const ts = nowIso();
    const sanitizedNote = redactSecrets(input.newNote.trim());
    if (input.payload !== undefined) {
      const payloadJson = JSON.stringify(redactUnknown(input.payload ?? {}));
      const result = this.db
        .prepare(
          `UPDATE proposals
           SET decision_note = ?, payload_json = ?, updated_at = ?
           WHERE id = ? AND kind = 'hot_repo' AND status = 'approved' AND decision_note LIKE ?`,
        )
        .run(sanitizedNote, payloadJson, ts, id, `${prefix}%`);
      if (result.changes === 0) {
        return null;
      }
      return this.getProposal(id);
    }
    const result = this.db
      .prepare(
        `UPDATE proposals
         SET decision_note = ?, updated_at = ?
         WHERE id = ? AND kind = 'hot_repo' AND status = 'approved' AND decision_note LIKE ?`,
      )
      .run(sanitizedNote, ts, id, `${prefix}%`);
    if (result.changes === 0) {
      return null;
    }
    return this.getProposal(id);
  }

  resetHotRepoProposals(opts: { limit?: number } = {}): ProposalRecord[] {
    const safeLimit = Number.isInteger(opts.limit) && (opts.limit ?? 0) > 0
      ? Math.min(opts.limit!, 100)
      : 50;
    const rows = this.db
      .prepare(
        `SELECT id FROM proposals
         WHERE kind = 'hot_repo' AND status != 'pending'
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(safeLimit) as unknown as Array<{ id: string }>;
    if (rows.length === 0) {
      return [];
    }
    const ts = nowIso();
    const stmt = this.db.prepare(
      `UPDATE proposals
       SET status = 'pending', decided_by = NULL, decided_at = NULL, decision_note = NULL, updated_at = ?
       WHERE id = ? AND kind = 'hot_repo' AND status != 'pending'`,
    );
    const updated: ProposalRecord[] = [];
    for (const row of rows) {
      const res = stmt.run(ts, row.id);
      if (res.changes > 0) {
        const refreshed = this.getProposal(row.id);
        if (refreshed) updated.push(refreshed);
      }
    }
    return updated;
  }

  findPendingProposalBySlug(kind: ProposalKind, slug: string): ProposalRecord | null {
    const target = slug.trim().toLowerCase();
    if (!target) return null;
    const pending = this.listProposals({ status: 'pending', kind, limit: 200 });
    for (const item of pending) {
      const payload = item.payload as { slug?: unknown } | null;
      if (typeof payload?.slug === 'string' && payload.slug.trim().toLowerCase() === target) {
        return item;
      }
    }
    return null;
  }

  /** Every repo that ever got a card, whatever the owner decided. Lower-cased. */
  listHotRepoFullNames(): Set<string> {
    const rows = this.db
      .prepare("SELECT title, payload_json FROM proposals WHERE kind = 'hot_repo'")
      .all() as unknown as Array<{ title: string; payload_json: string }>;
    return new Set(rows.map((row) => {
      let name: unknown;
      try {
        name = (JSON.parse(row.payload_json) as { repoFullName?: unknown } | null)?.repoFullName;
      } catch {
        name = null;
      }
      return (typeof name === 'string' ? name : row.title).trim().toLowerCase();
    }));
  }

  /** Forget a radar card that never reached Discord, so a later scan can offer it again. */
  deleteUnpostedHotRepoProposal(id: string): void {
    this.db
      .prepare("DELETE FROM proposals WHERE id = ? AND kind = 'hot_repo' AND status = 'pending' AND discord_message_id IS NULL")
      .run(id);
  }

  findProposalByRepoFullName(repoFullName: string): ProposalRecord | null {
    const target = repoFullName.trim().toLowerCase();
    if (!target) return null;
    const rows = this.db
      .prepare(
        `SELECT * FROM proposals
         WHERE kind = 'hot_repo'
         ORDER BY created_at DESC
         LIMIT 500`,
      )
      .all() as unknown as ProposalRow[];
    for (const row of rows) {
      const record = mapProposal(row);
      const payload = record.payload as { repoFullName?: unknown } | null;
      const candidateName = typeof payload?.repoFullName === 'string'
        ? payload.repoFullName.trim().toLowerCase()
        : record.title.trim().toLowerCase();
      if (candidateName === target) {
        return record;
      }
    }
    return null;
  }

  appendLog(input: {
    runId?: string | null;
    level: LogLevel;
    eventType: string;
    message: string;
    meta?: unknown;
  }): void {
    const ts = nowIso();
    const message = redactSecrets(input.message);
    const metaJson = input.meta === undefined ? null : JSON.stringify(redactUnknown(input.meta));
    this.db
      .prepare(
        `INSERT INTO event_logs (run_id, level, event_type, message, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.runId ?? null, input.level, input.eventType, message, metaJson, ts);
  }

  listLogs(runId?: string, limit = 100): EventLogRecord[] {
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 100;
    if (runId) {
      const rows = this.db
        .prepare('SELECT * FROM event_logs WHERE run_id = ? ORDER BY id ASC LIMIT ?')
        .all(runId, safeLimit) as unknown as EventLogRow[];
      return rows.map(mapLog);
    }
    const rows = this.db
      .prepare('SELECT * FROM event_logs ORDER BY id ASC LIMIT ?')
      .all(safeLimit) as unknown as EventLogRow[];
    return rows.map(mapLog);
  }

  /** Logs of the given event types since `sinceIso`, newest first. */
  listLogsByType(eventTypes: readonly string[], sinceIso: string, limit = 5_000): EventLogRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM event_logs WHERE event_type IN (${eventTypes.map(() => '?').join(', ')}) AND created_at >= ? ORDER BY id DESC LIMIT ?`)
      .all(...eventTypes, sinceIso, limit) as unknown as EventLogRow[];
    return rows.map(mapLog);
  }

  /** Warnings and errors since `sinceIso`, newest first. */
  listProblemLogs(sinceIso: string, limit = 20_000): EventLogRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM event_logs WHERE level IN ('warn', 'error') AND created_at >= ? ORDER BY id DESC LIMIT ?")
      .all(sinceIso, limit) as unknown as EventLogRow[];
    return rows.map(mapLog);
  }

  recordProjectUsageDelta(
    projectId: string,
    bucket: string,
    usedPercentDelta: number,
    meta?: RecordProjectUsageMeta,
  ): void {
    const safeDelta = Number.isFinite(usedPercentDelta) && usedPercentDelta > 0 ? usedPercentDelta : 0;
    const ts = meta?.recordedAt?.trim() || nowIso();
    this.db
      .prepare(
        `INSERT INTO project_usage (project_id, bucket, used_percent_total, run_count, last_updated_at)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(project_id, bucket) DO UPDATE SET
           used_percent_total = project_usage.used_percent_total + excluded.used_percent_total,
           run_count = project_usage.run_count + 1,
           last_updated_at = excluded.last_updated_at`,
      )
      .run(projectId, bucket, safeDelta, ts);

    this.insertUsageEventRow(projectId, bucket, safeDelta, ts, meta);
  }

  recordClaudeUsage(event: ClaudeUsageEvent): void {
    this.db
      .prepare(
        `INSERT INTO claude_usage_events (
           project_id, task_id, run_id, thread_id, model, tier, input_tokens, output_tokens,
           cache_read_tokens, cache_creation_tokens, cost_usd, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.projectId?.trim() || '',
        event.taskId ?? null,
        event.runId ?? null,
        event.threadId ?? null,
        event.model?.trim() || 'claude',
        event.tier ?? null,
        Math.floor(event.inputTokens),
        Math.floor(event.outputTokens),
        Math.floor(event.cacheReadTokens),
        Math.floor(event.cacheCreationTokens),
        event.costUsd,
        event.recordedAt?.trim() || nowIso(),
      );
  }

  /** Outcomes of finished user tasks, scoped to a thread, a project folder, or everything. */
  getTaskStats(options: {
    threadId?: string;
    workdir?: string;
    period?: ProjectUsagePeriod;
    nowMs?: number;
  } = {}): TaskStats {
    // Housekeeping tasks (compact, learn, radar) say nothing about the quality of the work.
    const where = [
      "t.status IN ('completed', 'failed', 'cancelled')",
      "t.source NOT IN ('discord:compact', 'discord:learn', 'memory:tidy')",
      "t.source NOT LIKE '%radar%'",
      "t.source NOT LIKE 'hot_repo%'",
      "t.source NOT LIKE '%skill%'",
    ];
    const params: string[] = [];
    if (options.threadId) {
      where.push('t.thread_id = ?');
      params.push(options.threadId);
    } else if (options.workdir) {
      where.push('t.workdir = ?');
      params.push(options.workdir);
    }
    if (options.period === '24h' || options.period === '7d') {
      const spanMs = (options.period === '24h' ? 24 : 7 * 24) * 60 * 60_000;
      where.push('t.finished_at >= ?');
      params.push(new Date((options.nowMs ?? Date.now()) - spanMs).toISOString());
    }
    const rows = this.db
      .prepare(
        `SELECT t.status, COALESCE(t.thread_id, t.id) AS job, t.started_at AS startedAt,
                t.finished_at AS finishedAt, r.worker_name AS worker
           FROM task_queue t LEFT JOIN runs r ON r.id = t.run_id
          WHERE ${where.join(' AND ')}`,
      )
      .all(...params) as unknown as Array<{
        status: 'completed' | 'failed' | 'cancelled';
        job: string;
        startedAt: string | null;
        finishedAt: string | null;
        worker: string | null;
      }>;

    const counts = { completed: 0, failed: 0, cancelled: 0 };
    const jobs = new Map<string, { tasks: number; completed: number }>();
    const workers = new Map<string, { finished: number; completed: number }>();
    const durations: number[] = [];
    for (const row of rows) {
      const done = row.status === 'completed' ? 1 : 0;
      counts[row.status] += 1;
      const job = jobs.get(row.job) ?? { tasks: 0, completed: 0 };
      jobs.set(row.job, { tasks: job.tasks + 1, completed: job.completed + done });
      const name = row.worker ?? 'unknown';
      const worker = workers.get(name) ?? { finished: 0, completed: 0 };
      workers.set(name, { finished: worker.finished + 1, completed: worker.completed + done });
      if (row.startedAt && row.finishedAt) {
        durations.push(Math.max(0, Date.parse(row.finishedAt) - Date.parse(row.startedAt)));
      }
    }
    durations.sort((a, b) => a - b);
    const mid = Math.floor(durations.length / 2);
    return {
      finished: rows.length,
      ...counts,
      jobs: jobs.size,
      oneShotJobs: [...jobs.values()].filter((j) => j.tasks === 1 && j.completed === 1).length,
      medianDurationMs: durations.length === 0
        ? null
        : durations.length % 2 === 1 ? durations[mid]! : (durations[mid - 1]! + durations[mid]!) / 2,
      totalDurationMs: durations.reduce((sum, ms) => sum + ms, 0),
      workers: [...workers.entries()]
        .map(([worker, w]) => ({ worker, ...w }))
        .sort((a, b) => b.finished - a.finished),
    };
  }

  /** The model that did most of a task, or its CLI when no usage was recorded. */
  private getTaskModel(taskId: string | null): string {
    if (!taskId) return 'unknown';
    const row = this.db
      .prepare(
        `SELECT COALESCE(
           (SELECT model FROM claude_usage_events WHERE task_id = ?1 GROUP BY model ORDER BY SUM(output_tokens) DESC LIMIT 1),
           (SELECT model FROM project_usage_events WHERE task_id = ?1 AND model IS NOT NULL ORDER BY id DESC LIMIT 1),
           (SELECT r.worker_name FROM task_queue t JOIN runs r ON r.id = t.run_id WHERE t.id = ?1),
           'unknown') AS model`,
      )
      .get(taskId) as unknown as { model: string };
    return row.model;
  }

  recordCheckResult(input: {
    worktreeId: string;
    source: 'local' | 'ci';
    workflow: string;
    headSha: string;
    passed: boolean;
    recordedAt?: string;
  }): void {
    const wt = this.getWorktree(input.worktreeId);
    if (!wt || !input.headSha) return;
    this.db
      .prepare(
        `INSERT INTO check_results (worktree_id, source, workflow, head_sha, passed, model, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(worktree_id, source, workflow, head_sha) DO UPDATE SET passed = excluded.passed`,
      )
      .run(
        wt.id, input.source, input.workflow, input.headSha, input.passed ? 1 : 0,
        this.getTaskModel(wt.taskQueueId), input.recordedAt ?? nowIso(),
      );
  }

  /** Commits in a row, newest first, on which this workflow failed. */
  countFailingCommits(worktreeId: string, workflow: string): number {
    const rows = this.db
      .prepare(
        `SELECT passed FROM check_results
          WHERE worktree_id = ? AND source = 'ci' AND workflow = ? ORDER BY recorded_at DESC, rowid DESC`,
      )
      .all(worktreeId, workflow) as unknown as Array<{ passed: number }>;
    const lastPass = rows.findIndex((r) => r.passed === 1);
    return lastPass < 0 ? rows.length : lastPass;
  }

  /** Check results by model, scoped to a thread, a project folder, or everything. */
  getCheckStats(options: { threadId?: string; workdir?: string; period?: ProjectUsagePeriod; nowMs?: number } = {}): CheckStats[] {
    const where = ['1 = 1'];
    const params: string[] = [];
    if (options.threadId) {
      where.push('w.thread_id = ?');
      params.push(options.threadId);
    } else if (options.workdir) {
      where.push('(w.repo_workdir = ? OR w.project_id IN (SELECT id FROM projects WHERE workdir = ?))');
      params.push(options.workdir, options.workdir);
    }
    const rows = this.db
      .prepare(
        `SELECT c.worktree_id AS worktreeId, c.source, c.head_sha AS sha, c.passed, c.model, c.recorded_at AS at
           FROM check_results c JOIN worktrees w ON w.id = c.worktree_id
          WHERE ${where.join(' AND ')} ORDER BY c.recorded_at, c.rowid`,
      )
      .all(...params) as unknown as Array<{
        worktreeId: string; source: 'local' | 'ci'; sha: string; passed: number; model: string; at: string;
      }>;
    const branches = new Map<string, { model: string; source: 'local' | 'ci'; at: string; commits: Map<string, boolean> }>();
    for (const row of rows) {
      const key = `${row.source}:${row.worktreeId}`;
      // The first commit decides which model gets the branch; a later fix may come from another one.
      const branch = branches.get(key) ?? { model: row.model, source: row.source, at: row.at, commits: new Map<string, boolean>() };
      branch.commits.set(row.sha, (branch.commits.get(row.sha) ?? true) && row.passed === 1);
      branches.set(key, branch);
    }
    const spanMs = options.period === '24h' ? 24 * 3_600_000 : options.period === '7d' ? 7 * 24 * 3_600_000 : Infinity;
    const sinceMs = (options.nowMs ?? Date.now()) - spanMs;
    const stats = new Map<string, CheckStats>();
    for (const branch of branches.values()) {
      if (Date.parse(branch.at) < sinceMs) continue;
      const key = `${branch.source}:${branch.model}`;
      const entry = stats.get(key) ?? { model: branch.model, source: branch.source, branches: 0, firstPass: 0, failedCommits: 0 };
      const results = [...branch.commits.values()];
      entry.branches += 1;
      entry.firstPass += results[0] ? 1 : 0;
      entry.failedCommits += results.filter((ok) => !ok).length;
      stats.set(key, entry);
    }
    return [...stats.values()].sort((a, b) => b.branches - a.branches);
  }

  /** Claude usage by model, scoped to a thread, a project, or everything. */
  getClaudeUsageSummary(options: {
    projectId?: string;
    threadId?: string;
    period?: ProjectUsagePeriod;
    nowMs?: number;
  } = {}): ClaudeUsageSummaryRow[] {
    const where: string[] = [];
    const params: string[] = [];
    if (options.threadId) {
      where.push('thread_id = ?');
      params.push(options.threadId);
    } else if (options.projectId) {
      where.push('project_id = ?');
      params.push(options.projectId);
    }
    if (options.period === '24h' || options.period === '7d') {
      const spanMs = (options.period === '24h' ? 24 : 7 * 24) * 60 * 60_000;
      where.push('recorded_at >= ?');
      params.push(new Date((options.nowMs ?? Date.now()) - spanMs).toISOString());
    }
    const rows = this.db
      .prepare(
        `SELECT model,
                COUNT(*) AS calls,
                SUM(input_tokens) AS inputTokens,
                SUM(output_tokens) AS outputTokens,
                SUM(cache_read_tokens) AS cacheReadTokens,
                SUM(cache_creation_tokens) AS cacheCreationTokens,
                SUM(cost_usd) AS costUsd
           FROM claude_usage_events
          ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
          GROUP BY model
          ORDER BY SUM(output_tokens) DESC, model ASC`,
      )
      .all(...params) as unknown as ClaudeUsageSummaryRow[];
    return rows.map((row) => ({ ...row }));
  }

  /** Claude usage aggregated by project (including unbound rows so nothing is hidden). */
  getClaudeProjectUsageBreakdown(options: {
    period?: ProjectUsagePeriod;
    nowMs?: number;
  } = {}): ClaudeProjectUsageRow[] {
    const where: string[] = [];
    const params: string[] = [];
    if (options.period === '24h' || options.period === '7d') {
      const spanMs = (options.period === '24h' ? 24 : 7 * 24) * 60 * 60_000;
      where.push('e.recorded_at >= ?');
      params.push(new Date((options.nowMs ?? Date.now()) - spanMs).toISOString());
    }
    const rows = this.db
      .prepare(
        `SELECT e.project_id AS projectId,
                COALESCE(p.name, CASE WHEN e.project_id = '' THEN '(unbound)' ELSE e.project_id END) AS projectName,
                COUNT(*) AS calls,
                SUM(e.input_tokens) AS inputTokens,
                SUM(e.output_tokens) AS outputTokens,
                SUM(e.cache_read_tokens) AS cacheReadTokens,
                SUM(e.cache_creation_tokens) AS cacheCreationTokens,
                SUM(e.cost_usd) AS costUsd
           FROM claude_usage_events e
           LEFT JOIN projects p ON p.id = e.project_id
          ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
          GROUP BY e.project_id
          ORDER BY COALESCE(SUM(e.cost_usd), 0) DESC, SUM(e.output_tokens) DESC, projectName ASC`,
      )
      .all(...params) as unknown as Array<Omit<ClaudeProjectUsageRow, 'sharePercent'>>;

    const totalCost = rows.reduce((sum, r) => sum + (typeof r.costUsd === 'number' && Number.isFinite(r.costUsd) ? r.costUsd : 0), 0);
    const totalTokens = rows.reduce((sum, r) => sum + (r.inputTokens || 0) + (r.outputTokens || 0), 0);
    return rows.map((row) => {
      const share = totalCost > 0
        ? ((row.costUsd ?? 0) / totalCost) * 100
        : totalTokens > 0
          ? (((row.inputTokens || 0) + (row.outputTokens || 0)) / totalTokens) * 100
          : 0;
      return {
        ...row,
        sharePercent: Math.round(share * 10) / 10,
      };
    });
  }

  recordRunUsageEvent(
    bucket: string,
    usedPercentDelta: number,
    meta?: RecordProjectUsageMeta,
  ): void {
    const safeDelta = Number.isFinite(usedPercentDelta) && usedPercentDelta > 0 ? usedPercentDelta : 0;
    const ts = meta?.recordedAt?.trim() || nowIso();
    this.insertUsageEventRow('', bucket, safeDelta, ts, meta);
  }

  private insertUsageEventRow(
    projectId: string,
    bucket: string,
    safeDelta: number,
    ts: string,
    meta?: RecordProjectUsageMeta,
  ): void {
    const taskId = meta?.taskId?.trim() || null;
    const runId = meta?.runId?.trim() || null;
    const threadId = meta?.threadId?.trim() || null;
    const tier = meta?.tier?.trim() || null;
    const model = meta?.model?.trim() || null;
    const harness = meta?.harness?.trim() || null;
    const phasedSplit = meta?.phasedSplit ? 1 : 0;
    const durationMs =
      meta?.durationMs !== undefined && meta.durationMs !== null && Number.isFinite(meta.durationMs)
        ? Math.max(0, Math.floor(meta.durationMs))
        : null;
    this.db
      .prepare(
        `INSERT INTO project_usage_events (
           project_id, task_id, run_id, thread_id, bucket, used_percent_delta, tier, model, harness, phased_split, duration_ms, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(projectId, taskId, runId, threadId, bucket, safeDelta, tier, model, harness, phasedSplit, durationMs, ts);
  }

  private selectPrimaryUsageBuckets(buckets: Iterable<string>): {
    primary: Set<string>;
    basis: '5h_primary' | 'all_buckets';
  } {
    const primary = new Set<string>(buckets);
    let hasPair = false;
    if (primary.has('gemini-5h') && primary.has('gemini-weekly')) {
      primary.delete('gemini-weekly');
      hasPair = true;
    }
    if (primary.has('3p-5h') && primary.has('3p-weekly')) {
      primary.delete('3p-weekly');
      hasPair = true;
    }
    return { primary, basis: hasPair ? '5h_primary' : 'all_buckets' };
  }

  getProjectUsageAnalytics(options?: {
    projectId?: string;
    period?: ProjectUsagePeriod;
    nowMs?: number;
  }): ProjectUsageAnalytics {
    const period: ProjectUsagePeriod = options?.period ?? 'all';
    const nowMs = options?.nowMs !== undefined && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const focusedProjectId = options?.projectId?.trim() || null;
    const since24hIso = new Date(nowMs - 24 * 60 * 60_000).toISOString();
    const since7dIso = new Date(nowMs - 7 * 24 * 60 * 60_000).toISOString();
    const periodSinceIso = period === '24h' ? since24hIso : period === '7d' ? since7dIso : null;

    interface BaseBucketRow {
      projectId: string;
      projectName: string;
      bucket: string;
      usedPercentTotal: number;
      runCount: number;
      maxRunPercent: number | null;
      last24hPercent: number | null;
      last7dPercent: number | null;
      lastUpdatedAt: string;
      hasEvents: boolean;
    }

    const baseRows: BaseBucketRow[] = [];
    if (period === 'all') {
      const summaryRows = this.db
        .prepare(
          `SELECT pu.project_id, COALESCE(p.name, pu.project_id) AS project_name,
                  pu.bucket, pu.used_percent_total, pu.run_count, pu.last_updated_at
           FROM project_usage pu
           LEFT JOIN projects p ON p.id = pu.project_id`,
        )
        .all() as Array<{
        project_id: string;
        project_name: string;
        bucket: string;
        used_percent_total: number;
        run_count: number;
        last_updated_at: string;
      }>;

      const eventAggRows = this.db
        .prepare(
          `SELECT project_id, bucket,
                  COUNT(*) AS event_count,
                  MAX(used_percent_delta) AS max_delta,
                  SUM(CASE WHEN recorded_at >= ? THEN used_percent_delta ELSE 0 END) AS sum_24h,
                  SUM(CASE WHEN recorded_at >= ? THEN used_percent_delta ELSE 0 END) AS sum_7d,
                  MAX(recorded_at) AS max_recorded_at
           FROM project_usage_events
           WHERE project_id <> ''
           GROUP BY project_id, bucket`,
        )
        .all(since24hIso, since7dIso) as Array<{
        project_id: string;
        bucket: string;
        event_count: number;
        max_delta: number;
        sum_24h: number;
        sum_7d: number;
        max_recorded_at: string;
      }>;

      const eventAggMap = new Map<string, (typeof eventAggRows)[number]>();
      for (const agg of eventAggRows) {
        eventAggMap.set(`${agg.project_id}\0${agg.bucket}`, agg);
      }

      for (const row of summaryRows) {
        const agg = eventAggMap.get(`${row.project_id}\0${row.bucket}`);
        baseRows.push({
          projectId: row.project_id,
          projectName: row.project_name,
          bucket: row.bucket,
          usedPercentTotal: row.used_percent_total,
          runCount: row.run_count,
          maxRunPercent: agg ? agg.max_delta : null,
          last24hPercent: agg ? agg.sum_24h : null,
          last7dPercent: agg ? agg.sum_7d : null,
          lastUpdatedAt: agg && agg.max_recorded_at > row.last_updated_at ? agg.max_recorded_at : row.last_updated_at,
          hasEvents: Boolean(agg),
        });
      }
    } else {
      const rows = this.db
        .prepare(
          `SELECT e.project_id, COALESCE(p.name, e.project_id) AS project_name,
                  e.bucket,
                  SUM(e.used_percent_delta) AS used_percent_total,
                  COUNT(*) AS run_count,
                  MAX(e.used_percent_delta) AS max_delta,
                  SUM(CASE WHEN e.recorded_at >= ? THEN e.used_percent_delta ELSE 0 END) AS sum_24h,
                  SUM(CASE WHEN e.recorded_at >= ? THEN e.used_percent_delta ELSE 0 END) AS sum_7d,
                  MAX(e.recorded_at) AS last_updated_at
           FROM project_usage_events e
           LEFT JOIN projects p ON p.id = e.project_id
           WHERE e.project_id <> '' AND e.recorded_at >= ?
           GROUP BY e.project_id, e.bucket`,
        )
        .all(since24hIso, since7dIso, periodSinceIso) as Array<{
        project_id: string;
        project_name: string;
        bucket: string;
        used_percent_total: number;
        run_count: number;
        max_delta: number;
        sum_24h: number;
        sum_7d: number;
        last_updated_at: string;
      }>;

      for (const row of rows) {
        baseRows.push({
          projectId: row.project_id,
          projectName: row.project_name,
          bucket: row.bucket,
          usedPercentTotal: row.used_percent_total,
          runCount: row.run_count,
          maxRunPercent: row.max_delta,
          last24hPercent: row.sum_24h,
          last7dPercent: row.sum_7d,
          lastUpdatedAt: row.last_updated_at,
          hasEvents: true,
        });
      }
    }

    const bucketGlobalTotal = new Map<string, number>();
    for (const row of baseRows) {
      bucketGlobalTotal.set(row.bucket, (bucketGlobalTotal.get(row.bucket) ?? 0) + row.usedPercentTotal);
    }

    const { primary, basis: primaryBucketBasis } = this.selectPrimaryUsageBuckets(bucketGlobalTotal.keys());
    const primaryList = [...primary];

    const bucketDetails: ProjectUsageBucketDetail[] = baseRows
      .filter((row) => !focusedProjectId || row.projectId === focusedProjectId)
      .map((row) => {
        const bucketTotal = bucketGlobalTotal.get(row.bucket) ?? 0;
        return {
          projectId: row.projectId,
          projectName: row.projectName,
          bucket: row.bucket,
          usedPercentTotal: row.usedPercentTotal,
          shareOfBucketPercent: bucketTotal > 0 ? (row.usedPercentTotal / bucketTotal) * 100 : 0,
          runCount: row.runCount,
          avgPerRunPercent: row.runCount > 0 ? row.usedPercentTotal / row.runCount : 0,
          maxRunPercent: row.maxRunPercent,
          last24hPercent: row.last24hPercent,
          last7dPercent: row.last7dPercent,
          lastUpdatedAt: row.lastUpdatedAt,
        };
      })
      .sort((a, b) =>
        b.usedPercentTotal - a.usedPercentTotal
        || a.projectName.localeCompare(b.projectName)
        || a.bucket.localeCompare(b.bucket),
      );

    // Distinct run counts per project across primary buckets (prevents double-counting multi-bucket runs).
    const distinctRunsByProject = new Map<string, number>();
    if (primaryList.length > 0) {
      const placeholders = primaryList.map(() => '?').join(', ');
      const whereParts = [`bucket IN (${placeholders})`, `project_id <> ''`];
      const params: Array<string> = [...primaryList];
      if (periodSinceIso) {
        whereParts.push('recorded_at >= ?');
        params.push(periodSinceIso);
      }
      const distRows = this.db
        .prepare(
          `SELECT project_id, COUNT(DISTINCT COALESCE(NULLIF(TRIM(task_id), ''), 'evt_' || id)) AS distinct_runs
           FROM project_usage_events
           WHERE ${whereParts.join(' AND ')}
           GROUP BY project_id`,
        )
        .all(...params) as Array<{ project_id: string; distinct_runs: number }>;
      for (const dr of distRows) {
        distinctRunsByProject.set(dr.project_id, dr.distinct_runs);
      }
    }

    const rankingAccum = new Map<
      string,
      {
        projectId: string;
        projectName: string;
        usedPercentTotal: number;
        legacyRunCount: number;
        hasPrimaryEvents: boolean;
        last24hPercent: number | null;
        last7dPercent: number | null;
        lastUpdatedAt: string;
      }
    >();

    for (const row of baseRows) {
      if (!primary.has(row.bucket)) continue;
      let acc = rankingAccum.get(row.projectId);
      if (!acc) {
        acc = {
          projectId: row.projectId,
          projectName: row.projectName,
          usedPercentTotal: 0,
          legacyRunCount: 0,
          hasPrimaryEvents: false,
          last24hPercent: null,
          last7dPercent: null,
          lastUpdatedAt: row.lastUpdatedAt,
        };
        rankingAccum.set(row.projectId, acc);
      }
      acc.usedPercentTotal += row.usedPercentTotal;
      if (row.hasEvents) {
        acc.hasPrimaryEvents = true;
        acc.last24hPercent = (acc.last24hPercent ?? 0) + (row.last24hPercent ?? 0);
        acc.last7dPercent = (acc.last7dPercent ?? 0) + (row.last7dPercent ?? 0);
      } else {
        acc.legacyRunCount += row.runCount;
      }
      if (row.lastUpdatedAt > acc.lastUpdatedAt) {
        acc.lastUpdatedAt = row.lastUpdatedAt;
      }
    }

    const grandTotalUsed = [...rankingAccum.values()].reduce((sum, item) => sum + item.usedPercentTotal, 0);
    const rankings: ProjectUsageRankingRow[] = [...rankingAccum.values()]
      .map((acc) => {
        const eventRuns = acc.hasPrimaryEvents ? (distinctRunsByProject.get(acc.projectId) ?? 0) : 0;
        const runCount = period === 'all' ? eventRuns + acc.legacyRunCount : eventRuns;
        return {
          projectId: acc.projectId,
          projectName: acc.projectName,
          usedPercentTotal: acc.usedPercentTotal,
          sharePercent: grandTotalUsed > 0 ? (acc.usedPercentTotal / grandTotalUsed) * 100 : 0,
          runCount,
          avgPerRunPercent: runCount > 0 ? acc.usedPercentTotal / runCount : 0,
          last24hPercent: acc.last24hPercent,
          last7dPercent: acc.last7dPercent,
          lastUpdatedAt: acc.lastUpdatedAt,
        };
      })
      .sort((a, b) =>
        b.usedPercentTotal - a.usedPercentTotal
        || b.runCount - a.runCount
        || a.projectName.localeCompare(b.projectName),
      );

    const totalRuns = rankings.reduce((sum, item) => sum + item.runCount, 0);
    let focusedProjectName: string | null = null;
    let focusedProjectRank: number | null = null;
    if (focusedProjectId) {
      const idx = rankings.findIndex((r) => r.projectId === focusedProjectId);
      if (idx >= 0) {
        focusedProjectRank = idx + 1;
        focusedProjectName = rankings[idx].projectName;
      } else {
        const projRow = this.db
          .prepare('SELECT name FROM projects WHERE id = ?')
          .get(focusedProjectId) as unknown as { name?: string } | undefined;
        focusedProjectName = projRow?.name ?? focusedProjectId;
      }
    }

    let tierBreakdown: ProjectUsageTierRow[] = [];
    let modelBreakdown: ProjectUsageModelRow[] = [];
    let phasedSplitRuns = 0;

    if (primaryList.length > 0) {
      const placeholders = primaryList.map(() => '?').join(', ');
      const whereParts = [`bucket IN (${placeholders})`, `project_id <> ''`];
      const params: Array<string> = [...primaryList];
      if (focusedProjectId) {
        whereParts.push('project_id = ?');
        params.push(focusedProjectId);
      }
      if (periodSinceIso) {
        whereParts.push('recorded_at >= ?');
        params.push(periodSinceIso);
      }
      const whereSql = whereParts.join(' AND ');

      const tierMetaRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM project_usage_events
           WHERE ${whereSql} AND tier IS NOT NULL AND TRIM(tier) <> ''`,
        )
        .get(...params) as unknown as { cnt: number };

      if (tierMetaRow.cnt > 0) {
        const tierRows = this.db
          .prepare(
            `SELECT COALESCE(NULLIF(TRIM(tier), ''), 'unknown') AS tier_key,
                    SUM(used_percent_delta) AS used_total,
                    COUNT(DISTINCT COALESCE(NULLIF(TRIM(task_id), ''), 'evt_' || id)) AS run_count
             FROM project_usage_events
             WHERE ${whereSql}
             GROUP BY tier_key`,
          )
          .all(...params) as Array<{ tier_key: string; used_total: number; run_count: number }>;
        const tierSum = tierRows.reduce((s, r) => s + r.used_total, 0);
        tierBreakdown = tierRows
          .map((r) => ({
            tier: r.tier_key,
            usedPercentTotal: r.used_total,
            sharePercent: tierSum > 0 ? (r.used_total / tierSum) * 100 : 0,
            runCount: r.run_count,
            avgPerRunPercent: r.run_count > 0 ? r.used_total / r.run_count : 0,
          }))
          .sort((a, b) => b.usedPercentTotal - a.usedPercentTotal || b.runCount - a.runCount || a.tier.localeCompare(b.tier));
      }

      const modelMetaRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM project_usage_events
           WHERE ${whereSql} AND model IS NOT NULL AND TRIM(model) <> ''`,
        )
        .get(...params) as unknown as { cnt: number };

      if (modelMetaRow.cnt > 0) {
        const modelRows = this.db
          .prepare(
            `SELECT COALESCE(NULLIF(TRIM(model), ''), 'unknown') AS model_key,
                    NULLIF(TRIM(harness), '') AS harness_key,
                    SUM(used_percent_delta) AS used_total,
                    COUNT(DISTINCT COALESCE(NULLIF(TRIM(task_id), ''), 'evt_' || id)) AS run_count
             FROM project_usage_events
             WHERE ${whereSql}
             GROUP BY model_key, harness_key`,
          )
          .all(...params) as Array<{
          model_key: string;
          harness_key: string | null;
          used_total: number;
          run_count: number;
        }>;
        const modelSum = modelRows.reduce((s, r) => s + r.used_total, 0);
        modelBreakdown = modelRows
          .map((r) => ({
            model: r.model_key,
            harness: r.harness_key,
            usedPercentTotal: r.used_total,
            sharePercent: modelSum > 0 ? (r.used_total / modelSum) * 100 : 0,
            runCount: r.run_count,
          }))
          .sort((a, b) => b.usedPercentTotal - a.usedPercentTotal || b.runCount - a.runCount || a.model.localeCompare(b.model));
      }

      const splitRow = this.db
        .prepare(
          `SELECT COUNT(DISTINCT COALESCE(NULLIF(TRIM(task_id), ''), 'evt_' || id)) AS split_runs
           FROM project_usage_events
           WHERE ${whereSql} AND phased_split = 1`,
        )
        .get(...params) as unknown as { split_runs: number };
      phasedSplitRuns = splitRow.split_runs;
    }

    let lastUpdatedAt: string | null = null;
    for (const row of bucketDetails) {
      if (!lastUpdatedAt || row.lastUpdatedAt > lastUpdatedAt) {
        lastUpdatedAt = row.lastUpdatedAt;
      }
    }

    return {
      period,
      focusedProjectId,
      focusedProjectName,
      focusedProjectRank,
      totalProjects: rankings.length,
      totalRuns,
      totalUsedPercent: grandTotalUsed,
      primaryBucketBasis,
      phasedSplitRuns,
      rankings,
      bucketDetails,
      tierBreakdown,
      modelBreakdown,
      lastUpdatedAt,
    };
  }

  getThreadUsageAnalytics(
    threadId: string,
    options?: {
      period?: ProjectUsagePeriod;
      nowMs?: number;
    },
  ): ThreadUsageAnalytics {
    const cleanThreadId = threadId.trim();
    const period: ProjectUsagePeriod = options?.period ?? 'all';
    const nowMs = options?.nowMs !== undefined && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const since24hIso = new Date(nowMs - 24 * 60 * 60_000).toISOString();
    const since7dIso = new Date(nowMs - 7 * 24 * 60 * 60_000).toISOString();
    const periodSinceIso = period === '24h' ? since24hIso : period === '7d' ? since7dIso : null;

    if (!cleanThreadId) {
      return {
        threadId: '',
        period,
        totalRuns: 0,
        totalUsedPercent: 0,
        primaryBucketBasis: 'all_buckets',
        phasedSplitRuns: 0,
        bucketDetails: [],
        tierBreakdown: [],
        modelBreakdown: [],
        lastUpdatedAt: null,
      };
    }

    const baseWhereParts = [
      "COALESCE(NULLIF(TRIM(e.thread_id), ''), NULLIF(TRIM(t.thread_id), ''), CASE WHEN t.source IN ('hot-repo-radar', 'hot_repo_compare', 'hot_repo_idea', 'hot_repo_benchmark', 'hot_repo_implement', 'hot_repo_chat') OR EXISTS (SELECT 1 FROM threads th WHERE th.thread_id = t.channel_id) THEN NULLIF(TRIM(t.channel_id), '') ELSE NULL END) = ?",
    ];
    const baseParams: string[] = [cleanThreadId];
    if (periodSinceIso) {
      baseWhereParts.push('e.recorded_at >= ?');
      baseParams.push(periodSinceIso);
    }
    const baseWhereSql = baseWhereParts.join(' AND ');

    const rows = this.db
      .prepare(
        `SELECT e.bucket,
                SUM(e.used_percent_delta) AS used_percent_total,
                COUNT(*) AS run_count,
                MAX(e.used_percent_delta) AS max_delta,
                MAX(e.recorded_at) AS last_updated_at
         FROM project_usage_events e
         LEFT JOIN task_queue t ON t.id = e.task_id
         WHERE ${baseWhereSql}
         GROUP BY e.bucket`,
      )
      .all(...baseParams) as Array<{
      bucket: string;
      used_percent_total: number;
      run_count: number;
      max_delta: number;
      last_updated_at: string;
    }>;

    const bucketDetails: ThreadUsageBucketDetail[] = rows
      .map((r) => ({
        bucket: r.bucket,
        usedPercentTotal: r.used_percent_total,
        runCount: r.run_count,
        avgPerRunPercent: r.run_count > 0 ? r.used_percent_total / r.run_count : 0,
        maxRunPercent: r.max_delta,
        lastUpdatedAt: r.last_updated_at,
      }))
      .sort((a, b) => b.usedPercentTotal - a.usedPercentTotal || a.bucket.localeCompare(b.bucket));

    const { primary, basis: primaryBucketBasis } = this.selectPrimaryUsageBuckets(bucketDetails.map((b) => b.bucket));
    const primaryList = [...primary];

    let totalUsedPercent = 0;
    for (const b of bucketDetails) {
      if (primary.has(b.bucket)) totalUsedPercent += b.usedPercentTotal;
    }

    let totalRuns = 0;
    let tierBreakdown: ProjectUsageTierRow[] = [];
    let modelBreakdown: ProjectUsageModelRow[] = [];
    let phasedSplitRuns = 0;

    if (primaryList.length > 0) {
      const placeholders = primaryList.map(() => '?').join(', ');
      const pWhereSql = `${baseWhereSql} AND e.bucket IN (${placeholders})`;
      const pParams = [...baseParams, ...primaryList];

      const distRow = this.db
        .prepare(
          `SELECT COUNT(DISTINCT COALESCE(NULLIF(TRIM(e.task_id), ''), 'evt_' || e.id)) AS distinct_runs
           FROM project_usage_events e
           LEFT JOIN task_queue t ON t.id = e.task_id
           WHERE ${pWhereSql}`,
        )
        .get(...pParams) as unknown as { distinct_runs: number };
      totalRuns = distRow.distinct_runs;

      const tierMetaRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM project_usage_events e
           LEFT JOIN task_queue t ON t.id = e.task_id
           WHERE ${pWhereSql} AND e.tier IS NOT NULL AND TRIM(e.tier) <> ''`,
        )
        .get(...pParams) as unknown as { cnt: number };

      if (tierMetaRow.cnt > 0) {
        const tierRows = this.db
          .prepare(
            `SELECT COALESCE(NULLIF(TRIM(e.tier), ''), 'unknown') AS tier_key,
                    SUM(e.used_percent_delta) AS used_total,
                    COUNT(DISTINCT COALESCE(NULLIF(TRIM(e.task_id), ''), 'evt_' || e.id)) AS run_count
             FROM project_usage_events e
             LEFT JOIN task_queue t ON t.id = e.task_id
             WHERE ${pWhereSql}
             GROUP BY tier_key`,
          )
          .all(...pParams) as Array<{ tier_key: string; used_total: number; run_count: number }>;
        const tierSum = tierRows.reduce((s, r) => s + r.used_total, 0);
        tierBreakdown = tierRows
          .map((r) => ({
            tier: r.tier_key,
            usedPercentTotal: r.used_total,
            sharePercent: tierSum > 0 ? (r.used_total / tierSum) * 100 : 0,
            runCount: r.run_count,
            avgPerRunPercent: r.run_count > 0 ? r.used_total / r.run_count : 0,
          }))
          .sort((a, b) => b.usedPercentTotal - a.usedPercentTotal || b.runCount - a.runCount || a.tier.localeCompare(b.tier));
      }

      const modelMetaRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM project_usage_events e
           LEFT JOIN task_queue t ON t.id = e.task_id
           WHERE ${pWhereSql} AND e.model IS NOT NULL AND TRIM(e.model) <> ''`,
        )
        .get(...pParams) as unknown as { cnt: number };

      if (modelMetaRow.cnt > 0) {
        const modelRows = this.db
          .prepare(
            `SELECT COALESCE(NULLIF(TRIM(e.model), ''), 'unknown') AS model_key,
                    NULLIF(TRIM(e.harness), '') AS harness_key,
                    SUM(e.used_percent_delta) AS used_total,
                    COUNT(DISTINCT COALESCE(NULLIF(TRIM(e.task_id), ''), 'evt_' || e.id)) AS run_count
             FROM project_usage_events e
             LEFT JOIN task_queue t ON t.id = e.task_id
             WHERE ${pWhereSql}
             GROUP BY model_key, harness_key`,
          )
          .all(...pParams) as Array<{
          model_key: string;
          harness_key: string | null;
          used_total: number;
          run_count: number;
        }>;
        const modelSum = modelRows.reduce((s, r) => s + r.used_total, 0);
        modelBreakdown = modelRows
          .map((r) => ({
            model: r.model_key,
            harness: r.harness_key,
            usedPercentTotal: r.used_total,
            sharePercent: modelSum > 0 ? (r.used_total / modelSum) * 100 : 0,
            runCount: r.run_count,
          }))
          .sort((a, b) => b.usedPercentTotal - a.usedPercentTotal || b.runCount - a.runCount || a.model.localeCompare(b.model));
      }

      const splitRow = this.db
        .prepare(
          `SELECT COUNT(DISTINCT COALESCE(NULLIF(TRIM(e.task_id), ''), 'evt_' || e.id)) AS split_runs
           FROM project_usage_events e
           LEFT JOIN task_queue t ON t.id = e.task_id
           WHERE ${pWhereSql} AND e.phased_split = 1`,
        )
        .get(...pParams) as unknown as { split_runs: number };
      phasedSplitRuns = splitRow.split_runs;
    }

    let lastUpdatedAt: string | null = null;
    for (const row of bucketDetails) {
      if (!lastUpdatedAt || row.lastUpdatedAt > lastUpdatedAt) {
        lastUpdatedAt = row.lastUpdatedAt;
      }
    }

    return {
      threadId: cleanThreadId,
      period,
      totalRuns,
      totalUsedPercent,
      primaryBucketBasis,
      phasedSplitRuns,
      bucketDetails,
      tierBreakdown,
      modelBreakdown,
      lastUpdatedAt,
    };
  }

  listProjectUsageSummary(projectId?: string): Array<{
    projectId: string;
    projectName: string;
    bucket: string;
    usedPercentTotal: number;
    runCount: number;
    lastUpdatedAt: string;
  }> {
    const sql = projectId
      ? `SELECT pu.project_id, COALESCE(p.name, pu.project_id) AS project_name, pu.bucket, pu.used_percent_total, pu.run_count, pu.last_updated_at
         FROM project_usage pu
         LEFT JOIN projects p ON p.id = pu.project_id
         WHERE pu.project_id = ?
         ORDER BY pu.used_percent_total DESC, pu.bucket ASC`
      : `SELECT pu.project_id, COALESCE(p.name, pu.project_id) AS project_name, pu.bucket, pu.used_percent_total, pu.run_count, pu.last_updated_at
         FROM project_usage pu
         LEFT JOIN projects p ON p.id = pu.project_id
         ORDER BY pu.used_percent_total DESC, project_name ASC, pu.bucket ASC`;
    const rows = (projectId ? this.db.prepare(sql).all(projectId) : this.db.prepare(sql).all()) as Array<{
      project_id: string;
      project_name: string;
      bucket: string;
      used_percent_total: number;
      run_count: number;
      last_updated_at: string;
    }>;
    return rows.map((r) => ({
      projectId: r.project_id,
      projectName: r.project_name,
      bucket: r.bucket,
      usedPercentTotal: r.used_percent_total,
      runCount: r.run_count,
      lastUpdatedAt: r.last_updated_at,
    }));
  }

  upsertFleetNode(input: UpsertFleetNodeInput): FleetNodeRecord {
    const nodeId = input.nodeId.trim();
    if (!nodeId) {
      throw new Error('upsertFleetNode requires a non-empty nodeId.');
    }
    const status: FleetNodeStatus = input.status === 'offline' ? 'offline' : 'online';
    const source: FleetNodeSource = input.source === 'ping' ? 'ping' : 'agent';
    const ts = nowIso();
    const lastSeenMs = Number.isFinite(input.lastSeenMs) ? Math.floor(input.lastSeenMs) : Date.now();
    const existing = this.getFleetNode(nodeId);

    const displayName = input.displayName !== undefined
      ? (input.displayName?.trim() || null)
      : (existing?.displayName ?? null);
    const platform = input.platform !== undefined
      ? (input.platform?.trim() || null)
      : (existing?.platform ?? null);
    const tailscaleIp = input.tailscaleIp !== undefined
      ? (input.tailscaleIp?.trim() || null)
      : (existing?.tailscaleIp ?? null);
    const lanIp = input.lanIp !== undefined
      ? (input.lanIp?.trim() || null)
      : (existing?.lanIp ?? null);
    const offlineAlerted = input.offlineAlerted !== undefined
      ? (input.offlineAlerted ? 1 : 0)
      : (existing?.offlineAlerted ? 1 : 0);
    const lastAlertMs = input.lastAlertMs !== undefined
      ? (input.lastAlertMs !== null && Number.isFinite(input.lastAlertMs) ? Math.floor(input.lastAlertMs) : null)
      : (existing?.lastAlertMs ?? null);
    const safeMetricsJson = redactSecrets(input.metricsJson || '{}');

    if (existing) {
      this.db
        .prepare(
          `UPDATE fleet_nodes
           SET display_name = ?, platform = ?, tailscale_ip = ?, lan_ip = ?,
               source = ?, status = ?, offline_alerted = ?, last_seen_ms = ?,
               last_alert_ms = ?, metrics_json = ?, updated_at = ?
           WHERE node_id = ?`,
        )
        .run(
          displayName,
          platform,
          tailscaleIp,
          lanIp,
          source,
          status,
          offlineAlerted,
          lastSeenMs,
          lastAlertMs,
          safeMetricsJson,
          ts,
          nodeId,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO fleet_nodes (
             node_id, display_name, platform, tailscale_ip, lan_ip,
             source, status, offline_alerted, last_seen_ms, last_alert_ms,
             metrics_json, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          nodeId,
          displayName,
          platform,
          tailscaleIp,
          lanIp,
          source,
          status,
          offlineAlerted,
          lastSeenMs,
          lastAlertMs,
          safeMetricsJson,
          ts,
        );
    }
    return this.getFleetNode(nodeId)!;
  }

  getFleetNode(nodeId: string): FleetNodeRecord | null {
    const row = this.db
      .prepare('SELECT * FROM fleet_nodes WHERE node_id = ?')
      .get(nodeId.trim()) as unknown as {
      node_id: string;
      display_name: string | null;
      platform: string | null;
      tailscale_ip: string | null;
      lan_ip: string | null;
      source: string;
      status: string;
      offline_alerted: number;
      last_seen_ms: number;
      last_alert_ms: number | null;
      metrics_json: string;
      updated_at: string;
    } | undefined;
    if (!row) return null;
    return {
      nodeId: row.node_id,
      displayName: row.display_name,
      platform: row.platform,
      tailscaleIp: row.tailscale_ip,
      lanIp: row.lan_ip,
      source: row.source === 'ping' ? 'ping' : 'agent',
      status: row.status === 'offline' ? 'offline' : 'online',
      offlineAlerted: Boolean(row.offline_alerted),
      lastSeenMs: Number(row.last_seen_ms),
      lastAlertMs: row.last_alert_ms === null ? null : Number(row.last_alert_ms),
      metricsJson: row.metrics_json,
      updatedAt: row.updated_at,
    };
  }

  listFleetNodes(): FleetNodeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM fleet_nodes ORDER BY node_id ASC')
      .all() as unknown as Array<{
      node_id: string;
      display_name: string | null;
      platform: string | null;
      tailscale_ip: string | null;
      lan_ip: string | null;
      source: string;
      status: string;
      offline_alerted: number;
      last_seen_ms: number;
      last_alert_ms: number | null;
      metrics_json: string;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      nodeId: row.node_id,
      displayName: row.display_name,
      platform: row.platform,
      tailscaleIp: row.tailscale_ip,
      lanIp: row.lan_ip,
      source: row.source === 'ping' ? 'ping' : 'agent',
      status: row.status === 'offline' ? 'offline' : 'online',
      offlineAlerted: Boolean(row.offline_alerted),
      lastSeenMs: Number(row.last_seen_ms),
      lastAlertMs: row.last_alert_ms === null ? null : Number(row.last_alert_ms),
      metricsJson: row.metrics_json,
      updatedAt: row.updated_at,
    }));
  }

  updateFleetNodeAlertState(
    nodeId: string,
    patch: { status?: FleetNodeStatus; offlineAlerted?: boolean; lastAlertMs?: number | null },
  ): FleetNodeRecord | null {
    const existing = this.getFleetNode(nodeId);
    if (!existing) return null;
    const status = patch.status ?? existing.status;
    const offlineAlerted = patch.offlineAlerted !== undefined
      ? (patch.offlineAlerted ? 1 : 0)
      : (existing.offlineAlerted ? 1 : 0);
    const lastAlertMs = patch.lastAlertMs !== undefined ? patch.lastAlertMs : existing.lastAlertMs;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE fleet_nodes
         SET status = ?, offline_alerted = ?, last_alert_ms = ?, updated_at = ?
         WHERE node_id = ?`,
      )
      .run(status, offlineAlerted, lastAlertMs, ts, existing.nodeId);
    return this.getFleetNode(existing.nodeId);
  }

  indexSessionRecall(input: SessionRecallInput): SessionRecallRecord {
    const id = input.id?.trim()
      || (input.taskId?.trim() ? `recall_${input.taskId.trim()}` : makeId('recall'));
    const taskId = input.taskId?.trim() || null;
    const runId = input.runId?.trim() || null;
    const projectId = input.projectId?.trim() || null;
    const threadId = input.threadId?.trim() || null;
    const prompt = redactSecrets(String(input.prompt ?? '').trim()).slice(0, 1500);
    const summary = redactSecrets(String(input.summary ?? '').trim()).slice(0, 800);
    const replyExcerpt = redactSecrets(String(input.replyExcerpt ?? '').trim()).slice(0, 1200);
    const createdAt = input.createdAt?.trim() || nowIso();

    this.db
      .prepare(
        `INSERT INTO session_recall_entries
          (id, task_id, run_id, project_id, thread_id, prompt, summary, reply_excerpt, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          task_id = excluded.task_id,
          run_id = excluded.run_id,
          project_id = excluded.project_id,
          thread_id = excluded.thread_id,
          prompt = excluded.prompt,
          summary = excluded.summary,
          reply_excerpt = excluded.reply_excerpt,
          created_at = excluded.created_at`,
      )
      .run(id, taskId, runId, projectId, threadId, prompt, summary, replyExcerpt, createdAt);

    this.db.prepare('DELETE FROM session_recall_fts WHERE id = ?').run(id);
    this.db
      .prepare(
        'INSERT INTO session_recall_fts (id, prompt, summary, reply_excerpt) VALUES (?, ?, ?, ?)',
      )
      .run(id, prompt, summary, replyExcerpt);

    return {
      id,
      taskId,
      runId,
      projectId,
      threadId,
      prompt,
      summary,
      replyExcerpt,
      createdAt,
    };
  }

  private runSessionRecallFts(
    ftsQuery: string,
    opts: { projectId?: string; threadId?: string; limit: number },
  ): SessionRecallHit[] {
    const clauses: string[] = ['session_recall_fts MATCH ?'];
    const params: Array<string | number> = [ftsQuery];
    if (opts.projectId) {
      clauses.push('e.project_id = ?');
      params.push(opts.projectId);
    }
    if (opts.threadId) {
      clauses.push('e.thread_id = ?');
      params.push(opts.threadId);
    }
    const rows = this.db
      .prepare(`
        SELECT e.id, e.task_id, e.run_id, e.project_id, e.thread_id,
               e.prompt, e.summary, e.reply_excerpt, e.created_at,
               bm25(session_recall_fts) AS rank
        FROM session_recall_fts
        JOIN session_recall_entries e ON e.id = session_recall_fts.id
        WHERE ${clauses.join(' AND ')}
        ORDER BY rank ASC, e.created_at DESC
        LIMIT ?
      `)
      .all(...params, opts.limit) as unknown as SessionRecallRow[];
    return rows.map((row) => ({
      entry: mapSessionRecallRow(row),
      score: typeof row.rank === 'number' ? row.rank : 0,
    }));
  }

  private runSessionRecallLike(
    rawQuery: string,
    opts: { projectId?: string; threadId?: string; limit: number },
  ): SessionRecallHit[] {
    const trimmed = rawQuery.trim();
    if (!trimmed) return [];
    const pattern = `%${escapeRecallLikePattern(trimmed)}%`;
    const clauses: string[] = [
      "(prompt LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR reply_excerpt LIKE ? ESCAPE '\\')",
    ];
    const params: Array<string | number> = [pattern, pattern, pattern];
    if (opts.projectId) {
      clauses.push('project_id = ?');
      params.push(opts.projectId);
    }
    if (opts.threadId) {
      clauses.push('thread_id = ?');
      params.push(opts.threadId);
    }
    const rows = this.db
      .prepare(`
        SELECT id, task_id, run_id, project_id, thread_id,
               prompt, summary, reply_excerpt, created_at
        FROM session_recall_entries
        WHERE ${clauses.join(' AND ')}
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(...params, opts.limit) as unknown as SessionRecallRow[];
    return rows.map((row) => ({
      entry: mapSessionRecallRow(row),
      score: 0,
    }));
  }

  searchSessionRecall(
    rawQuery: string,
    opts: { projectId?: string; threadId?: string; limit?: number } = {},
  ): SessionRecallResult {
    const limit = Math.max(1, Math.min(20, Math.floor(opts.limit ?? 5)));
    const trimmed = rawQuery.trim();
    const filter = {
      ...(opts.projectId?.trim() ? { projectId: opts.projectId.trim() } : {}),
      ...(opts.threadId?.trim() ? { threadId: opts.threadId.trim() } : {}),
      limit,
    };

    if (!trimmed) {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (filter.projectId) {
        clauses.push('project_id = ?');
        params.push(filter.projectId);
      }
      if (filter.threadId) {
        clauses.push('thread_id = ?');
        params.push(filter.threadId);
      }
      const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = this.db
        .prepare(`
          SELECT id, task_id, run_id, project_id, thread_id,
                 prompt, summary, reply_excerpt, created_at
          FROM session_recall_entries
          ${whereClause}
          ORDER BY created_at DESC
          LIMIT ?
        `)
        .all(...params, limit) as unknown as SessionRecallRow[];
      return {
        query: rawQuery,
        strategy: 'recent',
        hits: rows.map((row) => ({ entry: mapSessionRecallRow(row), score: 0 })),
      };
    }

    const andQuery = buildSafeRecallFtsQuery(trimmed, 'AND');
    if (andQuery) {
      try {
        const andHits = this.runSessionRecallFts(andQuery, filter);
        if (andHits.length > 0) {
          return { query: rawQuery, strategy: 'fts5', hits: andHits };
        }
        if (extractRecallTokens(trimmed).length > 1) {
          const orQuery = buildSafeRecallFtsQuery(trimmed, 'OR');
          if (orQuery) {
            const orHits = this.runSessionRecallFts(orQuery, filter);
            if (orHits.length > 0) {
              return { query: rawQuery, strategy: 'fts5_or', hits: orHits };
            }
          }
        }
      } catch {
        return {
          query: rawQuery,
          strategy: 'like_fallback',
          hits: this.runSessionRecallLike(trimmed, filter),
        };
      }
    }

    return {
      query: rawQuery,
      strategy: 'like_fallback',
      hits: this.runSessionRecallLike(trimmed, filter),
    };
  }

  close(): void {
    this.db.close();
  }

  private nextStepIndex(runId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(step_index), 0) AS max_step FROM handoffs WHERE run_id = ?')
      .get(runId) as unknown as { max_step: number } | undefined;
    return (row?.max_step ?? 0) + 1;
  }
}
