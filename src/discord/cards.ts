import { redactSecrets } from '../policy/redact.ts';
import type { CheckStats, ClaudeProjectUsageRow, ClaudeUsageSummaryRow, ProjectUsageAnalytics, TaskStats, ThreadUsageAnalytics } from '../store/sqlite-store.ts';
import {
  SKILL_RECOMMENDATION_BUTTON_LABELS_VI,
  type AiSkillImpactReview,
  type StaticSkillImpactReport,
} from '../context/skill-impact.ts';

export type HitlButtonAction = 'approve' | 'reject' | 'pause';
export type ProposalButtonAction =
  | 'review'
  | 'approve'
  | 'approve_shared'
  | 'partial'
  | 'partial_shared'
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
export const PANEL_CUSTOM_ID_PREFIX = 'panel';
export type PanelScope = 'model' | 'status' | 'project' | 'learn' | 'decompose' | 'feedback' | 'radar' | 'worktree' | 'checkpoint';
const VALID_PANEL_SCOPES = new Set<PanelScope>(['model', 'status', 'project', 'learn', 'decompose', 'feedback', 'radar', 'worktree', 'checkpoint']);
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
  /** Where the task writes: the isolated branch, or why there is none. */
  worktreeLabel?: string;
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
  /** Where the task writes: the isolated branch, or why there is none. */
  worktreeLabel?: string;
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
  mentionUserIds?: readonly string[];
}

export interface SkillProposalCardInput {
  proposalId: string;
  /** Project the source lessons came from; omit when unknown. */
  projectName?: string;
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
  installScriptOnly?: boolean;
  safetyWarnings?: readonly string[];
  pushedAt?: string | null;
  createdAt?: string | null;
  ownerType?: 'Organization' | 'User' | null;
  /** New repo with unusually many stars per day (an estimate). */
  fastStars?: boolean;
  /** Card language (default Vietnamese); any other tag gets English labels. */
  lang?: string;
  /** Project cards: which part of the project the repo may help. */
  helps?: string;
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
  content?: string;
  allowed_mentions?: {
    parse?: string[];
    users?: string[];
  };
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

const DISCORD_SNOWFLAKE_RE = /^\d{15,22}$/;

export function buildMentionContent(
  prefix: string,
  userIds?: readonly string[],
): { content?: string; allowed_mentions?: { users: string[] } } {
  const unique = [...new Set((userIds ?? []).map((id) => id.trim()).filter((id) => DISCORD_SNOWFLAKE_RE.test(id)))]
    .slice(0, 3);
  if (unique.length === 0) return {};
  return {
    content: `${prefix} ${unique.map((id) => `<@${id}>`).join(' ')}`,
    allowed_mentions: { users: unique },
  };
}

const VALID_ACTIONS = new Set<HitlButtonAction>(['approve', 'reject', 'pause']);
const VALID_PROPOSAL_ACTIONS = new Set<ProposalButtonAction>([
  'review',
  'approve',
  'approve_shared',
  'partial',
  'partial_shared',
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
  /** For a command: the raw command without fences. */
  content: string;
  /** A command. `buildReplyMessagePayload` frames it and adds the copy button. */
  copyOnly: boolean;
  /** Card title. Set on the card of a step; its `content` may then be empty. */
  step?: string;
}

const COMMAND_FENCE_LANGS = new Set(['bash', 'sh', 'shell', 'zsh', 'powershell', 'ps1', 'cmd', 'bat']);

type ReplyBlock = { kind: 'line' | 'code' | 'command'; text: string };

/**
 * Like splitDiscordMarkdown, but moves each command block into its own message, and each step of a
 * how-to into its own card. Discord mobile can only copy a whole message, not a single code block.
 * Commands are shell-labelled fences, or unlabelled fences holding one line.
 * Commands too long for one message stay fenced in the surrounding text.
 */
export function splitDiscordReply(rawText: string, maxLen = 1900): DiscordReplyMessage[] {
  const limit = Math.max(100, Math.min(DISCORD_MESSAGE_CONTENT_MAX_LEN, Math.floor(maxLen)));
  const lines = redactSecrets(rawText.replace(/\r\n/g, '\n')).split('\n');
  const blocks: ReplyBlock[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const open = lines[i]!.match(/^([ \t]*)(`{3,})[ \t]*([^`]*)$/);
    if (!open) {
      blocks.push({ kind: 'line', text: lines[i]! });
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
    if (isCommand) blocks.push({ kind: 'command', text: command });
    else blocks.push({ kind: 'code', text: lines.slice(i, end + 1).join('\n') });
    i = end;
  }

  const steps = findSteps(blocks);
  const messages: DiscordReplyMessage[] = [];
  let prose: string[] = [];
  let step: string | undefined;
  const flush = (): void => {
    const chunks = splitDiscordMarkdown(prose.join('\n'), limit);
    prose = [];
    if (step !== undefined) {
      messages.push({ content: chunks.shift() ?? '', copyOnly: false, step });
      step = undefined;
    }
    for (const content of chunks) messages.push({ content, copyOnly: false });
  };
  blocks.forEach((block, i) => {
    const opened = steps.get(i);
    if (opened) {
      flush();
      step = opened.title;
      if (opened.rest) prose.push(opened.rest);
      // The marker line is now the card title. Only an unmarked first step starts at its command.
      if (block.kind !== 'command') return;
    }
    if (block.kind === 'command') {
      flush();
      messages.push({ content: block.text, copyOnly: true });
    } else {
      prose.push(block.text);
    }
  });
  flush();
  return messages;
}

const BARE_SEPARATOR_RE = /^-{5,}$/;
/** "----------bước 1----------", "--- bước kiểm tra ---", "### Bước 1: title", "**Bước 1:** title". */
const STEP_MARKER_RES = [
  /^-{3,}\s*(?:bước|step)(?:\s+(\d+)(?:\/\d+)?)?[\s:.]*(.*?)\s*-{3,}$/i,
  /^#{1,6}\s+\**(?:bước|step)\s+(\d+)(?:\/\d+)?(?![\w.]*\d)[\s:.)—–-]*(.*)$/i,
  /^\*\*(?:bước|step)\s+(\d+)(?:\/\d+)?(?![\w.]*\d)[\s:.)—–-]*(.*)$/i,
];
/** "1. **Title** rest" at the left margin. */
const NUMBERED_TITLE_RE = /^(\d+)\.\s+\*\*(.+)$/;
const STEP_TITLE_MAX_LEN = 200;

/**
 * Maps the block that opens each step to its card title, and to text on that line that belongs in the
 * card body. Agents mark steps in different ways and often leave out the number, or the line before
 * the first command, so steps are numbered here. Empty when the reply has no command, or has
 * commands that are only alternatives or examples.
 */
function findSteps(blocks: readonly ReplyBlock[]): Map<number, { title: string; rest: string }> {
  const steps = new Map<number, { title: string; rest: string }>();
  const commands = blocks.flatMap((b, i) => (b.kind === 'command' ? [i] : []));
  if (commands.length === 0) return steps;
  const [first, last] = [commands[0]!, commands.at(-1)!];

  const found = new Map<number, RegExpMatchArray>();
  blocks.forEach((block, i) => {
    if (block.kind !== 'line') return;
    const line = block.text.trim();
    const match = STEP_MARKER_RES.map((re) => line.match(re)).find(Boolean);
    if (match) found.set(i, match);
  });
  // With numbered markers, a numbered list is just a list inside a step.
  if (![...found.values()].some((match) => match[1])) {
    for (const [i, match] of findNumberedTitles(blocks, last)) found.set(i, match);
  }
  // A bare line between two commands parts them, unless a marker before the next command already does.
  blocks.forEach((block, i) => {
    if (block.kind !== 'line' || i < first || i > last || !BARE_SEPARATOR_RE.test(block.text.trim())) return;
    const next = commands.find((at) => at > i)!;
    if (![...found.keys()].some((at) => at > i && at < next)) found.set(i, ['', '', ''] as RegExpMatchArray);
    else block.text = '';
  });
  if (found.size === 0) return steps;

  const markers = [...found].sort(([a], [b]) => a - b);
  if (markers[0]![0] > first) markers.unshift([first, ['', '', ''] as RegExpMatchArray]);
  let current = 0;
  for (const [at, match] of markers) {
    current = Math.max(current + 1, Number(match[1] || 0));
    const { title, rest } = splitStepTitle(match[2] ?? '');
    steps.set(at, { title: title ? `Bước ${current}: ${title}` : `Bước ${current}`, rest });
  }
  return steps;
}

/** "Title** rest" keeps the bold part as the title; "** text" and plain text are all title. */
function splitStepTitle(text: string): { title: string; rest: string } {
  const [bold, ...after] = text.split('**');
  const hasBold = bold!.trim() !== '' && after.length > 0;
  const title = (hasBold ? bold! : text.replace(/\*\*/g, '')).trim().replace(/[\s:]+$/, '');
  const rest = hasBold ? after.join('**').trim().replace(/^:\s*/, '') : '';
  return title.length > STEP_TITLE_MAX_LEN
    ? { title: '', rest: `${title} ${rest}`.trim() }
    : { title, rest };
}

/** A list counting 1, 2, ... with bold titles is a how-to only if one of its items holds a command. */
function findNumberedTitles(
  blocks: readonly ReplyBlock[],
  lastCommand: number,
): Map<number, RegExpMatchArray> {
  const items = new Map<number, RegExpMatchArray>();
  blocks.forEach((block, i) => {
    const match = block.kind === 'line' ? block.text.match(NUMBERED_TITLE_RE) : null;
    if (match) items.set(i, match);
  });
  const starts = [...items.keys()];
  const counts = starts.length >= 2 && starts.every((at, i) => Number(items.get(at)![1]) === i + 1);
  return counts && lastCommand > starts[0]! ? items : new Map();
}

const STEP_CARD_COLOR = 0x5865f2;
export const COPY_COMMAND_CUSTOM_ID = 'reply:copy';
export const WORKTREE_RAN_CUSTOM_ID = 'panel:worktree:ran';

/** What to send to Discord for one part of a reply: text, a step card, or a framed command. */
export function buildReplyMessagePayload(
  message: DiscordReplyMessage,
  opts?: { worktreeConfirm?: 'ready' | 'done' },
): string | Record<string, unknown> {
  if (message.step !== undefined) {
    return {
      embeds: [{
        title: message.step,
        ...(message.content ? { description: message.content } : {}),
        color: STEP_CARD_COLOR,
      }],
      allowed_mentions: { parse: [] },
    };
  }
  if (!message.copyOnly) return message.content;
  const framed = `\`\`\`bash\n${message.content}\n\`\`\``;
  // A frame cannot hold its own fence. Without one, suppress link previews (4).
  if (message.content.includes('```') || framed.length > DISCORD_MESSAGE_CONTENT_MAX_LEN) {
    return { content: message.content, flags: 4, allowed_mentions: { parse: [] } };
  }
  const buttons: DiscordButtonComponent[] = [
    { type: 2, style: 2, label: '📋 Copy', custom_id: COPY_COMMAND_CUSTOM_ID },
  ];
  if (opts?.worktreeConfirm === 'ready') {
    buttons.push({
      type: 2,
      style: 3,
      label: '✅ Đã chạy — Xóa worktree',
      custom_id: WORKTREE_RAN_CUSTOM_ID,
    });
  } else if (opts?.worktreeConfirm === 'done') {
    buttons.push({
      type: 2,
      style: 3,
      label: '✅ Đã xóa worktree',
      custom_id: WORKTREE_RAN_CUSTOM_ID,
      disabled: true,
    });
  }
  return {
    content: framed,
    allowed_mentions: { parse: [] },
    components: [{
      type: 1,
      components: buttons,
    }],
  };
}

/** The raw command inside a framed message, for the copy button. */
export function unframeCommand(content: unknown): string | null {
  const match = typeof content === 'string' ? content.match(/^```bash\n([\s\S]+)\n```$/) : null;
  return match ? match[1]! : null;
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

export function parsePreExecCustomId(customId: string): { approved: boolean; requestId: string } | null {
  const match = /^preexec:(approve|deny):([0-9a-f]{16})$/.exec(customId);
  return match ? { approved: match[1] === 'approve', requestId: match[2] } : null;
}

export function buildPreExecCardPayload(input: {
  requestId: string;
  runId: string;
  tool: string;
  subject: string;
  reasons: readonly string[];
  mentionUserIds?: readonly string[];
}): DiscordMessagePayload {
  const mention = buildMentionContent('🔔 Agent đang chờ bạn duyệt lệnh', input.mentionUserIds);
  return {
    ...mention,
    embeds: [{
      title: '⛔ Lệnh đang chờ duyệt trước khi chạy',
      description: `\`\`\`\n${input.subject.replace(/```/g, '` ` `').slice(0, 1500)}\n\`\`\``,
      color: 0xdc2626,
      fields: [{ name: input.tool, value: input.reasons.join('\n').slice(0, 900) || '-' }],
      footer: { text: `run ${input.runId || '-'} • tự từ chối nếu không trả lời` },
      timestamp: new Date().toISOString(),
    }],
    components: [{
      type: 1,
      components: [
        { type: 2, style: 3, label: 'Cho chạy', custom_id: `preexec:approve:${input.requestId}` },
        { type: 2, style: 4, label: 'Từ chối', custom_id: `preexec:deny:${input.requestId}` },
      ],
    }],
  };
}

