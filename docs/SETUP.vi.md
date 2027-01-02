# Hướng dẫn cài đặt — the Assistant + the Core

**Tiếng Việt** | [English](./SETUP.md) · [Về README](../README.vi.md)

> **Không rành kỹ thuật?** Dùng bản có hình, từng bước: [Cài cho người mới](./AI-SETUP.vi.md).

- [1. Một lệnh (khuyến nghị)](#1-một-lệnh-khuyến-nghị)
- [2. Tạo bot Discord](#2-tạo-bot-discord)
- [3. Tự cài từng bước](#3-tự-cài-từng-bước)
- [4. Chạy nền 24/7](#4-chạy-nền-247)
- [5. Năm phút đầu trên Discord](#5-năm-phút-đầu-trên-discord)
- [6. Lỗi thường gặp](#6-lỗi-thường-gặp)

---

## 1. Một lệnh (khuyến nghị)

Cho Linux, macOS và Ubuntu trên Windows (WSL). Cần có `git`, `curl`, một AI CLI (`agy`, `claude` hoặc `codex`) và một server Discord riêng.

```bash
curl -fsSL https://raw.githubusercontent.com/Lier6/The-Assistant/main/install.sh | bash
```

Lệnh này chạy bằng tài khoản thường, không cần `sudo`, và làm lần lượt:

1. Kiểm tra máy. Thiếu gì thì in đúng lệnh cần chạy rồi dừng.
2. Dùng Node.js 24+ có sẵn, hoặc tải bản chính thức từ nodejs.org (có kiểm tra SHA-256) vào thư mục riêng của bot.
3. Tải hoặc cập nhật `the-core` và `the-assistant` trong `~/apps`.
4. Hỏi token Discord ([mục 2](#2-tạo-bot-discord)), rồi tự lấy các ID, bật Message Content Intent, tạo file env và chọn sẵn [preset model](./REFERENCE.vi.md#preset-phân-loại-model--tự-khớp-version-mới).
5. Kiểm tra đăng nhập AI, rồi hỏi có cho bot chạy nền không.

| Việc | Lệnh |
| --- | --- |
| Cập nhật, hoặc làm tiếp khi dừng giữa chừng | chạy lại đúng lệnh trên |
| Đổi token Discord | `bash ~/apps/the-assistant/install.sh --token` |
| Cài vào thư mục khác `~/apps` | `curl -fsSL … \| THE_ASSISTANT_HOME=~/bot bash` (lần sau cũng ghi như vậy) |

| Thứ | Nằm ở |
| --- | --- |
| Cấu hình, có token | `~/.config/the-assistant/the-assistant.env` (quyền `600`) |
| Dữ liệu, log, Node.js tải riêng | `~/.local/share/the-assistant/` |
| Dự án cho AI làm việc | `~/workspaces/` |
| Định tuyến model | `~/apps/the-core/config/routing.local.json` |

Không có terminal (ví dụ nhờ AI chạy hộ) thì lệnh vẫn cài xong phần máy, và dặn bạn tự chạy lại để dán token.

---

## 2. Tạo bot Discord

![Tạo app, lấy token, dán token và mời bot](./images/discord-bot-setup.vi.svg)

1. Mở <https://discord.com/developers/applications>, tạo app mới, đặt tên, bấm **Create**.
2. Ở cột trái chọn **Bot**, bấm **Reset Token**, copy token. Token chỉ hiện một lần; không gửi cho ai, kể cả AI.
3. Dán token khi lệnh cài hỏi, mở link mời nó in ra, chọn server của bạn, rồi quay lại nhấn Enter.

Bot ở nhiều server hoặc server có nhiều kênh thì lệnh hỏi bạn chọn.

<details>
<summary>Tự điền bằng tay</summary>

Cần khi không gọi được API Discord, hoặc muốn cho nhiều người điều khiển bot.

- `DISCORD_APPLICATION_ID`: trang **General Information** của app.
- **Message Content Intent**: trang **Bot**, mục **Privileged Gateway Intents**. Thiếu thì Discord ngắt kết nối với mã `4014`.
- Link mời: `https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot%20applications.commands&permissions=309237763088`. Số này gồm: xem kênh, gửi tin, nhúng link, đính kèm file, đọc lịch sử, tạo và gửi trong thread, quản lý kênh (chỉ cần cho `/project forum`).
- `DISCORD_GUILD_ID`, `DISCORD_CHANNEL_ID`, `DISCORD_ALLOWED_USER_IDS`: bật **Developer Mode** trong cài đặt Discord, rồi chuột phải vào server, kênh, avatar để copy ID. Nhiều người thì cách nhau bằng dấu phẩy.

</details>

> **Chọn AI CLI:** đặt `true` cho CLI bạn dùng: `AGY_CLI_ENABLED`, `CLAUDE_CLI_ENABLED`, `CODEX_CLI_ENABLED` (ít nhất một; lệnh `setup` hỏi và điền giúp). Bật một CLI thì mọi task chạy bằng CLI đó. Bật nhiều thì `auto` chỉ chọn trong các CLI đang bật; muốn cố định thì chọn trong `/project config` hoặc `harness:` khi `/run`. File env cũ chưa có `AGY_CLI_ENABLED` vẫn coi như `agy` đang bật.
>
> Nếu dùng gói thuê bao Claude Pro/Max, **không** đặt `ANTHROPIC_API_KEY` (key sẽ ghi đè OAuth và tính phí theo token).

---

## 3. Tự cài từng bước

Cần Node.js 24+ (`node -v`) và Git. Đặt repo trong thư mục của bạn, không đặt trong `/opt` và không dùng `sudo git clone`.

```bash
mkdir -p ~/apps && cd ~/apps
git clone https://github.com/Lier6/The-Core.git the-core
git clone https://github.com/Lier6/The-Assistant.git the-assistant
cd the-assistant
node bin/the-assistant.ts setup --workdir "$HOME/workspaces"
```

`setup` chỉ điền chỗ còn trống, nên chạy lại bao nhiêu lần cũng được. Thêm `--yes` để không hỏi gì, `--token` để đổi token.

Đăng nhập AI CLI bạn đã bật:

```bash
AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy login   # agy: bot đọc đăng nhập ở file riêng
claude auth login                                 # claude
codex login                                       # codex
```

Bật bot. Đóng cửa sổ là bot tắt:

```bash
bash ~/apps/the-assistant/deploy/start.sh
```

<details>
<summary>Gọi trực tiếp, không qua script</summary>

`bin/the-assistant.ts` **không** tự nạp file env, nên phải truyền `--env-file`:

```bash
cd ~/apps/the-assistant
node --env-file="$HOME/.config/the-assistant/the-assistant.env" bin/the-assistant.ts check-env --json
node --env-file="$HOME/.config/the-assistant/the-assistant.env" bin/the-assistant.ts start
```

Kiểm chứng cả hai repo: chạy `npm test` trong từng thư mục.

</details>

---

## 4. Chạy nền 24/7

| | Cách 1: dịch vụ của bạn | Cách 2: dịch vụ hệ thống |
| --- | --- | --- |
| Hợp với | máy cá nhân, WSL | máy chủ, nhiều người dùng chung máy |
| `sudo` | không cần | cần |
| Bot chạy bằng | tài khoản của bạn | user riêng `the-assistant` |
| Đăng nhập AI | dùng luôn của bạn | cài ngoài `/home` và đăng nhập lại cho user riêng |
| AI chạm tới được | mọi file của bạn | chỉ `/opt/workspaces` và dữ liệu của bot |

Chỉ dùng một cách: hai bot chung một token sẽ cùng trả lời.

### Cách 1 — Dịch vụ của bạn (khuyến nghị)

Lệnh cài một bước đã hỏi bật phần này. Bật sau, hoặc sau khi tự cài:

```bash
bash ~/apps/the-assistant/deploy/install-user-service.sh
```

| Việc | Lệnh |
| --- | --- |
| Xem log | `journalctl --user -u the-assistant -f` |
| Tắt | `systemctl --user stop the-assistant` |
| Bật lại, ví dụ sau khi sửa file env | `systemctl --user restart the-assistant` |
| Gỡ (giữ cấu hình và dữ liệu) | `bash ~/apps/the-assistant/deploy/install-user-service.sh --uninstall` |

- Cần systemd. Ubuntu trên WSL bản mới có sẵn; nhưng Windows tắt Ubuntu khi không còn cửa sổ nào, nên hãy để một cửa sổ Ubuntu mở.
- macOS chưa có dịch vụ nền: dùng `deploy/start.sh` và để cửa sổ mở.

### Cách 2 — Dịch vụ hệ thống tách riêng (máy chủ)

Cho Ubuntu 24.04 và các bản Linux có systemd. Node.js 24+ phải được cài cho toàn máy (không nằm trong `/home`, nên không dùng nvm hay bản Node do lệnh một bước tải về).

```bash
sudo bash ~/apps/the-assistant/deploy/install-linux.sh
```

Dự án cho bot làm việc đặt trong `/opt/workspaces`. Lần đầu, script copy file env của bạn sang `/etc/the-assistant/the-assistant.env` và đổi các đường dẫn; từ đó sửa cấu hình ở file trong `/etc`. Lịch sử chạy thử không được chuyển sang.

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

**Đăng nhập AI cho user của dịch vụ.** Dịch vụ không dùng được đăng nhập của bạn. Cài CLI ngoài `/home` (ví dụ `/usr/local/bin`), rồi đăng nhập một lần:

```bash
# agy
sudo -u the-assistant -H env AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy login
# claude: đặt thêm CLAUDE_CONFIG_DIR=/var/lib/the-assistant/.claude trong file env ở /etc
sudo -u the-assistant -H env CLAUDE_CONFIG_DIR=/var/lib/the-assistant/.claude claude auth login
sudo systemctl restart the-assistant
```

Bật Claude sau khi đã cài: đặt thêm `CLAUDE_CLI_ENABLED=true` trong file env ở `/etc`, và `"disabled": false` cho các nhóm `claude-*` trong `/opt/the-core/config/routing.local.json`.

**Cập nhật:** `git pull` trong `~/apps/the-core` và `~/apps/the-assistant`, rồi chạy lại `install-linux.sh`. **Log:** `sudo journalctl -u the-assistant -f`.

### Windows thuần (không qua WSL)

> **Lưu ý:** trên Windows thuần chưa có lớp shim chặn lệnh nguy hiểm trước khi chạy, và hook của `claude`/`agy` chưa được kiểm chứng. Nên cài bot trong Ubuntu (WSL) theo [Cài cho người mới](./AI-SETUP.vi.md).

Clone 2 repo ([mục 3](#3-tự-cài-từng-bước)), rồi tạo file env ngoài git. Trong file, điền 5 giá trị Discord và dùng đường dẫn Windows cho `THE_CORE_ENTRY`, `THE_CORE_ROOT`, `THE_ASSISTANT_DB_PATH`, `THE_ASSISTANT_LOG_DIR`, `THE_ASSISTANT_WORKDIR`. Chạy trong thư mục `the-assistant`:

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

## 5. Năm phút đầu trên Discord

![Giao diện Discord với bảng /model, tiến độ live và thẻ duyệt an toàn](./images/discord-workflow.svg)

1. `/project bind` — gắn kênh với một thư mục trong `~/workspaces` (hoặc `/opt/workspaces` với Cách 2).
2. Nhắn việc như nói chuyện, hoặc dùng `/run`. Project mới chỉ đọc (`plan`).
3. `/project config` → **turbo** khi muốn AI sửa file. Repo git được sửa trên nhánh riêng; lệnh nguy hiểm phải chờ bạn duyệt.
4. `/model` để tự chọn model, `/usage` để xem quota, `/help` để xem mọi lệnh.

Đặt chế độ mặc định cho project mới: `THE_ASSISTANT_DEFAULT_MODE=plan|accept-edits|turbo`. Chi tiết: [Tham khảo](./REFERENCE.vi.md).

---

## 6. Lỗi thường gặp

| Hiện tượng | Cách xử lý |
| --- | --- |
| Bot dừng với mã `78` | Token sai hoặc thiếu **Message Content Intent**. Bật intent ở trang **Bot** của app, hoặc đổi token: `bash ~/apps/the-assistant/install.sh --token`. |
| Bot dừng với mã `2` | Một giá trị trong file env sai; log ghi rõ tên biến. |
| Bot online nhưng không trả lời | Bật **Message Content Intent**, và kiểm tra `DISCORD_ALLOWED_USER_IDS` đúng là User ID của bạn. |
| AI báo chưa đăng nhập | Chạy lại lệnh cài, hoặc lệnh đăng nhập ở [mục 3](#3-tự-cài-từng-bước). Với `agy` phải có `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`. |
| `Không tự cập nhật được …` | Bạn đã sửa code trong `~/apps`. Commit sang nhánh khác, `git switch main`, rồi chạy lại. |
| `Missing required env: DISCORD_BOT_TOKEN` | Chạy bot thiếu `--env-file`. Dùng `deploy/start.sh`. |
| `node is required` khi chạy `install-linux.sh` | Node nằm trong `/home` nên `sudo` không thấy. Cài Node.js 24 cho toàn máy, hoặc dùng [Cách 1](#cách-1--dịch-vụ-của-bạn-khuyến-nghị). |
| `Permission denied` trong `/opt` | Đừng clone hay sửa code trong `/opt`. Làm trong `~/apps`, rồi chạy lại `install-linux.sh`. |
| AI báo lỗi model `heavy-high` | `routing.local.json` còn tên mẫu. Thay bằng preset `config/routing.preset.agy-claude.example.json`. |
| Lỗi `node:sqlite` hoặc lỗi cú pháp | Node.js cũ hơn 24. |
| `403 Missing Permissions` ở `/project forum` | Mời lại bot với quyền **Manage Channels**, hoặc tự tạo forum rồi `/project bind`. |
| `selfcheck` báo lệch chỉ mục memory | Chạy `node bin/the-core.ts memory rebuild --json` trong `~/apps/the-core`. |
