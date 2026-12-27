import { redactSecrets } from '../policy/redact.ts';
import { DiscordConfigError, type DiscordCommandRegistrationConfig } from './config.ts';
import type { FetchLike } from './gateway.ts';

export const SLASH_COMMAND_NAMES = [
  'help',
  'setting',
  'run',
  'status',
  'model',
  'tier',
  'mode',
  'busy',
  'pause',
  'resume',
  'stop',
  'new',
  'bind',
  'forum',
  'worktree',
  'kanban',
  'skills',
  'memory',
  'recall',
  'remember',
  'user',
  'radar',
  'usage',
  'fleet',
] as const;
export type SlashCommandName = (typeof SLASH_COMMAND_NAMES)[number];

export type DiscordLocaleMap = Readonly<Record<'vi', string>>;

export interface DiscordSlashCommandOptionChoice {
  name: string;
  name_localizations?: DiscordLocaleMap;
  value: string;
}

export interface DiscordSlashCommandOptionDefinition {
  name: string;
  description: string;
  description_localizations?: DiscordLocaleMap;
  type: 3 | 7; // STRING | CHANNEL
  required: boolean;
  max_length?: number;
  choices?: readonly DiscordSlashCommandOptionChoice[];
  channel_types?: readonly number[];
}

export interface DiscordSlashCommandDefinition {
  name: SlashCommandName;
  description: string;
  description_localizations?: DiscordLocaleMap;
  type: 1; // CHAT_INPUT
  options?: readonly DiscordSlashCommandOptionDefinition[];
}

const TIER_CHOICES: readonly DiscordSlashCommandOptionChoice[] = [
  {
    name: 'auto — Dynamic 16-signal load tier (Recommended)',
    name_localizations: { vi: 'auto — Tự động phân bậc tải 16 tín hiệu (Khuyên dùng)' },
    value: 'auto',
  },
  {
    name: 'fast — Fast/Lite (NHE: triage, status, quick Q&A)',
    name_localizations: { vi: 'fast — Siêu nhanh/nhẹ (NHE: tra cứu, hỏi đáp ngắn)' },
    value: 'fast',
  },
  {
    name: 'low — Light/Low (NHE: scoped 1-file edit, config, boilerplate)',
    name_localizations: { vi: 'low — Bậc nhẹ (NHE: sửa gọn 1 file, config, copy)' },
    value: 'low',
  },
  {
    name: 'medium — Balanced (VUA: multi-file feature, UI/UX, unit tests)',
    name_localizations: { vi: 'medium — Cân bằng (VUA: tính năng nhiều file, UI/UX, test)' },
    value: 'medium',
  },
  {
    name: 'high — Heavy/Frontier (NANG: architecture, deep debug, audit)',
    name_localizations: { vi: 'high — Bậc nặng (NANG: kiến trúc, gỡ lỗi khó, rà soát sâu)' },
    value: 'high',
  },
];

const SPLIT_CHOICES: readonly DiscordSlashCommandOptionChoice[] = [
  {
    name: 'auto — Auto-split heavy tasks (Architect -> Worker)',
    name_localizations: { vi: 'auto — Tự chia bậc tải khi gặp việc nặng (Architect -> Worker)' },
    value: 'auto',
  },
  {
    name: 'single — Single-pass execution on one tier',
    name_localizations: { vi: 'single — Chạy thẳng 1 lượt duy nhất trên bậc tải đã chọn' },
    value: 'single',
  },
  {
    name: 'phased — Force 2-phase split (High Plan -> Light/Med Worker)',
    name_localizations: { vi: 'phased — Luôn chia 2 pha (Bậc nặng lập Plan -> Bậc nhẹ code & test)' },
    value: 'phased',
  },
];

const ISOLATION_CHOICES: readonly DiscordSlashCommandOptionChoice[] = [
  {
    name: 'none — Direct project workspace',
    name_localizations: { vi: 'none — Chạy trực tiếp trên thư mục workspace' },
    value: 'none',
  },
  {
    name: 'worktree — Isolated git worktree branch',
    name_localizations: { vi: 'worktree — Nhánh git worktree cô lập an toàn' },
    value: 'worktree',
  },
];

const PROJECT_HARNESS_CHOICES: readonly DiscordSlashCommandOptionChoice[] = [
  {
    name: 'auto — Dynamic router selection',
    name_localizations: { vi: 'auto — Chọn tự động theo bộ định tuyến' },
    value: 'auto',
  },
  {
    name: 'agy — Antigravity CLI',
    name_localizations: { vi: 'agy — Antigravity CLI' },
    value: 'agy',
  },
  {
    name: 'claude — Claude Code CLI',
    name_localizations: { vi: 'claude — Claude Code CLI' },
    value: 'claude',
  },
  {
    name: 'codex — OpenAI Codex CLI',
    name_localizations: { vi: 'codex — OpenAI Codex CLI' },
    value: 'codex',
  },
];

const MODE_CHOICES: readonly DiscordSlashCommandOptionChoice[] = [
  {
    name: 'turbo — Execute & verify (Policy Gate + HITL active)',
    name_localizations: { vi: 'turbo — Tự sửa & chạy test (vẫn bảo vệ bởi Policy Gate + HITL)' },
    value: 'turbo',
  },
  {
    name: 'accept-edits — Allow workspace file edits with review gate',
    name_localizations: { vi: 'accept-edits — Cho phép sửa file trong workspace có kiểm soát' },
    value: 'accept-edits',
  },
  {
    name: 'plan — Read-only analysis & planning (0 file mutations)',
    name_localizations: { vi: 'plan — Chỉ đọc, phân tích & lập kế hoạch (không sửa file)' },
    value: 'plan',
  },
];