export function buildPreExecSettledUpdate(input: {
  tool: string;
  subject: string;
  runId: string;
  status: 'approved' | 'denied' | 'timeout' | 'cancelled';
  by: string;
}): DiscordMessagePayload {
  const statusMap = {
    approved: { title: '✅ Lệnh đã được cho chạy', color: COLOR_LOW },
    denied: { title: '🚫 Lệnh đã bị từ chối', color: COLOR_REJECTED },
    timeout: { title: '⏱️ Hết giờ — Lệnh tự động bị từ chối', color: COLOR_EXPIRED },
    cancelled: { title: '🛑 Đã hủy yêu cầu duyệt lệnh', color: COLOR_EXPIRED },
  } as const;
  const meta = statusMap[input.status];
  return {
    embeds: [{
      title: meta.title,
      description: `\`\`\`\n${input.subject.replace(/```/g, '` ` `').slice(0, 1500)}\n\`\`\``,
      color: meta.color,
      fields: [{ name: input.tool, value: `Trạng thái: \`${input.status}\` (\`${truncate(input.by, 80)}\`)` }],
      footer: { text: `run ${input.runId || '-'}` },
      timestamp: new Date().toISOString(),
    }],
    components: [],
  };
}

export function buildDecomposePlanCardPayload(input: {
  planId: string;
  goal: string;
  subtasks: ReadonlyArray<{ title: string; tier: string; files?: readonly string[] }>;
  mode: string;
  status: 'pending' | 'running' | 'cancelled';
  queuedTaskIds?: readonly string[];
  decidedBy?: string;
  mentionUserIds?: readonly string[];
}): DiscordMessagePayload {
  const lines = input.subtasks.map((st, idx) => {
    const fileText = st.files && st.files.length > 0
      ? ` — ${st.files.slice(0, 3).map((f) => `\`${f}\``).join(', ')}${st.files.length > 3 ? ` (+${st.files.length - 3})` : ''}`
      : '';
    return `${idx + 1}. **${truncate(st.title, 80)}** (\`${st.tier}\`)${fileText}`;
  });
  const fields: DiscordEmbedField[] = [
    { name: `Subtasks (${input.subtasks.length})`, value: truncate(lines.join('\n') || '(trống)', 1000) },
    { name: 'Chế độ chạy', value: `worktree riêng • \`${input.mode}\``, inline: true },
    { name: 'Mã kế hoạch', value: `\`${input.planId}\``, inline: true },
  ];
  if (input.status === 'running' && input.queuedTaskIds && input.queuedTaskIds.length > 0) {
    fields.push({
      name: 'Đã xếp hàng',
      value: truncate(input.queuedTaskIds.map((id) => `\`${id}\``).join(', '), 900),
    });
  }
  const title = input.status === 'pending'
    ? '🧩 Kế hoạch chia nhỏ task song song'
    : input.status === 'running'
      ? `🚀 Đã chạy song song ${input.subtasks.length} subtask`
      : '✖ Đã hủy kế hoạch chia nhỏ';
  const color = input.status === 'pending'
    ? COLOR_RUNNING
    : input.status === 'running'
      ? COLOR_LOW
      : COLOR_EXPIRED;
  const footerActor = input.decidedBy ? ` • bởi ${input.decidedBy}` : '';
  const mention = input.status === 'pending'
    ? buildMentionContent('🔔 Agent đã chia nhỏ task, chờ bạn duyệt chạy', input.mentionUserIds)
    : {};
  return {
    ...mention,
    embeds: [{
      title,
      description: truncate(input.goal, 400),
      color,
      fields,
      footer: { text: truncate(`Plan: ${input.planId}${footerActor}`, DISCORD_EMBED_FOOTER_MAX_LEN) },
      timestamp: new Date().toISOString(),
    }],
    components: input.status === 'pending'
      ? [{
          type: 1,
          components: [
            {
              type: 2,
              style: 3,
              label: `🚀 Chạy song song (${input.subtasks.length} worktree)`,
              custom_id: buildPanelCustomId('decompose', 'run', input.planId),
            },
            {
              type: 2,
              style: 4,
              label: '✖ Hủy',
              custom_id: buildPanelCustomId('decompose', 'cancel', input.planId),
            },
          ],
        }]
      : [],
  };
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

