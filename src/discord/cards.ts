import { redactSecrets } from '../policy/redact.ts';
import type { AiSkillImpactReview, StaticSkillImpactReport } from '../context/skill-impact.ts';

export type HitlButtonAction = 'approve' | 'reject' | 'pause';
export type ProposalButtonAction =
  | 'review'
  | 'approve'
  | 'partial'
  | 'merge'
  | 'idea'
  | 'benchmark'
  | 'select_project'
  | 'implement'
  | 'replan'
  | 'confirm_done'
  | 'cleanup_worktree'
  | 'reject'
  | 'task'
  | 'skill';
export type ProposalResolvedDecision =
  | 'approved'
  | 'partial_approved'
  | 'merged'
  | 'idea_merged'
  | 'benchmark_planned'
  | 'implementing'
  | 'confirmed'
  | 'cleaned'
  | 'rejected'
  | 'task_created'
  | 'skill_staged';

export const HITL_CUSTOM_ID_PREFIX = 'hitl';
export const PROPOSAL_CUSTOM_ID_PREFIX = 'proposal';
export const TASK_STOP_CUSTOM_ID_PREFIX = 'task:stop:';
export const DISCORD_CUSTOM_ID_MAX_LEN = 100;
export const DISCORD_EMBED_FOOTER_MAX_LEN = 2048;
export const DISCORD_MESSAGE_CONTENT_MAX_LEN = 2000;

export interface TaskProgressCardInput {
  taskId: string;
  title: string;
  status: 'queued' | 'running';
  detail?: string;
  runId?: string | null;
  threadId?: string | null;
  elapsedSec?: number;
}

export interface WorktreeCardSummary {
  branch: string;
  aheadCommits: number;
  dirty: boolean;
  untrackedCount?: number;
  diffStat: string;
}

export interface TaskProgressFinishedInput {
  taskId: string;
  title: string;
  status: 'completed' | 'waiting_hitl' | 'failed' | 'cancelled';
  summary?: string;
  runId?: string | null;
  threadId?: string | null;
  actor?: string;
  worktree?: WorktreeCardSummary;
}

export interface HandoffCardInput {
  hitlId: string;
  runId: string;
  taskTitle: string;
  riskLevel: 'LOW' | 'HIGH';
  summary: string;
  reasons: readonly string[];
  consecutiveErrors: number;
  verifyStatus: string;
  worktree?: WorktreeCardSummary;
}

export interface SkillProposalCardInput {
  proposalId: string;
  slug: string;
  description: string;
  topicTag?: string;
  tags?: readonly string[];
  sourceLessonIds?: readonly string[];
  checklistPassed: boolean;
  checklistIssues?: readonly string[];
  previewMarkdown: string;
  staticImpact?: StaticSkillImpactReport | null;
  aiReview?: AiSkillImpactReview | null;
  reviewState?: 'idle' | 'running' | 'done' | 'error';
  reviewError?: string;
}

export interface HotRepoProposalCardInput {
  proposalId: string;
  repoFullName: string;
  htmlUrl: string;
  description: string;
  stars: number;
  forks: number;
  language: string | null;
  license: string | null;
  matchedProfiles: readonly string[];
  signals: readonly string[];
  whyItMatters: string;
  learnings: readonly string[];
  suggestedSkillSlug: string;
  safetyPassed: boolean;
  safetyWarnings?: readonly string[];
}

export interface PreservedEmbedInput {
  title?: string;
  description?: string;
  fields?: DiscordEmbedField[];
}

export interface HotRepoProjectOption {
  id: string;
  name: string;
  workdir?: string;
}

export interface HotRepoFollowupCardInput {
  proposalId: string;
  repoFullName: string;
  repoUrl: string;
  taskId: string;
  suggestedSkillSlug?: string;
  summaryPreview?: string;
  sandboxUsed?: boolean;
  projects?: readonly HotRepoProjectOption[];
  selectedProjectId?: string | null;
}

export interface HotRepoPlanReadyCardInput {
  proposalId: string;
  repoFullName: string;
  repoUrl: string;
  planTaskId: string;
  planKind: 'idea' | 'benchmark';
  targetProjectName: string;
  summaryPreview?: string;
}

export interface HotRepoWorktreeReviewCardInput {
  proposalId: string;
  repoFullName: string;
  repoUrl: string;
  implTaskId: string;
  targetProjectName: string;
  worktree?: WorktreeCardSummary;
  summaryPreview?: string;
}

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordButtonComponent {
  type: 2;
  style: number;
  label: string;
  custom_id: string;
  disabled?: boolean;
}

export interface DiscordSelectMenuOption {
  label: string;
  value: string;
  description?: string;
  default?: boolean;
}

export interface DiscordSelectMenuComponent {
  type: 3;
  custom_id: string;
  placeholder?: string;
  min_values?: number;
  max_values?: number;
  disabled?: boolean;
  options: DiscordSelectMenuOption[];
}

export type DiscordMessageComponent = DiscordButtonComponent | DiscordSelectMenuComponent;

export interface DiscordMessagePayload {
  embeds: Array<{
    title: string;
    description: string;
    color: number;
    fields: DiscordEmbedField[];
    footer: { text: string };
    timestamp: string;
  }>;
  components: Array<{
    type: 1;
    components: DiscordMessageComponent[];
  }>;
}

const VALID_ACTIONS = new Set<HitlButtonAction>(['approve', 'reject', 'pause']);
const VALID_PROPOSAL_ACTIONS = new Set<ProposalButtonAction>([
  'review',
  'approve',
  'partial',
  'merge',
  'idea',
  'benchmark',
  'select_project',
  'implement',
  'replan',
  'confirm_done',
  'cleanup_worktree',
  'reject',
  'task',
  'skill',
]);
const COLOR_HIGH = 0xdc2626;
const COLOR_LOW = 0x16a34a;
const COLOR_RESOLVED = 0x2563eb;
const COLOR_REJECTED = 0x991b1b;
const COLOR_PAUSED = 0xd97706;
const COLOR_EXPIRED = 0x6b7280;
const COLOR_QUEUED = 0x64748b;
const COLOR_RUNNING = 0x2563eb;

