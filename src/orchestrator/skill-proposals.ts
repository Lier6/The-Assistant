/** Skill candidates proposed from lessons: staging, forum cards, AI review and the approve/merge/reject decisions. */
import type { CoreCliAdapter, CoreSkillCandidate } from '../adapters/core-cli-adapter.ts';
import {
  buildProposalResolvedCardUpdate,
  buildSkillProposalCardPayload,
  truncate,
  type DiscordMessagePayload,
} from '../discord/cards.ts';
import type { ProposalDecisionOutcome } from '../discord/gateway.ts';
import {
  assessStaticSkillImpact,
  buildProjectMergePlanPrompt,
  buildSkillImpactReviewPrompt,
  discoverDynamicSkills,
  installApprovedSkill,
  parseSkillImpactReviewOutput,
  type AiSkillImpactReview,
  type DiscoverDynamicSkillsOptions,
  type StaticSkillImpactReport,
} from '../context/index.ts';
import { redactSecrets } from '../policy/redact.ts';
import { resolveContainedWorkdir, type WorkdirPolicy } from '../policy/workdir.ts';
import type { AssistantStore, ProjectRecord, ProposalRecord } from '../store/sqlite-store.ts';
import type { TaskExecutionEngine } from './execution-engine.ts';
import { resolveCandidateOrigin, type CandidateOrigin } from './project-origin.ts';
import type { QueueNotifier, SingleFlightTaskQueueOptions } from './task-queue.ts';

const DISCORD_FORUM_CHANNEL_TYPE = 15;

/** Skills a task may load: the shared ones plus, when the project is known, that project's own. */
export function skillDiscoveryOptions(
  contextOptions: SingleFlightTaskQueueOptions['contextOptions'],
  project: ProjectRecord | null,
): DiscoverDynamicSkillsOptions {
  return {
    extraRoots: contextOptions?.extraSkillRoots,
    dynamicSkillsDir: contextOptions?.dynamicSkillsDir,
    geminiConfigDir: contextOptions?.geminiConfigDir,
    project,
  };
}

function readSourceProject(prop: ProposalRecord): { id: string; name: string } | null {
  const project = (prop.payload as { project?: { id?: unknown; name?: unknown } | null } | null)?.project;
  return typeof project?.id === 'string' ? { id: project.id, name: String(project.name ?? project.id) } : null;
}

/** Core prefixes slugs with the lesson scope; swap a worktree folder name there for the project name. */
function renameWorktreeSlug(
  candidate: CoreSkillCandidate,
  origin: CandidateOrigin,
): { slug: string; skillMarkdown: string } {
  const skillMarkdown = typeof candidate.skillMarkdown === 'string' ? candidate.skillMarkdown : '';
  const toPrefix = (s: string): string => `${s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}-`;
  const from = origin.worktreeScope ? toPrefix(origin.worktreeScope.from) : '';
  if (!from || !candidate.slug.startsWith(from)) return { slug: candidate.slug, skillMarkdown };
  const slug = `${toPrefix(origin.worktreeScope!.to)}${candidate.slug.slice(from.length)}`.slice(0, 64).replace(/-+$/, '');
  return { slug, skillMarkdown: skillMarkdown.replaceAll(candidate.slug, slug) };
}

export interface SkillProposalsDeps {
  store: AssistantStore;
  engine: TaskExecutionEngine;
  workdirPolicy: WorkdirPolicy;
  notifier?: QueueNotifier;
  coreAdapter?: CoreCliAdapter;
  contextOptions?: SingleFlightTaskQueueOptions['contextOptions'];
  defaultChannelId?: string;
  guildId?: string;
  nowFn: () => number;
  onLog: NonNullable<SingleFlightTaskQueueOptions['onLog']>;
  kick: () => void;
  trackBackgroundLearning: (fn: () => Promise<void>) => Promise<void>;
}

export class SkillProposals {
  private readonly deps: SkillProposalsDeps;
  readonly reviewInFlight = new Map<string, Promise<void>>();
  private autoProposeInFlight: Promise<void> | null = null;
  private skillForumResolveInFlight: Promise<string | null> | null = null;
  private resolvedSkillForumId: string | null = null;

  constructor(deps: SkillProposalsDeps) {
    this.deps = deps;
  }