export function buildPanelCustomId(scope: PanelScope, action: string, target?: string): string {
  const cleanAction = action.trim();
  if (!VALID_PANEL_SCOPES.has(scope) || !cleanAction || cleanAction.includes(':')) {
    throw new Error(`Invalid panel custom_id: scope=${String(scope)}, action=${String(action)}`);
  }
  const cleanTarget = target?.trim();
  if (cleanTarget && cleanTarget.includes(':')) {
    throw new Error(`Invalid panel custom_id target: ${cleanTarget}`);
  }
  const id = cleanTarget
    ? `${PANEL_CUSTOM_ID_PREFIX}:${scope}:${cleanAction}:${cleanTarget}`
    : `${PANEL_CUSTOM_ID_PREFIX}:${scope}:${cleanAction}`;
  if (id.length > DISCORD_CUSTOM_ID_MAX_LEN) {
    throw new Error(`Panel custom_id exceeds Discord max length (${DISCORD_CUSTOM_ID_MAX_LEN}).`);
  }
  return id;
}

export function parsePanelCustomId(
  customId: string,
): { scope: PanelScope; action: string; target?: string } | null {
  if (typeof customId !== 'string' || customId.length > DISCORD_CUSTOM_ID_MAX_LEN) {
    return null;
  }
  const parts = customId.split(':');
  if ((parts.length !== 3 && parts.length !== 4) || parts[0] !== PANEL_CUSTOM_ID_PREFIX) {
    return null;
  }
  const scope = parts[1] as PanelScope;
  const action = parts[2]?.trim() ?? '';
  const target = parts.length === 4 ? (parts[3]?.trim() ?? '') : undefined;
  if (!VALID_PANEL_SCOPES.has(scope) || !action) {
    return null;
  }
  if (parts.length === 4 && !target) {
    return null;
  }
  return target ? { scope, action, target } : { scope, action };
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

  const installLabel = input.projectName ? 'Cài cho project này' : 'Cài chung';
  const buttonLabel = (rec: keyof typeof SKILL_RECOMMENDATION_BUTTON_LABELS_VI): string =>
    rec === 'install_full' ? installLabel : SKILL_RECOMMENDATION_BUTTON_LABELS_VI[rec];

  const recLabel = aiReview
    ? (() => {
        const btn = buttonLabel(aiReview.recommendation);
        const hint = aiReview.recommendation === 'install_partial' && !hasValidPartial
          ? '→ Bấm **Thẩm định lại** để tạo bản rút gọn'
          : `→ Bấm **${btn}**`;
        return `${aiReview.recommendationLabelVi}\n${hint}`;
      })()
    : staticImpact
      ? (() => {
          const btn = buttonLabel(staticImpact.recommendation);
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
    { name: 'Project', value: truncate(input.projectName ?? 'Chưa rõ', 100), inline: true },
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
            label: installLabel,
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
      ...(input.projectName
        ? [{
            type: 1 as const,
            components: [
              {
                type: 2 as const,
                style: 2 as const,
                label: 'Cài chung mọi project',
                custom_id: buildProposalCustomId('approve_shared', input.proposalId),
              },
              {
                type: 2 as const,
                style: 2 as const,
                label: 'Cài chung 1 phần',
                custom_id: buildProposalCustomId('partial_shared', input.proposalId),
                disabled: !hasValidPartial,
              },
            ],
          }]
        : []),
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
  const t = (vi: string, en: string): string => (/^vi\b/i.test(input.lang ?? 'vi') ? vi : en);
  const safeUrl = input.htmlUrl.startsWith('https://github.com/')
    ? input.htmlUrl
    : `https://github.com/${input.repoFullName}`;
  const starsText = `${Math.max(0, Math.floor(input.stars)).toLocaleString('en-US')}★`;
  const forksText = `${Math.max(0, Math.floor(input.forks)).toLocaleString('en-US')} forks`;
  const langText = input.language?.trim() || t('Đa ngôn ngữ', 'Multiple');
  const licenseText = input.license?.trim() || t('Chưa rõ', 'Unknown');
  const profilesText = input.matchedProfiles.length > 0
    ? input.matchedProfiles.map((p) => `\`${p}\``).join(', ')
    : 'radar';
  const signalsText = input.signals.length > 0
    ? input.signals.slice(0, 8).map((s) => `\`${s}\``).join(', ')
    : t('không có', 'none');
  const learningsText = input.learnings.length > 0
    ? input.learnings.slice(0, 4).map((l) => `• ${l}`).join('\n')
    : t('• Cần đọc thêm README để rút ra điểm đáng học.', '• Read the README to see what is worth learning.');
  const unknownText = t('Chưa rõ', 'Unknown');
  const ownerText = input.ownerType === 'Organization'
    ? t('Tổ chức', 'Organization')
    : input.ownerType === 'User' ? t('Cá nhân', 'Individual') : unknownText;
  const originText = [
    `${t('Chủ repo', 'Owner')}: **${ownerText}**`,
    `${t('Tạo ngày', 'Created')}: **${input.createdAt?.slice(0, 10) || unknownText}**`,
    ...(input.fastStars
      ? [t('⚠️ Repo mới mà sao tăng rất nhanh (ước lượng)', '⚠️ New repo gaining stars very fast (estimate)')]
      : []),
  ].join('\n');
  const safetyText = input.safetyPassed
    ? t('PASS — Chỉ đọc, 0 tự động cài/sửa', 'PASS — Read-only, nothing is installed or changed')
    : input.installScriptOnly
      ? t(
        'CẢNH BÁO — README có lệnh tải script về chạy thẳng (`curl | sh`). Đọc script trước khi tự cài; bot không chạy lệnh này.',
        'WARNING — The README pipes a downloaded script into a shell (`curl | sh`). Read it before installing; the bot does not run it.',
      )
      : t(
        `CẢNH BÁO — ${((input.safetyWarnings ?? []).slice(0, 2).join('; ')) || 'Đã lọc nội dung đáng ngờ'}`,
        'WARNING — Suspicious content was filtered out',
      );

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
          { name: t('Chỉ số', 'Stats'), value: truncate(`${starsText} • ${forksText}\n${t('Ngôn ngữ', 'Language')}: **${langText}**\nLicense: **${licenseText}**\n${t('Cập nhật cuối', 'Last update')}: **${input.pushedAt?.slice(0, 10) || t('Chưa rõ', 'Unknown')}**`, 240), inline: true },
          { name: t('Chủ đề khớp', 'Matched topics'), value: truncate(profilesText, 240), inline: true },
          { name: t('An toàn', 'Safety'), value: truncate(safetyText, 260), inline: true },
          { name: t('Nguồn gốc', 'Origin'), value: truncate(originText, 240), inline: true },
          ...(input.helps ? [{ name: t('Giúp được gì', 'How it may help'), value: truncate(input.helps, 500) }] : []),
          { name: t('Điểm đáng học', 'Worth learning'), value: truncate(learningsText, 950) },
          { name: t('Tín hiệu kỹ thuật', 'Technical signals'), value: truncate(signalsText, 400), inline: true },
          { name: t('Slug gợi ý', 'Suggested slug'), value: truncate(`\`${input.suggestedSkillSlug}\``, 120), inline: true },
          { name: t('Mã đề xuất', 'Proposal ID'), value: truncate(input.proposalId, 100), inline: true },
        ],
        footer: {
          text: truncate(
            t(
              `Mã: ${input.proposalId} • Radar chỉ đọc — Cần xác nhận thủ công • Chat trực tiếp trong thread (/new để reset)`,
              `ID: ${input.proposalId} • Read-only radar — Needs your confirmation • Chat in the thread (/new to reset)`,
            ),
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
            label: t('🔍 Khảo sát code (Sandbox)', '🔍 Explore code (Sandbox)'),
            custom_id: buildProposalCustomId('task', input.proposalId),
          },
          {
            type: 2,
            style: 3,
            label: t('🧩 Tạo Skill', '🧩 Create skill'),
            custom_id: buildProposalCustomId('skill', input.proposalId),
          },
          {
            type: 2,
            style: 4,
            label: t('✖ Bỏ qua', '✖ Skip'),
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
  if (input.worktreeLabel?.trim()) {
    fields.push({ name: 'Worktree', value: truncate(input.worktreeLabel.trim(), 200), inline: true });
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
  // The full worktree summary below already names the branch.
  if (!input.worktree && input.worktreeLabel?.trim()) {
    fields.push({ name: 'Worktree', value: truncate(input.worktreeLabel.trim(), 200), inline: true });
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
    components: [],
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

  const mention = buildMentionContent('🔔 Agent đang chờ bạn duyệt HITL', input.mentionUserIds);
  return {
    ...mention,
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
  const rawNorm = (topic ?? 'overview').trim().toLowerCase() || 'overview';
  const norm =
    rawNorm === 'routing'
      ? 'model'
      : rawNorm === 'worktree'
        ? 'project'
        : rawNorm;

  if (norm === 'model') {
    return {
      title: `🎛️ Bảng /model Tương tác & Định tuyến Tải (${brandLabel})`,
      description:
        'Chỉ cần gõ **`/model`** (không cần tham số) để mở bảng cấu hình bằng **Dropdown & Nút bấm** ngay trên Discord:',
      color: COLOR_RUNNING,
      fields: [
        {
          name: '1️⃣ Chọn trực quan trong `/model`',
          value: [
            '• **Model:** Tự động theo bậc tải (khuyên dùng) hoặc ghim model live từ `agy models`, **Claude Opus/Sonnet**, **Codex** (không đưa Haiku vào chat trực tiếp).',
            '• **CLI:** `auto` / `agy` / `claude` / `codex`.',
            '• **Bậc tải:** `auto` / `fast` / `low` / `medium` / `high`.',
            '• **Chia pha:** `auto` / `single` (1 lượt) / `phased` (Plan → Code).',
          ].join('\n'),
        },
        {
          name: '2️⃣ Các nút điều khiển nhanh',
          value: [
            '• **🤖 Về Tự động** — Xóa ghim model, đưa CLI/bậc tải/chia pha về `auto`.',
            '• **🔓 Linh hoạt ↔ 🔒 Khóa cứng** — Cho phép failover/chia pha khi ghim (`flexible`) hoặc ép cứng model (`strict`).',
            '• **🎯 Ưu tiên Bậc tải ↔ Năng lực** — Đổi giữa `tier_first` và `capability_first`.',
            '• **📊 Xem ma trận** — Mở rộng bảng ánh xạ bậc tải → model hiện hành & cooldown.',
          ].join('\n'),
        },
        {
          name: '3️⃣ Thử phân bậc 0-token',
          value: 'Dùng `/model test:<câu lệnh mẫu>` để xem trước vai trò, bậc tải, model được chọn và kế hoạch chia pha mà **không tốn quota**.',
        },
      ],
      footer: { text: 'Gợi ý: /model • /model test:thiết kế schema • /help topic:tasks' },
      timestamp: new Date().toISOString(),
    };
  }

  if (norm === 'tasks') {
    return {
      title: `⚡ Điều khiển Task, /compact & HITL (${brandLabel})`,
      description: 'Luồng giao việc qua kênh/forum đã gắn project hoặc chạy nhanh bằng `/run`:',
      color: COLOR_LOW,
      fields: [
        {
          name: 'Quy trình `/run` mới',
          value: [
            '• `/run prompt:...` (mặc định `workflow:plan`) — Chỉ đọc, phân tích & lập kế hoạch.',
            '• `/run prompt:... workflow:grill` — Hỏi ngược từng câu (kèm gợi ý) để chốt yêu cầu.',
            '• `/run prompt:... workflow:goal` — Tự chủ thực hiện & kiểm chứng đến khi xong (theo mode của project).',
            '• Tùy chọn phụ: `tier`, `split`, `harness` (`all` = song song mọi CLI), `isolation:worktree`.',
          ].join('\n'),
        },
        {
          name: 'Quản lý phiên & Hàng đợi',
          value: [
            '• `/compact [focus]` — Tóm tắt thread thành checkpoint gọn rồi mở phiên CLI mới cho nhẹ quota.',
            '• `/new` — Xóa sạch phiên hội thoại & checkpoint để bắt đầu từ đầu.',
            '• `/stop` (hoặc nút **⏹ Stop** trên thẻ) — Dừng ngay task đang chạy.',
            '• `/status` — Xem trạng thái trực tiếp kèm nút **⏸ Tạm dừng / ▶ Tiếp tục** hàng đợi.',
          ].join('\n'),
        },
        {
          name: 'Cổng an toàn HITL (Fail-Closed)',
          value:
            'Mọi thao tác chạm secret, lệnh hệ thống, `git push` hoặc xóa file tự dừng chờ duyệt qua thẻ **Approve / Reject / Pause**.',
        },
      ],
      footer: { text: 'Gợi ý: /status • /compact • /help topic:project' },
      timestamp: new Date().toISOString(),
    };
  }

  if (norm === 'project') {
    return {
      title: `📁 /project, Git Worktree & Chạy song song Đa CLI`,
      description: 'Quản lý cấu hình kênh/project và cô lập nhánh git an toàn:',
      color: COLOR_RESOLVED,
      fields: [
        {
          name: 'Subcommand `/project`',
          value: [
            '• `/project config` — Bảng tương tác chỉnh `mode` (`turbo`/`accept-edits`/`plan`), `isolation`, và `busy` (`queue`/`steer`).',
            '• `/project bind` — Gắn kênh/forum hiện tại với thư mục dự án trong allowlist.',
            '• `/project forum` — Tạo Forum mới và tự gắn với workspace.',
            '• `/project kanban` — Xem bảng Kanban tiến độ của project.',
          ].join('\n'),
        },
        {
          name: 'Subcommand `/worktree`',
          value:
            '`/worktree list` (chọn mục để xem/xóa) • `/worktree inspect` • `/worktree cleanup` • `/worktree remove` • `/worktree prune` — bỏ `target` = thread hiện tại',
        },
        {
          name: 'Đối chiếu song song Đa CLI',
          value:
            'Chạy `/run prompt:... harness:all isolation:worktree` để tự tạo worktree riêng cho từng CLI đang bật (`agy`, `claude`, `codex`).',
        },
      ],
      footer: { text: 'Gợi ý: /project config • /worktree list' },
      timestamp: new Date().toISOString(),
    };
  }

  if (norm === 'memory') {
    return {
      title: `📚 /learn, /memory & Dynamic Skills Hub`,
      description: 'Học có duyệt, lưu trữ rõ ràng giữa ghi chú cá nhân, thói quen và bài học kỹ thuật:',
      color: COLOR_RUNNING,
      fields: [
        {
          name: '🎓 `/learn [focus]` (Mới)',
          value:
            'Đọc lại lịch sử thread hiện tại, rút trích ghi chú `MEMORY.md`, thói quen `USER.md` & bài học Core rồi gửi **thẻ duyệt** (Lưu tất cả / Chỉ Memory / Chỉ Lesson / Bỏ qua).',
        },
        {
          name: 'Subcommand `/memory`',
          value: [
            '• `/memory view` • `/memory add text:...` • `/memory edit action:patch|remove ...`',
            '• `/memory find query:...` — Tìm lịch sử cũ bằng SQLite FTS5.',
            '• `/memory profile` — Quản lý hồ sơ `USER.md` & duyệt đề xuất thói quen.',
            '• `/memory maintain action:compact|audit|archive|supersede|promote|sync|undo`',
          ].join('\n'),
        },
        {
          name: 'Subcommand `/skills`',
          value:
            '`/skills list` • `/skills audit` • `/skills candidates` • `/skills propose` • `/skills review` • `/skills preview` • `/skills decide`',
        },
      ],
      footer: { text: 'Gợi ý: /learn • /memory view • /skills candidates' },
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
          name: 'Subcommand `/radar`',
          value: '`/radar status` • `/radar scan [topic] [limit] [days] [dry_run]` • `/radar list` • `/radar reset` • `/radar cleanup`\nTrong kênh project: `/radar profile [topics]` • `/radar enable` • `/radar disable`',
        },
        {
          name: 'Quy trình 4 bước trên thẻ tương tác',
          value: [
            '1. `/radar scan` → Đăng thẻ repo kèm kiểm tra prompt-injection.',
            '2. **🔍 Khảo sát code:** Clone chỉ-đọc cô lập rồi đối chiếu mã nguồn project nội bộ.',
            '3. **💡 Plan Ý tưởng / 🧪 Benchmark:** Lập kế hoạch cho project đích.',
            '4. **🚀 Triển khai:** Code & test trên worktree tạm, duyệt giữ hoặc dọn sạch.',
          ].join('\n'),
        },
      ],
      footer: { text: 'Gợi ý: /radar status • /radar scan dry_run:true' },
      timestamp: new Date().toISOString(),
    };
  }

  return {
    title: `🧭 Các lệnh Slash (/) — ${brandLabel}`,
    description:
      'Gõ `/` trên Discord để chọn nhanh (có mô tả tiếng Việt & subcommand chuẩn). Xem sâu bằng `/help topic:<chuyên-mục>`:',
    color: COLOR_RUNNING,
    fields: [
      {
        name: '⚡ Làm việc hằng ngày (5 lệnh)',
        value: '`/run` _(plan/grill/goal)_ • `/compact` _(nén phiên)_ • `/stop` • `/new` • `/status` _(có nút Pause/Resume)_',
      },
      {
        name: '🎛️ Model & Project (3 lệnh)',
        value: '`/model` _(Bảng dropdown chọn nhanh + `test`)_ • `/project` _(config/bind/forum/kanban)_ • `/worktree`',
      },
      {
        name: '🎓 Học & Bộ nhớ (3 lệnh)',
        value: '`/learn` _(rút trích bài học có thẻ duyệt)_ • `/improve` _(bot tự sửa code của nó, bạn triển khai)_ • `/memory` _(view/add/edit/find/profile/maintain)_',
      },
      {
        name: '🛠️ Tiện ích & Giám sát (5 lệnh)',
        value: '`/skills` • `/radar` • `/usage` _(limit/project)_ • `/fleet` • `/help`',
      },
    ],
    footer: { text: 'Chuyên mục: /help topic:model • tasks • project • memory • radar' },
    timestamp: new Date().toISOString(),
  };
}

export function buildTaskStatsEmbed(title: string, stats: TaskStats, checks: readonly CheckStats[] = []): Record<string, unknown> {
  const pct = (part: number, total: number): string => (total > 0 ? `${Math.round((part / total) * 100)}%` : '–');
  const time = (ms: number): string => {
    const sec = Math.round(ms / 1000);
    if (sec < 60) return `${sec}s`;
    if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
    return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
  };
  return {
    title: truncate(redactSecrets(title), 256),
    color: 0x5865f2,
    fields: [
      {
        name: 'Lượt chạy',
        value: `✅ ${stats.completed} xong (${pct(stats.completed, stats.finished)}) • ❌ ${stats.failed} lỗi/từ chối • ⏹️ ${stats.cancelled} dừng`,
      },
      {
        name: 'Xong ngay lượt đầu',
        value: `${stats.oneShotJobs}/${stats.jobs} việc (${pct(stats.oneShotJobs, stats.jobs)}) • trung bình ${(stats.finished / Math.max(1, stats.jobs)).toFixed(1)} lượt/việc`,
      },
      {
        name: 'Thời gian (gồm chờ duyệt)',
        value: stats.medianDurationMs === null
          ? '–'
          : `Trung vị ${time(stats.medianDurationMs)} • tổng ${time(stats.totalDurationMs)}`,
      },
      {
        name: 'Theo CLI',
        value: truncate(
          stats.workers.slice(0, 8)
            .map((w) => `\`${redactSecrets(w.worker)}\`: ${w.completed}/${w.finished} xong`)
            .join('\n') || '–',
          1024,
        ),
      },
      ...(checks.length > 0
        ? [{
            name: 'Test và CI theo model',
            value: truncate(
              checks.slice(0, 8)
                .map((c) => `\`${redactSecrets(c.model)}\` (${c.source === 'ci' ? 'CI' : 'test trước khi merge/PR'}): xanh ngay lần đầu `
                  + `${c.firstPass}/${c.branches} nhánh (${pct(c.firstPass, c.branches)}) • ${(c.failedCommits / c.branches).toFixed(1)} lần đỏ/nhánh`)
                .join('\n'),
              1024,
            ),
          }]
        : []),
    ],
    footer: { text: '"Xong" là AI chạy hết lượt, chưa chắc đã đúng. Một việc = một thread.' },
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
    src === 'runtime' ? 'runtime `/model`' : src === 'env' ? '`.env` install' : 'default';
  const pinDesc = input.pinnedModelPolicy === 'strict'
    ? '**`strict`** — Khóa cứng model ghim (tắt chia pha 2 bước, failover & leo thang khi đang ghim).'
    : '**`flexible`** — Vẫn cho failover, leo thang & chia pha bỏ qua model ghim khi cần.';
  const capDesc = input.capabilityMode === 'capability_first'
    ? '**`capability_first`** — Ưu tiên nhóm khớp capability trước bậc tải & tự suy luận ở `route auto`.'
    : '**`tier_first`** — Ưu tiên thứ tự bậc tải (`tIdx`) trước; chỉ lọc capability khi truyền tường minh.';

  return {
    title: truncate(input.title ?? '⚙️ Cài đặt Định tuyến & Chính sách Model', 250),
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
          '• `/model` → nút **Ghim: Linh hoạt / Khóa cứng**',
          '• `/model` → nút **Ưu tiên: Bậc tải / Năng lực**',
        ].join('\n'),
      },
    ],
    footer: { text: 'Xem hướng dẫn đầy đủ: /help • /help topic:model' },
    timestamp: new Date().toISOString(),
  };
}

export interface ModelSetupPanelInput {
  projectName?: string | null;
  hasProject: boolean;
  defaultHarness: 'auto' | 'agy' | 'claude' | 'codex';
  defaultTier: 'auto' | 'fast' | 'low' | 'medium' | 'high';
  splitStrategy: 'auto' | 'single' | 'phased';
  preferredModel: string | null;
  pinnedModelPolicy: 'flexible' | 'strict';
  capabilityMode: 'tier_first' | 'capability_first';
  enabledHarnesses: readonly ('agy' | 'claude' | 'codex')[];
  availableModels: ReadonlyArray<{ slug: string; displayName: string }>;
  showMatrix?: boolean;
  matrixLines?: readonly string[];
  cooldownSummary?: string;
  feedbackNote?: string;
}

function modelSortScore(slug: string, displayName: string): number {
  const hay = `${slug} ${displayName}`.toLowerCase();
  if (hay.includes('orchestrator')) return 1;
  return 10;
}

export function buildModelSetupPanelPayload(input: ModelSetupPanelInput): DiscordMessagePayload {
  const modelOptions: DiscordSelectMenuOption[] = [
    {
      label: truncate('🔄 Tự động theo bậc tải (khuyên dùng)', 100),
      value: '__auto__',
      description: truncate('Để bộ định tuyến tự chọn & xoay model', 100),
      default: !input.preferredModel,
    },
  ];
  const seenValues = new Set<string>(['__auto__']);

  const sortedAgy = [...input.availableModels].sort(
    (a, b) => modelSortScore(a.slug, a.displayName) - modelSortScore(b.slug, b.displayName),
  );
  // Reserve room for Claude (2), Codex (1), and custom pinned (1).
  const maxAgyOptions = 20;
  for (const m of sortedAgy) {
    if (modelOptions.length >= 1 + maxAgyOptions) break;
    const rawValue = `agy:${m.slug}`.slice(0, 100);
    if (seenValues.has(rawValue)) continue;
    seenValues.add(rawValue);
    const matchesPinned = Boolean(
      input.preferredModel &&
      (input.preferredModel.toLowerCase() === m.slug.toLowerCase() ||
        input.preferredModel.toLowerCase() === m.displayName.toLowerCase()),
    );
    modelOptions.push({
      label: truncate(m.displayName || m.slug, 100),
      value: rawValue,
      description: truncate(`Antigravity CLI • ${m.slug}`, 100),
      default: matchesPinned,
    });
  }

  // Never offer Haiku in the direct chat model picker (delegated worker only).
  if (input.enabledHarnesses.includes('claude')) {
    const claudeChoices: Array<{ label: string; value: string; match: string; desc: string }> = [
      {
        label: 'Claude Opus (kiến trúc / audit sâu)',
        value: 'claude:opus',
        match: 'opus',
        desc: 'Claude Code CLI • tự chuyển CLI sang claude',
      },
      {
        label: 'Claude Sonnet (cân bằng / coding)',
        value: 'claude:sonnet',
        match: 'sonnet',
        desc: 'Claude Code CLI • tự chuyển CLI sang claude',
      },
    ];
    for (const c of claudeChoices) {
      if (modelOptions.length >= 24) break;
      const matchesPinned = Boolean(
        input.preferredModel &&
        input.preferredModel.toLowerCase().includes(c.match),
      );
      modelOptions.push({
        label: truncate(c.label, 100),
        value: c.value,
        description: truncate(c.desc, 100),
        default: matchesPinned,
      });
      seenValues.add(c.value);
    }
  }

  if (input.enabledHarnesses.includes('codex') && modelOptions.length < 24) {
    const matchesCodex = Boolean(
      !input.preferredModel && input.defaultHarness === 'codex',
    );
    modelOptions.push({
      label: 'Codex CLI (mặc định)',
      value: 'codex:default',
      description: 'Tự chuyển CLI sang Codex (dùng model mặc định)',
      default: matchesCodex,
    });
    seenValues.add('codex:default');
  }

  const hasSelected = modelOptions.some((o) => o.default);
  if (input.preferredModel && !hasSelected) {
    if (modelOptions.length >= 25) {
      modelOptions.pop();
    }
    const pinnedVal = `agy:${input.preferredModel}`.slice(0, 100);
    modelOptions.push({
      label: truncate(`📌 ${input.preferredModel} (đang ghim)`, 100),
      value: pinnedVal,
      description: 'Model đang ghim hiện tại',
      default: true,
    });
  }

  const harnessOptions: DiscordSelectMenuOption[] = [
    {
      label: 'Tự động (Auto)',
      value: 'auto',
      description: 'Bộ định tuyến tự chọn CLI phù hợp',
      default: input.defaultHarness === 'auto',
    },
    {
      label: `Antigravity CLI${input.enabledHarnesses.includes('agy') ? '' : ' (đang tắt)'}`,
      value: 'agy',
      description: 'Dùng agy CLI',
      default: input.defaultHarness === 'agy',
    },
    {
      label: `Claude Code CLI${input.enabledHarnesses.includes('claude') ? '' : ' (đang tắt)'}`,
      value: 'claude',
      description: 'Dùng claude CLI (Opus / Sonnet)',
      default: input.defaultHarness === 'claude',
    },
    {
      label: `Codex CLI${input.enabledHarnesses.includes('codex') ? '' : ' (đang tắt)'}`,
      value: 'codex',
      description: 'Dùng OpenAI codex CLI',
      default: input.defaultHarness === 'codex',
    },
  ];

  const tierOptions: DiscordSelectMenuOption[] = [
    { label: 'Auto — Tự động theo độ khó (Khuyên dùng)', value: 'auto', default: input.defaultTier === 'auto' },
    { label: 'Fast — Siêu nhanh / hỏi đáp ngắn', value: 'fast', default: input.defaultTier === 'fast' },
    { label: 'Low — Nhẹ / sửa 1 file, config', value: 'low', default: input.defaultTier === 'low' },
    { label: 'Medium — Cân bằng / tính năng, test', value: 'medium', default: input.defaultTier === 'medium' },
    { label: 'High — Nặng / kiến trúc, gỡ lỗi sâu', value: 'high', default: input.defaultTier === 'high' },
  ];

  const splitOptions: DiscordSelectMenuOption[] = [
    { label: 'Auto — Tự chia pha khi gặp việc nặng', value: 'auto', default: input.splitStrategy === 'auto' },
    { label: 'Single — Chạy thẳng 1 lượt duy nhất', value: 'single', default: input.splitStrategy === 'single' },
    { label: 'Phased — Luôn chia 2 pha (Plan → Code)', value: 'phased', default: input.splitStrategy === 'phased' },
  ];

  const pinPolicyLabel = input.pinnedModelPolicy === 'strict'
    ? '🔒 Khóa cứng (`strict` — tắt chia pha & failover khi ghim)'
    : '🔓 Linh hoạt (`flexible` — vẫn failover & chia pha khi cần)';
  const capModeLabel = input.capabilityMode === 'capability_first'
    ? '🎯 Ưu tiên Năng lực (`capability_first`)'
    : '🎯 Ưu tiên Bậc tải (`tier_first`)';

  const statusLine = input.preferredModel
    ? `Đang ghim **\`${redactSecrets(input.preferredModel)}\`**`
    : 'Đang chạy **Tự động theo bậc tải**';

  const fields: DiscordEmbedField[] = [
    {
      name: input.hasProject ? `Project: ${redactSecrets(input.projectName || 'unknown')}` : 'Chưa gắn project',
      value: input.hasProject
        ? `${statusLine}\nCLI: \`${input.defaultHarness}\` • Bậc tải: \`${input.defaultTier}\` • Chia pha: \`${input.splitStrategy}\``
        : 'Kênh này chưa gắn project (`/project bind`). Bạn vẫn chỉnh được chính sách toàn cục bên dưới.',
    },
    {
      name: 'Chính sách toàn cục',
      value: `${pinPolicyLabel}\n${capModeLabel}`,
    },
  ];

  if (input.showMatrix && input.matrixLines && input.matrixLines.length > 0) {
    fields.push({
      name: 'Ma trận Bậc tải → Model hiện hành',
      value: truncate(input.matrixLines.join('\n'), 1000),
    });
  }
  if (input.showMatrix && input.cooldownSummary) {
    fields.push({
      name: 'Cooldown / Circuit Breaker',
      value: truncate(input.cooldownSummary, 600),
    });
  }
  if (input.feedbackNote) {
    fields.push({
      name: 'Cập nhật gần nhất',
      value: truncate(redactSecrets(input.feedbackNote), 300),
    });
  }

  return {
    embeds: [
      {
        title: '🎛️ Cài đặt Model & Định tuyến',
        description: input.hasProject
          ? 'Chọn trực tiếp ở 4 ô bên dưới — thay đổi áp dụng ngay, không cần gõ slug:'
          : 'Chạy trong kênh đã `/project bind` để chỉnh riêng model/CLI/bậc tải cho project.',
        color: COLOR_RUNNING,
        fields,
        footer: { text: truncate('Thử phân tải 0-token: /model test:<câu lệnh>', DISCORD_EMBED_FOOTER_MAX_LEN) },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: buildPanelCustomId('model', 'pick_model'),
            placeholder: '1) Chọn Model (hoặc Tự động)',
            min_values: 1,
            max_values: 1,
            disabled: !input.hasProject,
            options: modelOptions,
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: buildPanelCustomId('model', 'pick_harness'),
            placeholder: '2) Chọn CLI Harness',
            min_values: 1,
            max_values: 1,
            disabled: !input.hasProject,
            options: harnessOptions,
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: buildPanelCustomId('model', 'pick_tier'),
            placeholder: '3) Chọn Bậc tải mặc định',
            min_values: 1,
            max_values: 1,
            disabled: !input.hasProject,
            options: tierOptions,
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: buildPanelCustomId('model', 'pick_split'),
            placeholder: '4) Chọn Chia pha (Split)',
            min_values: 1,
            max_values: 1,
            disabled: !input.hasProject,
            options: splitOptions,
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label: '🤖 Về Tự động',
            custom_id: buildPanelCustomId('model', 'reset_auto'),
            disabled: !input.hasProject,
          },
          {
            type: 2,
            style: 2,
            label: input.pinnedModelPolicy === 'strict' ? '🔒 Ghim: Khóa cứng' : '🔓 Ghim: Linh hoạt',
            custom_id: buildPanelCustomId('model', 'toggle_pin_policy'),
          },
          {
            type: 2,
            style: 2,
            label: input.capabilityMode === 'capability_first' ? '🎯 Ưu tiên: Năng lực' : '🎯 Ưu tiên: Bậc tải',
            custom_id: buildPanelCustomId('model', 'toggle_cap_mode'),
          },
          {
            type: 2,
            style: 1,
            label: input.showMatrix ? '📋 Ẩn ma trận' : '📊 Xem ma trận',
            custom_id: buildPanelCustomId('model', input.showMatrix ? 'hide_matrix' : 'show_matrix'),
          },
        ],
      },
    ],
  };
}

