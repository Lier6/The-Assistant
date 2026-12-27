# Hướng Dẫn Cài Đặt Chi Tiết (Có Hình Minh Họa) — the Assistant + the Core

Tài liệu này hướng dẫn từng bước từ con số 0 đến khi bạn điều khiển AI làm việc ngay trên Discord — viết rõ ràng để cả người không chuyên cũng dễ làm theo.

![Cách the Assistant và the Core phối hợp với nhau](./images/architecture.svg)

---

## Bước 0 — Chuẩn bị trước khi cài

Đánh dấu đủ 4 thứ sau:

- [ ] **Node.js 24 trở lên** (kiểm tra bằng `node -v`). Cả 2 repo dùng **0 gói npm bên ngoài**.
- [ ] **Git** (kiểm tra bằng `git --version`).
- [ ] **Ít nhất 1 công cụ AI CLI đã đăng nhập sẵn**:
  - `agy` (mặc định), hoặc tùy chọn `claude` / `codex` bằng tài khoản hoặc API key riêng của bạn.
- [ ] **Tài khoản Discord miễn phí** và **1 server Discord riêng** chỉ có bạn (hoặc nhóm nhỏ tin cậy).

> **Không cần mở port internet.** the Assistant chủ động kết nối ra ngoài tới Discord nên chạy tốt sau Wi-Fi nhà, router NAT, homelab hoặc VPS nhỏ.

---

## Bước 1 — Tải 2 repo về máy

Đặt 2 thư mục cạnh nhau (ví dụ trong `/opt/` trên Linux, hoặc thư mục bạn muốn):

```bash
git clone https://github.com/Lier6/The-Core.git the-core
git clone https://github.com/Lier6/The-Assistant.git the-assistant
```

Kiểm tra nhanh (không cần `npm install`):

```bash
node -v
cd the-core && npm test
cd ../the-assistant && npm test
```

---

## Bước 2 — Thay tên model mẫu trong `the-core` bằng tên model thật

![Hướng dẫn thay tên model mẫu bằng tên model thật](./images/model-mapping.svg)

File mẫu `the-core/config/routing.example.json` chỉ dùng nhãn giả (`heavy-high`, `heavy-medium`, `light-low`, `fast-low`). Nếu bỏ qua bước này, AI CLI sẽ nhận tên giả và báo lỗi.

1. Xem danh sách model thật có trong tài khoản của bạn:

```bash
agy models
```

2. Sao chép file mẫu sang file cấu hình riêng (đã nằm trong `.gitignore`):

```bash
cd the-core
cp config/routing.example.json config/routing.local.json
```

3. Mở `config/routing.local.json` và thay các tên giả trong `models` và `defaultModel` (`heavy-high`, `heavy-medium`, `light-low`, `fast-low`) bằng tên thật in ra từ lệnh `agy models`.
   - Nếu có dùng thêm `claude` hoặc `codex`, bỏ dòng `"disabled": true` ở nhóm đó và điền tên model thật của bạn.
4. Tạo chỉ mục tìm kiếm và kiểm tra lại cấu hình:

```bash
node bin/the-core.ts memory rebuild --json
node bin/the-core.ts selfcheck --strict --json
```

Kết quả đạt chuẩn sẽ hiện `"ok": true` và `"error": 0`.

---

## Bước 3 — Tạo bot Discord và lấy 3 mã ID

![4 bước tạo bot Discord và lấy ID](./images/discord-bot-setup.svg)

1. Mở `https://discord.com/developers/applications` và bấm **New Application**.
2. Ở mục **General Information**, copy **Application ID** (`DISCORD_APPLICATION_ID`).
3. Vào tab **Bot**, bấm **Reset Token** rồi copy token (`DISCORD_BOT_TOKEN`). **Tuyệt đối không gửi token này cho ai hoặc đẩy lên GitHub.**
   - Bạn **không** cần bật *Message Content Intent* vì bot dùng lệnh `/` (slash commands).
