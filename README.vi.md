**Tiếng Việt** | [English](./README.md)

# the Assistant

**the Assistant** là bộ điều phối tự chủ và control plane Discord HITL outbound-only không phụ thuộc npm (**Node.js native `>=24`**, `node:sqlite`, TypeScript strip-types, `WebSocket` native, **0 npm dependency**), thiết kế cho máy chủ Linux / homelab / VPS (Ubuntu 24.04). Dự án đi cặp với **the Core** (`bin/the-core.ts`) theo mô hình **2 repo MIT độc lập**, giao tiếp hoàn toàn qua CLI `--json`.

- CLI entrypoint: `bin/the-assistant.ts` (package: `the-assistant`)
- Lõi tri thức & định tuyến đi kèm: **the Core** (`bin/the-core.ts`, package: `the-core`)

## Cài đặt nhanh & Lệnh `/setting` (Cấu hình định tuyến)

Hai quyết định định tuyến quan trọng có thể chọn **lúc cài đặt trong `.env`** hoặc **đổi nóng ngay trên Discord bằng `/setting`** (không cần restart, lưu trong SQLite `daemon_state`):

| Cài đặt | Biến `.env` (mặc định khi cài) | Lệnh Discord `/setting` | Ý nghĩa |
| --- | --- | --- | --- |
| **Pinned Model Policy** | `THE_ASSISTANT_PINNED_MODEL_POLICY=flexible` | `/setting pinned_policy:flexible\|strict` | `flexible` *(mặc định)*: vẫn cho failover, leo thang & chia pha 2 bước bỏ qua model ghim khi cần.<br>`strict`: khóa cứng model ghim (tắt chia pha, failover & leo thang khi project đang ghim model). |
| **Capability Mode** | `THE_ASSISTANT_CAPABILITY_MODE=tier_first` | `/setting capability_mode:tier_first\|capability_first` | `tier_first` *(mặc định)*: ưu tiên thứ tự bậc tải (`tIdx`) trước; chỉ lọc capability khi truyền `--capabilities` tường minh.<br>`capability_first`: ưu tiên nhóm khớp capability trước bậc tải và tự suy luận `reasoning`/`code` ở `route auto`. |
| **Reset về `.env`** | — | `/setting reset:defaults` | Xóa ghi đè runtime, quay lại đúng giá trị mặc định trong `.env`. |

> Gõ `/setting` (không kèm tham số) để xem cấu hình đang chạy kèm nguồn (`runtime /setting`, `.env`, hoặc `default`). Xem thêm `/help` và `/help topic:routing`.

## Thế mạnh tự học & cải tiến liên tục

Thay vì chỉ là công cụ chạy lệnh không trạng thái, bộ đôi **the Core + the Assistant** tạo thành vòng lặp học tập khép kín có người kiểm duyệt:

- **Tách riêng Dual-Memory:** **the Assistant** giữ hồ sơ cá nhân (`USER.md`), ghi chú cá nhân/vận hành (`MEMORY.md`, trần 2200 ký tự) và tìm kiếm hội thoại cũ (`session_recall_fts`, `/recall`) cục bộ ở `~/.the-assistant/` và SQLite. **the Core** chỉ giữ bài học kỹ thuật/code đã kiểm chứng kèm `scope` theo project, temporal decay và reinforcement. `/memory` hỗ trợ đầy đủ bảo trì (`audit`, `compact` tự nén khi chạm trần 2200 ký tự, `archive`, `supersede`, `promote` và `sync`).
- **Dynamic Skills Hub:** Các bài học lặp lại đã xác thực được đề xuất thành skill nháp (`/skills propose`), hiển thị xem trước trong Discord Forum riêng và chỉ cài thành `SKILL.md` tái sử dụng sau khi người dùng duyệt thủ công.
- **Dual-Sandbox Hot-Repo Radar:** Chế độ quét opt-in định kỳ phát hiện repo mã nguồn mở hữu ích, khảo sát chỉ-đọc trong bản clone cô lập trước, rồi mới thử nghiệm ý tưởng được duyệt trên git worktree riêng.
- **Thực thi đa CLI trên worktree cô lập:** Mặc định chạy `agy`, hỗ trợ bật thêm `claude` và `codex` (dùng gói đăng ký hoặc API key sẵn có của bạn). Mỗi CLI tách riêng session ID trong `threads.conversations_json` và có thể chạy chung worktree hoặc tách song song (`/run harness:all isolation:worktree`).
- **Quy trình 3 bước Phân bậc tải, Chọn model & Chia bậc tải:** Kết hợp bộ phân loại tải 16 chiều EN/VI (`NHE` / `VUA` / `NANG`) của **the Core** với chuẩn hóa Unicode NFC, lớp bảo vệ cấu trúc (stack trace, nhiều file, prompt mơ hồ, lượt sau khi lỗi, cảnh báo mơ hồ ở `/model action:test`), chuẩn hóa danh mục model CLI không phụ thuộc tên thế hệ, dự phòng chéo họ quota, và tự tách 2 pha `Architect -> Worker` (`high/plan` khảo sát chỉ-đọc bàn giao cho `low`/`medium` thi công, tự leo thang 1 bậc khi gặp lỗi).

