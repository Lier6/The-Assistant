import { redactSecrets } from '../policy/redact.ts';
import { DiscordConfigError, type DiscordCommandRegistrationConfig } from './config.ts';
import type { FetchLike } from './gateway.ts';

export const SLASH_COMMAND_NAMES = [
  'run',
  'status',
  'pause',
  'resume',
  'bind',
  'forum',
  'mode',
  'busy',
  'tier',
  'skills',
  'kanban',
  'remember',
  'user',
  'memory',
  'recall',
  'new',
  'stop',
  'worktree',
  'radar',
  'usage',
  'fleet',
] as const;
export type SlashCommandName = (typeof SLASH_COMMAND_NAMES)[number];

export interface DiscordSlashCommandOptionChoice {
  name: string;
  value: string;
}

export interface DiscordSlashCommandOptionDefinition {
  name: string;
  description: string;
  type: 3 | 7; // STRING | CHANNEL
  required: boolean;
  max_length?: number;
  choices?: readonly DiscordSlashCommandOptionChoice[];
  channel_types?: readonly number[];
}

export interface DiscordSlashCommandDefinition {
  name: SlashCommandName;
  description: string;
  type: 1; // CHAT_INPUT
  options?: readonly DiscordSlashCommandOptionDefinition[];
}

/**
 * Guild-scoped Discord Slash Command definitions.
 * Intentionally exposes only safe structured options (no raw CLI flags or edit mode).
 */