export function truncate(text: string, maxLen: number): string {
  const safe = redactSecrets(text);
  if (maxLen <= 0) return '';
  if (safe.length <= maxLen) return safe;
  if (maxLen <= 3) return safe.slice(0, maxLen);
  return `${safe.slice(0, maxLen - 3)}...`;
}

/**
 * Splits a Markdown response into Discord-safe chunks (<= maxLen chars),
 * redacting secrets and preserving triple-backtick code fences across chunk breaks.
 */
export function splitDiscordMarkdown(rawText: string, maxLen = 1900): string[] {
  const safe = redactSecrets(rawText.replace(/\r\n/g, '\n').trim());
  if (!safe) return [];
  const limit = Math.max(100, Math.min(DISCORD_MESSAGE_CONTENT_MAX_LEN, Math.floor(maxLen)));
  if (safe.length <= limit) return [safe];

  const lines = safe.split('\n');
  const chunks: string[] = [];
  let current = '';
  let openFenceLang: string | null = null;

  const flush = (): void => {
    let out = current;
    if (openFenceLang !== null) {
      out = `${out}\n\`\`\``;
    }
    const trimmed = out.trim();
    if (trimmed) chunks.push(trimmed);
    current = openFenceLang !== null ? `\`\`\`${openFenceLang}` : '';
  };

  const trackFence = (line: string): void => {
    const match = line.match(/^```([a-zA-Z0-9_+-]*)/);
    if (!match) return;
    if (openFenceLang === null) {
      openFenceLang = match[1] ?? '';
    } else {
      openFenceLang = null;
    }
  };

  for (const line of lines) {
    // Handle a single line longer than limit by hard-wrapping it.
    if (line.length > limit - 16) {
      if (current.trim() && current.trim() !== `\`\`\`${openFenceLang ?? ''}`) {
        flush();
      }
      let remaining = line;
      while (remaining.length > 0) {
        const prefixLen = current ? current.length + 1 : 0;
        const fenceReserve = openFenceLang !== null ? 4 : 0;
        const avail = Math.max(20, limit - prefixLen - fenceReserve);
        if (remaining.length <= avail) {
          current = current ? `${current}\n${remaining}` : remaining;
          remaining = '';
        } else {
          const piece = remaining.slice(0, avail);
          current = current ? `${current}\n${piece}` : piece;
          remaining = remaining.slice(avail);
          flush();
        }
      }
      trackFence(line);
      continue;
    }

    const fenceReserve = openFenceLang !== null ? 4 : 0;
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length + fenceReserve > limit && current.trim()) {
      flush();
      const reopenedCandidate = current ? `${current}\n${line}` : line;
      current = reopenedCandidate;
    } else {
      current = candidate;
    }
    trackFence(line);
  }

  const finalText = openFenceLang !== null ? `${current}\n\`\`\`` : current;
  if (finalText.trim()) {
    chunks.push(finalText.trim());
  }
  return chunks;
}

export function buildHitlCustomId(action: HitlButtonAction, hitlId: string): string {
  if (!VALID_ACTIONS.has(action)) {
    throw new Error(`Invalid HITL button action: ${String(action)}`);
  }
  const trimmed = hitlId.trim();
  if (!trimmed) {
    throw new Error('HITL custom_id requires a non-empty hitlId.');
  }
  if (trimmed.includes(':')) {
    throw new Error('HITL custom_id hitlId must not contain ":" delimiter.');
  }
  const customId = `${HITL_CUSTOM_ID_PREFIX}:${action}:${trimmed}`;
  if (customId.length > DISCORD_CUSTOM_ID_MAX_LEN) {
    throw new Error(
      `HITL custom_id exceeds Discord limit (${customId.length} > ${DISCORD_CUSTOM_ID_MAX_LEN}).`,
    );
  }
  return customId;
}

export function parseHitlCustomId(
  customId: string,
): { action: HitlButtonAction; hitlId: string } | null {
  if (typeof customId !== 'string' || customId.length > DISCORD_CUSTOM_ID_MAX_LEN) {
    return null;
  }
  const parts = customId.split(':');
  if (parts.length !== 3 || parts[0] !== HITL_CUSTOM_ID_PREFIX) {
    return null;
  }
  const action = parts[1] as HitlButtonAction;
  const hitlId = parts[2].trim();
  if (!VALID_ACTIONS.has(action) || !hitlId) {
    return null;
  }
  return { action, hitlId };
}

export function buildTaskStopCustomId(taskId: string): string {
  const trimmed = taskId.trim();
  if (!trimmed) {
    throw new Error('Task stop custom_id requires a non-empty taskId.');
  }
  if (trimmed.includes(':')) {
    throw new Error('Task stop custom_id taskId must not contain ":" delimiter.');
  }
  const customId = `${TASK_STOP_CUSTOM_ID_PREFIX}${trimmed}`;
  if (customId.length > DISCORD_CUSTOM_ID_MAX_LEN) {
    throw new Error(
      `Task stop custom_id exceeds Discord limit (${customId.length} > ${DISCORD_CUSTOM_ID_MAX_LEN}).`,
    );
  }
  return customId;
}

export function parseTaskStopCustomId(customId: string): { taskId: string } | null {
  if (typeof customId !== 'string' || customId.length > DISCORD_CUSTOM_ID_MAX_LEN) {
    return null;
  }
  if (!customId.startsWith(TASK_STOP_CUSTOM_ID_PREFIX)) {
    return null;
  }
  const taskId = customId.slice(TASK_STOP_CUSTOM_ID_PREFIX.length).trim();
  if (!taskId || taskId.includes(':')) {
    return null;
  }
  return { taskId };
}

export function buildProposalCustomId(action: ProposalButtonAction, proposalId: string): string {
  if (!VALID_PROPOSAL_ACTIONS.has(action)) {
    throw new Error(`Invalid proposal button action: ${String(action)}`);
  }
  const trimmed = proposalId.trim();
  if (!trimmed) {
    throw new Error('Proposal custom_id requires a non-empty proposalId.');
  }
  if (trimmed.includes(':')) {
    throw new Error('Proposal custom_id proposalId must not contain ":" delimiter.');
  }
  const customId = `${PROPOSAL_CUSTOM_ID_PREFIX}:${action}:${trimmed}`;
  if (customId.length > DISCORD_CUSTOM_ID_MAX_LEN) {
    throw new Error(
      `Proposal custom_id exceeds Discord limit (${customId.length} > ${DISCORD_CUSTOM_ID_MAX_LEN}).`,
    );
  }
  return customId;
}

