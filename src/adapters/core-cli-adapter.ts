import { redactSecrets } from '../policy/redact.ts';
import {
  AdapterError,
  NativeCommandRunner,
  buildSanitizedSubprocessEnv,
  type CommandRunner,
  type WorkerAdapter,
  type WorkerExecutionResult,
  type WorkerHandoff,
  type WorkerTaskInput,
} from './types.ts';

export interface CoreCooldownReader {
  getActiveCooldownGroups(nowMs?: number): readonly { groupId: string }[];
}

export interface CoreCliAdapterOptions {
  bin?: string;
  coreEntryPath: string;
  coreRootDir?: string;
  runner?: CommandRunner;
  timeoutMs?: number;
  cooldownStore?: CoreCooldownReader;
}

export interface CoreRouteOptions {
  configPath?: string;
  breakerDbPath?: string;
  excludeGroups?: readonly string[];
  excludeModels?: readonly string[];
  capabilities?: readonly string[];
  preferredCapabilities?: readonly string[];
  capabilityMode?: 'tier_first' | 'capability_first';
  minTier?: 'fast' | 'low' | 'medium' | 'high';
  escalateAmbiguous?: 'fast' | 'low' | 'medium' | 'high';
  dryRun?: boolean;
  provider?: string;
  preferredModel?: string;
  profile?: string;
  /** Quota left per provider, in percent. */
  providerHeadroom?: Readonly<Record<string, number>>;
  nowMs?: number;
}

function headroomArgs(opts: CoreRouteOptions): string[] {
  const pairs = Object.entries(opts.providerHeadroom ?? {}).map(([p, v]) => `${p}=${Math.round(v)}`);
  return pairs.length > 0 ? ['--provider-headroom', pairs.join(',')] : [];
}

export interface CoreMemorySearchEntry {
  id: string;
  title: string;
  tags: string[];
  importance?: number;
  verified?: boolean;
  locked?: boolean;
  status?: string;
  scope?: string;
  reinforceCount?: number;
  supersededBy?: string;
  promotedSkill?: string;
  source?: string;
  createdAt?: string;
  updatedAt?: string;
  content: string;
}

export interface CoreMemorySearchHit {
  entry: CoreMemorySearchEntry;
  score?: number;
  effectiveScore?: number;
  filePath?: string;
}

export interface CoreMemorySearchResponse {
  ok: true;
  query: string;
  strategy: string;
  hits: CoreMemorySearchHit[];
}

export interface CoreLearningMutationResponse {
  id: string;
  status: string;
  previousStatus?: string;
  supersededBy?: string;
  promotedSkill?: string;
  filePath?: string;
  [key: string]: unknown;
}

export interface CoreLearningSyncResponse {
  ok: boolean;
  mode: 'check' | 'sync';
  inSync?: boolean;
  alreadyInSync?: boolean;
  rebuilt?: boolean;
  markdownCount?: number;
  activeCount?: number;
  archivedCount?: number;
  supersededCount?: number;
  promotedCount?: number;
  lockedCount?: number;
  indexCount?: number;
  ftsCount?: number;
  verifiedCount?: number;
  unverifiedCount?: number;
  indexedCount?: number;
  skippedFiles?: string[];
  missingInIndex?: string[];
  orphanedInIndex?: string[];
  staleInIndex?: string[];
  latestUpdatedAt?: string | null;
  topTags?: Array<{ tag: string; count: number }>;
  [key: string]: unknown;
}

export interface CoreLearningRecordInput {
  title: string;
  content: string;
  tags?: readonly string[];
  verified?: boolean;
  scope?: string;
  id?: string;
  source?: string;
  rootDir?: string;
}

export interface CoreMemoryUndoResponse {
  undone: boolean;
  restored: Array<{ id: string; title: string }>;
  skipped: Array<{ id: string; title: string; reason: string }>;
}

export interface CoreLearningRecordResponse extends Record<string, unknown> {
  ok?: boolean;
  saved?: boolean;
  status?: 'created' | 'updated' | 'duplicate' | 'skipped';
  contentHash?: string;
  entry?: {
    id?: string;
    title?: string;
    tags?: string[];
    verified?: boolean;
  };
  duplicateOf?: {
    id?: string;
    title?: string;
  };
  reason?: string;
}