export interface ProjectConfigPanelInput {
  projectName: string;
  workdir: string;
  defaultMode: 'turbo' | 'accept-edits' | 'plan';
  isolationMode: 'none' | 'worktree';
  busyInputMode: 'queue' | 'steer';
  defaultHarness: string;
  defaultTier: string;
  feedbackNote?: string;
}

export function buildProjectConfigPanelPayload(input: ProjectConfigPanelInput): DiscordMessagePayload {
  const fields: DiscordEmbedField[] = [
    {
      name: 'Cấu hình hiện hành',
      value: [
        `• Chế độ chạy: \`${input.defaultMode}\``,
        `• Worktree: \`${input.isolationMode}\``,
        `• Khi thread bận: \`${input.busyInputMode}\``,
        `• CLI / Bậc tải: \`${input.defaultHarness}\` / \`${input.defaultTier}\` _(chỉnh ở \`/model\`)_`,
        `• Thư mục: \`${redactSecrets(input.workdir)}\``,
      ].join('\n'),
    },
  ];
  if (input.feedbackNote) {
    fields.push({ name: 'Cập nhật gần nhất', value: truncate(redactSecrets(input.feedbackNote), 300) });
  }
  return {
    embeds: [
      {
        title: truncate(`⚙️ Cấu hình Project — ${redactSecrets(input.projectName)}`, 250),
        description: 'Chọn nhanh chế độ chạy, cô lập worktree và cách xử lý khi thread đang bận:',
        color: COLOR_RUNNING,
        fields,
        footer: { text: 'Policy Gate + HITL luôn bảo vệ secret và thao tác phá hoại' },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: buildPanelCustomId('project', 'pick_mode'),
            placeholder: 'Chọn chế độ chạy (mode)',
            min_values: 1,
            max_values: 1,
            options: [
              { label: 'turbo — Tự sửa & test (có HITL)', value: 'turbo', default: input.defaultMode === 'turbo' },
              { label: 'accept-edits — Sửa file có kiểm soát', value: 'accept-edits', default: input.defaultMode === 'accept-edits' },
              { label: 'plan — Chỉ đọc & lập kế hoạch', value: 'plan', default: input.defaultMode === 'plan' },
            ],
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 3,
            custom_id: buildPanelCustomId('project', 'pick_isolation'),
            placeholder: 'Chọn cô lập git worktree',
            min_values: 1,
            max_values: 1,
            options: [
              { label: 'none — Chạy trực tiếp trên workspace', value: 'none', default: input.isolationMode === 'none' },
              { label: 'worktree — Nhánh git worktree cô lập', value: 'worktree', default: input.isolationMode === 'worktree' },
            ],
          },
        ],
      },
      {
        type: 1,
        components: [
          {
            type: 2,
            style: input.busyInputMode === 'steer' ? 1 : 2,
            label: input.busyInputMode === 'steer'
              ? '🔀 Khi bận: Bẻ lái (steer)'
              : '📥 Khi bận: Xếp hàng (queue)',
            custom_id: buildPanelCustomId('project', 'toggle_busy'),
          },
        ],
      },
    ],
  };
}