export function parseProposalCustomId(
  customId: string,
): { action: ProposalButtonAction; proposalId: string } | null {
  if (typeof customId !== 'string' || customId.length > DISCORD_CUSTOM_ID_MAX_LEN) {
    return null;
  }
  const parts = customId.split(':');
  if (parts.length !== 3 || parts[0] !== PROPOSAL_CUSTOM_ID_PREFIX) {
    return null;
  }
  const action = parts[1] as ProposalButtonAction;
  const proposalId = parts[2].trim();
  if (!VALID_PROPOSAL_ACTIONS.has(action) || !proposalId) {
    return null;
  }
  return { action, proposalId };
}

export function buildSkillProposalCardPayload(input: SkillProposalCardInput): DiscordMessagePayload {
  const tagsLine = input.tags && input.tags.length > 0
    ? input.tags.slice(0, 10).map((t) => `\`${t}\``).join(', ')
    : input.topicTag
      ? `\`${input.topicTag}\``
      : 'không có';
  const lessonsLine = input.sourceLessonIds && input.sourceLessonIds.length > 0
    ? input.sourceLessonIds.slice(0, 8).map((id) => `\`${id}\``).join(', ')
    : 'không có';
  const checklistLine = input.checklistPassed
    ? 'PASS'
    : `FAIL (${(input.checklistIssues ?? []).slice(0, 2).join('; ') || 'có lỗi định dạng/bảo mật'})`;

  const reviewState = input.reviewState ?? (input.aiReview ? 'done' : 'idle');
  const aiReview = input.aiReview ?? null;
  const staticImpact = input.staticImpact ?? null;
  const hasValidPartial = Boolean(aiReview?.partialSkillMarkdown && aiReview.partialSkillMarkdown.trim());

  const recLabel = aiReview
    ? aiReview.recommendationLabelVi
    : staticImpact
      ? `(tĩnh) ${staticImpact.recommendationLabelVi}`
      : 'Chưa thẩm định';

  const descParts = [input.description.trim()];
  if (reviewState === 'running') {
    descParts.push('⏳ **Đang nhờ Antigravity thẩm định ảnh hưởng bằng tiếng Việt...**');
  } else if (reviewState === 'error' && input.reviewError) {
    descParts.push(`⚠️ **Lỗi thẩm định:** ${truncate(input.reviewError, 260)}`);
  }

  const fields: DiscordEmbedField[] = [
    { name: 'Mã đề xuất', value: truncate(input.proposalId, 100), inline: true },
    { name: 'Kiểm tra an toàn', value: truncate(checklistLine, 120), inline: true },
    { name: 'Khuyến nghị', value: truncate(recLabel, 120), inline: true },
  ];

  if (staticImpact) {
    const impactLines: string[] = [
      `Skills Hub: **${staticImpact.hubSkillCount}/${staticImpact.hubMaxSkills}** (~${staticImpact.hubUsedChars}/${staticImpact.hubMaxChars} ký tự, +~${staticImpact.estimatedPromptDeltaChars} nếu cài)`,
    ];
    if (staticImpact.overlappingSkills.length > 0) {
      impactLines.push(
        `Gần/trùng: ${staticImpact.overlappingSkills.slice(0, 3).map((s) => `\`${s.slug}\``).join(', ')}`,
      );
    } else {
      impactLines.push('Trùng lặp: Không trùng trực tiếp skill đang cài');
    }
    if (staticImpact.matchedProjects.length > 0) {
      impactLines.push(
        `Project khớp: ${staticImpact.matchedProjects.slice(0, 3).map((p) => `**${p.name}**`).join(', ')}`,
      );
    }
    if (staticImpact.riskWarnings.length > 0) {
      impactLines.push(...staticImpact.riskWarnings.slice(0, 3).map((w) => `⚠️ ${w}`));
    }
    fields.push({ name: 'Ảnh hưởng hệ thống', value: truncate(impactLines.join('\n'), 900) });
  }

  if (aiReview) {
    const aiLines: string[] = [
      `**Tác động:** ${aiReview.impactSummaryVi}`,
      `**Lý do:** ${aiReview.reasonVi}`,
    ];
    if (aiReview.keepPartsVi.length > 0) {
      aiLines.push(`**Nên giữ:** ${aiReview.keepPartsVi.slice(0, 3).join('; ')}`);
    }
    if (aiReview.dropPartsVi.length > 0) {
      aiLines.push(`**Nên bỏ:** ${aiReview.dropPartsVi.slice(0, 3).join('; ')}`);
    }
    if (aiReview.targetProject) {
      aiLines.push(`**Project đề xuất:** \`${aiReview.targetProject}\``);
    }
    if (aiReview.projectIdeasVi.length > 0) {
      aiLines.push(`**Ý tưởng gộp:** ${aiReview.projectIdeasVi.slice(0, 3).join('; ')}`);
    }
    if (hasValidPartial) {
      aiLines.push('✂️ **Đã sẵn sàng bản rút gọn tiếng Việt** — bấm **Cài 1 phần** để dùng.');
    } else if (aiReview.partialValidationWarning) {
      aiLines.push(`⚠️ ${aiReview.partialValidationWarning}`);
    }
    fields.push({
      name: 'Thẩm định của Antigravity (Tiếng Việt)',
      value: truncate(aiLines.join('\n'), 980),
    });
  }

  fields.push({
    name: 'Chủ đề / Bài học nguồn',
    value: truncate(`Tags: ${tagsLine}\nNguồn: ${lessonsLine}`, 500),
  });

  const previewSource = hasValidPartial ? aiReview!.partialSkillMarkdown! : input.previewMarkdown;
  const previewLabel = hasValidPartial ? 'Xem trước bản rút gọn (1 phần)' : 'Xem trước (SKILL.md)';
  const safePreview = redactSecrets(previewSource.replace(/```/g, "'''").trim());
  const previewBody = truncate(safePreview, 650);
  fields.push({
    name: previewLabel,
    value: `\`\`\`md\n${previewBody}\n\`\`\``,
  });

  const color = !input.checklistPassed
    ? COLOR_PAUSED
    : aiReview?.recommendation === 'reject'
      ? COLOR_REJECTED
      : aiReview?.recommendation === 'install_full'
        ? COLOR_LOW
        : reviewState === 'running'
          ? COLOR_QUEUED
          : COLOR_RUNNING;

  const reviewLabel = reviewState === 'running'
    ? 'Đang thẩm định...'
    : aiReview
      ? 'Thẩm định lại'
      : 'Thẩm định';

  return {
    embeds: [
      {
        title: truncate(`[ĐỀ XUẤT SKILL] ${input.slug}`, 250),
        description: truncate(descParts.join('\n\n'), 1000),
        color,
        fields,
        footer: {
          text: truncate(
            `Mã: ${input.proposalId} • Không chặn task đang chạy`,
            DISCORD_EMBED_FOOTER_MAX_LEN,
          ),
        },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 1,
            label: reviewLabel,
            custom_id: buildProposalCustomId('review', input.proposalId),
            disabled: reviewState === 'running',
          },
          {
            type: 2,
            style: 3,
            label: 'Cài toàn bộ',
            custom_id: buildProposalCustomId('approve', input.proposalId),
          },
          {
            type: 2,
            style: 3,
            label: 'Cài 1 phần',
            custom_id: buildProposalCustomId('partial', input.proposalId),
            disabled: !hasValidPartial,
          },
          {
            type: 2,
            style: 2,
            label: 'Gộp project',
            custom_id: buildProposalCustomId('merge', input.proposalId),
          },
          {
            type: 2,
            style: 4,
            label: 'Bỏ qua',
            custom_id: buildProposalCustomId('reject', input.proposalId),
          },
        ],
      },
    ],
  };
}