export const SLASH_COMMAND_DEFINITIONS: readonly DiscordSlashCommandDefinition[] = [
  {
    name: 'run',
    description: 'Queue a safe --mode plan task in the single-flight runner.',
    type: 1,
    options: [
      {
        name: 'prompt',
        description: 'Task instruction to execute in safe plan mode.',
        type: 3,
        required: true,
        max_length: 2000,
      },
      {
        name: 'workdir',
        description: 'Optional relative or allowlisted workspace directory.',
        type: 3,
        required: false,
        max_length: 500,
      },
      {
        name: 'isolation',
        description: 'Optional git worktree isolation mode (default: none/env).',
        type: 3,
        required: false,
        choices: [
          { name: 'none', value: 'none' },
          { name: 'worktree', value: 'worktree' },
        ],
      },
      {
        name: 'harness',
        description: 'Target coding CLI (all spawns isolated worktrees per enabled CLI).',
        type: 3,
        required: false,
        choices: [
          { name: 'auto', value: 'auto' },
          { name: 'agy', value: 'agy' },
          { name: 'claude', value: 'claude' },
          { name: 'codex', value: 'codex' },
          { name: 'all', value: 'all' },
        ],
      },
    ],
  },
  {
    name: 'status',
    description: 'Show daemon state, running task, queue depth, open HITL, and cooldowns.',
    type: 1,
  },
  {
    name: 'pause',
    description: 'Pause dequeuing new tasks (current step finishes or stops safely).',
    type: 1,
  },
  {
    name: 'resume',
    description: 'Resume draining the single-flight task queue.',
    type: 1,
  },
  {
    name: 'bind',
    description: 'Bind the current Discord channel to an allowlisted project workspace.',
    type: 1,
    options: [
      {
        name: 'name',
        description: 'Project display name for this channel.',
        type: 3,
        required: true,
        max_length: 100,
      },
      {
        name: 'workdir',
        description: 'Allowlisted project workspace directory path.',
        type: 3,
        required: true,
        max_length: 500,
      },
      {
        name: 'busy_mode',
        description: 'Behavior when a thread receives a new message while busy (default: queue).',
        type: 3,
        required: false,
        choices: [
          { name: 'queue', value: 'queue' },
          { name: 'steer', value: 'steer' },
        ],
      },
      {
        name: 'mode',
        description: 'Default execution mode for this project channel (default: turbo).',
        type: 3,
        required: false,
        choices: [
          { name: 'turbo', value: 'turbo' },
          { name: 'accept-edits', value: 'accept-edits' },
          { name: 'plan', value: 'plan' },
        ],
      },
      {
        name: 'channel',
        description: 'Optional target text or forum channel to bind (defaults to current channel).',
        type: 7,
        required: false,
        channel_types: [0, 15],
      },
      {
        name: 'isolation',
        description: 'Git worktree isolation mode for this project (default: none).',
        type: 3,
        required: false,
        choices: [
          { name: 'none', value: 'none' },
          { name: 'worktree', value: 'worktree' },
        ],
      },
      {
        name: 'harness',
        description: 'Default coding harness for this project (default: auto).',
        type: 3,
        required: false,
        choices: [
          { name: 'auto', value: 'auto' },
          { name: 'agy', value: 'agy' },
          { name: 'claude', value: 'claude' },
          { name: 'codex', value: 'codex' },
        ],
      },
    ],
  },
  {
    name: 'forum',
    description: 'Create a Discord Forum channel (type 15) and bind it to an allowlisted project workspace.',
    type: 1,
    options: [
      {
        name: 'name',
        description: 'Project display name and forum channel slug.',
        type: 3,
        required: true,
        max_length: 100,
      },
      {
        name: 'workdir',
        description: 'Allowlisted project workspace directory path.',
        type: 3,
        required: true,
        max_length: 500,
      },
      {
        name: 'busy_mode',
        description: 'Behavior when a post receives a new message while busy (default: queue).',
        type: 3,
        required: false,
        choices: [
          { name: 'queue', value: 'queue' },
          { name: 'steer', value: 'steer' },
        ],
      },
      {
        name: 'mode',
        description: 'Default execution mode for this forum project (default: turbo).',
        type: 3,
        required: false,
        choices: [
          { name: 'turbo', value: 'turbo' },
          { name: 'accept-edits', value: 'accept-edits' },
          { name: 'plan', value: 'plan' },
        ],
      },
      {
        name: 'category',
        description: 'Optional Discord category channel to place the new forum under.',
        type: 7,
        required: false,
        channel_types: [4],
      },
      {
        name: 'isolation',
        description: 'Git worktree isolation mode for this forum project (default: none).',
        type: 3,
        required: false,
        choices: [
          { name: 'none', value: 'none' },
          { name: 'worktree', value: 'worktree' },
        ],
      },
      {
        name: 'harness',
        description: 'Default coding harness for this forum project (default: auto).',
        type: 3,
        required: false,
        choices: [
          { name: 'auto', value: 'auto' },
          { name: 'agy', value: 'agy' },
          { name: 'claude', value: 'claude' },
          { name: 'codex', value: 'codex' },
        ],
      },
    ],
  },
  {
    name: 'mode',
    description: 'Switch execution mode, isolation, and/or harness for the bound project.',
    type: 1,
    options: [
      {
        name: 'mode',
        description: 'Execution mode (turbo acts immediately; Policy Gate still guards secrets/destructive ops).',
        type: 3,
        required: false,
        choices: [
          { name: 'turbo', value: 'turbo' },
          { name: 'accept-edits', value: 'accept-edits' },
          { name: 'plan', value: 'plan' },
        ],
      },
      {
        name: 'isolation',
        description: 'Git worktree isolation mode for this project (none or worktree).',
        type: 3,
        required: false,
        choices: [
          { name: 'none', value: 'none' },
          { name: 'worktree', value: 'worktree' },
        ],
      },
      {
        name: 'harness',
        description: 'Default coding harness for this project (auto, agy, claude, codex).',
        type: 3,
        required: false,
        choices: [
          { name: 'auto', value: 'auto' },
          { name: 'agy', value: 'agy' },
          { name: 'claude', value: 'claude' },
          { name: 'codex', value: 'codex' },
        ],
      },
    ],
  },
  {
    name: 'busy',
    description: 'Switch busy_input_mode (queue or steer) for the bound project.',
    type: 1,
    options: [
      {
        name: 'mode',
        description: 'Queue waits for the running turn; steer aborts and switches to the latest message.',
        type: 3,
        required: true,
        choices: [
          { name: 'queue', value: 'queue' },
          { name: 'steer', value: 'steer' },
        ],
      },
    ],
  },
  {
    name: 'tier',
    description: 'Switch default routing tier for the bound project.',
    type: 1,
    options: [
      {
        name: 'tier',
        description: 'Model routing tier delegated to the-core.',
        type: 3,
        required: true,
        choices: [
          { name: 'auto', value: 'auto' },
          { name: 'fast', value: 'fast' },
          { name: 'low', value: 'low' },
          { name: 'medium', value: 'medium' },
          { name: 'high', value: 'high' },
        ],
      },
    ],
  },
  {
    name: 'skills',
    description: 'Liệt kê skills hoặc đề xuất/thẩm định skill bằng tiếng Việt từ the-core.',
    type: 1,
    options: [
      {
        name: 'action',
        description: 'Hành động (mặc định: list).',
        type: 3,
        required: false,
        choices: [
          { name: 'list', value: 'list' },
          { name: 'propose', value: 'propose' },
          { name: 'candidates', value: 'candidates' },
          { name: 'review', value: 'review' },
          { name: 'preview', value: 'preview' },
          { name: 'approve', value: 'approve' },
          { name: 'partial', value: 'partial' },
          { name: 'merge', value: 'merge' },
          { name: 'reject', value: 'reject' },
        ],
      },
      {
        name: 'target',
        description: 'Tag lọc (propose) hoặc mã đề xuất / slug (review, preview, approve, partial, merge, reject).',
        type: 3,
        required: false,
        max_length: 200,
      },
    ],
  },
  {
    name: 'kanban',
    description: 'Show the kanban board for the bound project.',
    type: 1,
  },
  {
    name: 'remember',
    description: 'Add a concise user preference/habit entry to protected USER.md (max 1375 chars).',
    type: 1,
    options: [
      {
        name: 'note',
        description: 'Habit or preference to remember in USER.md.',
        type: 3,
        required: true,
        max_length: 400,
      },
    ],
  },
  {
    name: 'user',
    description: 'Inspect or manage protected USER.md entries and staged habit proposals.',
    type: 1,
    options: [
      {
        name: 'action',
        description: 'USER.md operation or proposal review action.',
        type: 3,
        required: true,
        choices: [
          { name: 'view', value: 'view' },
          { name: 'patch', value: 'patch' },
          { name: 'remove', value: 'remove' },
          { name: 'stage', value: 'stage' },
          { name: 'proposals', value: 'proposals' },
          { name: 'approve', value: 'approve' },
          { name: 'reject', value: 'reject' },
        ],
      },
      {
        name: 'match',
        description: 'Substring to match (patch/remove) or proposal ID (approve/reject).',
        type: 3,
        required: false,
        max_length: 200,
      },
      {
        name: 'text',
        description: 'Replacement entry text (patch) or proposed habit note (stage).',
        type: 3,
        required: false,
        max_length: 400,
      },
    ],
  },
  {
    name: 'memory',
    description: 'Inspect or manage personal MEMORY.md notes (separate from the-core code lessons).',
    type: 1,
    options: [
      {
        name: 'action',
        description: 'Personal MEMORY.md operation.',
        type: 3,
        required: true,
        choices: [
          { name: 'view', value: 'view' },
          { name: 'add', value: 'add' },
          { name: 'patch', value: 'patch' },
          { name: 'remove', value: 'remove' },
        ],
      },
      {
        name: 'text',
        description: 'Note text to add or replacement text for patch.',
        type: 3,
        required: false,
        max_length: 320,
      },
      {
        name: 'match',
        description: 'Substring to match (patch/remove).',
        type: 3,
        required: false,
        max_length: 200,
      },
    ],
  },
  {
    name: 'recall',
    description: 'Search past conversations and completed task summaries via local SQLite FTS5.',
    type: 1,
    options: [
      {
        name: 'query',
        description: 'Keywords to search in past sessions (blank for most recent).',
        type: 3,
        required: true,
        max_length: 300,
      },
      {
        name: 'scope',
        description: 'Search current project only or all projects (default: all).',
        type: 3,
        required: false,
        choices: [
          { name: 'all', value: 'all' },
          { name: 'project', value: 'project' },
        ],
      },
      {
        name: 'limit',
        description: 'Max results to return (1-10, default 5).',
        type: 3,
        required: false,
        max_length: 10,
      },
    ],
  },
  {
    name: 'new',
    description: 'Start a fresh conversation session in the current thread.',
    type: 1,
  },
  {
    name: 'stop',
    description: 'Abort the currently running task in this thread (or globally).',
    type: 1,
  },
  {
    name: 'worktree',
    description: 'List, inspect, cleanup, remove, or prune isolated git worktrees.',
    type: 1,
    options: [
      {
        name: 'action',
        description: 'Worktree operation (default: list).',
        type: 3,
        required: false,
        choices: [
          { name: 'list', value: 'list' },
          { name: 'inspect', value: 'inspect' },
          { name: 'cleanup', value: 'cleanup' },
          { name: 'remove', value: 'remove' },
          { name: 'prune', value: 'prune' },
        ],
      },
      {
        name: 'target',
        description: 'Worktree ID, branch name, or thread ID (for inspect/remove).',
        type: 3,
        required: false,
        max_length: 200,
      },
      {
        name: 'confirm',
        description: 'Enter exact worktree ID to confirm force-removing a dirty/unmerged worktree.',
        type: 3,
        required: false,
        max_length: 100,
      },
      {
        name: 'delete_branch',
        description: 'Keep (default) or delete local branch when force-removing a dirty/unmerged worktree.',
        type: 3,
        required: false,
        choices: [
          { name: 'keep', value: 'keep' },
          { name: 'delete', value: 'delete' },
        ],
      },
    ],
  },
  {
    name: 'radar',
    description: 'Hot-Repo Radar v2 (scan, list, status, reset cards, cleanup sandboxes).',
    type: 1,
    options: [
      {
        name: 'action',
        description: 'Radar action to perform.',
        type: 3,
        required: true,
        choices: [
          { name: 'scan', value: 'scan' },
          { name: 'list', value: 'list' },
          { name: 'status', value: 'status' },
          { name: 'reset', value: 'reset' },
          { name: 'cleanup', value: 'cleanup' },
        ],
      },
      {
        name: 'topic',
        description: 'Optional comma-separated radar profile IDs to scan.',
        type: 3,
        required: false,
        max_length: 200,
      },
      {
        name: 'limit',
        description: 'Optional max repos to surface (1-10).',
        type: 3,
        required: false,
        max_length: 10,
      },
      {
        name: 'days',
        description: 'Optional recency window in days (1-90).',
        type: 3,
        required: false,
        max_length: 10,
      },
      {
        name: 'dry_run',
        description: 'Run read-only preview without posting cards or updating seen state.',
        type: 3,
        required: false,
        choices: [
          { name: 'true', value: 'true' },
          { name: 'false', value: 'false' },
        ],
      },
    ],
  },
  {
    name: 'usage',
    description: 'Check account quota limits or per-project usage.',
    type: 1,
    options: [
      {
        name: 'scope',
        description: 'What to check (limit or project).',
        type: 3,
        required: true,
        choices: [
          { name: 'limit', value: 'limit' },
          { name: 'project', value: 'project' },
        ],
      },
    ],
  },
  {
    name: 'fleet',
    description: 'Show live status of all remote machines (CPU, RAM, disk, temp, power W, offline alerts).',
    type: 1,
    options: [
      {
        name: 'node',
        description: 'Optional node ID to inspect in full detail (e.g. linux-host-1).',
        type: 3,
        required: false,
        max_length: 64,
      },
    ],
  },
];