export interface WorktreePanelItem {
  id: string;
  projectName: string;
  threadId: string | null;
  branch: string;
  state: 'running' | 'dirty' | 'unmerged' | 'done' | 'error';
  changedFiles: number;
  unmergedCommits: number;
  hasIgnoredFiles?: boolean;
  /** Not made by the bot: listed and cleaned up, but outside the limit. */
  external?: boolean;
  taskPreview?: string;
}

/** Discord allows at most 25 options in one select menu. */
const WORKTREE_PANEL_MAX_ITEMS = 25;

function describeWorktreeState(item: WorktreePanelItem): { icon: string; label: string } {
  switch (item.state) {
    case 'running':
      return { icon: '🔵', label: 'đang chạy' };
    case 'dirty':
      return { icon: '🟡', label: `chưa lưu ${item.changedFiles} file` };
    case 'unmerged':
      return { icon: '🟠', label: `chưa merge ${item.unmergedCommits} commit` };
    case 'done':
      return item.hasIgnoredFiles
        ? { icon: '🟡', label: 'xong (còn file riêng)' }
        : { icon: '✅', label: 'xong' };
    default:
      return { icon: '❌', label: 'lỗi' };
  }
}

function worktreePlace(item: WorktreePanelItem): string {
  return item.threadId ? `<#${item.threadId}>` : `\`${item.branch}\``;
}