  buildSkillProposalCardFromRecord(prop: ProposalRecord): DiscordMessagePayload {
    const payload = (prop.payload && typeof prop.payload === 'object' ? prop.payload : {}) as {
      slug?: unknown;
      description?: unknown;
      topicTag?: unknown;
      tags?: unknown;
      sourceLessonIds?: unknown;
      checklist?: { passed?: unknown; issues?: unknown };
      skillMarkdown?: unknown;
      staticImpact?: StaticSkillImpactReport | null;
      aiReview?: AiSkillImpactReview | null;
      reviewState?: 'idle' | 'running' | 'done' | 'error';
      reviewError?: unknown;
    };
    const slug = typeof payload.slug === 'string' && payload.slug.trim() ? payload.slug.trim() : prop.title;
    const description = typeof payload.description === 'string' ? payload.description : '';
    const topicTag = typeof payload.topicTag === 'string' ? payload.topicTag : undefined;
    const tags = Array.isArray(payload.tags) ? payload.tags.filter((t): t is string => typeof t === 'string') : [];
    const sourceLessonIds = Array.isArray(payload.sourceLessonIds)
      ? payload.sourceLessonIds.filter((id): id is string => typeof id === 'string')
      : [];
    const checklistPassed = Boolean(payload.checklist?.passed);
    const checklistIssues = Array.isArray(payload.checklist?.issues)
      ? payload.checklist.issues.filter((i): i is string => typeof i === 'string')
      : [];
    const previewMarkdown = typeof payload.skillMarkdown === 'string' ? payload.skillMarkdown : '';
    const reviewError = typeof payload.reviewError === 'string' ? payload.reviewError : undefined;

    return buildSkillProposalCardPayload({
      proposalId: prop.id,
      projectName: readSourceProject(prop)?.name,
      slug,
      description,
      topicTag,
      tags,
      sourceLessonIds,
      checklistPassed,
      checklistIssues,
      previewMarkdown,
      staticImpact: payload.staticImpact ?? null,
      aiReview: payload.aiReview ?? null,
      reviewState: payload.reviewState ?? (payload.aiReview ? 'done' : 'idle'),
      ...(reviewError ? { reviewError } : {}),
    });
  }

  triggerSkillProposalReview(
    prop: ProposalRecord,
    channelId: string,
    messageId?: string,
  ): ProposalDecisionOutcome {
    const payload = (prop.payload && typeof prop.payload === 'object' ? prop.payload : {}) as Record<string, unknown>;
    const slug = typeof payload.slug === 'string' && payload.slug.trim() ? payload.slug.trim() : prop.title;
    if (this.reviewInFlight.has(prop.id)) {
      return {
        accepted: false,
        title: slug,
        reason: 'Đề xuất này đang được Antigravity thẩm định, vui lòng chờ trong giây lát.',
      };
    }

    const updatedPayload = {
      ...payload,
      reviewState: 'running',
      reviewError: undefined,
    };
    const updatedProp = this.deps.store.updateProposalPayload(prop.id, updatedPayload);
    if (!updatedProp) {
      return {
        accepted: false,
        title: slug,
        reason: `Đề xuất "${prop.id}" không còn ở trạng thái chờ duyệt.`,
      };
    }

    const promise = this.runSkillProposalAiReview(prop.id, channelId, messageId)
      .then(() => undefined)
      .finally(() => {
        this.reviewInFlight.delete(prop.id);
      });
    this.reviewInFlight.set(prop.id, promise);

    return {
      accepted: true,
      decision: 'reviewing',
      title: slug,
      reason: 'Đang nhờ Antigravity thẩm định ảnh hưởng bằng tiếng Việt...',
      updatedCard: this.buildSkillProposalCardFromRecord(updatedProp),
    };
  }

