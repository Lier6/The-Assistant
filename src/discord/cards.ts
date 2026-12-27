import { redactSecrets } from '../policy/redact.ts';
import type { ClaudeProjectUsageRow, ClaudeUsageSummaryRow, ProjectUsageAnalytics, ThreadUsageAnalytics } from '../store/sqlite-store.ts';
import {
  SKILL_RECOMMENDATION_BUTTON_LABELS_VI,
  type AiSkillImpactReview,
  type StaticSkillImpactReport,
} from '../context/skill-impact.ts';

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
  tierLabel?: string;
  modelLabel?: string;
  modeLabel?: string;
}

export interface RunUsageItem {
  bucket: string;
  deltaPercent: number;
  remainingPercent?: number;
  /** Set for Claude Code steps: billed in tokens/USD, not in `agy` quota percent. */
  claude?: {
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    costUsd: number | null;
  };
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
  elapsedSec?: number;
  tierLabel?: string;
  modelLabel?: string;
  modeLabel?: string;
  phaseTrace?: readonly string[];
  worktree?: WorktreeCardSummary;
  runUsage?: readonly RunUsageItem[];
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
  comparedLocal?: boolean;
  projects?: readonly HotRepoProjectOption[];
  selectedProjectId?: string | null;
  runUsage?: readonly RunUsageItem[];
}

export interface HotRepoPlanReadyCardInput {
  proposalId: string;
  repoFullName: string;
  repoUrl: string;
  planTaskId: string;
  planKind: 'idea' | 'benchmark';
  targetProjectName: string;
  summaryPreview?: string;
  runUsage?: readonly RunUsageItem[];
}

export interface HotRepoWorktreeReviewCardInput {
  proposalId: string;
  repoFullName: string;
  repoUrl: string;
  implTaskId: string;
  targetProjectName: string;
  worktree?: WorktreeCardSummary;
  summaryPreview?: string;
  runUsage?: readonly RunUsageItem[];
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

function formatFileUriLabel(label: string, uri: string): string {
  const hashIdx = uri.indexOf('#');
  const rawAnchor = hashIdx >= 0 ? uri.slice(hashIdx + 1) : '';
  const lineMatch = /^L\d+(?:-L?\d+)?$/i.exec(rawAnchor);
  const cleanLabel = label.trim().replace(/`/g, '');
  if (!cleanLabel) {
    return formatBareFileUri(uri);
  }
  if (lineMatch && !/#L\d+/i.test(cleanLabel)) {
    return `\`${cleanLabel}#${lineMatch[0]}\``;
  }
  return `\`${cleanLabel}\``;
}

function formatBareFileUri(uri: string): string {
  const hashIdx = uri.indexOf('#');
  const pathPart = hashIdx >= 0 ? uri.slice(0, hashIdx) : uri;
  const rawAnchor = hashIdx >= 0 ? uri.slice(hashIdx + 1) : '';
  const stripped = pathPart.replace(/^file:\/\//i, '');
  const parts = stripped.split('/').filter(Boolean);
  const display = parts.length >= 2 ? parts.slice(-2).join('/') : (parts[0] ?? stripped);
  const lineMatch = /^L\d+(?:-L?\d+)?$/i.exec(rawAnchor);
  return `\`${display.replace(/`/g, '')}${lineMatch ? `#${lineMatch[0]}` : ''}\``;
}

function rewriteNonCodeFileLinks(segment: string): string {
  return segment
    .replace(/\[([^\]]+)\]\((file:\/\/\/[^)\s]+)\)/gi, (_m, label: string, uri: string) =>
      formatFileUriLabel(label, uri),
    )
    .replace(/<(file:\/\/\/[^>\s]+)>/gi, (_m, uri: string) => formatBareFileUri(uri));
}

/**
 * Converts `file:///` Markdown links (which Discord renders as raw text) into inline code,
 * while preserving fenced code blocks, inline code spans, and normal web URLs verbatim.
 */