export interface CoreHandoffRequest {
  rootDir?: string;
  tier?: 'fast' | 'low' | 'medium' | 'high';
  query?: string;
  scope?: string;
  limit?: number;
  configPath?: string;
}

export interface CoreHandoffResponse {
  ok: true;
  generatedAt: string;
  projectRoot: string;
  git: { branch: string; headShort: string; dirtyCount: number; clean: boolean } | null;
  routing: {
    configPath: string;
    schemaVersion: number;
    configVersion: number;
    decision: {
      effectiveTier: string;
      groupId: string;
      modelId: string;
      provider: string;
      reason?: string;
    };
  };
  memory: { totalCount: number; query: string; strategy: string; hits: unknown[] };
  skills: { loadedCount: number; blockedCount: number; loaded: unknown[] };
  compactText: string;
}

export type CoreSkillCandidateStatus = 'pending' | 'approved' | 'rejected';

export interface CoreSkillCandidateChecklist {
  passed: boolean;
  charCount?: number;
  issues?: string[];
  [key: string]: unknown;
}

export interface CoreSkillCandidateImpactSignals {
  charCount: number;
  hardcodedPaths: string[];
  hostOrPortRefs: string[];
  projectSpecificScore: number;
  warnings: string[];
}

export interface CoreSkillCandidate {
  slug: string;
  title: string;
  topicTag: string;
  tags: string[];
  description: string;
  lang?: 'vi' | 'en';
  /** `project:<slug>` when every source lesson has that scope; absent for global or mixed lessons. */
  scope?: string;
  status: CoreSkillCandidateStatus;
  fingerprint: string;
  sourceLessonIds: string[];
  lessonCount: number;
  checklist: CoreSkillCandidateChecklist;
  impactSignals?: CoreSkillCandidateImpactSignals;
  skillPath?: string;
  metaPath?: string;
  createdAt?: string;
  updatedAt?: string;
  decidedAt?: string;
  decidedBy?: string;
  decisionNote?: string;
  installedPath?: string;
  skillMarkdown?: string;
}

export interface CoreSkillProposeOptions {
  tag?: string;
  lessonIds?: readonly string[];
  slug?: string;
  minLessons?: number;
  lang?: 'vi' | 'en';
  dryRun?: boolean;
  force?: boolean;
  includeContent?: boolean;
  rootDir?: string;
}

export interface CoreSkillProposeResponse {
  ok: true;
  dryRun: boolean;
  evaluatedLessons: number;
  created: CoreSkillCandidate[];
  updated: CoreSkillCandidate[];
  unchanged: CoreSkillCandidate[];
  skipped: Array<{
    slug: string;
    topicTag: string;
    sourceLessonIds: string[];
    fingerprint: string;
    status: CoreSkillCandidateStatus;
    reason: string;
  }>;
  candidates: CoreSkillCandidate[];
}

export interface CoreSkillCandidatesResponse {
  ok: true;
  count: number;
  candidates: CoreSkillCandidate[];
}

export interface CoreSkillDecisionResponse {
  ok: true;
  slug: string;
  previousStatus: CoreSkillCandidateStatus;
  status: CoreSkillCandidateStatus;
  candidate: CoreSkillCandidate;
  promotedLessonIds: string[];
  alreadyPromotedLessonIds: string[];
  missingLessonIds: string[];
}

export interface CoreRadarSafetyReport {
  passed: boolean;
  injectionFlags: string[];
  secretFlags: string[];
  /** The only finding is a plain https `curl | sh` install line (needs a recent core). */
  installScriptOnly?: boolean;
  warnings: string[];
}

export interface CoreRadarItem {
  repoFullName: string;
  htmlUrl: string;
  description: string;
  stars: number;
  forks: number;
  language: string | null;
  license: string | null;
  topics: string[];
  pushedAt: string | null;
  /** Origin hints; an older core does not send them. */
  createdAt?: string | null;
  ownerType?: 'Organization' | 'User' | null;
  fastStars?: boolean;
  matchedProfiles: string[];
  score: number;
  signals: string[];
  whyItMatters: string;
  learnings: string[];
  suggestedSkillSlug: string;
  fingerprint: string;
  safety: CoreRadarSafetyReport;
}