  async runSkillProposalAiReview(
    proposalId: string,
    channelId?: string,
    messageId?: string,
  ): Promise<{ ok: true; slug: string; aiReview: AiSkillImpactReview } | { ok: false; error: string }> {
    const prop = this.deps.store.getProposal(proposalId);
    if (!prop || prop.status !== 'pending') {
      return { ok: false, error: 'Đề xuất không còn ở trạng thái chờ duyệt.' };
    }
    const payload = (prop.payload && typeof prop.payload === 'object' ? prop.payload : {}) as Record<string, unknown>;
    const slug = typeof payload.slug === 'string' && payload.slug.trim() ? payload.slug.trim() : prop.title;
    const description = typeof payload.description === 'string' ? payload.description : '';
    const tags = Array.isArray(payload.tags) ? payload.tags.filter((t): t is string => typeof t === 'string') : [];
    const sourceLessonIds = Array.isArray(payload.sourceLessonIds)
      ? payload.sourceLessonIds.filter((id): id is string => typeof id === 'string')
      : [];
    const skillMarkdown = typeof payload.skillMarkdown === 'string' ? payload.skillMarkdown : '';
    const boundProjects = this.deps.store.listProjects(50).map((p) => ({
      id: p.id,
      name: p.name,
      workdir: p.workdir,
      discordChannelId: p.discordChannelId,
    }));
    const source = readSourceProject(prop);
    const sourceProject = source ? this.deps.store.getProject(source.id) : null;
    const existingSkills = discoverDynamicSkills(skillDiscoveryOptions(this.deps.contextOptions, sourceProject));
    const staticImpact = (payload.staticImpact as StaticSkillImpactReport | undefined)
      ?? assessStaticSkillImpact({
        slug,
        description,
        topicTag: typeof payload.topicTag === 'string' ? payload.topicTag : undefined,
        tags,
        skillMarkdown,
        existingSkills,
        sourceProject,
      });

    const editTargetChannel = channelId ?? prop.discordChannelId ?? undefined;
    const editTargetMessage = messageId ?? prop.discordMessageId ?? undefined;

    try {
      const prompt = buildSkillImpactReviewPrompt({
        slug,
        description,
        tags,
        sourceLessonIds,
        skillMarkdown,
        staticImpact,
        projects: boundProjects,
        sourceProject,
      });

      const execRes = await this.deps.engine.executeTask({
        prompt,
        workdir: this.deps.workdirPolicy.defaultWorkdir ?? undefined,
        mode: 'plan',
        allowEdits: false,
        isolation: 'none',
        tier: 'low',
        disableSlashCommands: true,
        conversational: true,
        allowPlainTextChatFallback: true,
      });

      const step = execRes.stepOutcome;
      if (!step || step.outcome === 'step_failed' || step.outcome === 'cancelled') {
        const errText = step?.outcome === 'step_failed'
          ? step.error
          : step?.outcome === 'cancelled'
            ? step.reason
            : 'Không có kết quả từ engine thẩm định.';
        throw new Error(errText);
      }

      const rawOutput = (step.reply ?? step.summary ?? '').trim();
      if (!rawOutput) {
        throw new Error('Antigravity trả về nội dung thẩm định trống.');
      }

      const aiReview = parseSkillImpactReviewOutput(rawOutput, slug, staticImpact.recommendation);
      const latest = this.deps.store.getProposal(proposalId);
      if (latest && latest.status === 'pending') {
        const latestPayload = (latest.payload && typeof latest.payload === 'object' ? latest.payload : {}) as Record<string, unknown>;
        const saved = this.deps.store.updateProposalPayload(proposalId, {
          ...latestPayload,
          staticImpact,
          aiReview,
          reviewState: 'done',
          reviewError: undefined,
        });
        if (saved && editTargetChannel && editTargetMessage && this.deps.notifier?.editChannelMessage) {
          await this.deps.notifier.editChannelMessage(
            editTargetChannel,
            editTargetMessage,
            this.buildSkillProposalCardFromRecord(saved),
          );
        }
      }

      this.deps.onLog('info', 'skill_proposal_reviewed', `Reviewed ${slug} (${proposalId}) -> ${aiReview.recommendation}.`);
      return { ok: true, slug, aiReview };
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.deps.onLog('warn', 'skill_proposal_review_failed', `Failed reviewing ${slug} (${proposalId}): ${safeMsg}`);
      const latest = this.deps.store.getProposal(proposalId);
      if (latest && latest.status === 'pending') {
        const latestPayload = (latest.payload && typeof latest.payload === 'object' ? latest.payload : {}) as Record<string, unknown>;
        const saved = this.deps.store.updateProposalPayload(proposalId, {
          ...latestPayload,
          staticImpact,
          reviewState: 'error',
          reviewError: safeMsg,
        });
        if (saved && editTargetChannel && editTargetMessage && this.deps.notifier?.editChannelMessage) {
          try {
            await this.deps.notifier.editChannelMessage(
              editTargetChannel,
              editTargetMessage,
              this.buildSkillProposalCardFromRecord(saved),
            );
          } catch {
            // Best-effort card update on error.
          }
        }
      }
      return { ok: false, error: safeMsg };
    }
  }

  findSkillProposalByIdOrSlug(idOrSlug: string): ProposalRecord | null {
    const trimmed = idOrSlug.trim();
    if (!trimmed) return null;
    const direct = this.deps.store.getProposal(trimmed);
    if (direct && direct.kind === 'skill_candidate') {
      return direct;
    }
    return this.deps.store.findPendingProposalBySlug('skill_candidate', trimmed);
  }