export function buildWorktreeListPayload(input: {
  items: WorktreePanelItem[];
  max: number;
  /** Bot-made worktrees on disk that the DB lost; they count toward max but have no menu entry. */
  lostPaths?: string[];
  /** Worktrees on disk that could not be registered; they do not count toward max. */
  externalCount?: number;
  note?: string;
}): DiscordMessagePayload {
  // Over the menu limit, hide finished ones first: the cleanup button still handles them.
  const rank = (item: WorktreePanelItem): number => (item.state === 'done' && !item.hasIgnoredFiles ? 1 : 0);
  const byProject = (a: WorktreePanelItem, b: WorktreePanelItem): number => a.projectName.localeCompare(b.projectName);
  const items = [...input.items].sort((a, b) => rank(a) - rank(b));
  const shown = items.slice(0, WORKTREE_PANEL_MAX_ITEMS).sort(byProject);
  const lines = [`**Worktree đang mở** (${items.filter((item) => !item.external).length + (input.lostPaths?.length ?? 0)}/${input.max})`];
  const lost = input.lostPaths ?? [];
  let project: string | undefined;
  shown.forEach((item, index) => {
    if (item.projectName !== project) {
      project = item.projectName;
      // Redact first: the surrounding underscores hide a token from the word-boundary patterns.
      lines.push(`__${redactSecrets(project)}__`);
    }
    const state = describeWorktreeState(item);
    lines.push(`${index + 1}. ${worktreePlace(item)} · ${state.icon} ${state.label}${item.external ? ' · tạo ngoài' : ''}`);
  });
  if (items.length > shown.length) {
    lines.push(`… còn ${items.length - shown.length} mục bị ẩn (xem bằng \`/worktree inspect target:<id|branch>\`)`);
  }
  if (items.length === 0 && lost.length === 0) lines.push('Không có worktree nào.');
  if (lost.length > 0) {
    lines.push('', `⚠️ ${lost.length} worktree của bot còn trên đĩa nhưng không có trong database, vẫn tính vào giới hạn:`);
    lines.push(...lost.slice(0, 5).map((dir) => `- \`${dir}\``));
    if (lost.length > 5) lines.push(`… còn ${lost.length - 5} mục`);
  }
  if (input.externalCount) lines.push('', `Có ${input.externalCount} worktree bot không quản lý được (bản clone, không ở trên nhánh nào, hoặc git không đọc được).`);
  if (items.some((item) => item.external)) lines.push('', 'Mục *tạo ngoài* không tính vào giới hạn.');
  if (input.note) lines.push('', input.note);

  const components: NonNullable<DiscordMessagePayload['components']> = [];
  if (shown.length > 0) {
    components.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: buildPanelCustomId('worktree', 'pick'),
          placeholder: 'Chọn một mục để xem hoặc xóa',
          options: shown.map((item, index) => ({
            label: truncate(redactSecrets(`${index + 1}. ${item.projectName} · ${describeWorktreeState(item).label}`), 100),
            value: item.id,
            ...(item.taskPreview ? { description: truncate(redactSecrets(item.taskPreview), 100) } : {}),
          })),
        },
      ],
    });
  }
  components.push({
    type: 1,
    components: [
      { type: 2, style: 2, label: '🔄 Làm mới', custom_id: buildPanelCustomId('worktree', 'refresh') },
      ...(items.some((item) => item.state === 'done' && !item.hasIgnoredFiles)
        ? [{ type: 2 as const, style: 1 as const, label: '🧹 Dọn cái đã xong', custom_id: buildPanelCustomId('worktree', 'cleanup') }]
        : []),
    ],
  });

  return {
    content: truncate(redactSecrets(lines.join('\n')), DISCORD_MESSAGE_CONTENT_MAX_LEN),
    allowed_mentions: { parse: [] },
    embeds: [],
    components,
  };
}