export interface CoreRadarScanOptions {
  rootDir?: string;
  configPath?: string;
  topicIds?: readonly string[];
  windowDays?: number;
  limit?: number;
  minStars?: number;
  lang?: 'vi' | 'en';
  fetchReadme?: boolean;
  includeSeen?: boolean;
  dryRun?: boolean;
  noState?: boolean;
  fixturePath?: string;
}

export interface CoreRadarScanResponse {
  ok: true;
  readOnly: true;
  source: 'github' | 'fixture';
  scannedAt: string;
  configPath: string;
  windowDays: number;
  minStars: number;
  limit: number;
  lang: 'vi' | 'en';
  profilesScanned: string[];
  dryRun: boolean;
  stateUpdated: boolean;
  candidatesEvaluated: number;
  skippedSeenCount: number;
  skippedExcludedCount: number;
  items: CoreRadarItem[];
  warnings: string[];
}

/**
 * Calls the-core strictly via its CLI `--json` interface.
 * Never imports internal modules from the-core.
 */
export class CoreCliAdapter implements WorkerAdapter {
  readonly name = 'the-core-cli';
  private readonly bin: string;
  private readonly coreEntryPath: string;
  private readonly coreRootDir?: string;
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;
  private readonly cooldownStore?: CoreCooldownReader;

  constructor(options: CoreCliAdapterOptions) {
    if (!options.coreEntryPath || !options.coreEntryPath.trim()) {
      throw new AdapterError('MISSING_CONFIG', 'CoreCliAdapter requires coreEntryPath.');
    }
    this.bin = options.bin ?? 'node';
    this.coreEntryPath = options.coreEntryPath.trim();
    this.coreRootDir = options.coreRootDir;
    this.runner = options.runner ?? new NativeCommandRunner();
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.cooldownStore = options.cooldownStore;
  }

  async validateConfig(configPath?: string): Promise<Record<string, unknown>> {
    const args = [this.coreEntryPath, 'config', 'validate'];
    if (configPath) args.push('--config', configPath);
    args.push('--json');
    return this.runJsonObject(args);
  }

  async route(
    tier: 'fast' | 'low' | 'medium' | 'high',
    configOrOptions?: string | CoreRouteOptions,
  ): Promise<Record<string, unknown>> {
    const opts: CoreRouteOptions =
      typeof configOrOptions === 'string'
        ? { configPath: configOrOptions }
        : (configOrOptions ?? {});
    const args = [this.coreEntryPath, 'route', tier];
    if (opts.configPath) args.push('--config', opts.configPath);
    if (opts.breakerDbPath) args.push('--breaker-db', opts.breakerDbPath);
    args.push(...headroomArgs(opts));
    if (opts.provider?.trim()) args.push('--provider', opts.provider.trim());
    if (opts.preferredModel?.trim()) args.push('--model', opts.preferredModel.trim());
    if (opts.profile?.trim()) args.push('--profile', opts.profile.trim());

    const excluded = this.collectExcludedGroups(opts);
    if (excluded.length > 0) {
      args.push('--exclude-groups', excluded.join(','));
    }
    const excludedModels = (opts.excludeModels ?? []).map((m) => m.trim()).filter(Boolean);
    if (excludedModels.length > 0) {
      args.push('--exclude-models', excludedModels.join(','));
    }
    const capabilities = (opts.capabilities ?? []).map((c) => c.trim()).filter(Boolean);
    if (capabilities.length > 0) {
      args.push('--capabilities', capabilities.join(','));
    }
    const preferredCapabilities = (opts.preferredCapabilities ?? []).map((c) => c.trim()).filter(Boolean);
    if (preferredCapabilities.length > 0) {
      args.push('--preferred-capabilities', preferredCapabilities.join(','));
    }
    if (opts.capabilityMode) {
      args.push('--capability-mode', opts.capabilityMode);
    }
    if (opts.dryRun === true) {
      args.push('--dry-run');
    }

    args.push('--json');
    return this.runJsonObject(args);
  }

