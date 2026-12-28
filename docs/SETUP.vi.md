# Hướng Dẫn Cài Đặt — the Assistant + the Core

Hướng dẫn này giúp bạn cài xong **the Assistant** + **the Core** gọn gàng trong vài phút: clone code vào thư mục user (`~/apps`), nhờ chính AI CLI sẵn có tự cấu hình & kiểm tra, và gộp mọi lệnh `sudo` trên Linux thành **1 lệnh cài đặt duy nhất**.

![Cách the Assistant và the Core phối hợp với nhau](./images/architecture.svg)

---

## Bước 0 — Chuẩn bị

- [ ] **Node.js 24 trở lên** (`node -v`). Cả 2 repo dùng **0 gói npm bên ngoài**.
- [ ] **Git** (`git --version`).
- [ ] **Ít nhất một AI CLI đã đăng nhập sẵn**: `agy`, `claude` hoặc `codex`. Không cần cài cái bạn không dùng.
- [ ] **Tài khoản Discord** và **1 server Discord riêng**.

> **Không cần mở port internet.** **the Assistant** chủ động kết nối outbound tới Discord nên chạy tốt sau Wi-Fi nhà, NAT, homelab hoặc VPS nhỏ.

---

## Bước 1 — Clone 2 repo vào thư mục cá nhân (`~/apps`)

Luôn đặt repo làm việc trong thư mục **thuộc quyền user của bạn** (ví dụ `~/apps`), **không** clone thẳng vào `/opt`:

```bash
mkdir -p ~/apps && cd ~/apps
git clone https://github.com/Lier6/The-Core.git the-core
git clone https://github.com/Lier6/The-Assistant.git the-assistant
```

> **Vì sao chọn `~/apps` thay vì `/opt`?** `/opt` thuộc quyền `root`. Clone trực tiếp vào `/opt` sẽ gặp lỗi `Permission denied`; nếu lỡ gõ `sudo git clone` thì toàn bộ repo bị khóa dưới quyền `root`, khiến các bước sau (`routing.local.json`, `npm test`, `git pull`, nhờ AI sửa file) liên tục bị lỗi quyền và đòi `sudo` theo dây chuyền. Bản chạy nền 24/7 ở `/opt` sẽ do script 1 lệnh ở Bước 5 tự đồng bộ riêng.

---

## Bước 2 — Nhờ AI tự cấu hình toàn bộ (Khuyến nghị)