  /** Installs for the project the lessons came from, or for everyone when it is unknown or `shared` is asked for. */
  async installSkillProposal(
    prop: ProposalRecord,
    userId: string,
    opts: { partial?: boolean; shared?: boolean } = {},
  ): Promise<ProposalDecisionOutcome> {
    if (prop.status !== 'pending') {
      return { accepted: false, reason: `Đề xuất "${prop.id}" đã được xử lý ("${prop.status}").` };
    }
    const payload = (prop.payload && typeof prop.payload === 'object' ? prop.payload : {}) as {
      slug?: unknown;
      coreSlug?: unknown;
      skillMarkdown?: unknown;
      aiReview?: AiSkillImpactReview | null;
    };
    const slug = typeof payload.slug === 'string' && payload.slug.trim() ? payload.slug.trim() : prop.title;
    const partial = Boolean(opts.partial);
    const markdown = partial
      ? (payload.aiReview?.partialSkillMarkdown ?? '')
      : (typeof payload.skillMarkdown === 'string' ? payload.skillMarkdown : '');
    if (partial && !markdown.trim()) {
      return {
        accepted: false,
        title: slug,
        reason: 'Chưa có bản rút gọn — hãy bấm "Thẩm định" trước để Antigravity lọc bỏ chi tiết đặc thù.',
      };
    }

    const source = readSourceProject(prop);
    const project = source && !opts.shared ? this.deps.store.getProject(source.id) : null;
    if (source && !opts.shared && !project) {
      return {
        accepted: false,
        title: slug,
        reason: `Project "${source.name}" không còn được gắn với bot. Bấm "Cài chung" nếu vẫn muốn cài.`,
      };
    }

    // Fail-closed: validate and install to skills directory BEFORE marking proposal approved.
    let installed: { filePath: string; overwritten: boolean; charCount: number };
    try {
      installed = installApprovedSkill({
        slug,
        content: markdown,
        ...(project ? { projectId: project.id } : {}),
        skillsDir: this.deps.contextOptions?.dynamicSkillsDir,
      });
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.deps.onLog('warn', 'skill_proposal_install_failed', `Failed installing skill ${slug} (${prop.id}, partial=${partial}): ${safeMsg}`);
      return {
        accepted: false,
        title: slug,
        reason: safeMsg,
      };
    }

    let coreSyncNote = '';
    if (this.deps.coreAdapter) {
      try {
        const res = await this.deps.coreAdapter.approveSkillCandidate({
          slug: typeof payload.coreSlug === 'string' ? payload.coreSlug : slug,
          by: `discord:${userId}`,
          installedPath: installed.filePath,
          ...(partial ? { note: 'Cài 1 phần (bản rút gọn tiếng Việt) sau thẩm định.' } : {}),
        });
        const promotedCount = res.promotedLessonIds?.length ?? 0;
        coreSyncNote = `Đã nâng cấp ${promotedCount} bài học trong core.`;
      } catch (err) {
        const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
        this.deps.onLog('warn', 'skill_proposal_core_sync_failed', `Installed ${slug} but core approve failed: ${safeMsg}`);
        coreSyncNote = `Đã cài local; cảnh báo đồng bộ core: ${safeMsg}`;
      }
    }

    const resolvedNote = [
      `Đã cài ${partial ? 'bản rút gọn (1 phần) ' : ''}${project ? `cho project **${project.name}**` : 'chung cho mọi project'} vào \`${installed.filePath}\` (${installed.charCount} ký tự${installed.overwritten ? ', cập nhật' : ''}).`,
      coreSyncNote,
    ]
      .filter(Boolean)
      .join(' ');

    // Kept for `/skills audit`: a skill shared on purpose must not be reported as misplaced.
    this.deps.store.updateProposalPayload(prop.id, { ...payload, installScope: project ? 'project' : 'shared' });
    this.deps.store.resolveProposal(prop.id, 'approved', `discord:${userId}`, resolvedNote);
    this.deps.onLog(
      'info',
      'skill_proposal_approved',
      `Approved & installed skill ${slug} (${prop.id}, partial=${partial}, scope=${project?.id ?? 'shared'}) by ${userId}.`,
    );

    const decision = partial ? 'partial_approved' : 'approved';
    return {
      accepted: true,
      decision,
      title: slug,
      reason: resolvedNote,
      updatedCard: buildProposalResolvedCardUpdate({
        proposalId: prop.id,
        title: slug,
        decision,
        decidedBy: userId,
        note: resolvedNote,
      }),
    };
  }

