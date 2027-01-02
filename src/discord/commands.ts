import { redactSecrets } from '../policy/redact.ts';
import { DiscordConfigError, type DiscordCommandRegistrationConfig } from './config.ts';
import type { FetchLike } from './gateway.ts';

export const SLASH_COMMAND_NAMES = [
  'help',
  'run',
  'compact',
  'learn',
  'improve',
  'stop',
  'new',
  'status',
  'model',
  'project',
  'memory',
  'worktree',
  'skills',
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
  type: 1 | 3 | 7; // SUB_COMMAND | STRING | CHANNEL
  required?: boolean;
  max_length?: number;
  choices?: readonly DiscordSlashCommandOptionChoice[];
  channel_types?: readonly number[];
  options?: readonly DiscordSlashCommandOptionDefinition[];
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
    name: 'auto — Dynamic load tier (Recommended)',
    name_localizations: { vi: 'auto — Tự động chọn bậc tải (Khuyên dùng)' },
    value: 'auto',
  },
  {
    name: 'fast — Quick Q&A, status, lookups',
    name_localizations: { vi: 'fast — Hỏi đáp nhanh, trạng thái, tra cứu' },
    value: 'fast',
  },
  {
    name: 'low — Scoped 1-file edit, config',
    name_localizations: { vi: 'low — Sửa gọn 1 file, cấu hình, boilerplate' },
    value: 'low',
  },
  {
    name: 'medium — Multi-file feature, UI, tests',
    name_localizations: { vi: 'medium — Tính năng nhiều file, UI, viết test' },
    value: 'medium',
  },
  {
    name: 'high — Architecture, deep debug, audit',
    name_localizations: { vi: 'high — Kiến trúc, gỡ lỗi sâu, rà soát bảo mật' },
    value: 'high',
  },
];

const SPLIT_CHOICES: readonly DiscordSlashCommandOptionChoice[] = [
  {
    name: 'auto — Auto-split heavy tasks',
    name_localizations: { vi: 'auto — Tự chia pha khi gặp việc nặng' },
    value: 'auto',
  },
  {
    name: 'single — Single-pass execution',
    name_localizations: { vi: 'single — Chạy thẳng 1 lượt duy nhất' },
    value: 'single',
  },
  {
    name: 'phased — Always 2-phase (Plan -> Code)',
    name_localizations: { vi: 'phased — Luôn chia 2 pha (Lập plan -> Code)' },
    value: 'phased',
  },
];

const ISOLATION_CHOICES: readonly DiscordSlashCommandOptionChoice[] = [
  {
    name: 'none — Direct project workspace',
    name_localizations: { vi: 'none — Chạy trực tiếp trên workspace' },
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
    name_localizations: { vi: 'auto — Tự chọn CLI theo bộ định tuyến' },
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
    name: 'turbo — Edit & verify (HITL protected)',
    name_localizations: { vi: 'turbo — Tự sửa & test (có Policy Gate + HITL)' },
    value: 'turbo',
  },
  {
    name: 'accept-edits — Controlled file edits',
    name_localizations: { vi: 'accept-edits — Sửa file có kiểm soát' },
    value: 'accept-edits',
  },
  {
    name: 'plan — Read-only analysis & plan',
    name_localizations: { vi: 'plan — Chỉ đọc, phân tích & lập kế hoạch' },
    value: 'plan',
  },
];

const BUSY_CHOICES: readonly DiscordSlashCommandOptionChoice[] = [
  {
    name: 'queue — Wait for current turn (Default)',
    name_localizations: { vi: 'queue — Xếp hàng chờ lượt đang chạy (Mặc định)' },
    value: 'queue',
  },
  {
    name: 'steer — Abort and steer to new message',
    name_localizations: { vi: 'steer — Hủy lượt cũ để chạy tin mới ngay' },
    value: 'steer',
  },
];

const WORKFLOW_CHOICES: readonly DiscordSlashCommandOptionChoice[] = [
  {
    name: 'plan — Read-only analysis & plan (Default)',
    name_localizations: { vi: 'plan — Chỉ đọc, phân tích & lập plan (Mặc định)' },
    value: 'plan',
  },
  {
    name: 'grill — Interview step-by-step to clarify spec',
    name_localizations: { vi: 'grill — Hỏi ngược từng câu để chốt yêu cầu' },
    value: 'grill',
  },
  {
    name: 'goal — Autonomous execution until verified',
    name_localizations: { vi: 'goal — Tự chủ triển khai tới khi verify xong' },
    value: 'goal',
  },
  {
    name: 'decompose — Split big task into parallel worktree subtasks',
    name_localizations: { vi: 'decompose — Chia việc lớn thành subtask chạy song song (worktree riêng)' },
    value: 'decompose',
  },
];

/**
 * Guild-scoped Discord Slash Command definitions (with native subcommands)
 * and bilingual EN + VI localizations.
 */