  async routeAuto(
    prompt: string,
    configOrOptions?: string | CoreRouteOptions,
  ): Promise<Record<string, unknown>> {
    if (!prompt || !prompt.trim()) {
      throw new AdapterError('INVALID_INPUT', 'CoreCliAdapter.routeAuto requires a non-empty prompt.');
    }
    const opts: CoreRouteOptions =
      typeof configOrOptions === 'string'
        ? { configPath: configOrOptions }
        : (configOrOptions ?? {});
    const baseArgs = [this.coreEntryPath, 'route', 'auto', '--stdin'];
    if (opts.configPath) baseArgs.push('--config', opts.configPath);
    if (opts.breakerDbPath) baseArgs.push('--breaker-db', opts.breakerDbPath);
    baseArgs.push(...headroomArgs(opts));
    if (opts.provider?.trim()) baseArgs.push('--provider', opts.provider.trim());
    if (opts.preferredModel?.trim()) baseArgs.push('--model', opts.preferredModel.trim());
    if (opts.profile?.trim()) baseArgs.push('--profile', opts.profile.trim());

    const excluded = this.collectExcludedGroups(opts);
    if (excluded.length > 0) {
      baseArgs.push('--exclude-groups', excluded.join(','));
    }
    const excludedModels = (opts.excludeModels ?? []).map((m) => m.trim()).filter(Boolean);
    if (excludedModels.length > 0) {
      baseArgs.push('--exclude-models', excludedModels.join(','));
    }
    const capabilities = (opts.capabilities ?? []).map((c) => c.trim()).filter(Boolean);
    if (capabilities.length > 0) {
      baseArgs.push('--capabilities', capabilities.join(','));
    }
    const preferredCapabilities = (opts.preferredCapabilities ?? []).map((c) => c.trim()).filter(Boolean);
    if (preferredCapabilities.length > 0) {
      baseArgs.push('--preferred-capabilities', preferredCapabilities.join(','));
    }
    if (opts.capabilityMode) {
      baseArgs.push('--capability-mode', opts.capabilityMode);
    }
    if (opts.dryRun === true) {
      baseArgs.push('--dry-run');
    }

    const args = [...baseArgs];
    const hasNewFloorFlags = Boolean(opts.minTier || opts.escalateAmbiguous);
    if (opts.minTier) {
      args.push('--min-tier', opts.minTier);
    }
    if (opts.escalateAmbiguous) {
      args.push('--escalate-ambiguous', opts.escalateAmbiguous);
    }
    args.push('--json');

    // Normalize decomposed NFD Vietnamese before invoking Core so even older Core binaries classify cleanly.
    const normalizedPrompt = prompt.normalize('NFC');
    try {
      return await this.runJsonObject(args, normalizedPrompt);
    } catch (err) {
      if (
        hasNewFloorFlags &&
        err instanceof AdapterError &&
        err.code === 'CLI_FAILED' &&
        /usage:|unknown|invalid|unrecognized|flag|option/i.test(err.message)
      ) {
        return this.runJsonObject([...baseArgs, '--json'], normalizedPrompt);
      }
      throw err;
    }
  }

  async routeDecompose(prompt: string): Promise<Record<string, unknown>> {
    if (!prompt || !prompt.trim()) {
      throw new AdapterError('INVALID_INPUT', 'CoreCliAdapter.routeDecompose requires a non-empty prompt.');
    }
    const args = [this.coreEntryPath, 'route', 'decompose', '--stdin', '--json'];
    return this.runJsonObject(args, prompt);
  }

  private collectExcludedGroups(opts: CoreRouteOptions): string[] {
    const excluded = new Set<string>();
    const activeCooldowns = this.cooldownStore?.getActiveCooldownGroups(opts.nowMs) ?? [];
    for (const item of activeCooldowns) {
      const id = item.groupId?.trim();
      if (id) excluded.add(id);
    }
    for (const raw of opts.excludeGroups ?? []) {
      const id = raw.trim();
      if (id) excluded.add(id);
    }
    return [...excluded];
  }