  async mergeSkillProposalIntoProject(
    prop: ProposalRecord,
    userId: string,
    channelId: string,
  ): Promise<ProposalDecisionOutcome> {
    if (prop.status !== 'pending') {
      return { accepted: false, reason: `Đề xuất "${prop.id}" đã được xử lý ("${prop.status}").` };
    }
    const payload = prop.payload as {
      slug?: unknown;
      coreSlug?: unknown;
      skillMarkdown?: unknown;
      aiReview?: AiSkillImpactReview | null;
    } | null;
    const slug = typeof payload?.slug === 'string' && payload.slug.trim() ? payload.slug.trim() : prop.title;
    const skillMarkdown = typeof payload?.skillMarkdown === 'string' ? payload.skillMarkdown : '';
    const projects = this.deps.store.listProjects(50);

    const source = readSourceProject(prop);
    let targetProject: ProjectRecord | null = source ? this.deps.store.getProject(source.id) : null;
    if (source && !targetProject) {
      return {
        accepted: false,
        title: slug,
        reason: `Project "${source.name}" không còn được gắn với bot nên không thể gộp. Bấm "Cài chung" hoặc "Từ chối".`,
      };
    }
    // Source unknown: use the project the review named (shown on the card), but only on an exact match.
    const aiTargetName = payload?.aiReview?.targetProject?.trim().toLowerCase() ?? '';
    if (!targetProject && aiTargetName) {
      targetProject = projects.find(
        (p) => p.name.trim().toLowerCase() === aiTargetName || p.id.toLowerCase() === aiTargetName,
      ) ?? null;
    }
    if (!targetProject) {
      targetProject = this.deps.store.getProjectByChannelId(channelId);
    }

    const projectName = targetProject?.name ?? 'workspace mặc định';
    let safeWorkdir: string;
    try {
      safeWorkdir = resolveContainedWorkdir(
        targetProject?.workdir ?? this.deps.workdirPolicy.defaultWorkdir ?? undefined,
        this.deps.workdirPolicy,
      );
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      return {
        accepted: false,
        title: slug,
        reason: `Không thể xác định thư mục project đích: ${safeMsg}`,
      };
    }

    const mergePrompt = buildProjectMergePlanPrompt({
      slug,
      projectName,
      skillMarkdown,
      aiReview: payload?.aiReview ?? null,
    });

    const task = this.deps.store.enqueueTask({
      prompt: mergePrompt,
      workdir: safeWorkdir,
      mode: 'plan',
      isolationMode: 'none',
      source: 'skill_proposal_merge',
      requestedBy: `discord:${userId}`,
      channelId: targetProject?.discordChannelId ?? channelId,
      threadId: null,
      conversationId: null,
    });

    let coreSyncNote = '';
    if (this.deps.coreAdapter) {
      try {
        await this.deps.coreAdapter.rejectSkillCandidate({
          slug: typeof payload?.coreSlug === 'string' ? payload.coreSlug : slug,
          by: `discord:${userId}`,
          note: `Gộp ý tưởng vào project (${projectName}, task ${task.id}); không cài global skill.`,
        });
      } catch (err) {
        const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
        this.deps.onLog('warn', 'skill_proposal_core_merge_sync_failed', `Merged ${slug} into task ${task.id} but core sync failed: ${safeMsg}`);
        coreSyncNote = `Cảnh báo đồng bộ core: ${safeMsg}`;
      }
    }

    const resolvedNote = [
      `Không cài global skill. Đã tạo tác vụ chỉ đọc (\`--mode plan\`) **\`${task.id}\`** cho project **${projectName}**.`,
      coreSyncNote || 'Các bài học nguồn được giữ ở trạng thái `active`.',
    ]
      .filter(Boolean)
      .join(' ');

    this.deps.store.resolveProposal(prop.id, 'approved', `discord:${userId}`, resolvedNote);
    this.deps.onLog('info', 'skill_proposal_merged', `Queued merge plan task ${task.id} for skill ${slug} (${prop.id}) -> ${projectName}.`);
    this.deps.kick();

    return {
      accepted: true,
      decision: 'merged',
      title: slug,
      reason: resolvedNote,
      updatedCard: buildProposalResolvedCardUpdate({
        proposalId: prop.id,
        title: slug,
        decision: 'merged',
        decidedBy: userId,
        note: resolvedNote,
      }),
    };
  }

  async rejectSkillProposal(
    prop: ProposalRecord,
    userId: string,
  ): Promise<ProposalDecisionOutcome> {
    if (prop.status !== 'pending') {
      return { accepted: false, reason: `Đề xuất "${prop.id}" đã được xử lý ("${prop.status}").` };
    }
    const payload = prop.payload as { slug?: unknown; coreSlug?: unknown } | null;
    const slug = typeof payload?.slug === 'string' && payload.slug.trim() ? payload.slug.trim() : prop.title;

    const resolved = this.deps.store.resolveProposal(prop.id, 'rejected', `discord:${userId}`, 'Đã bỏ qua bởi người dùng.');
    if (!resolved) {
      return { accepted: false, reason: `Đề xuất "${prop.id}" đã được xử lý trước đó.` };
    }

    let coreSyncNote = '';
    if (this.deps.coreAdapter) {
      try {
        await this.deps.coreAdapter.rejectSkillCandidate({
          slug: typeof payload?.coreSlug === 'string' ? payload.coreSlug : slug,
          by: `discord:${userId}`,
          note: 'Đã bỏ qua qua the-assistant.',
        });
      } catch (err) {
        const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
        this.deps.onLog('warn', 'skill_proposal_core_reject_failed', `Rejected ${slug} but core sync failed: ${safeMsg}`);
        coreSyncNote = `Cảnh báo đồng bộ core: ${safeMsg}`;
      }
    }

    const note = coreSyncNote || 'Các bài học nguồn được giữ nguyên ở trạng thái `active`.';
    this.deps.onLog('info', 'skill_proposal_rejected', `Rejected skill proposal ${slug} (${prop.id}) by ${userId}.`);

    return {
      accepted: true,
      decision: 'rejected',
      title: slug,
      reason: note,
      updatedCard: buildProposalResolvedCardUpdate({
        proposalId: prop.id,
        title: slug,
        decision: 'rejected',
        decidedBy: userId,
        note,
      }),
    };
  }