export function buildWorktreeDetailPayload(input: {
  item: WorktreePanelItem;
  diffStat?: string;
  /** Set when removing needs a second click; explains what would be lost. */
  confirmWarning?: string;
  /** Encodes the warned state so stale confirm clicks re-check before force-removing. */
  confirmStateToken?: string;
  /** True when git state cannot be verified, so force removal from the panel must be blocked. */
  confirmBlocked?: boolean;
}): DiscordMessagePayload {
  const { item } = input;
  const state = describeWorktreeState(item);
  const lines = [
    `${worktreePlace(item)} · ${state.icon} ${state.label}`,
    `Project: **${item.projectName}** • nhánh \`${item.branch}\``,
  ];
  if (input.diffStat) {
    lines.push(`\`\`\`text\n${truncate(input.diffStat.replace(/```/g, "'''"), 1200)}\n\`\`\``);
  }
  if (input.confirmWarning) lines.push(`⚠️ ${input.confirmWarning}`);

  const buttons: DiscordMessageComponent[] = [];
  if (item.state !== 'running' && !input.confirmBlocked) {
    const forceTarget = input.confirmStateToken ? `${item.id}@${input.confirmStateToken}` : item.id;
    buttons.push({
      type: 2,
      style: 4,
      label: input.confirmWarning ? 'Xác nhận xóa' : 'Xóa',
      custom_id: buildPanelCustomId('worktree', input.confirmWarning ? 'force' : 'remove', input.confirmWarning ? forceTarget : item.id),
    });
  }
  buttons.push({ type: 2, style: 2, label: '← Danh sách', custom_id: buildPanelCustomId('worktree', 'refresh') });

  return {
    content: truncate(redactSecrets(lines.join('\n')), DISCORD_MESSAGE_CONTENT_MAX_LEN),
    allowed_mentions: { parse: [] },
    embeds: [],
    components: [{ type: 1, components: buttons }],
  };
}