4. Vào **OAuth2 -> URL Generator**:
   - Mục **Scopes**: tích `bot` và `applications.commands`.
   - Mục **Bot Permissions**: tích `Send Messages`, `Create Public Threads`, `Send Messages in Threads`, `Read Message History`, `Attach Files`, và `Manage Channels` *(chỉ cần nếu muốn dùng `/project forum` để bot tự tạo kênh Forum)*.
   - Mở đường link vừa tạo để mời bot vào server riêng của bạn.
5. Trong ứng dụng Discord, vào **User Settings -> Advanced** và bật **Developer Mode**.
6. Chuột phải để copy 3 mã ID:
   - **Icon server** -> **Copy Server ID** (`DISCORD_GUILD_ID`)
   - **1 kênh chat** -> **Copy Channel ID** (`DISCORD_CHANNEL_ID`)
   - **Ảnh đại diện của chính bạn** -> **Copy User ID** (`DISCORD_ALLOWED_USER_IDS`)

---

## Bước 4 — Tạo file `.env` bên ngoài thư mục git

Luôn cất file chứa mật khẩu/token **ngoài** repo git (ví dụ `/etc/the-assistant/the-assistant.env` trên Linux):

```bash
mkdir -p /etc/the-assistant
cp the-assistant/.env.example /etc/the-assistant/the-assistant.env
chmod 600 /etc/the-assistant/the-assistant.env
```

Điền nhóm biến **bắt buộc** trước:

```env
# 1. Bot Discord & khóa quyền truy cập
DISCORD_BOT_TOKEN=dan_token_bot_vao_day
DISCORD_APPLICATION_ID=dan_application_id_vao_day
DISCORD_GUILD_ID=dan_server_id_vao_day
DISCORD_CHANNEL_ID=dan_channel_id_vao_day
DISCORD_ALLOWED_USER_IDS=dan_user_id_cua_ban_vao_day
DISCORD_SLASH_COMMANDS_ENABLED=true

# 2. Nơi lưu cơ sở dữ liệu và log
THE_ASSISTANT_DB_PATH=/var/lib/the-assistant/data/the-assistant.sqlite
THE_ASSISTANT_LOG_DIR=/var/lib/the-assistant/logs

# 3. Kết nối tới the-core (đổi đường dẫn nếu bạn clone chỗ khác)
THE_CORE_BIN=node
THE_CORE_ENTRY=/opt/the-core/bin/the-core.ts
THE_CORE_ROOT=/opt/the-core

# 4. AI CLI mặc định & thư mục dự án được phép truy cập
AGY_CLI_BIN=agy
THE_ASSISTANT_WORKDIR=/opt/workspaces
```

> **Tính năng tùy chọn (để tắt mặc định cho tới khi cần):**
> - **Claude CLI / Codex CLI:** bật bằng `CLAUDE_CLI_ENABLED=true` hoặc `CODEX_CLI_ENABLED=true`. Nếu dùng gói Claude Pro/Max, **không** đặt `ANTHROPIC_API_KEY` (key sẽ ghi đè OAuth và tính tiền theo token).
> - **Tự đề xuất skill & Hot-Repo Radar:** bật bằng `THE_ASSISTANT_AUTO_PROPOSE_SKILLS=true` và `THE_ASSISTANT_RADAR_ENABLED=true`.
> - **Fleet Monitor (theo dõi nhiều máy):** bật bằng `THE_ASSISTANT_FLEET_ENABLED=true` qua localhost hoặc mạng riêng Tailscale.

---

## Bước 5 — Chạy thử bằng tay (Lưu ý cờ `--env-file`)

`bin/the-assistant.ts` **không** tự đọc file `.env`. Khi chạy tay bên ngoài systemd, bạn phải truyền thêm cờ `--env-file` sẵn có của Node.js 24:

```bash
cd the-assistant
node --env-file=/etc/the-assistant/the-assistant.env bin/the-assistant.ts check-env --json
```

Khi `check-env` báo `"ok": true`, chạy thử bot:

```bash
node --env-file=/etc/the-assistant/the-assistant.env bin/the-assistant.ts start
```

Thấy bot online trên Discord và đăng ký lệnh `/` xong thì bấm `Ctrl+C` để chuyển sang Bước 6.