export const SLASH_COMMAND_DEFINITIONS: readonly DiscordSlashCommandDefinition[] = [
  {
    name: 'help',
    description: 'Command guide, interactive /model overview, and workflow tips.',
    description_localizations: {
      vi: 'Hướng dẫn nhanh các lệnh /, bảng /model tương tác và mẹo dùng trên Discord.',
    },
    type: 1,
    options: [
      {
        name: 'topic',
        description: 'Optional guide section to inspect.',
        description_localizations: { vi: 'Chuyên mục muốn xem chi tiết (mặc định: tổng quan).' },
        type: 3,
        required: false,
        choices: [
          {
            name: 'overview — Quick start & all commands',
            name_localizations: { vi: 'overview — Tổng quan & danh sách lệnh /' },
            value: 'overview',
          },
          {
            name: 'model — Interactive /model panel & load routing',
            name_localizations: { vi: 'model — Bảng /model tương tác & định tuyến tải' },
            value: 'model',
          },
          {
            name: 'tasks — /run workflows, /compact, /stop, /new & HITL',
            name_localizations: { vi: 'tasks — /run, /compact, /stop, /new & duyệt HITL' },
            value: 'tasks',
          },
          {
            name: 'project — /project, git worktrees & multi-CLI',
            name_localizations: { vi: 'project — /project, git worktree & chạy đa CLI' },
            value: 'project',
          },
          {
            name: 'memory — /learn, /memory & Dynamic Skills Hub',
            name_localizations: { vi: 'memory — /learn, /memory & Dynamic Skills Hub' },
            value: 'memory',
          },
          {
            name: 'radar — Dual-sandbox Hot-Repo Radar workflow',
            name_localizations: { vi: 'radar — Quy trình Radar săn & thử repo 2 lớp' },
            value: 'radar',
          },
        ],
      },
    ],
  },
  {
    name: 'run',
    description: 'Queue a task with plan/grill/goal workflow, tier, split, or worktree.',
    description_localizations: {
      vi: 'Xếp hàng task theo chế độ plan/grill/goal kèm bậc tải, chia pha và worktree.',
    },
    type: 1,
    options: [
      {
        name: 'prompt',
        description: 'Task instruction or goal.',
        description_localizations: { vi: 'Nội dung yêu cầu hoặc mục tiêu cần thực hiện.' },
        type: 3,
        required: true,
        max_length: 2000,
      },
      {
        name: 'workflow',
        description: 'Execution workflow (default: plan).',
        description_localizations: { vi: 'Quy trình chạy: plan, grill hoặc goal (mặc định: plan).' },
        type: 3,
        required: false,
        choices: WORKFLOW_CHOICES,
      },
      {
        name: 'workdir',
        description: 'Optional relative or allowlisted workspace directory.',
        description_localizations: { vi: 'Thư mục dự án (tương đối hoặc trong allowlist).' },
        type: 3,
        required: false,
        max_length: 500,
      },
      {
        name: 'isolation',
        description: 'Git worktree isolation mode (default: none/env).',
        description_localizations: { vi: 'Chế độ cô lập git worktree (mặc định: none).' },
        type: 3,
        required: false,
        choices: ISOLATION_CHOICES,
      },
      {
        name: 'harness',
        description: 'Target CLI (all runs isolated worktree per enabled CLI).',
        description_localizations: { vi: 'Chọn CLI (all chạy song song mọi CLI trên worktree riêng).' },
        type: 3,
        required: false,
        choices: [
          ...PROJECT_HARNESS_CHOICES,
          {
            name: 'all — Parallel isolated worktree per enabled CLI',
            name_localizations: { vi: 'all — Chạy song song mọi CLI trên worktree riêng' },
            value: 'all',
          },
        ],
      },
      {
        name: 'tier',
        description: 'Override load tier for this run.',
        description_localizations: { vi: 'Ghi đè bậc tải cho lượt chạy này.' },
        type: 3,
        required: false,
        choices: TIER_CHOICES,
      },
      {
        name: 'split',
        description: 'Load-splitting strategy for this run.',
        description_localizations: { vi: 'Chiến lược chia pha cho lượt chạy này.' },
        type: 3,
        required: false,
        choices: SPLIT_CHOICES,
      },
    ],
  },
  {
    name: 'compact',
    description: 'Compact thread context into a checkpoint and start a fresh CLI session.',
    description_localizations: {
      vi: 'Tóm tắt ngữ cảnh thread thành checkpoint ngắn rồi mở phiên CLI mới cho nhẹ quota.',
    },
    type: 1,
    options: [
      {
        name: 'focus',
        description: 'Optional details to prioritize in the summary checkpoint.',
        description_localizations: { vi: 'Nội dung cần ưu tiên giữ lại khi tóm tắt.' },
        type: 3,
        required: false,
        max_length: 400,
      },
    ],
  },
  {
    name: 'learn',
    description: 'Extract session corrections & lessons into a review card before saving.',
    description_localizations: {
      vi: 'Rút trích ghi chú/bài học từ thread hiện tại thành thẻ duyệt trước khi lưu.',
    },
    type: 1,
    options: [
      {
        name: 'auto',
        description: 'Automatic learning after a thread rests: on, off or status.',
        description_localizations: { vi: 'Tự học sau khi thread nghỉ: bật, tắt hoặc xem trạng thái.' },
        type: 3,
        required: false,
        choices: [
          { name: 'on — Learn automatically', name_localizations: { vi: 'on — Bật tự học' }, value: 'on' },
          { name: 'off — Only on /learn', name_localizations: { vi: 'off — Chỉ học khi gõ /learn' }, value: 'off' },
          { name: 'status — Setting and runs today', name_localizations: { vi: 'status — Trạng thái và số lượt trong ngày' }, value: 'status' },
        ],
      },
      {
        name: 'focus',
        description: 'Optional topic or correction to focus on.',
        description_localizations: { vi: 'Chủ đề hoặc điểm vừa sửa muốn ưu tiên rút trích.' },
        type: 3,
        required: false,
        max_length: 400,
      },
    ],
  },
  {
    name: 'improve',
    description: 'Let the bot find and fix a problem in its own code; you deploy the result.',
    description_localizations: {
      vi: 'Bot tự tìm và sửa một lỗi trong code của chính nó; bạn là người triển khai.',
    },
    type: 1,
    options: [
      {
        name: 'action',
        description: 'What to do (default: run).',
        description_localizations: { vi: 'Thao tác cần làm (mặc định: run).' },
        type: 3,
        required: false,
        choices: [
          { name: 'run — Fix one problem now', name_localizations: { vi: 'run — Sửa một lỗi ngay' }, value: 'run' },
          { name: 'status — Problems found and past changes', name_localizations: { vi: 'status — Lỗi đang có và các lần đã sửa' }, value: 'status' },
          { name: 'auto-on — Run weekly in this channel', name_localizations: { vi: 'auto-on — Tự chạy hằng tuần ở kênh này' }, value: 'auto-on' },
          { name: 'auto-off — Stop weekly runs', name_localizations: { vi: 'auto-off — Tắt tự chạy hằng tuần' }, value: 'auto-off' },
        ],
      },
      {
        name: 'focus',
        description: 'Optional: what to improve instead of the most costly problem.',
        description_localizations: { vi: 'Tuỳ chọn: điều muốn cải thiện, thay cho lỗi tốn kém nhất.' },
        type: 3,
        required: false,
        max_length: 400,
      },
    ],
  },
  {
    name: 'stop',
    description: 'Abort the currently running task in this thread (or globally).',
    description_localizations: { vi: 'Dừng ngay task đang chạy trong thread này (hoặc toàn cục).' },
    type: 1,
  },
  {
    name: 'new',
    description: 'Reset conversation session and compact checkpoint in this thread.',
    description_localizations: { vi: 'Xóa phiên hội thoại & checkpoint của thread để bắt đầu mới.' },
    type: 1,
  },
  {
    name: 'status',
    description: 'Live status dashboard with Pause/Resume queue toggle button.',
    description_localizations: {
      vi: 'Trạng thái daemon, task đang chạy, hàng đợi, HITL kèm nút Tạm dừng/Tiếp tục.',
    },
    type: 1,
  },
  {
    name: 'model',
    description: 'Open interactive model setup panel (or dry-run test a prompt).',
    description_localizations: {
      vi: 'Mở bảng cấu hình Model tương tác (dropdown chọn nhanh) hoặc thử phân tải 0-token.',
    },
    type: 1,
    options: [
      {
        name: 'test',
        description: 'Optional sample prompt for a 0-token routing dry-run.',
        description_localizations: { vi: 'Câu lệnh mẫu để thử phân bậc & chọn model (0 tốn token).' },
        type: 3,
        required: false,
        max_length: 1000,
      },
    ],
  },
  {
    name: 'project',
    description: 'Configure project settings, bind channels, create forums, or view Kanban.',
    description_localizations: {
      vi: 'Cấu hình project, gắn kênh, tạo forum mới hoặc xem bảng Kanban.',
    },
    type: 1,
    options: [
      {
        name: 'config',
        description: 'Open project settings panel or update mode/isolation/busy.',
        description_localizations: { vi: 'Mở bảng cài đặt project (mode, worktree, xử lý khi bận).' },
        type: 1,
        options: [
          {
            name: 'mode',
            description: 'Execution mode (HITL always protects risky ops).',
            description_localizations: { vi: 'Chế độ chạy (Policy Gate + HITL luôn bảo vệ).' },
            type: 3,
            required: false,
            choices: MODE_CHOICES,
          },
          {
            name: 'isolation',
            description: 'Git worktree isolation mode.',
            description_localizations: { vi: 'Chế độ cô lập nhánh git worktree.' },
            type: 3,
            required: false,
            choices: ISOLATION_CHOICES,
          },
          {
            name: 'busy',
            description: 'Behavior when receiving a message while busy.',
            description_localizations: { vi: 'Cách xử lý tin nhắn mới khi thread đang bận.' },
            type: 3,
            required: false,
            choices: BUSY_CHOICES,
          },
        ],
      },
      {
        name: 'bind',
        description: 'Bind a channel or forum to an allowlisted workspace.',
        description_localizations: { vi: 'Gắn kênh hoặc forum Discord với thư mục dự án.' },
        type: 1,
        options: [
          {
            name: 'name',
            description: 'Project display name.',
            description_localizations: { vi: 'Tên hiển thị của project.' },
            type: 3,
            required: true,
            max_length: 100,
          },
          {
            name: 'workdir',
            description: 'Allowlisted project workspace directory path.',
            description_localizations: { vi: 'Đường dẫn thư mục dự án trong allowlist.' },
            type: 3,
            required: true,
            max_length: 500,
          },
          {
            name: 'mode',
            description: 'Default execution mode (default: plan).',
            description_localizations: { vi: 'Chế độ chạy mặc định (mặc định: plan).' },
            type: 3,
            required: false,
            choices: MODE_CHOICES,
          },
          {
            name: 'isolation',
            description: 'Git worktree isolation mode (default: none).',
            description_localizations: { vi: 'Chế độ cô lập git worktree (mặc định: none).' },
            type: 3,
            required: false,
            choices: ISOLATION_CHOICES,
          },
          {
            name: 'busy_mode',
            description: 'Behavior when busy (default: queue).',
            description_localizations: { vi: 'Cách xử lý khi đang bận (mặc định: queue).' },
            type: 3,
            required: false,
            choices: BUSY_CHOICES,
          },
          {
            name: 'harness',
            description: 'Default coding CLI (default: auto).',
            description_localizations: { vi: 'CLI mặc định (mặc định: auto).' },
            type: 3,
            required: false,
            choices: PROJECT_HARNESS_CHOICES,
          },
          {
            name: 'tier',
            description: 'Default load tier delegated to the-core (tip: auto).',
            description_localizations: { vi: 'Bậc tải định tuyến qua the-core (gợi ý: auto).' },
            type: 3,
            required: false,
            choices: TIER_CHOICES,
          },
          {
            name: 'channel',
            description: 'Target text/forum channel (defaults to current).',
            description_localizations: { vi: 'Kênh text/forum muốn gắn (mặc định kênh hiện tại).' },
            type: 7,
            required: false,
            channel_types: [0, 15],
          },
        ],
      },
      {
        name: 'forum',
        description: 'Create a Discord Forum channel and bind it to a workspace.',
        description_localizations: { vi: 'Tạo kênh Forum mới và tự động gắn với thư mục dự án.' },
        type: 1,
        options: [
          {
            name: 'name',
            description: 'Project display name and forum slug.',
            description_localizations: { vi: 'Tên hiển thị project và tên kênh forum.' },
            type: 3,
            required: true,
            max_length: 100,
          },
          {
            name: 'workdir',
            description: 'Allowlisted project workspace directory path.',
            description_localizations: { vi: 'Đường dẫn thư mục dự án trong allowlist.' },
            type: 3,
            required: true,
            max_length: 500,
          },
          {
            name: 'mode',
            description: 'Default execution mode (default: plan).',
            description_localizations: { vi: 'Chế độ chạy mặc định (mặc định: plan).' },
            type: 3,
            required: false,
            choices: MODE_CHOICES,
          },
          {
            name: 'isolation',
            description: 'Git worktree isolation mode (default: none).',
            description_localizations: { vi: 'Chế độ cô lập git worktree (mặc định: none).' },
            type: 3,
            required: false,
            choices: ISOLATION_CHOICES,
          },
          {
            name: 'busy_mode',
            description: 'Behavior when busy (default: queue).',
            description_localizations: { vi: 'Cách xử lý khi đang bận (mặc định: queue).' },
            type: 3,
            required: false,
            choices: BUSY_CHOICES,
          },
          {
            name: 'harness',
            description: 'Default coding CLI (default: auto).',
            description_localizations: { vi: 'CLI mặc định (mặc định: auto).' },
            type: 3,
            required: false,
            choices: PROJECT_HARNESS_CHOICES,
          },
          {
            name: 'tier',
            description: 'Default load tier delegated to the-core (tip: auto).',
            description_localizations: { vi: 'Bậc tải định tuyến qua the-core (gợi ý: auto).' },
            type: 3,
            required: false,
            choices: TIER_CHOICES,
          },
          {
            name: 'category',
            description: 'Optional Discord category for the new forum.',
            description_localizations: { vi: 'Danh mục (Category) để đặt forum mới.' },
            type: 7,
            required: false,
            channel_types: [4],
          },
        ],
      },
      {
        name: 'kanban',
        description: 'Show the visual Kanban board for the bound project.',
        description_localizations: { vi: 'Xem bảng tiến độ Kanban của project kênh này.' },
        type: 1,
      },
    ],
  },
  {
    name: 'memory',
    description: 'Manage MEMORY.md, USER.md profile, past recall, and the-core lessons.',
    description_localizations: {
      vi: 'Quản lý MEMORY.md, hồ sơ USER.md, tìm lại lịch sử cũ và bảo trì bài học Core.',
    },
    type: 1,
    options: [
      {
        name: 'view',
        description: 'View all personal MEMORY.md notes.',
        description_localizations: { vi: 'Xem toàn bộ ghi chú MEMORY.md hiện có.' },
        type: 1,
      },
      {
        name: 'add',
        description: 'Append a new note to MEMORY.md.',
        description_localizations: { vi: 'Thêm ghi chú mới vào MEMORY.md.' },
        type: 1,
        options: [
          {
            name: 'text',
            description: 'Note content to save.',
            description_localizations: { vi: 'Nội dung ghi chú cần lưu.' },
            type: 3,
            required: true,
            max_length: 320,
          },
        ],
      },
      {
        name: 'edit',
        description: 'Patch or remove a matching MEMORY.md note.',
        description_localizations: { vi: 'Sửa hoặc xóa ghi chú khớp từ khóa trong MEMORY.md.' },
        type: 1,
        options: [
          {
            name: 'action',
            description: 'Choose patch or remove.',
            description_localizations: { vi: 'Chọn sửa (patch) hoặc xóa (remove).' },
            type: 3,
            required: true,
            choices: [
              { name: 'patch — Replace matching note', name_localizations: { vi: 'patch — Sửa ghi chú khớp từ khóa' }, value: 'patch' },
              { name: 'remove — Delete matching note', name_localizations: { vi: 'remove — Xóa ghi chú khớp từ khóa' }, value: 'remove' },
            ],
          },
          {
            name: 'match',
            description: 'Substring to match.',
            description_localizations: { vi: 'Từ khóa khớp với dòng cần sửa/xóa.' },
            type: 3,
            required: true,
            max_length: 200,
          },
          {
            name: 'text',
            description: 'Replacement note text (required for patch).',
            description_localizations: { vi: 'Nội dung mới thay thế (dùng cho patch).' },
            type: 3,
            required: false,
            max_length: 320,
          },
        ],
      },
      {
        name: 'find',
        description: 'Search past conversations and task summaries via FTS5.',
        description_localizations: { vi: 'Tìm lại hội thoại cũ và kết quả task bằng FTS5.' },
        type: 1,
        options: [
          {
            name: 'query',
            description: 'Keywords to search.',
            description_localizations: { vi: 'Từ khóa cần tìm trong lịch sử.' },
            type: 3,
            required: true,
            max_length: 300,
          },
          {
            name: 'scope',
            description: 'Search all projects or current project only.',
            description_localizations: { vi: 'Phạm vi tìm: tất cả hoặc riêng project này.' },
            type: 3,
            required: false,
            choices: [
              { name: 'all — All projects', name_localizations: { vi: 'all — Tất cả project' }, value: 'all' },
              { name: 'project — Current project only', name_localizations: { vi: 'project — Chỉ project kênh này' }, value: 'project' },
            ],
          },
          {
            name: 'limit',
            description: 'Max results (1-10, default 5).',
            description_localizations: { vi: 'Số kết quả tối đa (1-10, mặc định 5).' },
            type: 3,
            required: false,
            max_length: 10,
          },
        ],
      },
      {
        name: 'profile',
        description: 'View/add/manage protected USER.md habits & proposals.',
        description_localizations: { vi: 'Xem, thêm, sửa hồ sơ USER.md và duyệt đề xuất thói quen.' },
        type: 1,
        options: [
          {
            name: 'action',
            description: 'USER.md action (default: view).',
            description_localizations: { vi: 'Thao tác trên USER.md (mặc định: view).' },
            type: 3,
            required: false,
            choices: [
              { name: 'view — View USER.md', name_localizations: { vi: 'view — Xem USER.md' }, value: 'view' },
              { name: 'add — Save a new habit directly', name_localizations: { vi: 'add — Lưu nhanh thói quen mới' }, value: 'add' },
              { name: 'proposals — List pending habit proposals', name_localizations: { vi: 'proposals — Xem đề xuất chờ duyệt' }, value: 'proposals' },
              { name: 'approve — Approve a proposal by ID', name_localizations: { vi: 'approve — Duyệt lưu đề xuất' }, value: 'approve' },
              { name: 'reject — Reject a proposal by ID', name_localizations: { vi: 'reject — Từ chối đề xuất' }, value: 'reject' },
              { name: 'stage — Stage a habit proposal', name_localizations: { vi: 'stage — Tạo đề xuất nháp' }, value: 'stage' },
              { name: 'patch — Replace a matching entry', name_localizations: { vi: 'patch — Sửa dòng khớp từ khóa' }, value: 'patch' },
              { name: 'remove — Remove a matching entry', name_localizations: { vi: 'remove — Xóa dòng khớp từ khóa' }, value: 'remove' },
            ],
          },
          {
            name: 'text',
            description: 'Entry text (add/patch/stage).',
            description_localizations: { vi: 'Nội dung thói quen (add/patch/stage).' },
            type: 3,
            required: false,
            max_length: 400,
          },
          {
            name: 'match',
            description: 'Substring (patch/remove) or proposal ID.',
            description_localizations: { vi: 'Từ khóa khớp hoặc mã đề xuất.' },
            type: 3,
            required: false,
            max_length: 200,
          },
        ],
      },
      {
        name: 'maintain',
        description: 'Compact/audit MEMORY.md or curate the-core lessons.',
        description_localizations: { vi: 'Nén/kiểm tra MEMORY.md hoặc bảo trì bài học Core.' },
        type: 1,
        options: [
          {
            name: 'action',
            description: 'Maintenance operation.',
            description_localizations: { vi: 'Thao tác bảo trì cần thực hiện.' },
            type: 3,
            required: true,
            choices: [
              { name: 'compact — Deduplicate & compact MEMORY.md', name_localizations: { vi: 'compact — Gộp trùng & nén MEMORY.md' }, value: 'compact' },
              { name: 'audit — Health report for memory & lessons', name_localizations: { vi: 'audit — Báo cáo sức khỏe bộ nhớ & Core' }, value: 'audit' },
              { name: 'archive — Archive a stale Core lesson', name_localizations: { vi: 'archive — Lưu trữ bài học Core cũ' }, value: 'archive' },
              { name: 'supersede — Replace a Core lesson', name_localizations: { vi: 'supersede — Thay thế bài học Core' }, value: 'supersede' },
              { name: 'promote — Mark Core lesson promoted to skill', name_localizations: { vi: 'promote — Đánh dấu đã lên skill' }, value: 'promote' },
              { name: 'sync — Rebuild Core FTS5 index', name_localizations: { vi: 'sync — Đồng bộ lại chỉ mục FTS5 Core' }, value: 'sync' },
              { name: 'undo — Revert the last scheduled lesson cleanup', name_localizations: { vi: 'undo — Hoàn tác lần dọn bài học Core gần nhất' }, value: 'undo' },
              { name: 'tidy — Merge and retire this project\'s notes now', name_localizations: { vi: 'tidy — Gộp & cất bớt ghi chú của project này' }, value: 'tidy' },
              { name: 'untidy — Revert the last tidy of this project', name_localizations: { vi: 'untidy — Hoàn tác lần gộp ghi chú gần nhất' }, value: 'untidy' },
            ],
          },
          {
            name: 'match',
            description: 'Core lesson ID (archive/supersede/promote).',
            description_localizations: { vi: 'ID bài học Core cần xử lý.' },
            type: 3,
            required: false,
            max_length: 200,
          },
          {
            name: 'text',
            description: 'Replacement lesson ID or skill slug.',
            description_localizations: { vi: 'ID bài học thay thế hoặc slug skill.' },
            type: 3,
            required: false,
            max_length: 320,
          },
        ],
      },
    ],
  },
  {
    name: 'worktree',
    description: 'Manage isolated git worktrees (list, inspect, cleanup, remove, prune).',
    description_localizations: {
      vi: 'Quản lý các nhánh git worktree cô lập (xem, diff, dọn dẹp, xóa, prune).',
    },
    type: 1,
    options: [
      {
        name: 'list',
        description: 'List active worktrees.',
        description_localizations: { vi: 'Xem danh sách worktree đang mở.' },
        type: 1,
      },
      {
        name: 'inspect',
        description: 'View branch status & diff --stat.',
        description_localizations: { vi: 'Xem trạng thái nhánh & thống kê diff.' },
        type: 1,
        options: [
          {
            name: 'target',
            description: 'ID, branch, or thread ID (default: this thread).',
            description_localizations: { vi: 'ID, branch hoặc thread ID (mặc định: thread này).' },
            type: 3,
            required: false,
            max_length: 200,
          },
        ],
      },
      {
        name: 'cleanup',
        description: 'Remove clean expired worktrees.',
        description_localizations: { vi: 'Dọn các worktree sạch đã hết hạn.' },
        type: 1,
      },
      {
        name: 'remove',
        description: 'Remove a specific worktree.',
        description_localizations: { vi: 'Xóa một worktree chỉ định.' },
        type: 1,
        options: [
          {
            name: 'target',
            description: 'ID, branch, or thread ID (default: this thread).',
            description_localizations: { vi: 'ID, branch hoặc thread ID (mặc định: thread này).' },
            type: 3,
            required: false,
            max_length: 200,
          },
          {
            name: 'confirm',
            description: 'Exact worktree ID to force-remove dirty/unmerged.',
            description_localizations: { vi: 'Nhập đúng ID để ép xóa nhánh chưa merge.' },
            type: 3,
            required: false,
            max_length: 100,
          },
          {
            name: 'delete_branch',
            description: 'Keep (default) or delete local branch.',
            description_localizations: { vi: 'Giữ hoặc xóa luôn nhánh git cục bộ.' },
            type: 3,
            required: false,
            choices: [
              { name: 'keep — Keep local branch (Safe)', name_localizations: { vi: 'keep — Giữ nhánh cục bộ (An toàn)' }, value: 'keep' },
              { name: 'delete — Delete local branch too', name_localizations: { vi: 'delete — Xóa luôn nhánh cục bộ' }, value: 'delete' },
            ],
          },
        ],
      },
      {
        name: 'prune',
        description: 'Reconcile orphaned git worktree refs.',
        description_localizations: { vi: 'Đồng bộ & dọn tham chiếu worktree mồ côi.' },
        type: 1,
      },
    ],
  },
  {
    name: 'skills',
    description: 'Browse installed skills or propose, review, and install new skills.',
    description_localizations: {
      vi: 'Xem skills đã cài hoặc đề xuất, thẩm định và duyệt cài skill mới.',
    },
    type: 1,
    options: [
      {
        name: 'list',
        description: 'Show active skills by source.',
        description_localizations: { vi: 'Xem danh sách skill đang nạp.' },
        type: 1,
      },
      {
        name: 'audit',
        description: 'List duplicate or misplaced skills (read-only).',
        description_localizations: { vi: 'Liệt kê skill trùng hoặc nên chuyển về project (chỉ đọc).' },
        type: 1,
      },
      {
        name: 'candidates',
        description: 'List pending skill proposals.',
        description_localizations: { vi: 'Xem các đề xuất skill đang chờ duyệt.' },
        type: 1,
      },
      {
        name: 'propose',
        description: 'Propose skills from verified lessons.',
        description_localizations: { vi: 'Rút trích đề xuất skill từ bài học đã duyệt.' },
        type: 1,
        options: [
          {
            name: 'tag',
            description: 'Optional topic tag filter.',
            description_localizations: { vi: 'Tag chủ đề muốn lọc (tùy chọn).' },
            type: 3,
            required: false,
            max_length: 200,
          },
        ],
      },
      {
        name: 'review',
        description: 'Run deep AI impact review for a proposal.',
        description_localizations: { vi: 'Chạy AI thẩm định tác động cho một đề xuất.' },
        type: 1,
        options: [
          {
            name: 'target',
            description: 'Proposal ID or slug.',
            description_localizations: { vi: 'Mã đề xuất hoặc slug skill.' },
            type: 3,
            required: true,
            max_length: 200,
          },
        ],
      },
      {
        name: 'preview',
        description: 'Preview SKILL.md markdown.',
        description_localizations: { vi: 'Xem trước nội dung SKILL.md.' },
        type: 1,
        options: [
          {
            name: 'target',
            description: 'Proposal ID or slug.',
            description_localizations: { vi: 'Mã đề xuất hoặc slug skill.' },
            type: 3,
            required: true,
            max_length: 200,
          },
        ],
      },
      {
        name: 'decide',
        description: 'Approve, partially install, merge, or reject a proposal.',
        description_localizations: { vi: 'Duyệt cài, cài rút gọn, gộp ý tưởng hoặc từ chối skill.' },
        type: 1,
        options: [
          {
            name: 'action',
            description: 'Decision to apply.',
            description_localizations: { vi: 'Quyết định cần áp dụng.' },
            type: 3,
            required: true,
            choices: [
              { name: 'approve — Install full skill', name_localizations: { vi: 'approve — Duyệt cài toàn bộ skill' }, value: 'approve' },
              { name: 'partial — Install partial skill', name_localizations: { vi: 'partial — Cài bản rút gọn' }, value: 'partial' },
              { name: 'merge — Merge idea into project', name_localizations: { vi: 'merge — Gộp ý tưởng vào project' }, value: 'merge' },
              { name: 'reject — Reject proposal', name_localizations: { vi: 'reject — Từ chối đề xuất' }, value: 'reject' },
            ],
          },
          {
            name: 'target',
            description: 'Proposal ID or slug.',
            description_localizations: { vi: 'Mã đề xuất hoặc slug skill.' },
            type: 3,
            required: true,
            max_length: 200,
          },
          {
            name: 'scope',
            description: 'Install for the source project (default) or for every project.',
            description_localizations: { vi: 'Cài cho project nguồn (mặc định) hoặc cài chung.' },
            type: 3,
            required: false,
            choices: [
              { name: 'project — Source project only', name_localizations: { vi: 'project — Chỉ project nguồn' }, value: 'project' },
              { name: 'shared — Every project', name_localizations: { vi: 'shared — Cài chung mọi project' }, value: 'shared' },
            ],
          },
        ],
      },
    ],
  },
  {
    name: 'radar',
    description: 'Hot-Repo Radar: project profile, on/off, scan, list, reset, cleanup.',
    description_localizations: {
      vi: 'Hot-Repo Radar: hồ sơ project, bật/tắt, quét repo, liệt kê, dọn sandbox.',
    },
    type: 1,
    options: [
      {
        name: 'profile',
        description: 'Propose this project search profile for approval.',
        description_localizations: { vi: 'Đề xuất hồ sơ tìm repo cho project này.' },
        type: 1,
        options: [
          {
            name: 'topics',
            description: 'Your own topics, comma-separated, up to 3 (e.g. 3d-printing,openscad).',
            description_localizations: { vi: 'Tự chọn tối đa 3 chủ đề, cách nhau dấu phẩy (vd: 3d-printing,openscad).' },
            type: 3,
            required: false,
            max_length: 200,
          },
        ],
      },
      {
        name: 'enable',
        description: 'Turn on radar for this project.',
        description_localizations: { vi: 'Bật radar cho project này.' },
        type: 1,
      },
      {
        name: 'disable',
        description: 'Turn off radar for this project.',
        description_localizations: { vi: 'Tắt radar cho project này.' },
        type: 1,
      },
      {
        name: 'status',
        description: 'Show radar schedule & sandbox stats.',
        description_localizations: { vi: 'Xem lịch quét & thống kê sandbox.' },
        type: 1,
      },
      {
        name: 'scan',
        description: 'Scan GitHub profiles now.',
        description_localizations: { vi: 'Quét repo mới trên GitHub ngay.' },
        type: 1,
        options: [
          {
            name: 'topic',
            description: 'Comma-separated radar profile IDs.',
            description_localizations: { vi: 'Mã chủ đề (cách nhau bằng dấu phẩy).' },
            type: 3,
            required: false,
            max_length: 200,
          },
          {
            name: 'limit',
            description: 'Max repos to surface (1-10).',
            description_localizations: { vi: 'Số repo tối đa (1-10).' },
            type: 3,
            required: false,
            max_length: 10,
          },
          {
            name: 'days',
            description: 'Recency window in days (1-90).',
            description_localizations: { vi: 'Cửa sổ thời gian tính theo ngày (1-90).' },
            type: 3,
            required: false,
            max_length: 10,
          },
          {
            name: 'dry_run',
            description: 'Preview only without posting cards.',
            description_localizations: { vi: 'Xem thử chỉ-đọc, không đăng thẻ.' },
            type: 3,
            required: false,
            choices: [
              { name: 'true — Preview only', name_localizations: { vi: 'true — Chỉ xem thử' }, value: 'true' },
              { name: 'false — Scan & post cards', name_localizations: { vi: 'false — Quét thật & đăng thẻ' }, value: 'false' },
            ],
          },
        ],
      },
      {
        name: 'list',
        description: 'List active radar proposals.',
        description_localizations: { vi: 'Xem danh sách đề xuất repo hiện có.' },
        type: 1,
      },
      {
        name: 'reset',
        description: 'Re-post or reset radar cards.',
        description_localizations: { vi: 'Làm mới thẻ đề xuất radar.' },
        type: 1,
      },
      {
        name: 'cleanup',
        description: 'Clean temporary read-only sandboxes.',
        description_localizations: { vi: 'Dọn dẹp thư mục sandbox tạm.' },
        type: 1,
      },
    ],
  },
  {
    name: 'usage',
    description: 'Check live account quota buckets or per-project usage share.',
    description_localizations: {
      vi: 'Kiểm tra hạn mức quota tài khoản hoặc phân tích % tiêu thụ theo project.',
    },
    type: 1,
    options: [
      {
        name: 'scope',
        description: 'Quota view to inspect (default: limit).',
        description_localizations: { vi: 'Chế độ xem: limit (tài khoản), project hoặc tasks.' },
        type: 3,
        required: false,
        choices: [
          { name: 'limit — Live account quota & reset timers', name_localizations: { vi: 'limit — Hạn mức tài khoản & giờ reset' }, value: 'limit' },
          { name: 'project — Usage share % by project', name_localizations: { vi: 'project — % tỷ trọng, bucket & model theo project' }, value: 'project' },
          { name: 'tasks — Task outcomes, follow-ups & duration', name_localizations: { vi: 'tasks — Kết quả, số lượt sửa & thời gian' }, value: 'tasks' },
        ],
      },
      {
        name: 'period',
        description: 'Time window for project analytics (default: all).',
        description_localizations: { vi: 'Khoảng thời gian thống kê (mặc định: all).' },
        type: 3,
        required: false,
        choices: [
          { name: 'all — All-time + 24h/7d highlights', name_localizations: { vi: 'all — Toàn thời gian kèm mốc 24h/7d' }, value: 'all' },
          { name: '7d — Last 7 days', name_localizations: { vi: '7d — 7 ngày gần nhất' }, value: '7d' },
          { name: '24h — Last 24 hours', name_localizations: { vi: '24h — 24 giờ gần nhất' }, value: '24h' },
        ],
      },
      {
        name: 'target',
        description: 'Focus current project/thread or compare all.',
        description_localizations: { vi: 'Xem project hiện tại hoặc so sánh tất cả.' },
        type: 3,
        required: false,
        choices: [
          { name: 'current — This thread/channel project', name_localizations: { vi: 'current — Thread/project hiện tại' }, value: 'current' },
          { name: 'all — Compare all projects', name_localizations: { vi: 'all — So sánh tất cả project' }, value: 'all' },
        ],
      },
    ],
  },
  {
    name: 'fleet',
    description: 'Show live telemetry of all machines (CPU, RAM, disk, temp, alerts).',
    description_localizations: {
      vi: 'Xem thông số dàn máy chủ (CPU, RAM, ổ cứng, nhiệt độ, điện năng).',
    },
    type: 1,
    options: [
      {
        name: 'node',
        description: 'Optional node ID to inspect in full detail.',
        description_localizations: { vi: 'Mã máy chủ muốn xem chi tiết.' },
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