export function buildWorktreeRanConfirmCard(input: {
  lines: readonly string[];
  confirmKey?: string;
  blocked?: boolean;
}): DiscordMessagePayload {
  const components: DiscordMessagePayload['components'] = input.confirmKey && !input.blocked
    ? [{
        type: 1,
        components: [{
          type: 2,
          style: 4,
          label: '⚠️ Vẫn xóa worktree',
          custom_id: buildPanelCustomId('worktree', 'ran_force', input.confirmKey),
        }],
      }]
    : [];
  return {
    content: truncate(redactSecrets(input.lines.join('\n')), DISCORD_MESSAGE_CONTENT_MAX_LEN),
    allowed_mentions: { parse: [] },
    embeds: [],
    components,
  };
}

export function buildStatusPanelComponents(paused: boolean): Array<{
  type: 1;
  components: DiscordMessageComponent[];
}> {
  return [
    {
      type: 1,
      components: [
        {
          type: 2,
          style: paused ? 3 : 2,
          label: paused ? '▶ Tiếp tục hàng đợi' : '⏸ Tạm dừng hàng đợi',
          custom_id: buildPanelCustomId('status', 'toggle_pause'),
        },
      ],
    },
  ];
}

export interface LearnReviewCardInput {
  bundleId: string;
  projectName?: string | null;
  memoryItems: readonly string[];
  userItems: readonly string[];
  lessonItems: ReadonlyArray<{ title: string; content: string; tags: readonly string[]; verified: boolean; scope?: string }>;
  status?: 'pending' | 'applied' | 'rejected';
  decidedBy?: string | null;
  summaryNote?: string | null;
}

export function buildLearnReviewCardPayload(input: LearnReviewCardInput): DiscordMessagePayload {
  const status = input.status ?? 'pending';
  const fields: DiscordEmbedField[] = [];
  const memCount = input.memoryItems.length + input.userItems.length;
  const lessonCount = input.lessonItems.length;

  if (input.memoryItems.length > 0) {
    fields.push({
      name: `🧠 Ghi chú MEMORY.md (${input.memoryItems.length})`,
      value: truncate(input.memoryItems.map((m) => `• ${redactSecrets(m)}`).join('\n'), 950),
    });
  }
  if (input.userItems.length > 0) {
    fields.push({
      name: `👤 Thói quen USER.md (${input.userItems.length})`,
      value: truncate(input.userItems.map((u) => `• ${redactSecrets(u)}`).join('\n'), 950),
    });
  }
  if (input.lessonItems.length > 0) {
    fields.push({
      name: `📘 Bài học code (${input.lessonItems.length})`,
      value: truncate(
        input.lessonItems
          .map((l) => {
            const where = l.scope === 'global' || !input.projectName
              ? '🌐 mọi project'
              : `📁 chỉ ${truncate(redactSecrets(input.projectName), 60)}`;
            return `• **${redactSecrets(l.title)}** (${where}): ${truncate(redactSecrets(l.content), 220)}`;
          })
          .join('\n'),
        950,
      ),
    });
  }
  if (input.summaryNote) {
    fields.push({
      name: 'Kết quả xử lý',
      value: truncate(redactSecrets(input.summaryNote), 900),
    });
  }

  const title =
    status === 'applied'
      ? '✅ Đã lưu đề xuất từ /learn'
      : status === 'rejected'
        ? '❌ Đã bỏ qua đề xuất /learn'
        : '🎓 Đề xuất rút trích từ phiên (/learn)';
  const color =
    status === 'applied'
      ? COLOR_LOW
      : status === 'rejected'
        ? COLOR_REJECTED
        : COLOR_RUNNING;
  const desc =
    status === 'pending'
      ? `Tìm thấy **${memCount}** mục ghi chú/thói quen và **${lessonCount}** bài học${input.projectName ? ` từ project **${redactSecrets(input.projectName)}**` : ''}. Chọn mục muốn lưu:`
      : `Đã xử lý bởi ${input.decidedBy ? `<@${input.decidedBy}>` : 'operator'}.`;

  const components: Array<{ type: 1; components: DiscordMessageComponent[] }> =
    status === 'pending'
      ? [
          {
            type: 1,
            components: [
              {
                type: 2,
                style: 3,
                label: '✅ Lưu tất cả',
                custom_id: buildPanelCustomId('learn', 'approve_all', input.bundleId),
              },
              {
                type: 2,
                style: 1,
                label: '🧠 Chỉ lưu Memory',
                custom_id: buildPanelCustomId('learn', 'approve_memory', input.bundleId),
                disabled: memCount === 0,
              },
              {
                type: 2,
                style: 1,
                label: '📘 Chỉ lưu bài học',
                custom_id: buildPanelCustomId('learn', 'approve_lessons', input.bundleId),
                disabled: lessonCount === 0,
              },
              {
                type: 2,
                style: 4,
                label: '❌ Bỏ qua',
                custom_id: buildPanelCustomId('learn', 'reject', input.bundleId),
              },
            ],
          },
        ]
      : [];

  return {
    embeds: [
      {
        title,
        description: truncate(desc, 4000),
        color,
        fields,
        footer: { text: truncate(`bundle:${input.bundleId}`, DISCORD_EMBED_FOOTER_MAX_LEN) },
        timestamp: new Date().toISOString(),
      },
    ],
    components,
  };
}