---

## Bước 6 — Cho chạy nền 24/7 (Linux systemd hoặc Windows)

### Cách A: Ubuntu 24.04 / Linux (`systemd`)

1. Tạo user chạy nền quyền tối thiểu và cấp quyền file `.env`:

```bash
sudo useradd --system --home /var/lib/the-assistant --create-home --shell /usr/sbin/nologin the-assistant
sudo chown root:the-assistant /etc/the-assistant/the-assistant.env
sudo chmod 600 /etc/the-assistant/the-assistant.env
```

2. Sửa đường dẫn trong `deploy/systemd/the-assistant.service` nếu bạn không đặt ở `/opt/the-assistant` và `/opt/workspaces`, rồi kích hoạt:

```bash
sudo cp deploy/systemd/the-assistant.service /etc/systemd/system/the-assistant.service
sudo systemctl daemon-reload
sudo systemctl enable --now the-assistant
```

3. Theo dõi log trực tiếp:

```bash
sudo journalctl -u the-assistant -f
```

### Cách B: Windows 10/11 / Windows Server

Dùng script PowerShell có sẵn (giữ `.env` ngoài git, chạy qua Task Scheduler):

```powershell
.\deploy\windows\register-task.ps1 -WhatIf
.\deploy\windows\register-task.ps1 -LogonType Password -StartNow
```

---

## Bước 7 — 5 phút đầu tiên dùng trên Discord

![Giao diện Discord với bảng /model, tiến độ live và thẻ duyệt an toàn](./images/discord-workflow.svg)

Mở server Discord riêng của bạn và thử 5 lệnh đầu tiên:

1. `/help` — mở hướng dẫn nhanh (chỉ mình bạn thấy).
2. `/project bind` — gắn một kênh hoặc forum Discord với thư mục dự án nằm trong `THE_ASSISTANT_WORKDIR`.
3. `/model` — mở bảng dropdown chọn **Auto** (tự chọn model), ép model/CLI cụ thể, bật chế độ **Flexible / Strict**, hoặc thử phân loại 0-token bằng `/model test:<nội dung>`.
4. `/run` — giao việc trong một thread riêng (mặc định là `plan` chỉ đọc cho an toàn; khi muốn AI sửa file hãy đổi qua `accept-edits` hoặc `turbo` trong `/project config`).
5. `/status` & `/usage` — xem trạng thái hàng đợi và lượng quota AI còn lại.

---

## Bước 8 — Xử lý lỗi thường gặp (FAQ)

| Lỗi gặp phải | Nguyên nhân phổ biến | Cách khắc phục nhanh |
| --- | --- | --- |
| Lỗi `node:sqlite` hoặc cú pháp khi khởi động | Node.js cũ hơn bản 24 | Cài Node.js 24 LTS+ rồi kiểm tra lại bằng `node -v`. |
| `Missing required env: DISCORD_BOT_TOKEN` | Chạy `node bin/the-assistant.ts` thiếu `--env-file` | Thêm `--env-file=/duong/dan/the-assistant.env` trước `bin/the-assistant.ts`. |
| AI CLI báo lỗi model `heavy-high` không tồn tại | Quên thay tên giả trong `routing.local.json` | Chạy `agy models`, copy `routing.example.json` thành `routing.local.json` rồi điền tên model thật (xem Bước 2). |
| Bot không phản hồi lệnh `/` | Sai hoặc thiếu User ID của bạn | Kiểm tra lại `DISCORD_ALLOWED_USER_IDS` (bật Developer Mode -> chuột phải avatar -> Copy User ID). |
| Lỗi `403 Missing Permissions` khi chạy `/project forum` | Bot thiếu quyền `Manage Channels` | Mời lại bot kèm quyền `Manage Channels`, hoặc tự tạo kênh Forum rồi dùng `/project bind`. |
| `selfcheck` báo lệch chỉ mục memory | Mới sửa hoặc kéo thêm file `data/memory/*.md` | Chạy `node bin/the-core.ts memory rebuild --json` trong thư mục `the-core`. |