export function buildProposalResolvedCardUpdate(input: {
  proposalId: string;
  title: string;
  decision: ProposalResolvedDecision;
  decidedBy: string;
  note?: string;
}): DiscordMessagePayload {
  const badgeMap: Record<ProposalResolvedDecision, string> = {
    approved: 'ĐÃ CÀI TOÀN BỘ',
    partial_approved: 'ĐÃ CÀI 1 PHẦN',
    merged: 'ĐÃ GỘP PROJECT',
    idea_merged: 'ĐÃ LẬP PLAN Ý TƯỞNG',
    benchmark_planned: 'ĐÃ LẬP PLAN TEST / BENCHMARK',
    implementing: 'ĐANG TRIỂN KHAI WORKTREE',
    confirmed: 'ĐÃ CHỐT BRANCH WORKTREE',
    cleaned: 'ĐÃ HỦY & DỌN SẠCH',
    rejected: 'ĐÃ BỎ QUA',
    task_created: 'ĐÃ TẠO TASK KHẢO SÁT',
    skill_staged: 'ĐÃ TẠO SKILL CANDIDATE',
  };
  const colorMap: Record<ProposalResolvedDecision, number> = {
    approved: COLOR_LOW,
    partial_approved: COLOR_LOW,
    merged: COLOR_RESOLVED,
    idea_merged: COLOR_RESOLVED,
    benchmark_planned: COLOR_RESOLVED,
    implementing: COLOR_RUNNING,
    confirmed: COLOR_LOW,
    cleaned: COLOR_EXPIRED,
    rejected: COLOR_REJECTED,
    task_created: COLOR_RESOLVED,
    skill_staged: COLOR_LOW,
  };
  const badge = badgeMap[input.decision];
  const color = colorMap[input.decision];
  const baseDesc = `Quyết định: **${badge}** bởi <@${input.decidedBy}>`;
  const description = input.note
    ? truncate(`${baseDesc}\n${input.note}`, 1000)
    : truncate(baseDesc, 1000);

  return {
    embeds: [
      {
        title: truncate(`[${badge}] ${input.title}`, 250),
        description,
        color,
        fields: [
          { name: 'Mã đề xuất', value: truncate(input.proposalId, 100), inline: true },
          { name: 'Trạng thái', value: badge, inline: true },
          { name: 'Người duyệt', value: truncate(input.decidedBy, 60), inline: true },
        ],
        footer: {
          text: truncate(
            `Mã: ${input.proposalId} • Không chặn task đang chạy`,
            DISCORD_EMBED_FOOTER_MAX_LEN,
          ),
        },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 1,
            label: 'Thẩm định',
            custom_id: buildProposalCustomId('review', input.proposalId),
            disabled: true,
          },
          {
            type: 2,
            style: 3,
            label: 'Cài toàn bộ',
            custom_id: buildProposalCustomId('approve', input.proposalId),
            disabled: true,
          },
          {
            type: 2,
            style: 3,
            label: 'Cài 1 phần',
            custom_id: buildProposalCustomId('partial', input.proposalId),
            disabled: true,
          },
          {
            type: 2,
            style: 2,
            label: 'Gộp project',
            custom_id: buildProposalCustomId('merge', input.proposalId),
            disabled: true,
          },
          {
            type: 2,
            style: 4,
            label: 'Bỏ qua',
            custom_id: buildProposalCustomId('reject', input.proposalId),
            disabled: true,
          },
        ],
      },
    ],
  };
}