## Ưu điểm & Khuyết điểm của combo `the Core` + `the Assistant`

### Ưu điểm
- **0 npm dependency trên Node.js >=24:** Tận dụng `node:sqlite`, TypeScript strip-types và `WebSocket` native — nhẹ RAM, dễ audit bảo mật, chạy tốt trên homelab/VPS cấu hình thấp.
- **Vòng lặp tự học tích lũy & Dual-Memory:** Kết hợp bài học Markdown có `scope` theo project, temporal decay/reinforcement, tìm kiếm FTS5 (tách riêng với `MEMORY.md` cá nhân và `/recall`), skill động qua duyệt tay và radar khảo sát repo hai lớp sandbox.
- **Điều khiển từ xa an toàn (outbound-only Discord + fail-closed HITL):** Discord không mở port public (nếu bật Fleet telemetry opt-in thì chỉ bind HTTP ingest cục bộ `127.0.0.1:8787` hoặc mạng riêng kèm token); tự động tạm dừng chờ duyệt khi chạm secret, lịch sử git, thao tác xóa hoặc lệnh hệ thống.
- **Linh hoạt đa CLI kèm bảo vệ quota & chia bậc tải:** Điều phối `agy`, `claude` và `codex` (opt-in) trong worktree riêng, kết hợp phân bậc tải 16 chiều (`tier_first`/`capability_first`), chia 2 pha `Architect -> Worker`, đổi chính sách nóng qua `/setting`, thống kê `/usage` và circuit breaker `429`/quota của **the Core**.
- **Tách rạch ròi 2 repo MIT:** **the Core** không chứa daemon/bot/mạng và có thể dùng độc lập; **the Assistant** chỉ gọi qua CLI `--json`.

### Khuyết điểm / Đánh đổi
- **Chưa có GUI xem diff trực quan:** Dù đã có thẻ Embed trực quan cho `/help`, `/model`, `/usage`, `/kanban` và tiến độ live, việc review diff vẫn diễn ra qua Discord thread, `/worktree action:inspect` hoặc terminal thay vì IDE desktop.
- **Tự cài Node 24 & các CLI đại lý:** Cần Node.js `>=24`, CLI (`agy`, tùy chọn `claude`/`codex`) và tài khoản/API key riêng; khi CLI upstream đổi flag cần chạy smoke check định kỳ.
- **Tốn công thiết lập ban đầu cho chế độ từ xa:** Cần tạo bot/guild Discord, cấu hình allowlist user ID, harden systemd + file env (và cài thêm agent/token trên từng máy nếu bật Fleet).
- **Tối ưu cho 1 người / nhóm nhỏ tự vận hành:** Dựa trên SQLite cục bộ và hàng đợi single-flight theo dự án (hỗ trợ giám sát cụm máy cá nhân chỉ-đọc qua `/fleet`) — không hướng tới SaaS đa người thuê hay workflow no-code kéo thả.
- **Bộ nhớ vẫn cần kỷ luật bảo trì:** Dù `scope` theo project, Dual-Memory và temporal decay đã giảm đáng kể nhiễu xuyên dự án, vẫn cần định kỳ bảo trì qua `/memory` và giữ `MEMORY.md` dưới 2200 ký tự.
- **Usage Claude được ghi riêng:** Token và chi phí ước tính lấy theo số Claude CLI báo về, không tính vào % quota `agy`.
- **Chọn bậc tải tự động là heuristic:** Định tuyến dựa trên heuristic EN/VI (chuẩn hóa Unicode NFC ở cả **the Core** và **the Assistant**, kèm lớp bảo vệ cấu trúc); cách diễn đạt lạ vẫn có thể chọn sai, nên khi quan trọng hãy ép bằng `/tier` hoặc tùy chọn `tier` của `/run`.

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
  - `HIGH`: dừng chờ Discord HITL (`HITL_REQUIRED`) khi chạm `.env`/secret (trừ `*.env.example`/`sample`/`template`), `git push`/`merge main`/`reset --hard`, xóa file, lệnh hệ thống (`sudo`, `systemctl`, `chmod`, `apt`, ...), handoff thiếu/lỗi JSON, reviewer reject hoặc `consecutive_errors >= 2` (mặc định; `THE_ASSISTANT_MAX_CONSECUTIVE_ERRORS`, tối thiểu 2).
  - Ngoại lệ: lệnh kiểm tra chạy đơn lẻ `systemctl is-active` / `is-enabled` / `show -p <trạng thái>`, và lệnh chỉ đọc chỉ nhắc tới các từ này, không cần duyệt. Đúng một lệnh `rm -rf` trên đường dẫn tường minh dưới `/tmp/agy-*` được tự duyệt (chỉ kiểm tra chuỗi lệnh).
  - Riêng `verifyStatus=FAIL` hoặc `status=blocked` **không** tạo thẻ HITL; câu trả lời được gắn cảnh báo, hãy đọc trước khi dùng kết quả.
