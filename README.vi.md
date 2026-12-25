**Tiếng Việt** | [English](./README.md)

# the Assistant

**the Assistant** là bộ điều phối tự chủ và control plane Discord HITL outbound-only không phụ thuộc npm (**Node.js native `>=24`**, `node:sqlite`, TypeScript strip-types, `WebSocket` native, **0 npm dependency**), thiết kế cho máy chủ Linux / homelab / VPS (Ubuntu 24.04). Dự án đi cặp với **the Core** (`bin/the-core.ts`) theo mô hình **2 repo MIT độc lập**, giao tiếp hoàn toàn qua CLI `--json`.

- CLI entrypoint: `bin/the-assistant.ts` (package: `the-assistant`)
- Lõi tri thức & định tuyến đi kèm: **the Core** (`bin/the-core.ts`, package: `the-core`)

## Thế mạnh tự học & cải tiến liên tục

Thay vì chỉ là công cụ chạy lệnh không trạng thái, bộ đôi **the Core + the Assistant** tạo thành vòng lặp học tập khép kín có người kiểm duyệt:

- **Tách riêng Dual-Memory:** **the Assistant** giữ hồ sơ cá nhân (`USER.md`), ghi chú cá nhân/vận hành (`MEMORY.md`, `/memory`, trần 2200 ký tự) và tìm kiếm hội thoại cũ (`session_recall_fts`, `/recall`) cục bộ ở `~/.the-assistant/` và SQLite. **the Core** chỉ giữ bài học kỹ thuật/code đã kiểm chứng kèm `scope` theo project, temporal decay và reinforcement.
- **Dynamic Skills Hub:** Các bài học lặp lại đã xác thực được đề xuất thành skill nháp (`/skills propose`), hiển thị xem trước trong Discord Forum riêng và chỉ cài thành `SKILL.md` tái sử dụng sau khi người dùng duyệt thủ công.
- **Dual-Sandbox Hot-Repo Radar:** Chế độ quét opt-in định kỳ phát hiện repo mã nguồn mở hữu ích, khảo sát chỉ-đọc trong bản clone cô lập trước, rồi mới thử nghiệm ý tưởng được duyệt trên git worktree riêng.
- **Thực thi đa CLI trên worktree cô lập:** Mặc định chạy `agy`, hỗ trợ bật thêm `claude` và `codex` (dùng gói đăng ký hoặc API key sẵn có của bạn). Mỗi CLI tách riêng session ID trong `threads.conversations_json` và có thể chạy chung worktree hoặc tách song song (`/run harness:all isolation:worktree`).

## Ưu điểm & Khuyết điểm của combo `the Core` + `the Assistant`

### Ưu điểm
- **0 npm dependency trên Node.js >=24:** Tận dụng `node:sqlite`, TypeScript strip-types và `WebSocket` native — nhẹ RAM, dễ audit bảo mật, chạy tốt trên homelab/VPS cấu hình thấp.
- **Vòng lặp tự học tích lũy:** Kết hợp bài học Markdown, tìm kiếm FTS5, skill động qua duyệt tay và radar khảo sát repo hai lớp sandbox.
- **Điều khiển từ xa an toàn (outbound-only Discord + fail-closed HITL):** Không cần mở port inbound; tự động tạm dừng chờ duyệt trên Discord khi chạm secret, lịch sử git, thao tác xóa hoặc lệnh hệ thống.
- **Linh hoạt đa CLI kèm bảo vệ quota:** Điều phối `agy`, `claude` và `codex` (opt-in) trong worktree riêng kết hợp định tuyến động 2 tầng và circuit breaker `429`/quota của **the Core**.
- **Tách rạch ròi 2 repo MIT:** **the Core** không chứa daemon/bot/mạng và có thể dùng độc lập; **the Assistant** chỉ gọi qua CLI `--json`.