export function buildHotRepoProposalCardPayload(input: HotRepoProposalCardInput): DiscordMessagePayload {
  const safeUrl = input.htmlUrl.startsWith('https://github.com/')
    ? input.htmlUrl
    : `https://github.com/${input.repoFullName}`;
  const starsText = `${Math.max(0, Math.floor(input.stars)).toLocaleString('en-US')}★`;
  const forksText = `${Math.max(0, Math.floor(input.forks)).toLocaleString('en-US')} forks`;
  const langText = input.language?.trim() || 'Đa ngôn ngữ';
  const licenseText = input.license?.trim() || 'Chưa rõ';
  const profilesText = input.matchedProfiles.length > 0
    ? input.matchedProfiles.map((p) => `\`${p}\``).join(', ')
    : 'radar';
  const signalsText = input.signals.length > 0
    ? input.signals.slice(0, 8).map((s) => `\`${s}\``).join(', ')
    : 'không có';
  const learningsText = input.learnings.length > 0
    ? input.learnings.slice(0, 4).map((l) => `• ${l}`).join('\n')
    : '• Cần đọc thêm README để rút ra điểm đáng học.';
  const safetyText = input.safetyPassed
    ? 'PASS — Chỉ đọc, 0 tự động cài/sửa'
    : `CẢNH BÁO — ${((input.safetyWarnings ?? []).slice(0, 2).join('; ')) || 'Đã lọc nội dung đáng ngờ'}`;

  return {
    embeds: [
      {
        title: truncate(`[Hot-Repo Radar] ${input.repoFullName}`, 250),
        description: truncate(
          `${input.whyItMatters}\n\n🔗 ${safeUrl}${input.description ? `\n${input.description}` : ''}`,
          1000,
        ),
        color: input.safetyPassed ? COLOR_RUNNING : COLOR_PAUSED,
        fields: [
          { name: 'Chỉ số', value: truncate(`${starsText} • ${forksText}\nNgôn ngữ: **${langText}**\nLicense: **${licenseText}**`, 240), inline: true },
          { name: 'Chủ đề khớp', value: truncate(profilesText, 240), inline: true },
          { name: 'An toàn', value: truncate(safetyText, 260), inline: true },
          { name: 'Điểm đáng học', value: truncate(learningsText, 950) },
          { name: 'Tín hiệu kỹ thuật', value: truncate(signalsText, 400), inline: true },
          { name: 'Slug gợi ý', value: truncate(`\`${input.suggestedSkillSlug}\``, 120), inline: true },
          { name: 'Mã đề xuất', value: truncate(input.proposalId, 100), inline: true },
        ],
        footer: {
          text: truncate(
            `Mã: ${input.proposalId} • Radar chỉ đọc — Cần xác nhận thủ công • Chat trực tiếp trong thread (/new để reset)`,
            DISCORD_EMBED_FOOTER_MAX_LEN,
          ),
        },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 1,
            label: '🔍 Khảo sát code (Sandbox)',
            custom_id: buildProposalCustomId('task', input.proposalId),
          },
          {
            type: 2,
            style: 3,
            label: '🧩 Tạo Skill',
            custom_id: buildProposalCustomId('skill', input.proposalId),
          },
          {
            type: 2,
            style: 4,
            label: '✖ Bỏ qua',
            custom_id: buildProposalCustomId('reject', input.proposalId),
          },
        ],
      },
    ],
  };
}

function buildHotRepoProjectSelectRow(
  proposalId: string,
  projects: readonly HotRepoProjectOption[] | undefined,
  selectedProjectId: string | null | undefined,
  disabled = false,
): { type: 1; components: [DiscordSelectMenuComponent] } {
  const options: DiscordSelectMenuOption[] = [
    {
      label: 'Tự động theo báo cáo',
      value: '__auto__',
      description: 'Bot tự chọn project phù hợp nhất',
      default: !selectedProjectId,
    },
  ];
  for (const p of (projects ?? []).slice(0, 24)) {
    options.push({
      label: truncate(p.name, 90),
      value: truncate(p.id, 100),
      ...(p.workdir ? { description: truncate(p.workdir, 95) } : {}),
      default: selectedProjectId === p.id,
    });
  }
  return {
    type: 1,
    components: [
      {
        type: 3,
        custom_id: buildProposalCustomId('select_project', proposalId),
        placeholder: 'Chọn project đích để lập Plan / Test...',
        min_values: 1,
        max_values: 1,
        ...(disabled ? { disabled: true } : {}),
        options,
      },
    ],
  };
}

export function buildHotRepoFollowupCardPayload(input: HotRepoFollowupCardInput): DiscordMessagePayload {
  const safeUrl = input.repoUrl.startsWith('https://github.com/')
    ? input.repoUrl
    : `https://github.com/${input.repoFullName}`;
  const sandboxNote = input.sandboxUsed
    ? ' (đã đọc mã nguồn thật trong **Sandbox 1 chỉ-đọc**)'
    : ' (chỉ đọc từ tóm tắt metadata)';
  const descLines = [
    `Đã hoàn tất khảo sát (\`${input.taskId}\`, mode=plan)${sandboxNote} cho **${input.repoFullName}**.`,
    `🔗 ${safeUrl}`,
    '',
    'Chọn project đích ở menu bên dưới, sau đó chọn bước tiếp theo:',
  ];
  if (input.summaryPreview?.trim()) {
    descLines.push('', truncate(input.summaryPreview.trim(), 550));
  }
  const fields: DiscordEmbedField[] = [
    { name: 'Task khảo sát', value: truncate(`\`${input.taskId}\``, 100), inline: true },
    { name: 'Mã đề xuất', value: truncate(input.proposalId, 100), inline: true },
  ];
  if (input.selectedProjectId) {
    const matched = input.projects?.find((p) => p.id === input.selectedProjectId);
    fields.push({
      name: 'Project đích',
      value: truncate(matched ? `**${matched.name}**` : `\`${input.selectedProjectId}\``, 120),
      inline: true,
    });
  } else {
    fields.push({ name: 'Project đích', value: 'Tự động theo báo cáo', inline: true });
  }
  if (input.suggestedSkillSlug?.trim()) {
    fields.push({ name: 'Slug gợi ý', value: truncate(`\`${input.suggestedSkillSlug.trim()}\``, 120), inline: true });
  }

  return {
    embeds: [
      {
        title: truncate(`[Hot-Repo Radar — Bước 2/4: Chọn hướng] ${input.repoFullName}`, 250),
        description: truncate(descLines.join('\n'), 1000),
        color: COLOR_LOW,
        fields,
        footer: {
          text: truncate(
            `Mã: ${input.proposalId} • Radar v2 (Dual-Sandbox) — Bước 2/4 • Chat trực tiếp trong thread (/new để reset)`,
            DISCORD_EMBED_FOOTER_MAX_LEN,
          ),
        },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      buildHotRepoProjectSelectRow(input.proposalId, input.projects, input.selectedProjectId, false),
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 1,
            label: '💡 Plan: Mượn ý tưởng',
            custom_id: buildProposalCustomId('idea', input.proposalId),
          },
          {
            type: 2,
            style: 1,
            label: '🧪 Plan: Test / Benchmark',
            custom_id: buildProposalCustomId('benchmark', input.proposalId),
          },
          {
            type: 2,
            style: 3,
            label: '🧩 Tạo Skill Candidate',
            custom_id: buildProposalCustomId('skill', input.proposalId),
          },
          {
            type: 2,
            style: 4,
            label: '✖ Đóng',
            custom_id: buildProposalCustomId('reject', input.proposalId),
          },
        ],
      },
    ],
  };
}