  async recordLearning(input: CoreLearningRecordInput): Promise<CoreLearningRecordResponse> {
    const title = input.title.trim();
    const content = input.content.trim();
    if (!title || !content) {
      throw new AdapterError('INVALID_INPUT', 'CoreCliAdapter.recordLearning requires title and content.');
    }
    const args = [this.coreEntryPath, 'learning', 'record'];
    if (title.startsWith('--')) {
      args.push(`--title=${title}`);
    } else {
      args.push('--title', title);
    }
    if (content.startsWith('--')) {
      args.push(`--content=${content}`);
    } else {
      args.push('--content', content);
    }
    const tags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean);
    if (tags.length > 0) args.push('--tags', tags.join(','));
    if (input.verified) args.push('--verified');
    if (input.scope?.trim()) args.push('--scope', input.scope.trim());
    if (input.id?.trim()) args.push('--id', input.id.trim());
    if (input.source?.trim()) args.push('--source', input.source.trim());
    const rootDir = input.rootDir ?? this.coreRootDir;
    if (rootDir) args.push('--root', rootDir);
    args.push('--json');
    return (await this.runJsonObject(args)) as CoreLearningRecordResponse;
  }

  /** Merge duplicate and archive stale lessons in the-core. */
  async maintainMemory(): Promise<number> {
    const args = [this.coreEntryPath, 'memory', 'maintain', '--apply', '--json'];
    if (this.coreRootDir) args.push('--root', this.coreRootDir);
    const res = (await this.runJsonObject(args)) as { actions?: unknown[] };
    return res.actions?.length ?? 0;
  }

  /** Revert the latest `maintainMemory` run; `undone` is false when there is none. */
  async undoMemoryMaintenance(): Promise<CoreMemoryUndoResponse> {
    const args = [this.coreEntryPath, 'memory', 'maintain', '--undo', '--json'];
    if (this.coreRootDir) args.push('--root', this.coreRootDir);
    const res = (await this.runJsonObject(args)) as Partial<CoreMemoryUndoResponse>;
    // Older cores ignore the flag and answer with a dry run.
    if (typeof res.undone !== 'boolean') {
      throw new AdapterError('INVALID_JSON', 'This the-core version has no `memory maintain --undo`; update it first.');
    }
    return { undone: res.undone, restored: res.restored ?? [], skipped: res.skipped ?? [] };
  }

  async searchMemory(
    query: string,
    opts: {
      rootDir?: string;
      scope?: string;
      limit?: number;
      includeArchived?: boolean;
      includeHistory?: boolean;
      compact?: boolean;
      maxChars?: number;
    } = {},
  ): Promise<CoreMemorySearchResponse> {
    const args = [this.coreEntryPath, 'memory', 'search', query];
    const rootDir = opts.rootDir ?? this.coreRootDir;
    if (rootDir) args.push('--root', rootDir);
    if (opts.scope?.trim()) args.push('--scope', opts.scope.trim());
    if (opts.limit !== undefined) args.push('--limit', String(opts.limit));
    if (opts.includeArchived) args.push('--include-archived');
    if (opts.includeHistory) args.push('--include-history');
    if (opts.compact) args.push('--compact');
    if (opts.maxChars !== undefined) args.push('--max-chars', String(opts.maxChars));
    args.push('--json');
    const payload = await this.runJsonObject(args);
    if (payload.ok !== true || !Array.isArray(payload.hits)) {
      throw new AdapterError('INVALID_JSON', 'the-core memory search returned invalid response.');
    }
    return payload as unknown as CoreMemorySearchResponse;
  }

  async archiveLearning(
    id: string,
    opts: { rootDir?: string } = {},
  ): Promise<CoreLearningMutationResponse> {
    const cleanId = id.trim();
    if (!cleanId) {
      throw new AdapterError('INVALID_INPUT', 'CoreCliAdapter.archiveLearning requires lesson id.');
    }
    const args = [this.coreEntryPath, 'learning', 'archive'];
    args.push(cleanId.startsWith('--') ? `--id=${cleanId}` : cleanId);
    const rootDir = opts.rootDir ?? this.coreRootDir;
    if (rootDir) args.push('--root', rootDir);
    args.push('--json');
    return (await this.runJsonObject(args)) as CoreLearningMutationResponse;
  }

  async supersedeLearning(
    id: string,
    opts: { supersededBy?: string; rootDir?: string } = {},
  ): Promise<CoreLearningMutationResponse> {
    const cleanId = id.trim();
    if (!cleanId) {
      throw new AdapterError('INVALID_INPUT', 'CoreCliAdapter.supersedeLearning requires lesson id.');
    }
    const args = [this.coreEntryPath, 'learning', 'supersede'];
    args.push(cleanId.startsWith('--') ? `--id=${cleanId}` : cleanId);
    const replacement = opts.supersededBy?.trim();
    if (replacement) {
      args.push(replacement.startsWith('--') ? `--by=${replacement}` : '--by', ...(replacement.startsWith('--') ? [] : [replacement]));
    }
    const rootDir = opts.rootDir ?? this.coreRootDir;
    if (rootDir) args.push('--root', rootDir);
    args.push('--json');
    return (await this.runJsonObject(args)) as CoreLearningMutationResponse;
  }

  async promoteLearning(
    id: string,
    skillSlug: string,
    opts: { rootDir?: string } = {},
  ): Promise<CoreLearningMutationResponse> {
    const cleanId = id.trim();
    const cleanSlug = skillSlug.trim();
    if (!cleanId || !cleanSlug) {
      throw new AdapterError('INVALID_INPUT', 'CoreCliAdapter.promoteLearning requires lesson id and skill slug.');
    }
    const args = [this.coreEntryPath, 'learning', 'promote'];
    args.push(cleanId.startsWith('--') ? `--id=${cleanId}` : cleanId);
    args.push(cleanSlug.startsWith('--') ? `--skill=${cleanSlug}` : '--skill', ...(cleanSlug.startsWith('--') ? [] : [cleanSlug]));
    const rootDir = opts.rootDir ?? this.coreRootDir;
    if (rootDir) args.push('--root', rootDir);
    args.push('--json');
    return (await this.runJsonObject(args)) as CoreLearningMutationResponse;
  }

  async syncLearning(
    opts: { checkOnly?: boolean; rootDir?: string } = {},
  ): Promise<CoreLearningSyncResponse> {
    const args = [this.coreEntryPath, 'learning', 'sync'];
    if (opts.checkOnly) args.push('--check');
    const rootDir = opts.rootDir ?? this.coreRootDir;
    if (rootDir) args.push('--root', rootDir);
    args.push('--json');

    const result = await this.runner.run(this.bin, args, {
      timeoutMs: this.timeoutMs,
      cwd: this.coreRootDir,
      env: buildSanitizedSubprocessEnv(process.env, ['THE_CORE_SKILL_ALLOWED_DIRS', 'GITHUB_TOKEN']),
    });

    // `learning sync --check --json` exits with code 1 when inSync === false while emitting valid JSON.
    const allowDriftExit = opts.checkOnly === true && result.exitCode === 1;
    if (result.exitCode !== 0 && !allowDriftExit) {
      const detail = redactSecrets((result.stderr || result.stdout || '').trim().slice(0, 400));
      throw new AdapterError(
        'CLI_FAILED',
        `the-core exited with code ${result.exitCode}${detail ? `: ${detail}` : ''}`,
        result.exitCode,
      );
    }

    const raw = result.stdout.trim();
    if (!raw) {
      throw new AdapterError('INVALID_JSON', 'the-core learning sync returned empty stdout.');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const detail = redactSecrets((result.stderr || raw).slice(0, 400));
      if (allowDriftExit) {
        throw new AdapterError('CLI_FAILED', `the-core learning sync --check failed: ${detail}`, result.exitCode);
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new AdapterError('INVALID_JSON', `Failed to parse the-core JSON output: ${msg}`);
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AdapterError('INVALID_JSON', 'the-core learning sync output must be an object.');
    }
    const obj = parsed as Record<string, unknown>;
    if (allowDriftExit && typeof obj.inSync !== 'boolean') {
      const detail = redactSecrets((result.stderr || raw).slice(0, 400));
      throw new AdapterError('CLI_FAILED', `the-core learning sync --check exited 1 without inSync boolean: ${detail}`, result.exitCode);
    }
    return obj as CoreLearningSyncResponse;
  }

  async proposeSkillCandidates(
    opts: CoreSkillProposeOptions = {},
  ): Promise<CoreSkillProposeResponse> {
    const args = [this.coreEntryPath, 'skills', 'propose'];
    const rootDir = opts.rootDir ?? this.coreRootDir;
    if (rootDir) args.push('--root', rootDir);
    if (opts.tag?.trim()) args.push('--tag', opts.tag.trim());
    if (opts.lessonIds && opts.lessonIds.length > 0) {
      args.push('--lesson', opts.lessonIds.map((id) => id.trim()).filter(Boolean).join(','));
    }
    if (opts.slug?.trim()) args.push('--slug', opts.slug.trim());
    if (opts.minLessons !== undefined) args.push('--min-lessons', String(opts.minLessons));
    if (opts.lang) args.push('--lang', opts.lang);
    if (opts.dryRun) args.push('--dry-run');
    if (opts.force) args.push('--force');
    if (opts.includeContent) args.push('--include-content');
    args.push('--json');
    return (await this.runJsonObject(args)) as unknown as CoreSkillProposeResponse;
  }

  async listSkillCandidates(
    opts: {
      status?: CoreSkillCandidateStatus | 'all';
      slug?: string;
      includeContent?: boolean;
      rootDir?: string;
    } = {},
  ): Promise<CoreSkillCandidatesResponse> {
    const args = [this.coreEntryPath, 'skills', 'candidates'];
    const rootDir = opts.rootDir ?? this.coreRootDir;
    if (rootDir) args.push('--root', rootDir);
    if (opts.status) args.push('--status', opts.status);
    if (opts.slug?.trim()) args.push('--slug', opts.slug.trim());
    if (opts.includeContent) args.push('--include-content');
    args.push('--json');
    return (await this.runJsonObject(args)) as unknown as CoreSkillCandidatesResponse;
  }

  async approveSkillCandidate(input: {
    slug: string;
    by?: string;
    installedPath?: string;
    note?: string;
    rootDir?: string;
  }): Promise<CoreSkillDecisionResponse> {
    const slug = input.slug.trim();
    if (!slug) {
      throw new AdapterError('INVALID_INPUT', 'CoreCliAdapter.approveSkillCandidate requires slug.');
    }
    const args = [this.coreEntryPath, 'skills', 'approve', slug];
    const rootDir = input.rootDir ?? this.coreRootDir;
    if (rootDir) args.push('--root', rootDir);
    if (input.by?.trim()) args.push('--by', input.by.trim());
    if (input.installedPath?.trim()) args.push('--installed-path', input.installedPath.trim());
    if (input.note?.trim()) args.push('--note', input.note.trim());
    args.push('--json');
    return (await this.runJsonObject(args)) as unknown as CoreSkillDecisionResponse;
  }

  async rejectSkillCandidate(input: {
    slug: string;
    by?: string;
    note?: string;
    rootDir?: string;
  }): Promise<CoreSkillDecisionResponse> {
    const slug = input.slug.trim();
    if (!slug) {
      throw new AdapterError('INVALID_INPUT', 'CoreCliAdapter.rejectSkillCandidate requires slug.');
    }
    const args = [this.coreEntryPath, 'skills', 'reject', slug];
    const rootDir = input.rootDir ?? this.coreRootDir;
    if (rootDir) args.push('--root', rootDir);
    if (input.by?.trim()) args.push('--by', input.by.trim());
    if (input.note?.trim()) args.push('--note', input.note.trim());
    args.push('--json');
    return (await this.runJsonObject(args)) as unknown as CoreSkillDecisionResponse;
  }

  async scanHotRepos(opts: CoreRadarScanOptions = {}): Promise<CoreRadarScanResponse> {
    const args = [this.coreEntryPath, 'radar', 'scan'];
    const rootDir = opts.rootDir ?? this.coreRootDir;
    if (rootDir) args.push('--root', rootDir);
    if (opts.configPath?.trim()) args.push('--config', opts.configPath.trim());
    if (opts.topicIds && opts.topicIds.length > 0) {
      const cleaned = opts.topicIds.map((t) => t.trim()).filter(Boolean);
      if (cleaned.length > 0) args.push('--topic', cleaned.join(','));
    }
    if (opts.windowDays !== undefined) args.push('--days', String(opts.windowDays));
    if (opts.limit !== undefined) args.push('--limit', String(opts.limit));
    if (opts.minStars !== undefined) args.push('--min-stars', String(opts.minStars));
    if (opts.lang) args.push('--lang', opts.lang);
    if (opts.fetchReadme === false) args.push('--no-readme');
    if (opts.includeSeen) args.push('--include-seen');
    if (opts.dryRun) args.push('--dry-run');
    if (opts.noState) args.push('--no-state');
    if (opts.fixturePath?.trim()) args.push('--fixture', opts.fixturePath.trim());
    args.push('--json');

    const payload = await this.runJsonObject(args, undefined, Math.max(this.timeoutMs, 60_000));
    if (payload.ok !== true || !Array.isArray(payload.items)) {
      const errObj = payload.error as { message?: string } | undefined;
      throw new AdapterError(
        'INVALID_JSON',
        `the-core radar scan returned invalid response: ${errObj?.message ?? 'missing ok=true or items[]'}`,
      );
    }
    return payload as unknown as CoreRadarScanResponse;
  }

  async fetchHandoff(req: CoreHandoffRequest = {}): Promise<CoreHandoffResponse> {
    const args = [this.coreEntryPath, 'handoff'];
    const rootDir = req.rootDir ?? this.coreRootDir;
    if (rootDir) args.push('--root', rootDir);
    if (req.configPath) args.push('--config', req.configPath);
    if (req.tier) args.push('--tier', req.tier);
    if (req.query) args.push('--query', req.query);
    if (req.scope?.trim()) args.push('--scope', req.scope.trim());
    if (req.limit !== undefined) args.push('--limit', String(req.limit));
    args.push('--json');

    const payload = await this.runJsonObject(args);
    if (payload.ok !== true) {
      const errObj = payload.error as { message?: string } | undefined;
      throw new AdapterError(
        'CLI_FAILED',
        `the-core handoff returned ok=false: ${errObj?.message ?? 'unknown error'}`,
      );
    }
    if (typeof payload.compactText !== 'string' || !payload.routing || typeof payload.routing !== 'object') {
      throw new AdapterError(
        'INVALID_JSON',
        'the-core handoff JSON missing compactText or routing object.',
      );
    }
    return payload as unknown as CoreHandoffResponse;
  }

  async execute(task: WorkerTaskInput): Promise<WorkerExecutionResult> {
    const start = Date.now();
    const payload = await this.fetchHandoff({
      rootDir: task.cwd ?? this.coreRootDir,
      tier: task.tier ?? 'medium',
      query: task.prompt,
    });
    const decision = payload.routing.decision;
    const summaryLine = payload.compactText.trim()
      || `Core handoff branch=${payload.git?.branch ?? 'unknown'} tier=${decision.effectiveTier} group=${decision.groupId}`;

    const handoff: WorkerHandoff = {
      schemaVersion: 1,
      source: this.name,
      status: 'ok',
      summary: summaryLine,
      touchedFiles: [],
      commands: [],
      actions: [{ kind: 'read', detail: `the-core handoff (${decision.effectiveTier}/${decision.groupId})` }],
      ...(payload.git?.branch ? { targetBranch: payload.git.branch } : {}),
      verifyStatus: 'PASS',
      verifySummary: `routing=${decision.groupId}/${decision.modelId} skills=${payload.skills.loadedCount} blocked=${payload.skills.blockedCount}`,
      done: true,
      raw: payload,
    };

    return {
      adapter: this.name,
      handoff,
      exitCode: 0,
      durationMs: Date.now() - start,
    };
  }

  private async runJsonObject(
    args: readonly string[],
    stdin?: string,
    timeoutOverrideMs?: number,
  ): Promise<Record<string, unknown>> {
    const result = await this.runner.run(this.bin, args, {
      timeoutMs: timeoutOverrideMs ?? this.timeoutMs,
      cwd: this.coreRootDir,
      env: buildSanitizedSubprocessEnv(process.env, ['THE_CORE_SKILL_ALLOWED_DIRS', 'GITHUB_TOKEN']),
      ...(stdin !== undefined ? { stdin } : {}),
    });

    if (result.exitCode !== 0) {
      const detail = redactSecrets((result.stderr || result.stdout || '').trim().slice(0, 400));
      throw new AdapterError(
        'CLI_FAILED',
        `the-core exited with code ${result.exitCode}${detail ? `: ${detail}` : ''}`,
        result.exitCode,
      );
    }

    const raw = result.stdout.trim();
    if (!raw) {
      throw new AdapterError('INVALID_JSON', 'the-core returned empty stdout for --json command.');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new AdapterError('INVALID_JSON', `Failed to parse the-core JSON output: ${msg}`);
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AdapterError('INVALID_JSON', 'the-core JSON output must be an object.');
    }
    return parsed as Record<string, unknown>;
  }
}