### Khuyết điểm / Đánh đổi
- **Chưa có GUI xem diff trực quan:** Review code diễn ra qua Discord thread, `/worktree action:inspect` hoặc terminal thay vì giao diện IDE desktop.
- **Tự cài Node 24 & các CLI đại lý:** Cần Node.js `>=24`, CLI (`agy`, tùy chọn `claude`/`codex`) và tài khoản/API key riêng; khi CLI upstream đổi flag cần chạy smoke check định kỳ.
- **Tốn công thiết lập ban đầu cho chế độ từ xa:** Cần tạo bot/guild Discord, cấu hình allowlist user ID và harden systemd + file env.
- **Tối ưu cho 1 người / nhóm nhỏ tự vận hành:** Dựa trên SQLite cục bộ và hàng đợi single-flight theo dự án — không hướng tới SaaS đa người thuê hay workflow no-code kéo thả.
- **Chất lượng bộ nhớ phụ thuộc kỷ luật lọc:** Cần gắn tag chuẩn và bảo trì vòng đời bài học (`archive`/`supersede`) để tránh nhiễu xuyên dự án.

## Kiến trúc 3 lớp

```mermaid
flowchart LR
    U["Người vận hành (Discord Forum / Slash Commands)"] -->|Outbound WebSocket| A["the Assistant (bin/the-assistant.ts)"]
    A -->|"CLI --json (không import nội bộ)"| C["the Core (bin/the-core.ts)"]
    A --> W1["agy CLI (stream-json)"]
    A --> W2["claude CLI (opt-in)"]
    A --> W3["codex CLI (opt-in)"]
    C --> M["Markdown SSOT + node:sqlite FTS5"]
    C --> R["Dynamic Router + Circuit Breaker"]
```

## 5 module cốt lõi (`src/`)

- **`src/store/`** — SQLite (`node:sqlite`, WAL mode) lưu `runs`, `handoffs`, `hitl_queue`, `event_logs`, `threads.conversations_json` theo từng CLI, `worktrees` và `consecutive_errors` (tự redact secret trước khi ghi).
- **`src/policy/`** — Policy Gate fail-closed phân loại rủi ro:
  - `LOW`: tự duyệt (`AUTO_APPROVE`).
  - `HIGH`: dừng chờ Discord HITL (`HITL_REQUIRED`) khi chạm `.env`/secret (trừ `*.env.example`/`sample`/`template`), `git push`/`merge main`/`reset --hard`, xóa file, lệnh hệ thống (`sudo`, `systemctl`, `chmod`, `apt`, ...), handoff thiếu/lỗi JSON, reviewer reject hoặc `consecutive_errors >= 3` (cấu hình được `>= 2`).
- **`src/adapters/`** — Giao diện `WorkerAdapter` + `parseHandoffJson` fail-closed:
  - `CoreCliAdapter`: gọi **the Core** qua CLI `--json`.
  - `AgyCliAdapter`: wrapper cho `agy` CLI headless (`stream-json` NDJSON hoặc `acp` JSON-RPC).
  - Opt-in `ClaudeCodeCliAdapter` (`claude -p --output-format stream-json --verbose`) và `CodexCliAdapter` (`codex exec --json ... -`) hỗ trợ BYO subscription/API key; mặc định fail-closed (`NOT_IMPLEMENTED`) khi chưa bật `CLAUDE_CLI_ENABLED=true` / `CODEX_CLI_ENABLED=true`.
- **`src/discord/`** — Discord Gateway WebSocket outbound-only (`WebSocket` native, không mở port public), tự defer interaction quá hạn, thẻ HITL (`Approve` / `Reject` / `Pause`) và khóa cứng allowlist `DISCORD_ALLOWED_USER_IDS`.
- **`src/orchestrator/`** — Hàng đợi single-flight, quản lý worktree (dùng chung theo thread hoặc tách riêng theo từng CLI), luồng đề xuất skill non-blocking, điều phối Hot-Repo Radar và vòng lặp `Worker -> Reviewer -> Policy Gate -> HITL / Auto-Approve`.

## Lệnh CLI & Discord Slash Commands

```bash
npm test
node bin/the-assistant.ts check-env --json
node bin/the-assistant.ts status --json
node bin/the-assistant.ts run --prompt "tóm tắt repo" --mode plan --dry-run --json
node bin/the-assistant.ts register-commands --dry-run --json
node bin/the-assistant.ts smoke-hitl --timeout 60
```