export function buildHotRepoPlanReadyCardPayload(input: HotRepoPlanReadyCardInput): DiscordMessagePayload {
  const safeUrl = input.repoUrl.startsWith('https://github.com/')
    ? input.repoUrl
    : `https://github.com/${input.repoFullName}`;
  const kindLabel = input.planKind === 'benchmark' ? 'Test / Benchmark cô lập' : 'Mượn ý tưởng (1–2 pattern)';
  const descLines = [
    `Đã hoàn tất bản Plan (\`${input.planTaskId}\`, mode=plan) cho **${input.targetProjectName}**.`,
    `🔗 ${safeUrl}`,
    '',
    'Bấm **🚀 Triển khai (Worktree)** để tạo nhánh git cô lập (**Sandbox 2**), viết code & chạy test tự động (không đụng `main`).',
  ];
  if (input.summaryPreview?.trim()) {
    descLines.push('', truncate(input.summaryPreview.trim(), 500));
  }

  return {
    embeds: [
      {
        title: truncate(`[Hot-Repo Radar — Bước 3/4: Sẵn sàng triển khai] ${input.repoFullName}`, 250),
        description: truncate(descLines.join('\n'), 1000),
        color: COLOR_RESOLVED,
        fields: [
          { name: 'Project đích', value: truncate(`**${input.targetProjectName}**`, 120), inline: true },
          { name: 'Loại Plan', value: kindLabel, inline: true },
          { name: 'Task Plan', value: truncate(`\`${input.planTaskId}\``, 100), inline: true },
          { name: 'Mã đề xuất', value: truncate(input.proposalId, 100), inline: true },
        ],
        footer: {
          text: truncate(
            `Mã: ${input.proposalId} • Radar v2 (Dual-Sandbox) — Bước 3/4 • Chat trực tiếp trong thread (/new để reset)`,
            DISCORD_EMBED_FOOTER_MAX_LEN,
          ),
        },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label: '🚀 Triển khai (Worktree)',
            custom_id: buildProposalCustomId('implement', input.proposalId),
          },
          {
            type: 2,
            style: 1,
            label: '🔁 Lập lại Plan',
            custom_id: buildProposalCustomId('replan', input.proposalId),
          },
          {
            type: 2,
            style: 2,
            label: '🧩 Lưu thành Skill',
            custom_id: buildProposalCustomId('skill', input.proposalId),
          },
          {
            type: 2,
            style: 4,
            label: '✖ Đóng',
            custom_id: buildProposalCustomId('reject', input.proposalId),
          },
        ],
      },
    ],
  };
}

export function buildHotRepoWorktreeReviewCardPayload(input: HotRepoWorktreeReviewCardInput): DiscordMessagePayload {
  const safeUrl = input.repoUrl.startsWith('https://github.com/')
    ? input.repoUrl
    : `https://github.com/${input.repoFullName}`;
  const descLines = [
    `Đã chạy xong task triển khai/test (\`${input.implTaskId}\`) trên **Worktree cô lập** của **${input.targetProjectName}**.`,
    `🔗 ${safeUrl}`,
  ];
  if (input.summaryPreview?.trim()) {
    descLines.push('', truncate(input.summaryPreview.trim(), 500));
  }
  const fields: DiscordEmbedField[] = [
    { name: 'Project đích', value: truncate(`**${input.targetProjectName}**`, 120), inline: true },
    { name: 'Task triển khai', value: truncate(`\`${input.implTaskId}\``, 100), inline: true },
    { name: 'Mã đề xuất', value: truncate(input.proposalId, 100), inline: true },
  ];
  appendWorktreeEmbedFields(fields, input.worktree);

  return {
    embeds: [
      {
        title: truncate(`[Hot-Repo Radar — Bước 4/4: Review Worktree] ${input.repoFullName}`, 250),
        description: truncate(descLines.join('\n'), 1000),
        color: COLOR_LOW,
        fields,
        footer: {
          text: truncate(
            `Mã: ${input.proposalId} • Radar v2 (Dual-Sandbox) — Bước 4/4 • Chat trực tiếp trong thread (/new để reset)`,
            DISCORD_EMBED_FOOTER_MAX_LEN,
          ),
        },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label: '✅ Chốt (Giữ branch để merge)',
            custom_id: buildProposalCustomId('confirm_done', input.proposalId),
          },
          {
            type: 2,
            style: 4,
            label: '🧹 Hủy & Dọn sạch',
            custom_id: buildProposalCustomId('cleanup_worktree', input.proposalId),
          },
        ],
      },
    ],
  };
}