  private async resolveSkillForumChannelId(guildId?: string): Promise<string | null> {
    const autoCfg = this.deps.contextOptions?.autoLearning;
    const explicitId = autoCfg?.skillForumChannelId?.trim();
    if (explicitId) {
      this.resolvedSkillForumId = explicitId;
      this.deps.store.setSkillForumChannelId(explicitId);
      return explicitId;
    }

    const cached = this.resolvedSkillForumId ?? this.deps.store.getSkillForumChannelId();
    if (cached) {
      this.resolvedSkillForumId = cached;
      return cached;
    }

    if (this.skillForumResolveInFlight) {
      return this.skillForumResolveInFlight;
    }

    const targetName = autoCfg?.skillForumName?.trim() || 'skill';
    const normalizedSlug = targetName
      .toLowerCase()
      .replace(/[\s_]+/g, '-')
      .replace(/[^a-z0-9-]/g, '')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '') || 'skill';
    const effectiveGuildId = guildId?.trim() || autoCfg?.guildId?.trim() || this.deps.guildId?.trim();

    const task = (async (): Promise<string | null> => {
      try {
        if (this.deps.notifier?.listGuildChannels && effectiveGuildId) {
          const channels = await this.deps.notifier.listGuildChannels(effectiveGuildId);
          const found = channels.find(
            (ch) =>
              ch.type === 15
              && typeof ch.name === 'string'
              && (ch.name.trim().toLowerCase() === targetName.toLowerCase()
                || ch.name.trim().toLowerCase() === normalizedSlug),
          );
          if (found) {
            this.resolvedSkillForumId = found.id;
            this.deps.store.setSkillForumChannelId(found.id);
            this.deps.onLog('info', 'skill_forum_ready', `Using existing skill Forum channel ${found.id} (${found.name ?? targetName}).`);
            return found.id;
          }
        }

        if (this.deps.notifier?.createForumChannel && effectiveGuildId) {
          const created = await this.deps.notifier.createForumChannel({
            guildId: effectiveGuildId,
            name: normalizedSlug,
            topic: 'Đề xuất skill từ vòng tự học có kiểm soát (duyệt thủ công).',
          });
          this.resolvedSkillForumId = created.channelId;
          this.deps.store.setSkillForumChannelId(created.channelId);
          this.deps.onLog('info', 'skill_forum_ready', `Created skill Forum channel ${created.channelId} (${created.name}).`);
          return created.channelId;
        }

        return null;
      } catch (err) {
        const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
        this.deps.onLog('warn', 'skill_forum_unavailable', `Failed resolving skill Forum "${targetName}": ${safeMsg}`);
        return null;
      } finally {
        if (this.skillForumResolveInFlight === task) {
          this.skillForumResolveInFlight = null;
        }
      }
    })();