export interface RegisterGuildSlashCommandsOptions {
  config: Pick<DiscordCommandRegistrationConfig, 'botToken' | 'applicationId' | 'guildId' | 'apiBaseUrl'>;
  dryRun?: boolean;
  fetchImpl?: FetchLike;
}

export interface RegisterGuildSlashCommandsResult {
  ok: true;
  dryRun: boolean;
  method: 'PUT';
  url: string;
  applicationId: string;
  guildId: string;
  commandCount: number;
  commands: readonly DiscordSlashCommandDefinition[];
  status?: number;
  registeredIds?: string[];
}

export async function registerGuildSlashCommands(
  options: RegisterGuildSlashCommandsOptions,
): Promise<RegisterGuildSlashCommandsResult> {
  const { config } = options;
  if (!config.botToken?.trim()) {
    throw new DiscordConfigError('MISSING_ENV', 'Missing required env: DISCORD_BOT_TOKEN');
  }
  if (!config.applicationId?.trim()) {
    throw new DiscordConfigError('MISSING_ENV', 'Missing required env: DISCORD_APPLICATION_ID');
  }
  if (!config.guildId?.trim()) {
    throw new DiscordConfigError('MISSING_ENV', 'Missing required env: DISCORD_GUILD_ID');
  }

  const baseUrl = (config.apiBaseUrl?.trim() || 'https://discord.com/api/v10').replace(/\/+$/, '');
  const url = `${baseUrl}/applications/${config.applicationId}/guilds/${config.guildId}/commands`;

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      method: 'PUT',
      url,
      applicationId: config.applicationId,
      guildId: config.guildId,
      commandCount: SLASH_COMMAND_DEFINITIONS.length,
      commands: SLASH_COMMAND_DEFINITIONS,
    };
  }

  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const res = await fetchImpl(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bot ${config.botToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(SLASH_COMMAND_DEFINITIONS),
  });

  if (!res.ok) {
    const errText = redactSecrets((await res.text()).slice(0, 300));
    throw new Error(`Discord slash command registration failed (HTTP ${res.status}): ${errText}`);
  }

  const payload = await res.json();
  const registeredIds = Array.isArray(payload)
    ? payload
        .map((item) => (item && typeof item === 'object' ? (item as { id?: unknown }).id : undefined))
        .filter((id): id is string => typeof id === 'string')
    : [];

  return {
    ok: true,
    dryRun: false,
    method: 'PUT',
    url,
    applicationId: config.applicationId,
    guildId: config.guildId,
    commandCount: SLASH_COMMAND_DEFINITIONS.length,
    commands: SLASH_COMMAND_DEFINITIONS,
    status: res.status,
    registeredIds,
  };
}