export function buildHotRepoResolvedCardUpdate(input: {
  proposalId: string;
  title: string;
  repoUrl?: string;
  decision:
    | 'task_created'
    | 'skill_staged'
    | 'idea_merged'
    | 'benchmark_planned'
    | 'merged'
    | 'implementing'
    | 'confirmed'
    | 'cleaned'
    | 'rejected';
  decidedBy: string;
  note?: string;
  mode?: 'initial' | 'followup' | 'plan_ready' | 'worktree_review';
}): DiscordMessagePayload {
  const badgeMap: Record<
    | 'task_created'
    | 'skill_staged'
    | 'idea_merged'
    | 'benchmark_planned'
    | 'merged'
    | 'implementing'
    | 'confirmed'
    | 'cleaned'
    | 'rejected',
    string
  > = {
    task_created: 'ĐÃ TẠO TASK KHẢO SÁT',
    skill_staged: 'ĐÃ TẠO SKILL CANDIDATE',
    idea_merged: 'ĐÃ LẬP PLAN Ý TƯỞNG',
    benchmark_planned: 'ĐÃ LẬP PLAN TEST / BENCHMARK',
    merged: 'ĐÃ TẠO TASK GỘP PROJECT',
    implementing: 'ĐANG TRIỂN KHAI WORKTREE',
    confirmed: 'ĐÃ CHỐT BRANCH WORKTREE',
    cleaned: 'ĐÃ HỦY & DỌN SẠCH',
    rejected: 'ĐÃ BỎ QUA',
  };
  const colorMap: Record<
    | 'task_created'
    | 'skill_staged'
    | 'idea_merged'
    | 'benchmark_planned'
    | 'merged'
    | 'implementing'
    | 'confirmed'
    | 'cleaned'
    | 'rejected',
    number
  > = {
    task_created: COLOR_RESOLVED,
    skill_staged: COLOR_LOW,
    idea_merged: COLOR_RESOLVED,
    benchmark_planned: COLOR_RESOLVED,
    merged: COLOR_RESOLVED,
    implementing: COLOR_RUNNING,
    confirmed: COLOR_LOW,
    cleaned: COLOR_EXPIRED,
    rejected: COLOR_REJECTED,
  };
  const badge = badgeMap[input.decision];
  const color = colorMap[input.decision];
  const parts = [`Quyết định: **${badge}** bởi <@${input.decidedBy}>`];
  if (input.repoUrl) parts.push(`🔗 ${input.repoUrl}`);
  if (input.note) parts.push(input.note);

  let disabledButtons: DiscordButtonComponent[];
  if (input.mode === 'followup') {
    disabledButtons = [
      {
        type: 2,
        style: 1,
        label: '💡 Plan: Mượn ý tưởng',
        custom_id: buildProposalCustomId('idea', input.proposalId),
        disabled: true,
      },
      {
        type: 2,
        style: 1,
        label: '🧪 Plan: Test / Benchmark',
        custom_id: buildProposalCustomId('benchmark', input.proposalId),
        disabled: true,
      },
      {
        type: 2,
        style: 3,
        label: '🧩 Tạo Skill Candidate',
        custom_id: buildProposalCustomId('skill', input.proposalId),
        disabled: true,
      },
      {
        type: 2,
        style: 4,
        label: '✖ Đóng',
        custom_id: buildProposalCustomId('reject', input.proposalId),
        disabled: true,
      },
    ];
  } else if (input.mode === 'plan_ready') {
    disabledButtons = [
      {
        type: 2,
        style: 3,
        label: '🚀 Triển khai (Worktree)',
        custom_id: buildProposalCustomId('implement', input.proposalId),
        disabled: true,
      },
      {
        type: 2,
        style: 1,
        label: '🔁 Lập lại Plan',
        custom_id: buildProposalCustomId('replan', input.proposalId),
        disabled: true,
      },
      {
        type: 2,
        style: 2,
        label: '🧩 Lưu thành Skill',
        custom_id: buildProposalCustomId('skill', input.proposalId),
        disabled: true,
      },
      {
        type: 2,
        style: 4,
        label: '✖ Đóng',
        custom_id: buildProposalCustomId('reject', input.proposalId),
        disabled: true,
      },
    ];
  } else if (input.mode === 'worktree_review') {
    disabledButtons = [
      {
        type: 2,
        style: 3,
        label: '✅ Chốt (Giữ branch để merge)',
        custom_id: buildProposalCustomId('confirm_done', input.proposalId),
        disabled: true,
      },
      {
        type: 2,
        style: 4,
        label: '🧹 Hủy & Dọn sạch',
        custom_id: buildProposalCustomId('cleanup_worktree', input.proposalId),
        disabled: true,
      },
    ];
  } else {
    disabledButtons = [
      {
        type: 2,
        style: 1,
        label: '🔍 Khảo sát code (Sandbox)',
        custom_id: buildProposalCustomId('task', input.proposalId),
        disabled: true,
      },
      {
        type: 2,
        style: 3,
        label: '🧩 Tạo Skill',
        custom_id: buildProposalCustomId('skill', input.proposalId),
        disabled: true,
      },
      {
        type: 2,
        style: 4,
        label: '✖ Bỏ qua',
        custom_id: buildProposalCustomId('reject', input.proposalId),
        disabled: true,
      },
    ];
  }

  return {
    embeds: [
      {
        title: truncate(`[${badge}] ${input.title}`, 250),
        description: truncate(parts.join('\n'), 1000),
        color,
        fields: [
          { name: 'Mã đề xuất', value: truncate(input.proposalId, 100), inline: true },
          { name: 'Trạng thái', value: badge, inline: true },
          { name: 'Người duyệt', value: truncate(input.decidedBy, 60), inline: true },
        ],
        footer: {
          text: truncate(
            `Mã: ${input.proposalId} • Hot-Repo Radar v2 (Dual-Sandbox)`,
            DISCORD_EMBED_FOOTER_MAX_LEN,
          ),
        },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: disabledButtons,
      },
    ],
  };
}

export function buildTaskProgressCardPayload(input: TaskProgressCardInput): DiscordMessagePayload {
  const badge = input.status.toUpperCase();
  const fields: DiscordEmbedField[] = [
    { name: 'Task ID', value: truncate(input.taskId, 100), inline: true },
    { name: 'Status', value: badge, inline: true },
  ];
  if (input.runId) {
    fields.push({ name: 'Run ID', value: truncate(input.runId, 100), inline: true });
  }
  if (typeof input.elapsedSec === 'number' && Number.isFinite(input.elapsedSec) && input.elapsedSec >= 0) {
    fields.push({ name: 'Elapsed', value: `${Math.floor(input.elapsedSec)}s`, inline: true });
  }
  const defaultDetail = input.status === 'queued'
    ? 'Queued and waiting for single-flight runner...'
    : 'Task is running...';

  return {
    embeds: [
      {
        title: truncate(`[TASK ${badge}] ${input.title}`, 250),
        description: truncate(input.detail ?? defaultDetail, 1000),
        color: input.status === 'running' ? COLOR_RUNNING : COLOR_QUEUED,
        fields,
        footer: { text: truncate(`Task ID: ${input.taskId}`, DISCORD_EMBED_FOOTER_MAX_LEN) },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 4,
            label: 'Stop',
            custom_id: buildTaskStopCustomId(input.taskId),
          },
        ],
      },
    ],
  };
}

function appendWorktreeEmbedFields(
  fields: DiscordEmbedField[],
  wt?: WorktreeCardSummary,
): void {
  if (!wt) return;
  const untrackedNote = wt.untrackedCount && wt.untrackedCount > 0
    ? `, untracked=${wt.untrackedCount}`
    : '';
  fields.push(
    { name: 'Worktree Branch', value: truncate(`\`${wt.branch}\``, 200), inline: true },
    {
      name: 'Worktree State',
      value: `${wt.dirty ? 'dirty' : 'clean'} (ahead=${wt.aheadCommits}${untrackedNote})`,
      inline: true,
    },
    {
      name: 'Diff (--stat)',
      value: `\`\`\`text\n${truncate((wt.diffStat || '').replace(/```/g, "'''").trim() || 'No local diff.', 580)}\n\`\`\``,
    },
  );
}