- **`src/adapters/`** — Giao diện `WorkerAdapter` + `parseHandoffJson` fail-closed:
  - `CoreCliAdapter`: gọi **the Core** qua CLI `--json`.
  - `AgyCliAdapter`: wrapper cho `agy` CLI headless (`stream-json` NDJSON hoặc `acp` JSON-RPC).
  - Opt-in `ClaudeCodeCliAdapter` (`claude -p --output-format stream-json --verbose`) và `CodexCliAdapter` (`codex exec --json ... -`) hỗ trợ BYO subscription/API key; mặc định fail-closed (`NOT_IMPLEMENTED`) khi chưa bật `CLAUDE_CLI_ENABLED=true` / `CODEX_CLI_ENABLED=true`.
- **`src/discord/`** — Discord Gateway WebSocket outbound-only (`WebSocket` native, không mở port public), lệnh Slash song ngữ EN/VI, phản hồi riêng tư (ephemeral ACK) cho lệnh tra cứu chỉ-đọc, thẻ Embed trực quan (`/help`, `/model`, `/usage`, `/kanban`, tiến độ live kèm `Load Tier`, `Model / CLI`, `Load Split Phases`), thẻ HITL (`Approve` / `Reject` / `Pause`) và khóa cứng allowlist `DISCORD_ALLOWED_USER_IDS`.
- **`src/orchestrator/`** — Hàng đợi single-flight, điều phối phân bậc tải + dự phòng họ quota + chia 2 pha `Architect -> Worker`, quản lý worktree (dùng chung theo thread hoặc tách riêng theo từng CLI), luồng đề xuất skill non-blocking, điều phối Hot-Repo Radar và vòng lặp `Worker -> Reviewer -> Policy Gate -> HITL / Auto-Approve`.

## Claude CLI & lịch sử thread

- Khi được phép sửa, route Opus chỉ lập blueprint ở chế độ plan rồi giao Sonnet hoặc Haiku thi công (không áp dụng khi ghim `strict` hoặc `split:single`). Haiku chỉ chạy khi Opus giao việc, không dùng cho chat trực tiếp.
- Khi `agy` hết quota và Claude đang bật, failover chuyển sang Claude CLI.
- Usage Claude (token, cache hit % và chi phí ước tính từ CLI) được ghi riêng, không tính vào % quota `agy`; `/usage` bổ sung tổng hợp 24h ở `scope:limit`, tỷ trọng theo project ở `target:all`, đếm ngược reset (`<t:unix:R>`) và cache TTL 60s.
- Task trong thread Discord được kèm các lượt trước (tối đa 8 lượt / 8000 ký tự) dưới dạng dữ liệu không tin cậy, nên đổi CLI hay phiên mới không mất ngữ cảnh. Mỗi lượt tốn thêm token.
- Các khối lệnh shell (và code block 1 dòng không ghi ngôn ngữ) được tách thành tin nhắn raw riêng để dễ copy trên Discord điện thoại.

## Lệnh CLI & Discord Slash Commands

```bash
npm test
node bin/the-assistant.ts check-env --json
node bin/the-assistant.ts status --json
node bin/the-assistant.ts run --prompt "tóm tắt repo" --mode plan --dry-run --json
node bin/the-assistant.ts register-commands --dry-run --json
node bin/the-assistant.ts smoke-hitl --timeout 60
```