const BUSY_CHOICES: readonly DiscordSlashCommandOptionChoice[] = [
  {
    name: 'queue — Wait for running turn to finish (Default)',
    name_localizations: { vi: 'queue — Xếp hàng chờ lượt đang chạy hoàn tất (Mặc định)' },
    value: 'queue',
  },
  {
    name: 'steer — Abort running turn and steer to latest message',
    name_localizations: { vi: 'steer — Dừng ngay lượt cũ để chuyển hướng theo tin nhắn mới' },
    value: 'steer',
  },
];

/**
 * Guild-scoped Discord Slash Command definitions with bilingual EN + VI localizations.
 * Intentionally exposes only safe structured options (no raw CLI flags or edit mode on /run).
 */
export const SLASH_COMMAND_DEFINITIONS: readonly DiscordSlashCommandDefinition[] = [
  {
    name: 'help',
    description: 'Interactive command guide, load-tier cheat sheet, and Discord workflow tips.',
    description_localizations: {
      vi: 'Bảng hướng dẫn nhanh lệnh /, quy trình phân-chia bậc tải và mẹo dùng trên Discord.',
    },
    type: 1,
    options: [
      {
        name: 'topic',
        description: 'Optional guide section to inspect in detail.',
        description_localizations: { vi: 'Chuyên mục muốn xem chi tiết (mặc định: tổng quan).' },
        type: 3,
        required: false,
        choices: [
          {
            name: 'overview — Quick start & all slash commands',
            name_localizations: { vi: 'overview — Tổng quan & danh sách nhanh các lệnh /' },
            value: 'overview',
          },
          {
            name: 'routing — Load classification, model selection & splitting',
            name_localizations: { vi: 'routing — Phân bậc tải, chọn model & chia bậc tải đa pha' },
            value: 'routing',
          },
          {
            name: 'tasks — Running tasks, threads, /stop, /new & HITL cards',
            name_localizations: { vi: 'tasks — Chạy task, chat theo thread, /stop, /new & duyệt HITL' },
            value: 'tasks',
          },
          {
            name: 'worktree — Isolated git worktrees & multi-CLI fan-out',
            name_localizations: { vi: 'worktree — Nhánh git worktree cô lập & chạy song song đa CLI' },
            value: 'worktree',
          },
          {
            name: 'memory — Dual-memory (USER.md, MEMORY.md, /recall & skills)',
            name_localizations: { vi: 'memory — Bộ nhớ kép (USER.md, MEMORY.md, /recall & skills)' },
            value: 'memory',
          },
          {
            name: 'radar — Dual-sandbox Hot-Repo Radar workflow',
            name_localizations: { vi: 'radar — Quy trình săn & thử nghiệm repo mới an toàn 2 lớp' },
            value: 'radar',
          },
        ],
      },
    ],
  },
  {
    name: 'setting',
    description: 'View or change routing policies (pinned model failover & capability priority).',
    description_localizations: {
      vi: 'Xem hoặc đổi cài đặt định tuyến (chính sách model ghim & ưu tiên capability).',
    },
    type: 1,
    options: [
      {
        name: 'pinned_policy',
        description: 'Behavior when a project has a pinned model set via /model action:set.',
        description_localizations: {
          vi: 'Cách xử lý khi project đã ghim model qua /model action:set.',
        },
        type: 3,
        required: false,
        choices: [
          {
            name: 'flexible — Allow failover, escalation & split when pinned (Default)',
            name_localizations: {
              vi: 'flexible — Vẫn cho failover, leo thang & chia pha khi ghim (Mặc định)',
            },
            value: 'flexible',
          },
          {
            name: 'strict — Lock pinned model (disable split, failover & escalation)',
            name_localizations: {
              vi: 'strict — Khóa cứng model ghim (tắt chia pha, failover & leo thang)',
            },
            value: 'strict',
          },
        ],
      },
      {
        name: 'capability_mode',
        description: 'Capability matching priority in router (tier order vs capability first).',
        description_localizations: {
          vi: 'Thứ tự ưu tiên khi lọc năng lực nhóm model trong router.',
        },
        type: 3,
        required: false,
        choices: [
          {
            name: 'tier_first — Keep tier order first; explicit capabilities only (Default)',
            name_localizations: {
              vi: 'tier_first — Ưu tiên bậc tải trước; chỉ lọc capability tường minh (Mặc định)',
            },
            value: 'tier_first',
          },
          {
            name: 'capability_first — Prioritize capabilities & auto-infer in route auto',
            name_localizations: {
              vi: 'capability_first — Ưu tiên năng lực trước & tự suy luận ở route auto',
            },
            value: 'capability_first',
          },
        ],
      },
      {
        name: 'reset',
        description: 'Reset runtime /setting overrides back to .env install defaults.',
        description_localizations: {
          vi: 'Đặt lại cài đặt /setting về giá trị mặc định trong .env lúc cài đặt.',
        },
        type: 3,
        required: false,
        choices: [
          {
            name: 'defaults — Restore .env install defaults',
            name_localizations: {
              vi: 'defaults — Khôi phục mặc định trong .env lúc cài đặt',
            },
            value: 'defaults',
          },
        ],
      },
    ],
  },
  {
    name: 'run',
    description: 'Queue a safe --mode plan task with optional load tier, split, and worktree.',
    description_localizations: {
      vi: 'Xếp hàng task an toàn (--mode plan) kèm chọn bậc tải, chia pha và worktree.',
    },
    type: 1,
    options: [
      {
        name: 'prompt',
        description: 'Task instruction to analyze or plan.',
        description_localizations: { vi: 'Nội dung yêu cầu cần phân tích hoặc lập kế hoạch.' },
        type: 3,
        required: true,
        max_length: 2000,
      },
      {
        name: 'workdir',
        description: 'Optional relative or allowlisted workspace directory.',
        description_localizations: { vi: 'Thư mục dự án (tương đối hoặc nằm trong allowlist).' },
        type: 3,
        required: false,
        max_length: 500,
      },
      {
        name: 'isolation',
        description: 'Optional git worktree isolation mode (default: none/env).',
        description_localizations: { vi: 'Chế độ cô lập git worktree (mặc định: none hoặc theo env).' },
        type: 3,
        required: false,
        choices: ISOLATION_CHOICES,
      },
      {
        name: 'harness',
        description: 'Target coding CLI (all spawns isolated worktrees per enabled CLI).',
        description_localizations: {
          vi: 'Chọn công cụ CLI (all tạo worktree riêng cho từng CLI đang bật).',
        },
        type: 3,
        required: false,
        choices: [
          ...PROJECT_HARNESS_CHOICES,
          {
            name: 'all — Parallel isolated worktree per enabled CLI',
            name_localizations: { vi: 'all — Chạy đối chiếu song song mọi CLI trên worktree riêng' },
            value: 'all',
          },
        ],
      },
      {
        name: 'tier',
        description: 'Override load/reasoning tier for this run (default: project tier or auto).',
        description_localizations: { vi: 'Ghi đè bậc tải cho lượt chạy này (mặc định theo project).' },
        type: 3,
        required: false,
        choices: TIER_CHOICES,
      },
      {
        name: 'split',
        description: 'Load-splitting strategy for this run (auto, single, or phased).',
        description_localizations: { vi: 'Chiến lược chia bậc tải cho lượt này (auto, single, phased).' },
        type: 3,
        required: false,
        choices: SPLIT_CHOICES,
      },
    ],
  },
  {
    name: 'status',
    description: 'Show live dashboard: daemon, active task, queue, HITL, routing & cooldowns.',
    description_localizations: {
      vi: 'Bảng trạng thái trực quan: daemon, task đang chạy, hàng đợi, HITL, tier & cooldown.',
    },
    type: 1,
  },
  {
    name: 'model',
    description: 'Inspect routing matrix, test prompt load tiering, list catalog, or pin a model.',
    description_localizations: {
      vi: 'Xem bảng chọn model, thử phân-chia bậc tải (0 token), xem catalog hoặc ghim model.',
    },
    type: 1,
    options: [
      {
        name: 'action',
        description: 'Model & router operation (default: status).',
        description_localizations: { vi: 'Thao tác chọn/kiểm tra model (mặc định: status).' },
        type: 3,
        required: false,
        choices: [
          {
            name: 'status — Show active routing tiers, pinned model & cooldowns',
            name_localizations: { vi: 'status — Xem bảng ánh xạ bậc tải -> model & cooldown' },
            value: 'status',
          },
          {
            name: 'catalog — List available CLI models & routing groups',
            name_localizations: { vi: 'catalog — Liệt kê danh sách model khả dụng từ CLI & Core' },
            value: 'catalog',
          },
          {
            name: 'test — Dry-run classify, select model & split a prompt (0 tokens)',
            name_localizations: { vi: 'test — Thử phân bậc tải, chọn model & chia pha (0 tốn quota)' },
            value: 'test',
          },
          {
            name: 'set — Pin a preferred model override for this project',
            name_localizations: { vi: 'set — Ghim model ưu tiên cho project hiện tại' },
            value: 'set',
          },
          {
            name: 'clear — Clear pinned model and return to dynamic tier routing',
            name_localizations: { vi: 'clear — Gỡ model ghim, quay về chọn tự động theo bậc tải' },
            value: 'clear',
          },
        ],
      },
      {
        name: 'model',
        description: 'Model slug or display name when using action:set.',
        description_localizations: { vi: 'Tên hoặc mã model cần ghim khi dùng action:set.' },
        type: 3,
        required: false,
        max_length: 120,
      },
      {
        name: 'prompt',
        description: 'Sample prompt to evaluate when using action:test.',
        description_localizations: { vi: 'Câu lệnh mẫu cần thử phân bậc & chia tải khi dùng action:test.' },
        type: 3,
        required: false,
        max_length: 1000,
      },
    ],
  },
  {
    name: 'tier',
    description: 'View or switch load routing tier and phased load-splitting for this project.',
    description_localizations: {
      vi: 'Xem hoặc đổi bậc tải mặc định và chế độ chia bậc tải (Architect -> Worker).',
    },
    type: 1,
    options: [
      {
        name: 'tier',
        description: 'Target load routing tier delegated to the-core (omit to view current).',
        description_localizations: { vi: 'Bậc tải định tuyến qua the-core (bỏ trống để xem hiện tại).' },
        type: 3,
        required: false,
        choices: TIER_CHOICES,
      },
      {
        name: 'split',
        description: 'Phased load-splitting strategy (Architect high -> Worker low/medium).',
        description_localizations: { vi: 'Chế độ chia bậc tải đa pha (Architect nặng -> Worker nhẹ/vừa).' },
        type: 3,
        required: false,
        choices: SPLIT_CHOICES,
      },
    ],
  },
  {
    name: 'mode',
    description: 'Switch execution mode, worktree isolation, CLI harness, or split strategy.',
    description_localizations: {
      vi: 'Đổi chế độ chạy (turbo/plan), cô lập worktree, công cụ CLI hoặc chia bậc tải.',
    },
    type: 1,
    options: [
      {
        name: 'mode',
        description: 'Execution mode (Policy Gate + HITL always protect secrets/destructive ops).',
        description_localizations: { vi: 'Chế độ thực thi (Policy Gate + HITL luôn bảo vệ thao tác rủi ro).' },
        type: 3,
        required: false,
        choices: MODE_CHOICES,
      },
      {
        name: 'isolation',
        description: 'Git worktree isolation mode for this project (none or worktree).',
        description_localizations: { vi: 'Chế độ cô lập nhánh git worktree cho project.' },
        type: 3,
        required: false,
        choices: ISOLATION_CHOICES,
      },
      {
        name: 'harness',
        description: 'Default coding CLI harness for this project (auto, agy, claude, codex).',
        description_localizations: { vi: 'Công cụ CLI mặc định cho project (auto, agy, claude, codex).' },
        type: 3,
        required: false,
        choices: PROJECT_HARNESS_CHOICES,
      },
      {
        name: 'split',
        description: 'Default phased load-splitting strategy for this project.',
        description_localizations: { vi: 'Chiến lược chia bậc tải mặc định cho project.' },
        type: 3,
        required: false,
        choices: SPLIT_CHOICES,
      },
    ],
  },
  {
    name: 'busy',
    description: 'Configure how a busy thread handles new incoming messages (queue or steer).',
    description_localizations: {
      vi: 'Chọn cách xử lý khi gửi tin nhắn mới lúc thread đang bận (xếp hàng hoặc bẻ lái).',
    },
    type: 1,
    options: [
      {
        name: 'mode',
        description: 'Queue waits for running turn; steer aborts and switches to latest message.',
        description_localizations: { vi: 'queue: xếp hàng chờ; steer: hủy lượt cũ để chạy tin mới ngay.' },
        type: 3,
        required: true,
        choices: BUSY_CHOICES,
      },
    ],
  },
  {
    name: 'pause',
    description: 'Pause dequeuing new tasks (current step finishes or stops safely).',
    description_localizations: { vi: 'Tạm dừng lấy task mới khỏi hàng đợi (bước đang chạy vẫn an toàn).' },
    type: 1,
  },
  {
    name: 'resume',
    description: 'Resume draining queued tasks in the single-flight runner.',
    description_localizations: { vi: 'Tiếp tục chạy các task đang chờ trong hàng đợi.' },
    type: 1,
  },
  {
    name: 'stop',
    description: 'Abort the currently running task in this thread (or globally).',
    description_localizations: { vi: 'Dừng ngay task đang chạy trong thread này (hoặc toàn cục).' },
    type: 1,
  },
  {
    name: 'new',
    description: 'Reset conversation context in this thread to start a clean session.',
    description_localizations: { vi: 'Làm mới phiên hội thoại trong thread này để tránh loãng ngữ cảnh.' },
    type: 1,
  },
  {
    name: 'bind',
    description: 'Bind a Discord channel or forum to an allowlisted project workspace.',
    description_localizations: {
      vi: 'Gắn kênh hoặc forum Discord hiện tại với thư mục dự án trong allowlist.',
    },
    type: 1,
    options: [
      {
        name: 'name',
        description: 'Project display name for this channel.',
        description_localizations: { vi: 'Tên hiển thị của project cho kênh này.' },
        type: 3,
        required: true,
        max_length: 100,
      },
      {
        name: 'workdir',
        description: 'Allowlisted project workspace directory path.',
        description_localizations: { vi: 'Đường dẫn thư mục dự án nằm trong vùng cho phép.' },
        type: 3,
        required: true,
        max_length: 500,
      },
      {
        name: 'busy_mode',
        description: 'Behavior when a thread receives a new message while busy (default: queue).',
        description_localizations: { vi: 'Cách xử lý tin nhắn mới khi thread đang bận (mặc định: queue).' },
        type: 3,
        required: false,
        choices: BUSY_CHOICES,
      },
      {
        name: 'mode',
        description: 'Default execution mode for this project channel (default: turbo).',
        description_localizations: { vi: 'Chế độ chạy mặc định của project (mặc định: turbo).' },
        type: 3,
        required: false,
        choices: MODE_CHOICES,
      },
      {
        name: 'channel',
        description: 'Optional target text or forum channel to bind (defaults to current channel).',
        description_localizations: { vi: 'Kênh text hoặc forum muốn gắn (mặc định là kênh hiện tại).' },
        type: 7,
        required: false,
        channel_types: [0, 15],
      },
      {
        name: 'isolation',
        description: 'Git worktree isolation mode for this project (default: none).',
        description_localizations: { vi: 'Chế độ cô lập git worktree cho project (mặc định: none).' },
        type: 3,
        required: false,
        choices: ISOLATION_CHOICES,
      },
      {
        name: 'harness',
        description: 'Default coding CLI harness for this project (default: auto).',
        description_localizations: { vi: 'Công cụ CLI mặc định cho project (mặc định: auto).' },
        type: 3,
        required: false,
        choices: PROJECT_HARNESS_CHOICES,
      },
      {
        name: 'tier',
        description: 'Default load routing tier for this project (tip: choose auto).',
        description_localizations: { vi: 'Bậc tải mặc định cho project (gợi ý: chọn auto để tối ưu quota).' },
        type: 3,
        required: false,
        choices: TIER_CHOICES,
      },
    ],
  },
  {
    name: 'forum',
    description: 'Create a Discord Forum channel and bind it to a project workspace.',
    description_localizations: {
      vi: 'Tạo kênh Discord Forum mới và tự động gắn với thư mục dự án.',
    },
    type: 1,
    options: [
      {
        name: 'name',
        description: 'Project display name and forum channel slug.',
        description_localizations: { vi: 'Tên hiển thị project và tên kênh forum sẽ tạo.' },
        type: 3,
        required: true,
        max_length: 100,
      },
      {
        name: 'workdir',
        description: 'Allowlisted project workspace directory path.',
        description_localizations: { vi: 'Đường dẫn thư mục dự án nằm trong vùng cho phép.' },
        type: 3,
        required: true,
        max_length: 500,
      },
      {
        name: 'busy_mode',
        description: 'Behavior when a post receives a new message while busy (default: queue).',
        description_localizations: { vi: 'Cách xử lý tin mới khi bài đăng đang chạy task (mặc định: queue).' },
        type: 3,
        required: false,
        choices: BUSY_CHOICES,
      },
      {
        name: 'mode',
        description: 'Default execution mode for this forum project (default: turbo).',
        description_localizations: { vi: 'Chế độ chạy mặc định cho forum project (mặc định: turbo).' },
        type: 3,
        required: false,
        choices: MODE_CHOICES,
      },
      {
        name: 'category',
        description: 'Optional Discord category channel to place the new forum under.',
        description_localizations: { vi: 'Danh mục (Category) trên Discord để đặt forum mới vào.' },
        type: 7,
        required: false,
        channel_types: [4],
      },
      {
        name: 'isolation',
        description: 'Git worktree isolation mode for this forum project (default: none).',
        description_localizations: { vi: 'Chế độ cô lập git worktree cho forum project (mặc định: none).' },
        type: 3,
        required: false,
        choices: ISOLATION_CHOICES,
      },
      {
        name: 'harness',
        description: 'Default coding CLI harness for this forum project (default: auto).',
        description_localizations: { vi: 'Công cụ CLI mặc định cho forum project (mặc định: auto).' },
        type: 3,
        required: false,
        choices: PROJECT_HARNESS_CHOICES,
      },
      {
        name: 'tier',
        description: 'Default load routing tier for this forum project (tip: choose auto).',
        description_localizations: { vi: 'Bậc tải mặc định cho forum project (gợi ý: chọn auto).' },
        type: 3,
        required: false,
        choices: TIER_CHOICES,
      },
    ],
  },
  {
    name: 'worktree',
    description: 'List, inspect diffs, cleanup, remove, or prune isolated git worktrees.',
    description_localizations: {
      vi: 'Liệt kê, xem diff, dọn dẹp hoặc xóa các nhánh git worktree cô lập.',
    },
    type: 1,
    options: [
      {
        name: 'action',
        description: 'Worktree operation (default: list).',
        description_localizations: { vi: 'Thao tác quản lý worktree (mặc định: list).' },
        type: 3,
        required: false,
        choices: [
          { name: 'list — Show active worktrees', name_localizations: { vi: 'list — Xem các worktree đang mở' }, value: 'list' },
          { name: 'inspect — View branch status & diff --stat', name_localizations: { vi: 'inspect — Xem trạng thái nhánh & thống kê diff' }, value: 'inspect' },
          { name: 'cleanup — Remove clean expired worktrees', name_localizations: { vi: 'cleanup — Dọn các worktree sạch đã hết hạn' }, value: 'cleanup' },
          { name: 'remove — Remove a specific worktree', name_localizations: { vi: 'remove — Xóa một worktree chỉ định' }, value: 'remove' },
          { name: 'prune — Reconcile orphaned git worktree refs', name_localizations: { vi: 'prune — Đồng bộ & dọn tham chiếu worktree mồ côi' }, value: 'prune' },
        ],
      },
      {
        name: 'target',
        description: 'Worktree ID, branch name, or thread ID (for inspect/remove).',
        description_localizations: { vi: 'Mã worktree, tên branch hoặc thread ID (khi dùng inspect/remove).' },
        type: 3,
        required: false,
        max_length: 200,
      },
      {
        name: 'confirm',
        description: 'Enter exact worktree ID to confirm force-removing a dirty/unmerged worktree.',
        description_localizations: { vi: 'Nhập đúng mã worktree để xác nhận xóa cưỡng bức nhánh chưa merge.' },
        type: 3,
        required: false,
        max_length: 100,
      },
      {
        name: 'delete_branch',
        description: 'Keep (default) or delete local branch when force-removing a worktree.',
        description_localizations: { vi: 'Giữ (keep) hoặc xóa luôn nhánh local (delete) khi xóa worktree.' },
        type: 3,
        required: false,
        choices: [
          { name: 'keep — Keep local git branch (Safe default)', name_localizations: { vi: 'keep — Giữ lại nhánh git cục bộ (Mặc định an toàn)' }, value: 'keep' },
          { name: 'delete — Delete local git branch too', name_localizations: { vi: 'delete — Xóa luôn nhánh git cục bộ' }, value: 'delete' },
        ],
      },
    ],
  },
  {
    name: 'kanban',
    description: 'Show the visual Kanban task board for the bound project.',
    description_localizations: { vi: 'Xem bảng tiến độ Kanban trực quan của project gắn với kênh này.' },
    type: 1,
  },
  {
    name: 'skills',
    description: 'List installed skills or propose, review, preview, and install new skills.',
    description_localizations: {
      vi: 'Liệt kê skills đã cài hoặc đề xuất, thẩm định, xem trước và duyệt cài skill mới.',
    },
    type: 1,
    options: [
      {
        name: 'action',
        description: 'Skill Hub action (default: list).',
        description_localizations: { vi: 'Thao tác trên Dynamic Skills Hub (mặc định: list).' },
        type: 3,
        required: false,
        choices: [
          { name: 'list — Show active skills by source', name_localizations: { vi: 'list — Xem danh sách skill đang nạp' }, value: 'list' },
          { name: 'propose — Propose skills from verified lessons', name_localizations: { vi: 'propose — Rút trích đề xuất skill từ bài học đã duyệt' }, value: 'propose' },
          { name: 'candidates — List pending skill proposals', name_localizations: { vi: 'candidates — Xem các đề xuất skill đang chờ duyệt' }, value: 'candidates' },
          { name: 'review — Run deep AI impact review', name_localizations: { vi: 'review — Nhờ AI thẩm định sâu tác động hệ thống' }, value: 'review' },
          { name: 'preview — Preview SKILL.md markdown', name_localizations: { vi: 'preview — Xem trước nội dung SKILL.md' }, value: 'preview' },
          { name: 'approve — Install full skill', name_localizations: { vi: 'approve — Duyệt cài toàn bộ skill' }, value: 'approve' },
          { name: 'partial — Install trimmed partial skill', name_localizations: { vi: 'partial — Cài bản rút gọn 1 phần' }, value: 'partial' },
          { name: 'merge — Merge idea into target project', name_localizations: { vi: 'merge — Gộp ý tưởng thẳng vào project' }, value: 'merge' },
          { name: 'reject — Reject skill proposal', name_localizations: { vi: 'reject — Từ chối bỏ qua đề xuất skill' }, value: 'reject' },
        ],
      },
      {
        name: 'target',
        description: 'Filter tag (propose) or proposal ID / slug (review, preview, approve, reject).',
        description_localizations: { vi: 'Tag lọc (propose) hoặc mã đề xuất / slug (review, preview, approve...).' },
        type: 3,
        required: false,
        max_length: 200,
      },
    ],
  },
  {
    name: 'memory',
    description: 'Manage personal MEMORY.md notes and curate the-core lessons.',
    description_localizations: {
      vi: 'Quản lý sổ tay MEMORY.md cá nhân và bảo trì/dọn dẹp bài học Core.',
    },
    type: 1,
    options: [
      {
        name: 'action',
        description: 'Memory or Core lesson curation action (default: view).',
        description_localizations: { vi: 'Thao tác MEMORY.md hoặc bảo trì bài học Core (mặc định: view).' },
        type: 3,
        required: false,
        choices: [
          { name: 'view — View all personal notes', name_localizations: { vi: 'view — Xem toàn bộ ghi chú MEMORY.md' }, value: 'view' },
          { name: 'add — Append a new note', name_localizations: { vi: 'add — Thêm ghi chú mới' }, value: 'add' },
          { name: 'patch — Replace a matching note', name_localizations: { vi: 'patch — Sửa ghi chú khớp từ khóa' }, value: 'patch' },
          { name: 'remove — Delete a matching note', name_localizations: { vi: 'remove — Xóa ghi chú khớp từ khóa' }, value: 'remove' },
          { name: 'compact — Deduplicate & compact MEMORY.md to free chars', name_localizations: { vi: 'compact — Gộp trùng & nén MEMORY.md để tiết kiệm dung lượng' }, value: 'compact' },
          { name: 'audit — Health report for MEMORY.md & Core lessons', name_localizations: { vi: 'audit — Kiểm tra sức khỏe MEMORY.md & gợi ý dọn bài học Core' }, value: 'audit' },
          { name: 'archive — Archive a stale Core lesson (match:<id>)', name_localizations: { vi: 'archive — Lưu trữ (archive) bài học Core cũ (match:<id>)' }, value: 'archive' },
          { name: 'supersede — Supersede a Core lesson (match:<id> [text:<new>])', name_localizations: { vi: 'supersede — Thay thế bài học Core (match:<id> [text:<id-mới>])' }, value: 'supersede' },
          { name: 'promote — Mark Core lesson promoted (match:<id> text:<slug>)', name_localizations: { vi: 'promote — Gắn bài học Core đã nâng cấp thành skill' }, value: 'promote' },
          { name: 'sync — Rebuild Core FTS5 memory index if drifted', name_localizations: { vi: 'sync — Đồng bộ lại chỉ mục FTS5 bài học Core' }, value: 'sync' },
        ],
      },
      {
        name: 'text',
        description: 'Note text (add/patch), replacement lesson ID (supersede), or skill slug (promote).',
        description_localizations: { vi: 'Ghi chú (add/patch), ID thay thế (supersede), hoặc slug skill (promote).' },
        type: 3,
        required: false,
        max_length: 320,
      },
      {
        name: 'match',
        description: 'Substring to match (patch/remove) or Core lesson ID (archive/supersede/promote).',
        description_localizations: { vi: 'Từ khóa khớp (patch/remove) hoặc ID bài học Core (archive/supersede/promote).' },
        type: 3,
        required: false,
        max_length: 200,
      },
    ],
  },
  {
    name: 'recall',
    description: 'Search past conversations and completed task summaries via SQLite FTS5.',
    description_localizations: {
      vi: 'Tìm lại hội thoại cũ và kết quả task đã xong bằng tìm kiếm toàn văn FTS5.',
    },
    type: 1,
    options: [
      {
        name: 'query',
        description: 'Keywords to search in past sessions.',
        description_localizations: { vi: 'Từ khóa cần tìm trong lịch sử hội thoại và task.' },
        type: 3,
        required: true,
        max_length: 300,
      },
      {
        name: 'scope',
        description: 'Search current project only or all projects (default: all).',
        description_localizations: { vi: 'Phạm vi tìm: riêng project hiện tại hoặc tất cả (mặc định: all).' },
        type: 3,
        required: false,
        choices: [
          { name: 'all — All projects', name_localizations: { vi: 'all — Tất cả mọi project' }, value: 'all' },
          { name: 'project — Current bound project only', name_localizations: { vi: 'project — Chỉ trong project của kênh này' }, value: 'project' },
        ],
      },
      {
        name: 'limit',
        description: 'Max results to return (1-10, default 5).',
        description_localizations: { vi: 'Số kết quả tối đa trả về (1-10, mặc định 5).' },
        type: 3,
        required: false,
        max_length: 10,
      },
    ],
  },
  {
    name: 'remember',
    description: 'Save a concise operator habit or preference to protected USER.md.',
    description_localizations: {
      vi: 'Lưu nhanh một thói quen hoặc quy ước cá nhân vào hồ sơ USER.md được bảo vệ.',
    },
    type: 1,
    options: [
      {
        name: 'note',
        description: 'Habit or preference to remember in USER.md.',
        description_localizations: { vi: 'Thói quen hoặc sở thích làm việc cần ghi nhớ vào USER.md.' },
        type: 3,
        required: true,
        max_length: 400,
      },
    ],
  },
  {
    name: 'user',
    description: 'Inspect or manage protected USER.md entries and staged habit proposals.',
    description_localizations: {
      vi: 'Xem, chỉnh sửa hồ sơ USER.md hoặc duyệt các đề xuất thói quen do bot gợi ý.',
    },
    type: 1,
    options: [
      {
        name: 'action',
        description: 'USER.md operation or proposal review (default: view).',
        description_localizations: { vi: 'Thao tác hồ sơ USER.md hoặc duyệt đề xuất (mặc định: view).' },
        type: 3,
        required: false,
        choices: [
          { name: 'view — View protected USER.md', name_localizations: { vi: 'view — Xem nội dung USER.md hiện tại' }, value: 'view' },
          { name: 'proposals — List staged habit proposals', name_localizations: { vi: 'proposals — Xem các thói quen đang chờ duyệt' }, value: 'proposals' },
          { name: 'approve — Approve a habit proposal', name_localizations: { vi: 'approve — Duyệt lưu đề xuất vào USER.md' }, value: 'approve' },
          { name: 'reject — Reject a habit proposal', name_localizations: { vi: 'reject — Từ chối đề xuất thói quen' }, value: 'reject' },
          { name: 'stage — Stage a habit proposal for review', name_localizations: { vi: 'stage — Tạo đề xuất nháp chờ duyệt' }, value: 'stage' },
          { name: 'patch — Replace a matching USER.md entry', name_localizations: { vi: 'patch — Sửa dòng khớp từ khóa trong USER.md' }, value: 'patch' },
          { name: 'remove — Remove a matching USER.md entry', name_localizations: { vi: 'remove — Xóa dòng khớp từ khóa khỏi USER.md' }, value: 'remove' },
        ],
      },
      {
        name: 'match',
        description: 'Substring to match (patch/remove) or proposal ID (approve/reject).',
        description_localizations: { vi: 'Từ khóa cần khớp (patch/remove) hoặc mã đề xuất (approve/reject).' },
        type: 3,
        required: false,
        max_length: 200,
      },
      {
        name: 'text',
        description: 'Replacement entry text (patch) or proposed habit note (stage).',
        description_localizations: { vi: 'Nội dung thay thế (patch) hoặc nội dung đề xuất mới (stage).' },
        type: 3,
        required: false,
        max_length: 400,
      },
    ],
  },
  {
    name: 'radar',
    description: 'Hot-Repo Radar v2: scan trending repos, inspect in sandbox, or cleanup.',
    description_localizations: {
      vi: 'Hot-Repo Radar v2: quét repo nổi bật, khảo sát trong sandbox chỉ-đọc hoặc dọn dẹp.',
    },
    type: 1,
    options: [
      {
        name: 'action',
        description: 'Radar action to perform (default: status).',
        description_localizations: { vi: 'Hành động Radar cần thực hiện (mặc định: status).' },
        type: 3,
        required: false,
        choices: [
          { name: 'scan — Scan GitHub profiles now', name_localizations: { vi: 'scan — Quét repo mới trên GitHub ngay' }, value: 'scan' },
          { name: 'list — List active radar proposals', name_localizations: { vi: 'list — Xem danh sách đề xuất repo hiện có' }, value: 'list' },
          { name: 'status — Show radar schedule & sandbox stats', name_localizations: { vi: 'status — Xem lịch quét & thống kê sandbox' }, value: 'status' },
          { name: 'reset — Re-post or reset radar cards', name_localizations: { vi: 'reset — Làm mới thẻ đề xuất radar' }, value: 'reset' },
          { name: 'cleanup — Clean temporary read-only sandboxes', name_localizations: { vi: 'cleanup — Dọn dẹp thư mục sandbox tạm' }, value: 'cleanup' },
        ],
      },
      {
        name: 'topic',
        description: 'Optional comma-separated radar profile IDs to scan.',
        description_localizations: { vi: 'Mã chủ đề muốn lọc khi quét (phân cách bằng dấu phẩy).' },
        type: 3,
        required: false,
        max_length: 200,
      },
      {
        name: 'limit',
        description: 'Optional max repos to surface (1-10).',
        description_localizations: { vi: 'Số lượng repo tối đa lấy về (1-10).' },
        type: 3,
        required: false,
        max_length: 10,
      },
      {
        name: 'days',
        description: 'Optional recency window in days (1-90).',
        description_localizations: { vi: 'Khoảng thời gian repo mới tính theo ngày (1-90).' },
        type: 3,
        required: false,
        max_length: 10,
      },
      {
        name: 'dry_run',
        description: 'Run read-only preview without posting cards or updating seen state.',
        description_localizations: { vi: 'Chạy xem thử chỉ-đọc, không đăng thẻ và không lưu trạng thái.' },
        type: 3,
        required: false,
        choices: [
          { name: 'true — Preview only (no cards posted)', name_localizations: { vi: 'true — Chỉ xem thử, không đăng thẻ' }, value: 'true' },
          { name: 'false — Normal scan & post cards', name_localizations: { vi: 'false — Quét thật và đăng thẻ đề xuất' }, value: 'false' },
        ],
      },
    ],
  },
  {
    name: 'usage',
    description: 'Check live account quota buckets or detailed per-project usage share.',
    description_localizations: {
      vi: 'Kiểm tra hạn mức quota tài khoản hoặc phân tích % tiêu thụ chi tiết theo project.',
    },
    type: 1,
    options: [
      {
        name: 'scope',
        description: 'Quota view to inspect (default: limit).',
        description_localizations: { vi: 'Chế độ xem hạn mức (limit: tài khoản, project: theo dự án).' },
        type: 3,
        required: false,
        choices: [
          { name: 'limit — Live account quota buckets & reset timers', name_localizations: { vi: 'limit — Hạn mức tài khoản & đồng hồ đếm ngược reset' }, value: 'limit' },
          { name: 'project — Detailed share %, buckets, tiers & models per project', name_localizations: { vi: 'project — Chi tiết % tỷ trọng, bucket, tier & model theo project' }, value: 'project' },
        ],
      },
      {
        name: 'period',
        description: 'Time window for per-project usage analytics (default: all).',
        description_localizations: { vi: 'Khoảng thời gian thống kê tiêu thụ theo project (mặc định: all).' },
        type: 3,
        required: false,
        choices: [
          { name: 'all — All-time usage + 24h/7d highlights', name_localizations: { vi: 'all — Toàn thời gian kèm mốc 24h/7d' }, value: 'all' },
          { name: '7d — Last 7 days detailed breakdown', name_localizations: { vi: '7d — Chi tiết 7 ngày gần nhất' }, value: '7d' },
          { name: '24h — Last 24 hours detailed breakdown', name_localizations: { vi: '24h — Chi tiết 24 giờ gần nhất' }, value: '24h' },
        ],
      },
      {
        name: 'target',
        description: 'Compare all projects or focus this thread/channel (default: current).',
        description_localizations: { vi: 'Xem thread/project hiện tại hoặc so sánh tất cả project.' },
        type: 3,
        required: false,
        choices: [
          { name: 'current — This thread or channel project (all if unbound)', name_localizations: { vi: 'current — Thread/project hiện tại (tất cả nếu chưa bind)' }, value: 'current' },
          { name: 'all — Compare all projects side-by-side', name_localizations: { vi: 'all — So sánh tỷ trọng tất cả project' }, value: 'all' },
        ],
      },
    ],
  },
  {
    name: 'fleet',
    description: 'Show live telemetry of all machines (CPU, RAM, disk, temp, power, alerts).',
    description_localizations: {
      vi: 'Xem thông số trực tiếp dàn máy chủ (CPU, RAM, ổ cứng, nhiệt độ, điện năng).',
    },
    type: 1,
    options: [
      {
        name: 'node',
        description: 'Optional node ID to inspect in full detail.',
        description_localizations: { vi: 'Mã máy chủ muốn xem chi tiết (bỏ trống để xem tổng hợp).' },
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