export function buildTaskProgressFinishedPayload(
  input: TaskProgressFinishedInput,
): DiscordMessagePayload {
  const badge = input.status.toUpperCase();
  const color = input.status === 'completed'
    ? COLOR_LOW
    : input.status === 'waiting_hitl'
      ? COLOR_PAUSED
      : input.status === 'failed'
        ? COLOR_HIGH
        : COLOR_EXPIRED;

  const fields: DiscordEmbedField[] = [
    { name: 'Task ID', value: truncate(input.taskId, 100), inline: true },
    { name: 'Status', value: badge, inline: true },
  ];
  if (input.runId) {
    fields.push({ name: 'Run ID', value: truncate(input.runId, 100), inline: true });
  }
  if (input.actor) {
    fields.push({ name: 'Actor', value: truncate(input.actor, 60), inline: true });
  }
  appendWorktreeEmbedFields(fields, input.worktree);

  return {
    embeds: [
      {
        title: truncate(`[TASK ${badge}] ${input.title}`, 250),
        description: truncate(input.summary ?? `Task finished with status: ${input.status}.`, 1000),
        color,
        fields,
        footer: { text: truncate(`Task ID: ${input.taskId}`, DISCORD_EMBED_FOOTER_MAX_LEN) },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 4,
            label: 'Stop',
            custom_id: buildTaskStopCustomId(input.taskId),
            disabled: true,
          },
        ],
      },
    ],
  };
}

export function buildHandoffCardPayload(input: HandoffCardInput): DiscordMessagePayload {
  const reasonText = input.reasons.length > 0
    ? input.reasons.map((r) => `- ${r}`).join('\n')
    : 'No policy flags';

  const fields: DiscordEmbedField[] = [
    { name: 'Run ID', value: truncate(input.runId, 100), inline: true },
    { name: 'Verify', value: truncate(input.verifyStatus, 40), inline: true },
    { name: 'Errors', value: String(input.consecutiveErrors), inline: true },
    { name: 'Reasons', value: truncate(reasonText, 1000) },
  ];
  appendWorktreeEmbedFields(fields, input.worktree);

  return {
    embeds: [
      {
        title: truncate(`[HITL ${input.riskLevel}] ${input.taskTitle}`, 250),
        description: truncate(input.summary, 1000),
        color: input.riskLevel === 'HIGH' ? COLOR_HIGH : COLOR_LOW,
        fields,
        footer: { text: truncate(`HITL ID: ${input.hitlId}`, DISCORD_EMBED_FOOTER_MAX_LEN) },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label: 'Approve',
            custom_id: buildHitlCustomId('approve', input.hitlId),
          },
          {
            type: 2,
            style: 4,
            label: 'Reject',
            custom_id: buildHitlCustomId('reject', input.hitlId),
          },
          {
            type: 2,
            style: 2,
            label: 'Pause',
            custom_id: buildHitlCustomId('pause', input.hitlId),
          },
        ],
      },
    ],
  };
}

export function buildResolvedCardUpdate(input: {
  hitlId: string;
  decision: 'approved' | 'rejected' | 'paused' | 'expired';
  decidedBy: string;
  note?: string;
  originalEmbed?: PreservedEmbedInput;
}): DiscordMessagePayload {
  const color = input.decision === 'approved'
    ? COLOR_RESOLVED
    : input.decision === 'rejected'
      ? COLOR_REJECTED
      : input.decision === 'expired'
        ? COLOR_EXPIRED
        : COLOR_PAUSED;

  const badge = input.decision.toUpperCase();
  const baseDesc = input.decision === 'expired'
    ? `Decision: **${badge}** (by \`${input.decidedBy}\`)`
    : `Decision: **${badge}** by <@${input.decidedBy}>`;
  const decisionLine = input.note ? `${baseDesc}\n${input.note}` : baseDesc;

  const orig = input.originalEmbed;
  const origTitle = typeof orig?.title === 'string' ? orig.title.trim() : '';
  const cleanOrigTitle = origTitle.replace(/^\[HITL[^\]]*\]\s*/i, '').trim();
  const title = cleanOrigTitle
    ? truncate(`[HITL ${badge}] ${cleanOrigTitle}`, 250)
    : truncate(`[HITL ${badge}] ${input.hitlId}`, 250);

  const origDesc = typeof orig?.description === 'string' ? orig.description.trim() : '';
  const description = origDesc
    ? truncate(`${decisionLine}\n\n${origDesc}`, 3800)
    : truncate(decisionLine, 1000);

  const preservedFields: DiscordEmbedField[] = [];
  if (Array.isArray(orig?.fields)) {
    for (const f of orig.fields) {
      if (!f || typeof f.name !== 'string' || typeof f.value !== 'string') continue;
      const lower = f.name.trim().toLowerCase();
      if (!lower || lower === 'status' || lower === 'actor') continue;
      preservedFields.push({
        name: truncate(f.name, 256),
        value: truncate(f.value, 1024),
        ...(typeof f.inline === 'boolean' ? { inline: f.inline } : {}),
      });
      if (preservedFields.length >= 23) break;
    }
  }
  const fields: DiscordEmbedField[] = [
    ...preservedFields,
    { name: 'Status', value: badge, inline: true },
    { name: 'Actor', value: truncate(input.decidedBy, 60), inline: true },
  ];

  return {
    embeds: [
      {
        title,
        description,
        color,
        fields,
        footer: { text: truncate(`HITL ID: ${input.hitlId}`, DISCORD_EMBED_FOOTER_MAX_LEN) },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label: 'Approve',
            custom_id: buildHitlCustomId('approve', input.hitlId),
            disabled: true,
          },
          {
            type: 2,
            style: 4,
            label: 'Reject',
            custom_id: buildHitlCustomId('reject', input.hitlId),
            disabled: true,
          },
          {
            type: 2,
            style: 2,
            label: 'Pause',
            custom_id: buildHitlCustomId('pause', input.hitlId),
            disabled: true,
          },
        ],
      },
    ],
  };
}