export function sanitizeDiscordMarkdownLinks(rawText: string): string {
  if (!rawText || !/file:\/\//i.test(rawText)) return rawText;
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  let inFence = false;
  const out: string[] = [];

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    const parts = line.split(/(`[^`]*`)/g);
    out.push(
      parts
        .map((part, idx) => (idx % 2 === 1 ? part : rewriteNonCodeFileLinks(part)))
        .join(''),
    );
  }
  return out.join('\n');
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

export interface DiscordReplyMessage {
  content: string;
  /** Raw command without fences, so mobile "Copy Text" yields exactly the command. */
  copyOnly: boolean;
}

const COMMAND_FENCE_LANGS = new Set(['bash', 'sh', 'shell', 'zsh', 'powershell', 'ps1', 'cmd', 'bat']);

/**
 * Like splitDiscordMarkdown, but moves each command block into its own message.
 * Discord mobile can only copy a whole message, not a single code block.
 * Commands are shell-labelled fences, or unlabelled fences holding one line.
 * Commands too long for one message stay fenced in the surrounding text.
 */
export function splitDiscordReply(rawText: string, maxLen = 1900): DiscordReplyMessage[] {
  const limit = Math.max(100, Math.min(DISCORD_MESSAGE_CONTENT_MAX_LEN, Math.floor(maxLen)));
  const lines = redactSecrets(rawText.replace(/\r\n/g, '\n')).split('\n');
  const messages: DiscordReplyMessage[] = [];
  let prose: string[] = [];

  const flushProse = (): void => {
    for (const content of splitDiscordMarkdown(prose.join('\n'), limit)) {
      messages.push({ content, copyOnly: false });
    }
    prose = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const open = lines[i]!.match(/^([ \t]*)(`{3,})[ \t]*([^`]*)$/);
    if (!open) {
      prose.push(lines[i]!);
      continue;
    }
    const [, indent, ticks, info] = open;
    let end = i + 1;
    while (end < lines.length) {
      const close = lines[end]!.trim();
      if (close.startsWith(ticks!) && /^`+$/.test(close)) break;
      end += 1;
    }
    const body = lines
      .slice(i + 1, end)
      .map((line) => (line.startsWith(indent!) ? line.slice(indent!.length) : line));
    const command = body.join('\n').trim();
    const lang = info!.trim().split(/\s+/)[0]!.toLowerCase();
    const isCommand =
      end < lines.length &&
      command.length > 0 &&
      command.length <= limit &&
      (COMMAND_FENCE_LANGS.has(lang) || (lang === '' && !command.includes('\n')));
    if (isCommand) {
      flushProse();
      messages.push({ content: command, copyOnly: true });
    } else {
      prose.push(...lines.slice(i, end + 1));
    }
    i = end;
  }
  flushProse();
  return messages;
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
    ? (() => {
        const btn = SKILL_RECOMMENDATION_BUTTON_LABELS_VI[aiReview.recommendation];
        const hint = aiReview.recommendation === 'install_partial' && !hasValidPartial
          ? '→ Bấm **Thẩm định lại** để tạo bản rút gọn'
          : `→ Bấm **${btn}**`;
        return `${aiReview.recommendationLabelVi}\n${hint}`;
      })()
    : staticImpact
      ? (() => {
          const btn = SKILL_RECOMMENDATION_BUTTON_LABELS_VI[staticImpact.recommendation];
          const hint = staticImpact.recommendation === 'install_partial'
            ? '→ Bấm **Thẩm định** trước, rồi **Cài 1 phần**'
            : `→ Bấm **${btn}**`;
          return `(tĩnh) ${staticImpact.recommendationLabelVi}\n${hint}`;
        })()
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
            label: 'Gộp ý tưởng',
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
            label: 'Gộp ý tưởng',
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
  const sandboxNote = input.sandboxUsed && input.comparedLocal
    ? ' (đã đọc mã nguồn thật trong **Sandbox 1** và **đối chiếu mã nguồn project nội bộ**)'
    : input.sandboxUsed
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
  appendRunUsageField(fields, input.runUsage);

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

  const planFields: DiscordEmbedField[] = [
    { name: 'Project đích', value: truncate(`**${input.targetProjectName}**`, 120), inline: true },
    { name: 'Loại Plan', value: kindLabel, inline: true },
    { name: 'Task Plan', value: truncate(`\`${input.planTaskId}\``, 100), inline: true },
    { name: 'Mã đề xuất', value: truncate(input.proposalId, 100), inline: true },
  ];
  appendRunUsageField(planFields, input.runUsage);

  return {
    embeds: [
      {
        title: truncate(`[Hot-Repo Radar — Bước 3/4: Sẵn sàng triển khai] ${input.repoFullName}`, 250),
        description: truncate(descLines.join('\n'), 1000),
        color: COLOR_RESOLVED,
        fields: planFields,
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
  appendRunUsageField(fields, input.runUsage);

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

export function formatElapsedDuration(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function buildTaskProgressCardPayload(input: TaskProgressCardInput): DiscordMessagePayload {
  const badge = input.status.toUpperCase();
  const statusChip = input.status === 'running' ? '⚡ RUNNING' : '⏳ QUEUED';
  const fields: DiscordEmbedField[] = [
    { name: 'Task ID', value: truncate(`\`${input.taskId}\``, 100), inline: true },
    { name: 'Status', value: statusChip, inline: true },
  ];
  if (typeof input.elapsedSec === 'number' && Number.isFinite(input.elapsedSec) && input.elapsedSec >= 0) {
    fields.push({ name: 'Elapsed', value: formatElapsedDuration(input.elapsedSec), inline: true });
  }
  if (input.tierLabel?.trim()) {
    fields.push({ name: 'Load Tier', value: truncate(input.tierLabel.trim(), 120), inline: true });
  }
  if (input.modelLabel?.trim()) {
    fields.push({ name: 'Model / CLI', value: truncate(input.modelLabel.trim(), 140), inline: true });
  }
  if (input.modeLabel?.trim()) {
    fields.push({ name: 'Mode', value: truncate(input.modeLabel.trim(), 100), inline: true });
  }
  if (input.runId) {
    fields.push({ name: 'Run ID', value: truncate(`\`${input.runId}\``, 100), inline: true });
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
        footer: {
          text: truncate(
            `Task ID: ${input.taskId} • /stop hoặc bấm nút bên dưới để dừng an toàn`,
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
            style: 4,
            label: '⏹ Stop',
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

function formatClaudeCacheHitRate(u: {
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}): string {
  const denom = u.inputTokens + u.cacheReadTokens + u.cacheCreationTokens;
  if (u.cacheReadTokens <= 0 || denom <= 0) return '';
  const pct = Math.round((u.cacheReadTokens / denom) * 100);
  return ` • cache hit ${pct}%`;
}

function formatClaudeTokens(u: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number | null;
}): string {
  const k = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const cost = u.costUsd === null ? '' : ` • ~$${u.costUsd.toFixed(4)}`;
  return `in ${k(u.inputTokens)} / out ${k(u.outputTokens)} • cache đọc ${k(u.cacheReadTokens)} / ghi ${k(u.cacheCreationTokens)}${formatClaudeCacheHitRate(u)}${cost}`;
}

function summarizeClaudeRows(rows: readonly ClaudeUsageSummaryRow[]): {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number | null;
} {
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let costSum = 0;
  let hasCost = false;
  for (const row of rows) {
    calls += row.calls;
    inputTokens += row.inputTokens;
    outputTokens += row.outputTokens;
    cacheReadTokens += row.cacheReadTokens;
    cacheCreationTokens += row.cacheCreationTokens;
    if (typeof row.costUsd === 'number' && Number.isFinite(row.costUsd)) {
      costSum += row.costUsd;
      hasCost = true;
    }
  }
  return {
    calls,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    costUsd: hasCost ? costSum : null,
  };
}

function appendRunUsageField(
  fields: DiscordEmbedField[],
  runUsage?: readonly RunUsageItem[],
): void {
  if (!runUsage || runUsage.length === 0) return;
  const agyParts = runUsage
    .filter((item) => !item.claude)
    .slice(0, 6)
    .map((item) => {
      const safeBucket = redactSecrets(item.bucket);
      const deltaStr = item.deltaPercent > 0 ? `${item.deltaPercent.toFixed(2)}%` : '<0.01%';
      const remStr =
        typeof item.remainingPercent === 'number' && Number.isFinite(item.remainingPercent)
          ? ` (còn ${item.remainingPercent.toFixed(1)}%)`
          : '';
      return `\`${safeBucket}\`: **${deltaStr}** limit${remStr}`;
    });
  if (agyParts.length > 0) {
    fields.push({
      name: 'Usage (lượt này)',
      value: truncate(agyParts.join(' • '), 350),
      inline: false,
    });
  }
  const claudeLines = runUsage.flatMap((item) =>
    item.claude ? [`\`${redactSecrets(item.claude.model)}\`: ${formatClaudeTokens(item.claude)}`] : [],
  );
  if (claudeLines.length > 0) {
    fields.push({
      name: 'Usage Claude (lượt này)',
      value: truncate(claudeLines.slice(0, 6).join('\n'), 500),
      inline: false,
    });
  }
}

export function buildTaskProgressFinishedPayload(
  input: TaskProgressFinishedInput,
): DiscordMessagePayload {
  const badge = input.status.toUpperCase();
  const statusChip = input.status === 'completed'
    ? '✅ COMPLETED'
    : input.status === 'waiting_hitl'
      ? '🛡️ WAITING HITL'
      : input.status === 'failed'
        ? '❌ FAILED'
        : '⏹️ CANCELLED';
  const color = input.status === 'completed'
    ? COLOR_LOW
    : input.status === 'waiting_hitl'
      ? COLOR_PAUSED
      : input.status === 'failed'
        ? COLOR_HIGH
        : COLOR_EXPIRED;

  const fields: DiscordEmbedField[] = [
    { name: 'Task ID', value: truncate(`\`${input.taskId}\``, 100), inline: true },
    { name: 'Status', value: statusChip, inline: true },
  ];
  if (typeof input.elapsedSec === 'number' && Number.isFinite(input.elapsedSec) && input.elapsedSec >= 0) {
    fields.push({ name: 'Duration', value: formatElapsedDuration(input.elapsedSec), inline: true });
  }
  if (input.tierLabel?.trim()) {
    fields.push({ name: 'Load Tier', value: truncate(input.tierLabel.trim(), 120), inline: true });
  }
  if (input.modelLabel?.trim()) {
    fields.push({ name: 'Model / CLI', value: truncate(input.modelLabel.trim(), 140), inline: true });
  }
  if (input.modeLabel?.trim()) {
    fields.push({ name: 'Mode', value: truncate(input.modeLabel.trim(), 100), inline: true });
  }
  if (input.phaseTrace && input.phaseTrace.length > 0) {
    fields.push({
      name: 'Load Split Phases',
      value: truncate(input.phaseTrace.map((p) => `\`${p}\``).join(' → '), 300),
    });
  }
  if (input.runId) {
    fields.push({ name: 'Run ID', value: truncate(`\`${input.runId}\``, 100), inline: true });
  }
  if (input.actor) {
    fields.push({ name: 'Actor', value: truncate(input.actor, 60), inline: true });
  }
  appendWorktreeEmbedFields(fields, input.worktree);
  appendRunUsageField(fields, input.runUsage);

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
            label: '⏹ Stop',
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
        title: truncate(
          `[HITL ${input.riskLevel}] ${input.taskTitle.split('[DISCORD_IMAGE_ATTACHMENTS]')[0]!.trim() || 'Task'}`,
          250,
        ),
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

export function renderQuotaBar(remainingPercent: number, slots = 10): string {
  const clamped = Math.max(0, Math.min(100, remainingPercent));
  const filled = Math.round((clamped / 100) * slots);
  return `${'▰'.repeat(filled)}${'▱'.repeat(Math.max(0, slots - filled))}`;
}

export function buildHelpEmbed(topic?: string, brandLabel = 'the Assistant'): Record<string, unknown> {
  const norm = (topic ?? 'overview').trim().toLowerCase() || 'overview';

  if (norm === 'routing') {
    return {
      title: `🧠 Phân vai trò • Bậc tải • Chia tải (${brandLabel})`,
      description:
        'Pipeline 2 chiều (**Vai trò tác vụ × Bậc tải**) tối ưu quota, tốc độ & đúng chuyên môn từng model:',
      color: COLOR_RUNNING,
      fields: [
        {
          name: '1️⃣ Phân bậc tải (16 chiều EN + VI có/không dấu)',
          value: [
            '• `fast` (**NHE**): Hỏi đáp ngắn, status, ping, tra cứu nhanh.',
            '• `low` (**NHE**): Sửa gọn 1 file, `ops_diagnostic` (health-check hệ thống), config.',
            '• `medium` (**VUA**): Tính năng nhiều file, UI/UX, Slash command, viết test.',
            '• `high` (**NANG**): Kiến trúc, audit sâu, bảo mật, điều phối liên-repo.',
          ].join('\n'),
        },
        {
          name: '2️⃣ Chuyên môn hóa theo Vai trò (Coding Frontier > System Flagship)',
          value: [
            '• `agentic_coding` (`medium`): Ưu tiên **Native Orchestrator** (planner + executor trong 1 phiên).',
            '• `deep_architect` (`high` trong 1 repo): Ưu tiên model coding frontier (tối ưu chi phí token).',
            '• `deep_audit` (`high` audit bảo mật/review sâu): Ưu tiên **Claude Opus/Sonnet** khi bật, dự phòng model flagship.',
            '• `system_architect` (`high` đa project / toàn hệ thống): Model flagship / Orchestrator flagship.',
            '• `ops_diagnostic` / `targeted_edit`: Model nhẹ & ổn định.',
            '• Failover chống trùng `(provider, modelId)` trước khi hạ bậc tải.',
          ].join('\n'),
        },
        {
          name: '3️⃣ Chia bậc tải & Native Orchestrator',
          value: [
            '• Khi chọn **Native Orchestrator**: tự điều phối Planner → Executor trong 1 phiên CLI (tự bỏ tách 2 tiến trình thừa).',
            '• Với model đơn / đa provider (`split:auto` hoặc `split:phased` trên tác vụ `NANG` có sửa code):',
            '  **Phase 1 (`high` • `plan`):** Đọc biên & xuất đặc tả phẫu thuật.',
            '  **Phase 2 (`low`/`medium` • `agentic_coding`):** Viết code & chạy test (tự nâng bậc nếu lỗi).',
            '• Dùng `/model action:test prompt:...` để xem thử kết quả phân vai & chia tải (0 tốn token)!',
          ].join('\n'),
        },
        {
          name: '4️⃣ Cài đặt nhanh (/setting & .env)',
          value: [
            '• `pinned_policy`: `flexible` *(mặc định: vẫn cho failover/leo thang/chia pha khi ghim model)* hoặc `strict` *(khóa cứng model ghim, tắt chia pha)*.',
            '• `capability_mode`: `tier_first` *(mặc định: ưu tiên bậc tải trước, xếp hạng vai trò cùng bậc)* hoặc `capability_first` *(ưu tiên capability trước bậc tải)*.',
          ].join('\n'),
        },
      ],
      footer: { text: 'Gợi ý: /setting • /tier tier:auto split:auto • /model action:status • /model action:test' },
      timestamp: new Date().toISOString(),
    };
  }

  if (norm === 'tasks') {
    return {
      title: `⚡ Điều khiển Task, Thread & HITL (${brandLabel})`,
      description: 'Luồng giao việc tự nhiên qua kênh/forum đã gắn project hoặc chạy lệnh lẻ:',
      color: COLOR_LOW,
      fields: [
        {
          name: 'Chat trực tiếp theo Thread / Forum',
          value:
            'Nhắn tin thẳng vào kênh đã `/bind` hoặc tạo bài trong `/forum` → bot tự mở thread riêng, giữ `conversationId` riêng cho từng CLI và cập nhật thẻ tiến độ trực tiếp.',
        },
        {
          name: 'Lệnh điều khiển nhanh',
          value: [
            '• `/run prompt:... [tier] [split] [harness] [isolation]` — Xếp hàng task `--mode plan`.',
            '• `/stop` (hoặc nút **⏹ Stop** trên thẻ) — Dừng ngay task đang chạy.',
            '• `/new` — Reset ngữ cảnh hội thoại của thread hiện tại.',
            '• `/busy mode:queue|steer` — Xếp hàng chờ (`queue`) hoặc bẻ lái sang tin mới (`steer`).',
            '• `/pause` / `/resume` — Tạm dừng hoặc mở lại hàng đợi single-flight.',
          ].join('\n'),
        },
        {
          name: 'Cổng an toàn HITL (Fail-Closed)',
          value:
            'Mọi thao tác chạm secret/lệnh hệ thống/`git push`/xóa file tự dừng chờ duyệt qua thẻ **Approve / Reject / Pause**.',
        },
      ],
      footer: { text: 'Gợi ý: /status • /kanban • /help topic:worktree' },
      timestamp: new Date().toISOString(),
    };
  }

  if (norm === 'worktree') {
    return {
      title: `🌿 Git Worktree Cô lập & Chạy song song Đa CLI`,
      description: 'Giữ nhánh `main` sạch tuyệt đối khi thử nghiệm hoặc chạy nhiều CLI cùng lúc:',
      color: COLOR_RESOLVED,
      fields: [
        {
          name: 'Cô lập Worktree theo Thread / Project',
          value:
            'Bật bằng `/mode isolation:worktree` (hoặc lúc `/bind`, `/forum`). Mỗi thread làm việc trên nhánh git riêng và báo `diff --stat` ngay trên thẻ hoàn tất.',
        },
        {
          name: 'Đối chiếu song song Đa CLI (`harness:all`)',
          value:
            'Chạy `/run prompt:... harness:all isolation:worktree` để tự tạo worktree độc lập cho từng CLI đang bật (`agy`, `claude`, `codex`).',
        },
        {
          name: 'Quản lý & Dọn dẹp',
          value:
            '`/worktree action:list` • `/worktree action:inspect target:<id>` • `/worktree action:cleanup` • `/worktree action:remove`',
        },
      ],
      footer: { text: 'Gợi ý: /worktree action:list • /mode harness:auto isolation:worktree' },
      timestamp: new Date().toISOString(),
    };
  }

  if (norm === 'memory') {
    return {
      title: `📚 Bộ nhớ kép (Dual-Memory) & Dynamic Skills Hub`,
      description: 'Tách bạch rõ ghi chú cá nhân, thói quen vận hành và bài học kỹ thuật đã kiểm chứng:',
      color: COLOR_RUNNING,
      fields: [
        {
          name: 'Hồ sơ & Ghi chú cá nhân (Cục bộ)',
          value: [
            '• `/remember note:...` & `/user` (mặc định `view`) — Hồ sơ `USER.md`; xem chờ duyệt bằng `/user action:proposals`.',
            '• `/memory` (mặc định `view`, hỗ trợ `add|patch|remove|compact|audit|archive|supersede|promote|sync`) — Sổ tay `MEMORY.md` cá nhân & bảo trì bài học Core.',
            '• `/recall query:... [scope]` — Tìm kiếm toàn văn FTS5 lịch sử phiên & kết quả cũ.',
          ].join('\n'),
        },
        {
          name: 'Dynamic Skills Hub',
          value:
            '`/skills action:list|propose|candidates|review|preview|approve|partial|merge|reject` — Đề xuất & thẩm định `SKILL.md` (xem chờ duyệt bằng `/skills action:candidates`).',
        },
      ],
      footer: { text: 'Gợi ý: /skills action:candidates • /user action:proposals • /recall query:router' },
      timestamp: new Date().toISOString(),
    };
  }

  if (norm === 'radar') {
    return {
      title: `📡 Hot-Repo Radar v2 (Dual-Sandbox)`,
      description: 'Săn repo mã nguồn mở nổi bật và thử nghiệm an toàn qua 2 lớp sandbox tách biệt:',
      color: COLOR_LOW,
      fields: [
        {
          name: 'Quy trình 4 bước trên thẻ tương tác',
          value: [
            '1. `/radar action:scan` → Đăng thẻ repo kèm kiểm tra prompt-injection.',
            '2. **🔍 Khảo sát code (Sandbox 1 → Đối chiếu nội bộ):** Clone chỉ-đọc cô lập để trích xuất repo ngoài, rồi tự đối chiếu với mã nguồn thật của project nội bộ.',
            '3. **💡 Plan Ý tưởng / 🧪 Benchmark:** Lập kế hoạch cho project đích đã chọn.',
            '4. **🚀 Triển khai (Sandbox 2 Worktree):** Code & chạy test trên nhánh tạm, duyệt giữ hoặc dọn sạch.',
          ].join('\n'),
        },
      ],
      footer: { text: 'Gợi ý: /radar • /radar action:list • /radar action:scan dry_run:true' },
      timestamp: new Date().toISOString(),
    };
  }

  return {
    title: `🧭 Bảng điều khiển Slash (/) — ${brandLabel}`,
    description:
      'Gõ `/` trên Discord để chọn nhanh (hỗ trợ mô tả tiếng Việt tự động). Dùng `/help topic:<chuyên-mục>` để xem sâu từng phần:',
    color: COLOR_RUNNING,
    fields: [
      {
        name: '⚙️ Cài đặt ban đầu & Chính sách Định tuyến (/setting)',
        value:
          'Xem/đổi ngay không cần restart: `/setting` (`pinned_policy: flexible|strict` • `capability_mode: tier_first|capability_first` • `reset: defaults`). Giá trị gốc đặt trong `.env` lúc cài đặt.',
      },
      {
        name: '⚡ Task & Luồng hội thoại',
        value: '`/run` • `/status` • `/stop` • `/new` • `/busy` • `/pause` • `/resume` • `/kanban`',
      },
      {
        name: '🧠 Phân bậc tải & Chọn Model',
        value: '`/model` _(status / catalog / test 0-token / set / clear)_ • `/tier` _(auto/fast/low/medium/high + split)_ • `/mode`',
      },
      {
        name: '📁 Project & Git Worktree',
        value: '`/bind` • `/forum` • `/worktree` _(list / inspect / cleanup / remove / prune)_',
      },
      {
        name: '📚 Bộ nhớ, Skills & Radar',
        value: '`/memory` • `/recall` • `/remember` • `/user` • `/skills` • `/radar`',
      },
      {
        name: '🖥️ Quota & Dàn máy (Fleet)',
        value: '`/usage` _(limit / project)_ • `/fleet` _(tổng hợp hoặc chi tiết từng node)_',
      },
    ],
    footer: { text: 'Chuyên mục chi tiết: /help topic:routing • tasks • worktree • memory • radar' },
    timestamp: new Date().toISOString(),
  };
}

export function buildUsageQuotaEmbed(input: {
  title: string;
  buckets?: ReadonlyArray<{
    bucket: string;
    remainingPercent: number;
    usedPercent: number;
    resetHint: string | null;
    resetAtMs: number | null;
  }>;
  liveBuckets?: ReadonlyArray<{
    bucket: string;
    remainingPercent: number;
    usedPercent: number;
    resetHint: string | null;
    resetAtMs: number | null;
  }>;
  projectRows?: ReadonlyArray<{
    projectName: string;
    bucket: string;
    usedPercentTotal: number;
    runCount: number;
  }>;
  projectAnalytics?: ProjectUsageAnalytics;
  threadAnalytics?: ThreadUsageAnalytics;
  claudeUsage?: readonly ClaudeUsageSummaryRow[];
  claudeProjects?: readonly ClaudeProjectUsageRow[];
  claudePlanBuckets?: ReadonlyArray<{
    bucket: string;
    remainingPercent: number;
    usedPercent: number;
    resetHint: string | null;
    resetAtMs: number | null;
  }>;
  claudeRecentDigest?: readonly ClaudeUsageSummaryRow[];
}): Record<string, unknown> {
  const fields: DiscordEmbedField[] = [];
  let minRemaining = 100;
  let description = 'Thống kê hạn mức tiêu thụ cộng dồn theo các lượt chạy đã hoàn tất.';
  let footerText = 'Mẹo: dùng /tier tier:auto split:auto để tiết kiệm 50-65% quota bậc nặng';

  if (input.buckets && input.buckets.length > 0) {
    description =
      'Hạn mức trực tiếp từ CLI — bộ định tuyến tự động xoay họ model / hạ bậc khi chạm ngưỡng bảo vệ.';
    for (const b of input.buckets) {
      if (b.remainingPercent < minRemaining) minRemaining = b.remainingPercent;
      const resetLine = b.resetAtMs
        ? `Reset: <t:${Math.floor(b.resetAtMs / 1000)}:R>`
        : b.resetHint
          ? `Reset: ${redactSecrets(b.resetHint)}`
          : 'Reset: —';
      fields.push({
        name: redactSecrets(b.bucket),
        value: truncate(
          `\`${renderQuotaBar(b.remainingPercent)}\` **${b.remainingPercent.toFixed(1)}%** còn lại\nĐã dùng: ${b.usedPercent.toFixed(1)}% • ${resetLine}`,
          300,
        ),
        inline: true,
      });
    }
  } else if (input.projectAnalytics) {
    const a = input.projectAnalytics;
    const liveMap = new Map<string, { remainingPercent: number; usedPercent: number }>();
    for (const lb of input.liveBuckets ?? []) {
      liveMap.set(lb.bucket, { remainingPercent: lb.remainingPercent, usedPercent: lb.usedPercent });
      if (lb.remainingPercent < minRemaining) minRemaining = lb.remainingPercent;
    }

    const periodLabel = a.period === '24h' ? '24h gần nhất' : a.period === '7d' ? '7 ngày gần nhất' : 'Toàn thời gian';
    const updatedTag = a.lastUpdatedAt
      ? ` • Cập nhật <t:${Math.floor(new Date(a.lastUpdatedAt).getTime() / 1000)}:R>`
      : '';
    const focusedRow = a.focusedProjectId
      ? a.rankings.find((r) => r.projectId === a.focusedProjectId)
      : undefined;

    if (a.focusedProjectId && focusedRow) {
      const rankLabel = a.focusedProjectRank ? `#${a.focusedProjectRank}/${a.totalProjects}` : `—/${a.totalProjects}`;
      description = redactSecrets(
        `Dự án **${focusedRow.projectName}** chiếm **${focusedRow.sharePercent.toFixed(1)}%** tổng tiêu thụ (hạng **${rankLabel}**) • Kỳ: **${periodLabel}** • **${focusedRow.runCount}** lượt (TB \`${focusedRow.avgPerRunPercent.toFixed(2)}%\`/lượt)${updatedTag}`,
      );
    } else if (a.focusedProjectId) {
      const name = a.focusedProjectName ?? a.focusedProjectId;
      description = redactSecrets(
        `Dự án **${name}** • Kỳ: **${periodLabel}** • Tổng ${a.totalProjects} project có dữ liệu${updatedTag}`,
      );
    } else {
      description = redactSecrets(
        `Tổng hợp **${a.totalProjects}** project • Kỳ: **${periodLabel}** • Tổng **${a.totalRuns}** lượt chạy • Tổng tiêu thụ chính: **${a.totalUsedPercent.toFixed(2)}%** hạn mức${updatedTag}`,
      );
    }

    if (a.rankings.length > 0) {
      const top = a.rankings.slice(0, 10);
      const displayRows = top.map((r, idx) => ({ r, rank: idx + 1 }));
      if (
        a.focusedProjectId
        && !top.some((r) => r.projectId === a.focusedProjectId)
        && focusedRow
        && a.focusedProjectRank
      ) {
        displayRows.push({ r: focusedRow, rank: a.focusedProjectRank });
      }
      const rankLines = displayRows.map(({ r, rank }) => {
        const prefix = a.focusedProjectId && r.projectId === a.focusedProjectId ? '👉 ' : '';
        return `${prefix}**${rank}. ${r.projectName}** — \`${renderQuotaBar(r.sharePercent)}\` **${r.sharePercent.toFixed(1)}%** (\`${r.usedPercentTotal.toFixed(2)}%\` limit • ${r.runCount} lượt • TB \`${r.avgPerRunPercent.toFixed(2)}%\`/lượt)`;
      });
      if (a.rankings.length > top.length) {
        rankLines.push(`_... +${a.rankings.length - top.length} project khác_`);
      }
      fields.push({
        name: '🏆 Tỷ trọng tiêu thụ theo Project',
        value: truncate(redactSecrets(rankLines.join('\n')), 1000),
      });
    }

    if (a.bucketDetails.length > 0) {
      const bucketLines = a.bucketDetails.slice(0, 10).map((b) => {
        const parts = [
          `• **${b.projectName}** (\`${b.bucket}\`): **${b.usedPercentTotal.toFixed(2)}%** limit (**${b.shareOfBucketPercent.toFixed(1)}%** tỷ trọng)`,
          `**${b.runCount}** lượt`,
          `TB \`${b.avgPerRunPercent.toFixed(2)}%\``,
        ];
        if (b.maxRunPercent !== null) {
          parts.push(`đỉnh \`${b.maxRunPercent.toFixed(2)}%\``);
        }
        if (a.period === 'all' && b.last24hPercent !== null) {
          parts.push(`24h: \`${b.last24hPercent.toFixed(2)}%\` / 7d: \`${(b.last7dPercent ?? 0).toFixed(2)}%\``);
        }
        const live = liveMap.get(b.bucket);
        if (live) {
          parts.push(`còn \`${live.remainingPercent.toFixed(1)}%\``);
        }
        return parts.join(' • ');
      });
      if (a.bucketDetails.length > 10) {
        bucketLines.push(`_... +${a.bucketDetails.length - 10} dòng bucket khác_`);
      }
      fields.push({
        name: '📊 Chi tiết theo Bucket Quota',
        value: truncate(redactSecrets(bucketLines.join('\n')), 1000),
      });
    }

    if (a.tierBreakdown.length > 0) {
      const tierLines = a.tierBreakdown.slice(0, 8).map(
        (t) =>
          `• \`${t.tier}\`: \`${renderQuotaBar(t.sharePercent, 8)}\` **${t.sharePercent.toFixed(1)}%** (\`${t.usedPercentTotal.toFixed(2)}%\` limit • ${t.runCount} lượt • TB \`${t.avgPerRunPercent.toFixed(2)}%\`)`,
      );
      fields.push({
        name: '⚡ Phân bổ theo Bậc tải (Tier)',
        value: truncate(redactSecrets(tierLines.join('\n')), 1000),
      });
    }

    if (a.modelBreakdown.length > 0 || a.phasedSplitRuns > 0) {
      const modelLines = a.modelBreakdown.slice(0, 6).map(
        (m) =>
          `• \`${m.model}\`${m.harness ? ` (${m.harness})` : ''}: **${m.sharePercent.toFixed(1)}%** (\`${m.usedPercentTotal.toFixed(2)}%\` limit • ${m.runCount} lượt)`,
      );
      if (a.phasedSplitRuns > 0) {
        const scopeRunCount = focusedRow ? focusedRow.runCount : a.totalRuns;
        modelLines.push(`• Chia pha tự động (\`split\`): **${a.phasedSplitRuns}** / **${scopeRunCount}** lượt`);
      }
      fields.push({
        name: '🤖 Top Model & Chia bậc tải',
        value: truncate(redactSecrets(modelLines.join('\n')), 1000),
      });
    }

    const basisHint =
      a.primaryBucketBasis === '5h_primary'
        ? 'Tỷ trọng tổng hợp tính theo bucket 5h chính; chi tiết cả 5h & tuần ở mục Bucket • '
        : '';
    footerText = `${basisHint}/usage scope:project period:24h|7d|all target:current|all`;
  } else if (input.threadAnalytics) {
    const a = input.threadAnalytics;
    const liveMap = new Map<string, { remainingPercent: number; usedPercent: number }>();
    for (const lb of input.liveBuckets ?? []) {
      liveMap.set(lb.bucket, { remainingPercent: lb.remainingPercent, usedPercent: lb.usedPercent });
      if (lb.remainingPercent < minRemaining) minRemaining = lb.remainingPercent;
    }
    const periodLabel = a.period === '24h' ? '24h gần nhất' : a.period === '7d' ? '7 ngày gần nhất' : 'Toàn thời gian';
    const updatedTag = a.lastUpdatedAt
      ? ` • Cập nhật <t:${Math.floor(new Date(a.lastUpdatedAt).getTime() / 1000)}:R>`
      : '';
    description = redactSecrets(
      `Thread này đã dùng **${a.totalUsedPercent.toFixed(2)}%** hạn mức chính • Kỳ: **${periodLabel}** • **${a.totalRuns}** lượt chạy${updatedTag}`,
    );

    if (a.bucketDetails.length > 0) {
      const bucketLines = a.bucketDetails.slice(0, 10).map((b) => {
        const parts = [
          `• \`${b.bucket}\`: **${b.usedPercentTotal.toFixed(2)}%** limit`,
          `**${b.runCount}** lượt`,
          `TB \`${b.avgPerRunPercent.toFixed(2)}%\``,
          `đỉnh \`${b.maxRunPercent.toFixed(2)}%\``,
        ];
        const live = liveMap.get(b.bucket);
        if (live) {
          parts.push(`còn \`${live.remainingPercent.toFixed(1)}%\``);
        }
        return parts.join(' • ');
      });
      fields.push({
        name: '📊 Chi tiết theo Bucket Quota',
        value: truncate(redactSecrets(bucketLines.join('\n')), 1000),
      });
    }

    if (a.tierBreakdown.length > 0) {
      const tierLines = a.tierBreakdown.slice(0, 8).map(
        (t) =>
          `• \`${t.tier}\`: \`${renderQuotaBar(t.sharePercent, 8)}\` **${t.sharePercent.toFixed(1)}%** (\`${t.usedPercentTotal.toFixed(2)}%\` limit • ${t.runCount} lượt • TB \`${t.avgPerRunPercent.toFixed(2)}%\`)`,
      );
      fields.push({
        name: '⚡ Phân bổ theo Bậc tải (Tier)',
        value: truncate(redactSecrets(tierLines.join('\n')), 1000),
      });
    }

    if (a.modelBreakdown.length > 0 || a.phasedSplitRuns > 0) {
      const modelLines = a.modelBreakdown.slice(0, 6).map(
        (m) =>
          `• \`${m.model}\`${m.harness ? ` (${m.harness})` : ''}: **${m.sharePercent.toFixed(1)}%** (\`${m.usedPercentTotal.toFixed(2)}%\` limit • ${m.runCount} lượt)`,
      );
      if (a.phasedSplitRuns > 0) {
        modelLines.push(`• Chia pha tự động (\`split\`): **${a.phasedSplitRuns}** / **${a.totalRuns}** lượt`);
      }
      fields.push({
        name: '🤖 Top Model & Chia bậc tải',
        value: truncate(redactSecrets(modelLines.join('\n')), 1000),
      });
    }

    const basisHint =
      a.primaryBucketBasis === '5h_primary'
        ? 'Tổng chính tính theo bucket 5h; chi tiết cả 5h & tuần ở mục Bucket • '
        : '';
    footerText = `${basisHint}/usage scope:limit (toàn tài khoản) • /usage target:all (mọi project)`;
  } else if (input.projectRows && input.projectRows.length > 0) {
    const lines = input.projectRows.slice(0, 15).map(
      (r) => `• **${r.projectName}** (\`${r.bucket}\`): **${r.usedPercentTotal.toFixed(2)}%** qua **${r.runCount}** lượt chạy`,
    );
    fields.push({
      name: 'Tiêu thụ theo Project',
      value: truncate(redactSecrets(lines.join('\n')), 1000),
    });
  }

  if (input.claudeRecentDigest && input.claudeRecentDigest.length > 0 && input.buckets && input.buckets.length > 0) {
    const digest = summarizeClaudeRows(input.claudeRecentDigest);
    fields.splice(24);
    fields.push({
      name: '🟣 Claude CLI (24h — token & chi phí ước tính)',
      value: truncate(
        redactSecrets(
          `**${digest.calls}** lượt gọi • ${formatClaudeTokens(digest)}\n_Ước tính từ số Claude CLI báo về, tách riêng khỏi % hạn mức gói._`,
        ),
        1000,
      ),
      inline: false,
    });
  }

  if (input.claudeProjects && input.claudeProjects.length > 0) {
    fields.splice(23);
    const projectLines = input.claudeProjects.slice(0, 8).map(
      (row) =>
        `• **${row.projectName}** — \`${renderQuotaBar(row.sharePercent, 8)}\` **${row.sharePercent.toFixed(1)}%** (${row.calls} lượt • ${formatClaudeTokens(row)})`,
    );
    if (input.claudeProjects.length > 8) {
      projectLines.push(`_... +${input.claudeProjects.length - 8} project khác_`);
    }
    fields.push({
      name: '🏆 Claude CLI theo Project',
      value: truncate(redactSecrets(projectLines.join('\n')), 1000),
      inline: false,
    });
  }

  if (input.claudeUsage && input.claudeUsage.length > 0) {
    // Keep the Claude field even when the agy fields already fill the embed.
    fields.splice(24);
    const lines: string[] = [];
    if (input.claudeUsage.length >= 2) {
      const total = summarizeClaudeRows(input.claudeUsage);
      lines.push(`**Tổng:** **${total.calls}** lượt gọi • ${formatClaudeTokens(total)}`);
    }
    for (const row of input.claudeUsage.slice(0, 8)) {
      lines.push(`• \`${row.model}\` — **${row.calls}** lượt gọi • ${formatClaudeTokens(row)}`);
    }
    if (input.claudePlanBuckets && input.claudePlanBuckets.length > 0) {
      const planParts = input.claudePlanBuckets.slice(0, 4).map((b) => {
        const resetPart = b.resetAtMs
          ? ` (reset <t:${Math.floor(b.resetAtMs / 1000)}:R>)`
          : b.resetHint
            ? ` (reset ${redactSecrets(b.resetHint)})`
            : '';
        return `${redactSecrets(b.bucket)}: còn **${b.remainingPercent.toFixed(1)}%**${resetPart}`;
      });
      lines.push(`Hạn mức gói hiện tại: ${planParts.join(' • ')}`);
    }
    fields.push({
      name: '🟣 Claude CLI (token / chi phí, không tính vào % limit agy)',
      value: truncate(redactSecrets(lines.join('\n')), 1000),
    });
  }

  const color =
    (input.projectAnalytics || input.threadAnalytics) && (!input.liveBuckets || input.liveBuckets.length === 0)
      ? COLOR_RUNNING
      : minRemaining <= 10
        ? COLOR_HIGH
        : minRemaining <= 25
          ? COLOR_PAUSED
          : COLOR_LOW;
  return {
    title: truncate(`📊 ${redactSecrets(input.title)}`, 250),
    description: truncate(description, 4000),
    color,
    fields,
    footer: { text: truncate(footerText, DISCORD_EMBED_FOOTER_MAX_LEN) },
    timestamp: new Date().toISOString(),
  };
}

export function buildKanbanBoardEmbed(
  projectName: string,
  items: ReadonlyArray<{ title: string; columnStatus: string }>,
): Record<string, unknown> {
  const columnMeta: ReadonlyArray<{ key: string; label: string }> = [
    { key: 'in_progress', label: '⚡ ĐANG CHẠY (IN PROGRESS)' },
    { key: 'review', label: '🛡️ CHỜ DUYỆT (REVIEW)' },
    { key: 'todo', label: '📋 HÀNG ĐỢI (TODO)' },
    { key: 'blocked', label: '🔴 TẠM DỪNG / LỖI (BLOCKED)' },
    { key: 'done', label: '✅ HOÀN TẤT (DONE)' },
  ];
  const fields: DiscordEmbedField[] = [];
  for (const col of columnMeta) {
    const matched = items.filter((i) => i.columnStatus === col.key);
    if (matched.length === 0) continue;
    const body = matched
      .slice(0, 6)
      .map((i) => `• ${truncate(i.title, 90)}`)
      .join('\n');
    const more = matched.length > 6 ? `\n_... +${matched.length - 6} mục khác_` : '';
    fields.push({
      name: `${col.label} (${matched.length})`,
      value: truncate(`${body}${more}`, 900),
      inline: col.key === 'done' || col.key === 'blocked' ? true : false,
    });
  }
  return {
    title: truncate(`📋 Kanban — ${projectName} (${items.length} tasks)`, 250),
    description: fields.length === 0 ? 'Bảng Kanban hiện đang trống.' : 'Trạng thái công việc tự động đồng bộ từ các thread trong kênh:',
    color: COLOR_RUNNING,
    fields,
    timestamp: new Date().toISOString(),
  };
}

export function buildRoutingSettingsEmbed(input: {
  title?: string;
  pinnedModelPolicy: 'flexible' | 'strict';
  pinnedModelPolicySource: 'runtime' | 'env' | 'default';
  capabilityMode: 'tier_first' | 'capability_first';
  capabilityModeSource: 'runtime' | 'env' | 'default';
  projectSummary?: string;
}): Record<string, unknown> {
  const sourceLabel = (src: 'runtime' | 'env' | 'default'): string =>
    src === 'runtime' ? 'runtime `/setting`' : src === 'env' ? '`.env` install' : 'default';
  const pinDesc = input.pinnedModelPolicy === 'strict'
    ? '**`strict`** — Khóa cứng model ghim (tắt chia pha 2 bước, failover & leo thang khi đang ghim).'
    : '**`flexible`** — Vẫn cho failover, leo thang & chia pha bỏ qua model ghim khi cần.';
  const capDesc = input.capabilityMode === 'capability_first'
    ? '**`capability_first`** — Ưu tiên nhóm khớp capability trước bậc tải & tự suy luận ở `route auto`.'
    : '**`tier_first`** — Ưu tiên thứ tự bậc tải (`tIdx`) trước; chỉ lọc capability khi truyền tường minh.';

  return {
    title: truncate(input.title ?? '⚙️ Cài đặt Định tuyến & Chính sách Model (/setting)', 250),
    description:
      'Có thể cấu hình sẵn trong `.env` lúc cài đặt hoặc đổi nóng ngay tại đây (lưu trong SQLite `daemon_state`).',
    color: COLOR_RUNNING,
    fields: [
      {
        name: `1️⃣ Pinned Model Policy (nguồn: ${sourceLabel(input.pinnedModelPolicySource)})`,
        value: pinDesc,
      },
      {
        name: `2️⃣ Capability Routing Mode (nguồn: ${sourceLabel(input.capabilityModeSource)})`,
        value: capDesc,
      },
      ...(input.projectSummary
        ? [{ name: 'Project kênh này', value: truncate(input.projectSummary, 400) }]
        : []),
      {
        name: 'Cách dùng nhanh',
        value: [
          '• `/setting pinned_policy:flexible|strict`',
          '• `/setting capability_mode:tier_first|capability_first`',
          '• `/setting reset:defaults` _(trả về mặc định `.env`)_',
        ].join('\n'),
      },
    ],
    footer: { text: 'Xem hướng dẫn đầy đủ: /help • /help topic:routing' },
    timestamp: new Date().toISOString(),
  };
}