- `/help [topic]` — bảng hướng dẫn nhanh dạng Embed phân nhóm (`quickstart`, `routing`, `projects`, `skills`, `ops`), hiển thị riêng tư (ephemeral).
- `/setting [pinned_policy] [capability_mode] [reset]` — xem hoặc đổi nóng chính sách model ghim (`flexible|strict`) và ưu tiên capability (`tier_first|capability_first`); dùng `reset:defaults` để quay lại `.env`.
- `/model [action] [model] [prompt]` — xem trạng thái model (`status`), danh mục model CLI thực tế (`catalog`), diễn tập 0-token phân bậc tải + chọn model + chia pha (`test`), ghim model (`set`), hoặc trả về tự động (`clear`).
- `/tier [tier] [split]` — xem hoặc đổi bậc tải định tuyến (`auto|fast|low|medium|high`) và chiến lược chia bậc tải (`auto|single|phased`).
- `/run prompt [workdir] [isolation] [harness] [tier] [split]` — xếp hàng task plan vào hàng đợi SQLite single-flight (hỗ trợ `harness:all` kèm `isolation:worktree`, tùy chọn bậc tải & chia pha).
- `/status` — xem trạng thái daemon (`RUNNING`/`PAUSED`), task đang chạy, hàng chờ, HITL đang mở, cooldown và mode/tier/model của project (ephemeral).
- `/usage [scope:limit|project] [period:all|7d|24h] [target:current|all]` — xem thanh quota trực quan kèm đếm ngược `<t:unix:R>`, hoặc phân tích chi tiết tỷ trọng `%` theo từng project, bucket, tier, model và chia pha trong cửa sổ 24h/7d/toàn thời gian (ephemeral). Trong thread còn hiện usage của riêng thread đó; `scope:limit` gồm cả hạn mức gói Claude khi đã bật Claude CLI.
- `/pause` / `/resume` — tạm dừng hoặc tiếp tục lấy task mới từ hàng đợi.
- `/bind name workdir [busy_mode] [mode] [harness] [tier]` — gắn kênh Discord với workspace (`default_mode=turbo`, vẫn giữ Policy Gate + HITL).
- `/mode <turbo|accept-edits|plan> [isolation] [harness] [split]` — đổi chế độ thực thi, cô lập mặc định, CLI ưu tiên hoặc chiến lược chia bậc tải của kênh/thread.
- `/busy <queue|steer>` — chọn cách xử lý tin nhắn mới khi thread đang bận.
- `/skills [action] [target]` — quản lý Dynamic Skills (`list`, `propose`, `candidates`, `preview`, `approve`, `reject`) qua hàng đợi non-blocking.
- `/kanban` — xem bảng kanban Embed 5 cột của project hiện tại (ephemeral).
- `/memory <view|add|patch|remove|compact|audit|archive|supersede|promote|sync> [text] [match]` — quản lý ghi chú cá nhân `MEMORY.md` (trần 2200 ký tự, cảnh báo từ 80%, tự nén khi đầy) và bảo trì bài học code của **the Core** (`audit`, `archive`, `supersede`, `promote`, `sync`).
- `/recall query [scope] [limit]` — tìm lại hội thoại và tóm tắt task cũ qua SQLite FTS5 cục bộ (ephemeral).
- `/fleet [action]` — kiểm tra sức khỏe cụm node Tailscale chỉ-đọc (ephemeral).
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
- **Claude Pro/Max (headless):** dùng `CLAUDE_CONFIG_DIR` (`claude auth login`) hoặc `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`); không đặt `ANTHROPIC_API_KEY` khi dùng gói thuê bao vì key sẽ ghi đè OAuth và tính tiền theo token.

## Triển khai Linux (Ubuntu 24.04 + systemd)

1. Tạo `/etc/the-assistant/the-assistant.env` (`chmod 600`).
2. Cài `deploy/systemd/the-assistant.service` vào `/etc/systemd/system/the-assistant.service` (giữ `ProtectHome=true`, `StateDirectory=the-assistant`, `HOME=/var/lib/the-assistant`, `XDG_CONFIG_HOME=/var/lib/the-assistant/.config`, và `ReadWritePaths=/var/lib/the-assistant /opt/workspaces`).
3. Kích hoạt dịch vụ:

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now the-assistant
```

## Giấy phép

MIT — xem [LICENSE](./LICENSE).