- `/run prompt [workdir] [isolation] [harness]` — xếp hàng task vào hàng đợi SQLite single-flight (hỗ trợ `harness:all` kèm `isolation:worktree` để chạy song song nhiều CLI).
- `/status` — xem trạng thái daemon (`RUNNING`/`PAUSED`), task đang chạy, hàng chờ, HITL đang mở, cooldown và mode/tier của project.
- `/pause` / `/resume` — tạm dừng hoặc tiếp tục lấy task mới từ hàng đợi.
- `/bind name workdir [busy_mode] [mode] [harness]` — gắn kênh Discord với workspace (`default_mode=turbo`, vẫn giữ Policy Gate + HITL).
- `/mode <turbo|accept-edits|plan> [isolation] [harness]` — đổi chế độ thực thi, cô lập mặc định hoặc CLI ưu tiên của kênh/thread.
- `/busy <queue|steer>` — chọn cách xử lý tin nhắn mới khi thread đang bận.
- `/tier <fast|low|medium|high>` — đổi tầng model định tuyến qua **the Core**.
- `/skills [action] [target]` — quản lý Dynamic Skills (`list`, `propose`, `candidates`, `preview`, `approve`, `reject`) qua hàng đợi non-blocking.
- `/kanban` — xem bảng kanban của project hiện tại.
- `/memory <view|add|patch|remove> [text] [match]` — quản lý ghi chú cá nhân `MEMORY.md` (trần 2200 ký tự, tách riêng với bài học code của **the Core**).
- `/recall query [scope] [limit]` — tìm lại hội thoại và tóm tắt task cũ qua SQLite FTS5 cục bộ.
- `/new` — reset phiên hội thoại trong thread hiện tại.
- `/stop` — dừng task đang chạy.

Khi daemon khởi động (`start`), lệnh slash cấp guild sẽ tự đồng bộ lại với Discord API (best-effort).

## Biến môi trường chính

Sao chép `.env.example` sang `/etc/the-assistant/the-assistant.env` (`chmod 600`):

- **Discord:** `DISCORD_BOT_TOKEN`, `DISCORD_APPLICATION_ID`, `DISCORD_GUILD_ID`, `DISCORD_ALLOWED_USER_IDS`, `DISCORD_SLASH_COMMANDS_ENABLED=true` (giữ `intents=1`, không bật `MESSAGE_CONTENT`).
- **Biên workspace:** `THE_ASSISTANT_WORKDIR` (bắt buộc; chặn `..` và symlink thoát vùng), tùy chọn `THE_ASSISTANT_ALLOWED_WORKDIRS`.
- **Core & CLI:** `THE_CORE_BIN`, `THE_CORE_ENTRY`, `THE_CORE_ROOT`, `AGY_CLI_BIN`, `AGY_CLI_TIMEOUT_MS` (mặc định `300000`), `AGY_CLI_DISABLE_SLASH_COMMANDS` (mặc định `false`).
- **Multi-CLI opt-in:** `CLAUDE_CLI_ENABLED` / `CLAUDE_CLI_BIN` và `CODEX_CLI_ENABLED` / `CODEX_CLI_BIN` (mặc định tắt; session tách riêng trong `threads.conversations_json`).
- **Ghi đè đường dẫn context & skills:** `THE_ASSISTANT_SOUL_PATH` (fallback `~/.the-assistant/SOUL.md` rồi `config/SOUL.example.md`), `THE_ASSISTANT_USER_PATH` (fallback `~/.the-assistant/USER.md`), `THE_ASSISTANT_SKILLS_DIR` (fallback `~/.the-assistant/skills`; với `ProtectHome=true` dùng path ghi được như `/var/lib/the-assistant/skills`).

## Triển khai Linux (Ubuntu 24.04 + systemd)

1. Tạo `/etc/the-assistant/the-assistant.env` (`chmod 600`).
2. Cài `deploy/systemd/the-assistant.service` vào `/etc/systemd/system/the-assistant.service` (giữ `ProtectHome=true`, `StateDirectory=the-assistant`, `HOME=/var/lib/the-assistant`, `XDG_CONFIG_HOME=/var/lib/the-assistant/.config`, và `ReadWritePaths=/var/lib/the-assistant /opt/workspaces`).
3. Kích hoạt dịch vụ:

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now the-assistant
```

## Giấy phép

MIT — xem [LICENSE](./LICENSE).