    this.skillForumResolveInFlight = task;
    return task;
  }

  async stageAndNotifySkillCandidates(opts: {
    fallbackChannelId?: string;
    guildId?: string;
    tag?: string;
    lessonIds?: readonly string[];
    slug?: string;
    minLessons?: number;
    source: string;
    useSkillForum: boolean;
  }): Promise<{
    evaluatedLessons: number;
    skippedCount: number;
    stagedCount: number;
    dedupedCount: number;
    cardErrors: number;
    stagedSlugs: string[];
    /** Channels or Forums that received a card. */
    postedChannelIds: string[];
  }> {
    if (!this.deps.coreAdapter) {
      return {
        evaluatedLessons: 0,
        skippedCount: 0,
        stagedCount: 0,
        dedupedCount: 0,
        cardErrors: 0,
        stagedSlugs: [],
        postedChannelIds: [],
      };
    }

    const res = await this.deps.coreAdapter.proposeSkillCandidates({
      ...(opts.tag ? { tag: opts.tag } : {}),
      ...(opts.lessonIds && opts.lessonIds.length > 0 ? { lessonIds: opts.lessonIds } : {}),
      ...(opts.slug ? { slug: opts.slug } : {}),
      ...(opts.minLessons !== undefined ? { minLessons: opts.minLessons } : {}),
      includeContent: true,
      lang: 'vi',
    });
    const candidatePool = Array.isArray(res.candidates) ? res.candidates : [];
    const pendingToStage = candidatePool.filter((c) => c.status === 'pending');
    let stagedCount = 0;
    let dedupedCount = 0;
    let cardErrors = 0;
    const postedChannelIds = new Set<string>();
    const stagedSlugs: string[] = [];

    for (const candidate of pendingToStage) {
      const origin = resolveCandidateOrigin(this.deps.store, candidate);
      const project = origin.project;
      const { slug, skillMarkdown } = renameWorktreeSlug(candidate, origin);

      const existingPending = this.deps.store.findPendingProposalBySlug('skill_candidate', slug)
        ?? this.deps.store.findPendingProposalBySlug('skill_candidate', candidate.slug);
      const existingPayload = existingPending?.payload as { fingerprint?: unknown; project?: unknown; description?: unknown } | null;
      const unchanged = typeof existingPayload?.fingerprint === 'string'
        && existingPayload.fingerprint === candidate.fingerprint;
      const redescribed = existingPayload?.description !== candidate.description;
      // Cards made before proposals recorded their project get the right one now, and new text replaces the old.
      const outdated = unchanged && (existingPayload?.project === undefined || redescribed);
      if (existingPending && unchanged && !(outdated && skillMarkdown.trim())) {
        dedupedCount += 1;
        continue;
      }

      if (!skillMarkdown.trim()) {
        cardErrors += 1;
        this.deps.onLog('warn', 'skill_proposal_missing_markdown', `Candidate ${candidate.slug} omitted skillMarkdown.`);
        continue;
      }

      const staticImpact = assessStaticSkillImpact({
        slug,
        description: candidate.description,
        topicTag: candidate.topicTag,
        tags: candidate.tags ?? [],
        skillMarkdown,
        existingSkills: discoverDynamicSkills(skillDiscoveryOptions(this.deps.contextOptions, project)),
        sourceProject: project,
        coreImpactSignals: candidate.impactSignals,
      });
      const lessonCount = candidate.lessonCount ?? (candidate.sourceLessonIds?.length ?? 0);
      const payload = {
        slug,
        coreSlug: candidate.slug,
        title: candidate.title,
        topicTag: candidate.topicTag,
        tags: candidate.tags ?? [],
        description: candidate.description,
        fingerprint: candidate.fingerprint,
        sourceLessonIds: candidate.sourceLessonIds ?? [],
        lessonCount,
        checklist: candidate.checklist,
        skillMarkdown,
        project: project ? { id: project.id, name: project.name } : null,
        staticImpact,
        reviewState: 'idle',
      };

      if (existingPending && outdated) {
        dedupedCount += 1;
        // A finished review stays valid unless the skill was renamed or rewritten.
        const old = existingPending.payload as { slug?: unknown; aiReview?: unknown; reviewState?: unknown };
        await this.refreshProposalCard(existingPending, old.slug === slug && !redescribed && old.aiReview
          ? { ...payload, aiReview: old.aiReview, reviewState: old.reviewState }
          : payload);
        continue;
      }

      const prop = this.deps.store.createProposal({
        kind: 'skill_candidate',
        title: slug,
        payload,
        source: opts.source,
        reason: `Đề xuất từ ${lessonCount} bài học đã xác minh.`,
      });
      stagedCount += 1;
      stagedSlugs.push(`${slug} (\`${prop.id}\`)`);

      const postedTo = await this.postProposalCard(prop, candidate.title, project, opts);
      if (postedTo) postedChannelIds.add(postedTo);
      else if (postedTo === null) cardErrors += 1;
    }

    return {
      evaluatedLessons: res.evaluatedLessons ?? 0,
      skippedCount: res.skipped?.length ?? 0,
      stagedCount,
      dedupedCount,
      cardErrors,
      stagedSlugs,
      postedChannelIds: [...postedChannelIds],
    };
  }

  private async refreshProposalCard(prop: ProposalRecord, payload: Record<string, unknown>): Promise<void> {
    const saved = this.deps.store.updateProposalPayload(prop.id, payload);
    if (!saved?.discordChannelId || !saved.discordMessageId) return;
    try {
      await this.deps.notifier?.editChannelMessage?.(
        saved.discordChannelId,
        saved.discordMessageId,
        this.buildSkillProposalCardFromRecord(saved),
      );
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.deps.onLog('warn', 'skill_proposal_card_failed', `Failed to refresh card for ${prop.id}: ${safeMsg}`);
    }
  }

  /**
   * Posts to the source project's channel, then the skill Forum, then the fallback channel.
   * Returns the channel used, null when every target failed, undefined when there was none to try.
   */
  private async postProposalCard(
    prop: ProposalRecord,
    title: string,
    project: ProjectRecord | null,
    opts: { fallbackChannelId?: string; guildId?: string; useSkillForum: boolean },
  ): Promise<string | null | undefined> {
    const notifier = this.deps.notifier;
    const card = this.buildSkillProposalCardFromRecord(prop);
    const postTitle = truncate(`${prop.title} — ${title || 'Đề xuất skill'}`, 100);
    let failed = false;

    const tryPost = async (channelId: string, asForumPost: boolean): Promise<boolean> => {
      try {
        if (asForumPost) {
          if (!notifier?.createForumPost) return false;
          const post = await notifier.createForumPost(channelId, postTitle, card);
          this.deps.store.attachProposalDiscordMessage(prop.id, post.threadId, post.messageId);
        } else {
          if (!notifier?.sendMessageToChannel) return false;
          const sent = await notifier.sendMessageToChannel(channelId, card);
          this.deps.store.attachProposalDiscordMessage(prop.id, sent.channelId, sent.messageId);
        }
        return true;
      } catch (err) {
        failed = true;
        const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
        this.deps.onLog('warn', asForumPost ? 'skill_forum_post_failed' : 'skill_proposal_card_failed', `Failed posting ${prop.id} to ${channelId}: ${safeMsg}`);
        return false;
      }
    };

    if (project) {
      const info = await notifier?.getChannelInfo?.(project.discordChannelId).catch(() => null);
      if (await tryPost(project.discordChannelId, info?.type === DISCORD_FORUM_CHANNEL_TYPE)) {
        return project.discordChannelId;
      }
    }
    if (opts.useSkillForum && notifier?.createForumPost) {
      const forumId = await this.resolveSkillForumChannelId(opts.guildId);
      if (forumId) {
        if (await tryPost(forumId, true)) return forumId;
        this.resolvedSkillForumId = null;
        this.deps.store.setSkillForumChannelId(null);
      }
    }
    if (opts.fallbackChannelId && await tryPost(opts.fallbackChannelId, false)) return opts.fallbackChannelId;
    return failed ? null : undefined;
  }

  scheduleAutoSkillProposeIfEligible(input: {
    verifiedSavedCount: number;
    fallbackChannelId?: string | null;
  }): void {
    const autoCfg = this.deps.contextOptions?.autoLearning;
    if (!autoCfg?.enabled || !this.deps.coreAdapter) return;
    if (input.verifiedSavedCount <= 0) return;

    const pendingCount = this.deps.store.incrementAutoLearningPendingCount(input.verifiedSavedCount);
    const minNewLessons = Number.isInteger(autoCfg.minNewLessons) && (autoCfg.minNewLessons ?? 0) >= 1
      ? autoCfg.minNewLessons!
      : 2;
    const cooldownMs = Number.isFinite(autoCfg.cooldownMs) && (autoCfg.cooldownMs ?? 0) >= 0
      ? autoCfg.cooldownMs!
      : 3_600_000;

    if (pendingCount < minNewLessons) {
      this.deps.onLog(
        'info',
        'auto_skill_propose_waiting',
        `Auto-propose waiting: ${pendingCount}/${minNewLessons} verified lesson(s).`,
      );
      return;
    }

    const state = this.deps.store.getAutoLearningState();
    const nowMs = this.deps.nowFn();
    if (state.lastProposeAtMs > 0 && nowMs - state.lastProposeAtMs < cooldownMs) {
      const remainingSec = Math.ceil((cooldownMs - (nowMs - state.lastProposeAtMs)) / 1000);
      this.deps.onLog(
        'info',
        'auto_skill_propose_cooldown',
        `Auto-propose deferred by cooldown (${remainingSec}s remaining, pending=${pendingCount}).`,
      );
      return;
    }

    if (this.autoProposeInFlight) {
      return;
    }

    const fallbackChannelId = autoCfg.fallbackChannelId?.trim()
      || input.fallbackChannelId?.trim()
      || this.deps.defaultChannelId?.trim()
      || undefined;

    const runPromise = this.deps.trackBackgroundLearning(async () => {
      try {
        const res = await this.stageAndNotifySkillCandidates({
          fallbackChannelId,
          guildId: autoCfg.guildId ?? this.deps.guildId,
          source: 'auto-learning:skills-propose',
          useSkillForum: true,
        });
        this.deps.store.setAutoLearningLastProposeAtMs(this.deps.nowFn());
        this.deps.store.setAutoLearningPendingCount(0);
        this.deps.onLog(
          'info',
          'auto_skill_propose_completed',
          `Auto-propose completed: staged=${res.stagedCount}, deduped=${res.dedupedCount}, skipped=${res.skippedCount}, errors=${res.cardErrors}${res.postedChannelIds.length > 0 ? `, channels=${res.postedChannelIds.join(',')}` : ''}.`,
        );
      } catch (err) {
        const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
        this.deps.onLog(
          'warn',
          'auto_skill_propose_failed',
          `Auto-propose failed (non-blocking): ${safeMsg}`,
        );
      } finally {
        if (this.autoProposeInFlight === runPromise) {
          this.autoProposeInFlight = null;
        }
      }
    });
    this.autoProposeInFlight = runPromise;
  }
}