**Cách nhanh nhất:** `cd ~/apps/the-assistant && node bin/the-assistant.ts setup` hỏi 5 giá trị Discord ở [Bước 3](#bước-3--tạo-bot-discord-và-dán-5-giá-trị) (Enter để bỏ qua) và AI CLI muốn dùng, tạo `~/.config/the-assistant/the-assistant.env` (quyền `600`, không ghi đè), copy preset định tuyến và rebuild chỉ mục memory. Prompt AI bên dưới là cách thay thế, có chạy thêm test.

![Preset phân loại sẵn và cơ chế tự khớp version model](./images/model-mapping.svg)

Dùng thẳng preset phân loại sẵn `config/routing.preset.agy-claude.example.json` thay vì tự sửa từng tên mẫu.

Vì bạn đã có sẵn AI CLI (`agy`, `claude`, hoặc `codex`), chỉ cần mở AI trong thư mục `~/apps` và dán đúng 1 prompt này:

```text
Hãy thiết lập sẵn the-core và the-assistant trong ~/apps giúp mình:
1. Kiểm tra node -v (>= 24) và git --version.
2. Kiểm tra máy có `agy`, `claude`, `codex` nào; nếu có `agy` thì chạy `agy models`.
3. Nếu chưa có `the-core/config/routing.local.json` thì copy `the-core/config/routing.preset.agy-claude.example.json` sang đó (không ghi đè file đã có). Đối chiếu tên model với `agy models` và chỉ sửa nếu tài khoản của mình dùng tên khác. Chỉ đổi `claude-opus` / `claude-sonnet` từ `"disabled": true` sang `false` nếu mình dùng Claude CLI.
4. Chạy `node bin/the-core.ts memory rebuild --json`, `node bin/the-core.ts selfcheck --strict --json`, và `npm test` trong `the-core`.
5. Chạy `npm test` trong `the-assistant`.
6. Nếu chưa có (không ghi đè file đã có), tạo `~/.config/the-assistant/the-assistant.env` (chmod 600, ngoài git) từ `the-assistant/.env.example`, điền sẵn đường dẫn thực tế cho `THE_CORE_ENTRY`, `THE_CORE_ROOT`, `THE_ASSISTANT_DB_PATH` (`~/.local/share/the-assistant/the-assistant.sqlite`), `THE_ASSISTANT_LOG_DIR` (`~/.local/share/the-assistant/logs`), và `THE_ASSISTANT_WORKDIR` (`~/workspaces`). Dùng đường dẫn tuyệt đối (file env không tự mở rộng `~`). Để trống/placeholder cho `DISCORD_BOT_TOKEN` và 4 mã ID Discord để mình tự dán.
7. Tuyệt đối không đọc, in hay sửa file `.env` thật, khóa riêng hay token sẵn có; không chạy `sudo`.
8. Tóm tắt kết quả test và liệt kê đúng 5 giá trị Discord mình cần điền.
```

<details>
<summary>Muốn tự gõ lệnh thủ công?</summary>

```bash
cd ~/apps/the-core
test -f config/routing.local.json || cp config/routing.preset.agy-claude.example.json config/routing.local.json
node bin/the-core.ts memory rebuild --json
node bin/the-core.ts selfcheck --strict --json
npm test

cd ~/apps/the-assistant
npm test
mkdir -p ~/.config/the-assistant ~/.local/share/the-assistant/logs ~/workspaces
test -f ~/.config/the-assistant/the-assistant.env || cp .env.example ~/.config/the-assistant/the-assistant.env
chmod 600 ~/.config/the-assistant/the-assistant.env
```

Sau đó sửa 5 dòng này trong file (mẫu đang trỏ vào `/opt` và `/var/lib`). Ghi đường dẫn tuyệt đối đầy đủ vì `~` và `$HOME` không được mở rộng; thay `<HOME>` bằng kết quả `echo $HOME`:

```ini
THE_CORE_ENTRY=<HOME>/apps/the-core/bin/the-core.ts
THE_CORE_ROOT=<HOME>/apps/the-core
THE_ASSISTANT_DB_PATH=<HOME>/.local/share/the-assistant/the-assistant.sqlite
THE_ASSISTANT_LOG_DIR=<HOME>/.local/share/the-assistant/logs
THE_ASSISTANT_WORKDIR=<HOME>/workspaces
```

</details>

---

## Bước 3 — Tạo bot Discord và dán 5 giá trị

![4 bước tạo bot Discord và lấy ID](./images/discord-bot-setup.svg)

Đây là bước thao tác trình duyệt duy nhất (~3 phút):

1. Mở `https://discord.com/developers/applications` -> **New Application**.
2. Ở **General Information**, copy **Application ID** -> `DISCORD_APPLICATION_ID`.
3. Vào tab **Bot** -> **Reset Token** -> copy token -> `DISCORD_BOT_TOKEN`. *(Giữ bí mật.)* Cùng trang đó, bật **Privileged Gateway Intents -> Message Content Intent** (bắt buộc để chat trong kênh; không bật thì Discord ngắt kết nối với mã `4014`).
4. Vào **OAuth2 -> URL Generator**:
   - **Scopes:** `bot` và `applications.commands`.
   - **Bot Permissions:** `Send Messages`, `Create Public Threads`, `Send Messages in Threads`, `Read Message History`, `Attach Files`, và `Manage Channels` *(chỉ cần nếu muốn `/project forum` tự tạo kênh)*.
   - Mở link để mời bot vào server riêng của bạn.
5. Trong Discord: **User Settings -> Advanced -> Developer Mode ON**, rồi chuột phải copy:
   - Icon server -> `DISCORD_GUILD_ID`
   - Một kênh chat -> `DISCORD_CHANNEL_ID`
   - Avatar của bạn -> `DISCORD_ALLOWED_USER_IDS`
6. Dán đủ 5 giá trị (1 token + 4 ID) vào `~/.config/the-assistant/the-assistant.env` (hoặc `/etc/the-assistant/the-assistant.env` sau Bước 5).

> **Chọn AI CLI:** đặt `true` cho CLI bạn dùng: `AGY_CLI_ENABLED`, `CLAUDE_CLI_ENABLED`, `CODEX_CLI_ENABLED` (ít nhất một; lệnh `setup` hỏi và điền giúp). Bật một CLI thì mọi task chạy bằng CLI đó. Bật nhiều thì `auto` chỉ chọn trong các CLI đang bật; muốn cố định thì chọn trong `/project config` hoặc `harness:` khi `/run`. File env cũ chưa có `AGY_CLI_ENABLED` vẫn coi như `agy` đang bật.
>
> Nếu dùng gói thuê bao Claude Pro/Max, **không** đặt `ANTHROPIC_API_KEY` (key sẽ ghi đè OAuth và tính phí theo token).

---

## Bước 4 — Chạy thử ngay trong user-space (không cần `sudo`)

`bin/the-assistant.ts` **không** tự nạp `.env`. Khi chạy trực tiếp, hãy truyền cờ `--env-file` của Node.js 24:

```bash
cd ~/apps/the-assistant
node --env-file="$HOME/.config/the-assistant/the-assistant.env" bin/the-assistant.ts check-env --json
node --env-file="$HOME/.config/the-assistant/the-assistant.env" bin/the-assistant.ts start
```

Thấy bot online trên Discord và đăng ký slash commands xong thì bấm `Ctrl+C`.

---

## Bước 5 — Chạy nền 24/7 (1 lệnh duy nhất trên Linux, hoặc Windows Task Scheduler)

### Linux / Ubuntu 24.04 (`systemd` — Gộp mọi bước `sudo` vào 1 lệnh)

Một script cài đặt (chạy lại nhiều lần vẫn an toàn) thay cho các lệnh rời `sudo useradd`, `chown`, `cp`, `chmod`, `systemctl`.

**Kiểm tra trước khi chạy:**

- [ ] Đã bật **Message Content Intent** (Bước 3).
- [ ] Đã chạy thử thành công ở Bước 4.
- [ ] Dự án muốn cho bot làm việc sẽ đặt trong `/opt/workspaces`. Lần cài đầu, service dùng đường dẫn riêng dưới `/opt` và `/var/lib`, thay cho đường dẫn trong file env ở `~/.config`; lịch sử chạy thử không được chuyển sang.

```bash
sudo bash ~/apps/the-assistant/deploy/install-linux.sh
```

<details>
<summary>Script cài đặt làm những gì</summary>

1. Stage mã nguồn `the-assistant` và chạy `npm test` bằng **user thường** trước khi đụng vào `/opt`.
2. Tự tạo user/group `the-assistant` (nếu chưa có), thêm user của bạn vào group và tạo thư mục `WORKDIR` (`/opt/workspaces`, quyền `2775` setgid; đường dẫn trong `/home` bị từ chối vì service không nhìn thấy) để cả bạn/AI và daemon làm việc không xung đột quyền.
3. Tạo `/etc/the-assistant/the-assistant.env` (chỉ tạo lần đầu, copy từ `~/.config/the-assistant/the-assistant.env` nếu có, **không bao giờ** ghi đè file `.env` đã tồn tại, quyền `600`).
4. Dừng service (nếu đang chạy) và backup code + SQLite WAL/SHM sang `/var/backups/the-assistant/<timestamp>`.
5. Sync bản runtime sạch của `the-core` và `the-assistant` sang `/opt/` (giữ nguyên `config/routing.local.json`, tự rebuild FTS5) — **repo gốc trong `~/apps/` vẫn 100% thuộc quyền bạn**.
6. Cài/cập nhật `/etc/systemd/system/the-assistant.service`, đối chiếu SHA-256 và khởi động dịch vụ (tự rollback nếu có bất kỳ lỗi nào).

**Script cũng tự thiết lập (chỉ khi còn thiếu):**
- `/opt/the-core/config/routing.local.json` từ preset `agy-claude`. Sau khi cài, muốn đổi routing thì sửa file này.
- `/var/lib/the-assistant/.gitconfig` cho user service, có `safe.directory=*` (user này tin mọi repo nó mở) và tên commit chung.
- ACL mặc định để file mới trong workspace vẫn ghi được theo group (cần `setfacl`, gói `acl`).

</details>

**Sau lần cài đầu**

**Đăng nhập AI CLI cho user của service.** Daemon chạy bằng user `the-assistant`, không dùng được phiên đăng nhập của bạn. Cài CLI bạn đã bật ngoài `/home` (ví dụ `/usr/local/bin`), đăng nhập một lần rồi restart service. Script cài đặt sẽ cảnh báo khi không chạy được CLI đó. Với `agy`:

```bash
sudo -u the-assistant -H env AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy
```

```bash
sudo systemctl restart the-assistant
```

**Mode và lỗi cấu hình:** `THE_ASSISTANT_DEFAULT_MODE=plan|accept-edits|turbo` đặt mode cho project mới bind (mặc định `plan`). Token sai hoặc thiếu intent thì service dừng với mã `78`, không tự restart; xem `journalctl -u the-assistant`.

**Dùng Claude:** cài `claude` ngoài `/home`, đặt `CLAUDE_CLI_ENABLED=true` và `CLAUDE_CONFIG_DIR=/var/lib/the-assistant/.claude` trong `/etc/the-assistant/the-assistant.env`, đổi `"disabled": false` cho các nhóm `claude-*` trong `/opt/the-core/config/routing.local.json`, đăng nhập bằng lệnh dưới rồi restart.

```bash
sudo -u the-assistant -H env CLAUDE_CONFIG_DIR=/var/lib/the-assistant/.claude claude auth login
```

**Cập nhật bản mới:** `git pull` trong `~/apps/the-core` và `~/apps/the-assistant`, rồi chạy lại script.

```bash
sudo bash ~/apps/the-assistant/deploy/install-linux.sh
```

**Xem log live:** `sudo journalctl -u the-assistant -f`

### Windows 10/11 / Windows Server

Clone 2 repo (Bước 1), rồi tạo file env ngoài git. Trong file, điền 5 giá trị Discord và dùng đường dẫn Windows cho `THE_CORE_ENTRY`, `THE_CORE_ROOT`, `THE_ASSISTANT_DB_PATH`, `THE_ASSISTANT_LOG_DIR`, `THE_ASSISTANT_WORKDIR`. Chạy trong thư mục `the-assistant`:

```powershell
New-Item -ItemType Directory -Force C:\etc\the-assistant
if (-not (Test-Path C:\etc\the-assistant\the-assistant.env)) { Copy-Item .env.example C:\etc\the-assistant\the-assistant.env }
notepad C:\etc\the-assistant\the-assistant.env
```

Xem trước, rồi đăng ký bằng PowerShell quyền **Administrator**. Cần `-RepoDir` nếu repo không nằm ở `C:\the-assistant`.

```powershell
.\deploy\windows\register-task.ps1 -RepoDir $PWD.Path -WhatIf
.\deploy\windows\register-task.ps1 -RepoDir $PWD.Path -LogonType Password -StartNow
```

---

## Bước 6 — 5 phút đầu tiên trên Discord

![Giao diện Discord với bảng /model, tiến độ live và thẻ duyệt an toàn](./images/discord-workflow.svg)

1. `/help` — mở bảng hướng dẫn nhanh (ephemeral).
2. `/project bind` — gắn kênh hoặc forum với thư mục dự án trong `THE_ASSISTANT_WORKDIR`.
3. `/model` — mở bảng dropdown chọn **Auto**, ghim model/CLI, **Flexible / Strict**, **Tier / Capability**, và diễn tập 0-token bằng `/model test:<nội dung>`.
4. `/run` — giao task trong thread riêng (mặc định `plan` chỉ đọc; đổi sang `accept-edits` hoặc `turbo` trong `/project config` khi cần sửa code). Project mới bind cũng bắt đầu ở `plan`; project đã bind giữ mode cũ. Ở `turbo`, repo git được sửa trong worktree riêng và cổng duyệt lệnh nguy hiểm **bật mặc định** (`THE_ASSISTANT_PREEXEC_GATE=all`: hook `PreToolUse` cho `claude`/`agy`, kèm shim `PATH`/`SHELL` và interpreter cho `agy`/`codex`). Dùng `workflow:decompose` để chia việc lớn thành nhiều subtask chạy song song trên worktree riêng. Xem [chạy song song và review diff](../README.vi.md#chạy-song-song-duyệt-trước-và-review-diff).
5. `/status` & `/usage` — theo dõi hàng đợi và lượng quota AI còn lại.

---

## Bước 7 — Xử lý lỗi thường gặp (FAQ)

| Lỗi gặp phải | Nguyên nhân | Cách xử lý |
| --- | --- | --- |
| `Permission denied` khi clone/sửa ở `/opt` | Clone thẳng vào `/opt` hoặc chạy `sudo git clone` | Clone vào `~/apps` (Bước 1) rồi dùng `sudo bash ~/apps/the-assistant/deploy/install-linux.sh` để quản lý bản runtime ở `/opt`. |
| Lặp thẻ HITL / lỗi quyền khi AI sửa file | AI đụng vào file thuộc quyền `root` trong `/opt` hoặc đòi chạy `sudo` | Làm việc trong `~/apps` (thuộc user thường), xong mới chạy `install-linux.sh` 1 lần. |
| `Missing required env: DISCORD_BOT_TOKEN` | Chạy `bin/the-assistant.ts` thiếu `--env-file` | Thêm `--env-file="$HOME/.config/the-assistant/the-assistant.env"` (Bước 4). |
| AI CLI báo lỗi model `heavy-high` | `routing.local.json` còn tên mẫu | Chạy lại prompt Bước 2 hoặc thay bằng tên thật từ `agy models`. |
| Lỗi `node:sqlite` hoặc cú pháp | Node.js cũ hơn bản 24 | Cài Node.js 24 LTS+ (`node -v`). |
| Bot không phản hồi lệnh `/` | Sai `DISCORD_ALLOWED_USER_IDS` | Bật Developer Mode -> chuột phải avatar -> Copy User ID và cập nhật `.env`. |
| `403 Missing Permissions` ở `/project forum` | Bot thiếu quyền `Manage Channels` | Mời lại bot kèm `Manage Channels`, hoặc tự tạo Forum rồi `/project bind`. |
| `selfcheck` báo lệch chỉ mục memory | Mới sửa/pull thêm file `data/memory/*.md` | Chạy `node bin/the-core.ts memory rebuild --json` trong `~/apps/the-core`. |
