# Cài bằng AI: dán 1 prompt, làm theo hình

Dành cho người không rành kỹ thuật. Xong bài này, bạn nhắn việc cho AI ngay trong Discord, kể cả từ điện thoại; AI chạy trên máy tính của bạn.

![5 bước: cài AI, dán prompt, AI tự cài, tạo bot Discord, bật bot](./images/ai-setup-overview.vi.svg)

**Cần có:** máy tính bật khi dùng bot, tài khoản Discord, một server Discord riêng (trong Discord bấm dấu **+** ở cột server để tạo), và tài khoản Claude trả phí (Pro trở lên) **hoặc** tài khoản Google dùng được Antigravity.

---

## Việc 1 — Mở terminal và cài AI

**Windows:** bot cần chạy trong Ubuntu (có sẵn miễn phí trong Windows), vì lớp chặn lệnh nguy hiểm chưa chạy đủ trên Windows thuần.

1. Bấm Start, gõ `PowerShell`, chuột phải chọn **Run as administrator**, dán lệnh dưới, rồi khởi động lại máy:

   ```powershell
   wsl --install
   ```

2. Bấm Start, mở **Ubuntu**. Lần đầu nó hỏi đặt tên và mật khẩu (gõ mật khẩu sẽ không thấy chữ hiện ra). **Từ đây mọi lệnh đều gõ trong cửa sổ Ubuntu này**, không phải PowerShell.

**Mac:** mở ứng dụng **Terminal**. **Linux:** mở terminal như thường.

Cài **một** trong hai, rồi đóng và mở lại cửa sổ:

| Bạn có | Lệnh cài | Mở AI và đăng nhập |
| --- | --- | --- |
| Claude | `curl -fsSL https://claude.ai/install.sh \| bash` | `claude` |
| Antigravity | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `agy login`, xong gõ `agy` |

Trình duyệt sẽ mở để đăng nhập. Nếu không tự mở, copy link hiện trong terminal.

---

## Việc 2 — Dán prompt này vào AI

Bấm nút copy ở góc khung, dán vào `claude` hoặc `agy`, nhấn Enter. AI hỏi xin chạy lệnh thì đọc qua rồi đồng ý.

```text
Hãy cài "the Assistant" và "the Core" (bot Discord để mình giao việc cho AI) lên máy này. Mình không rành kỹ thuật: việc gì bạn tự làm được thì làm hết, giải thích ngắn bằng tiếng Việt. Việc phải tự tay mình làm thì đưa MỘT việc mỗi lần, rồi chờ mình báo xong.

Quy tắc:
- Không dùng sudo. Nếu thật sự cần, đưa lệnh và lý do để mình tự chạy.
- Không ghi đè hay xoá file có sẵn.
- Không bao giờ bảo mình dán token vào khung chat này. Không mở, in hay sửa file ~/.config/the-assistant/the-assistant.env.
- Bước nào lỗi thì dừng, nói rõ lỗi, đừng báo là đã xong.

PHẦN A - bạn tự làm:
1. Kiểm tra hệ điều hành. Nếu đang ở Windows thuần (không phải Ubuntu/WSL, Mac hay Linux) thì dừng và bảo mình làm lại Việc 1 của hướng dẫn.
2. Cần git và Node.js 24 trở lên. Thiếu Node thì cài bản LTS mới nhất vào thư mục cá nhân bằng nvm, theo hướng dẫn chính thức của nvm.
3. Vào ~/apps (chưa có thì tạo), clone https://github.com/Lier6/The-Core.git thành the-core và https://github.com/Lier6/The-Assistant.git thành the-assistant. Đã có sẵn thì chạy git pull --ff-only.
4. Tạo thư mục ~/workspaces/du-an-dau-tien.
5. Trong ~/apps/the-assistant chạy: node bin/the-assistant.ts setup --yes --workdir "$HOME/workspaces"
   Lệnh này tự nhận AI trên máy, tạo file cấu hình và chưa cần token.
6. Chạy npm test trong the-core và trong the-assistant, rồi tóm tắt kết quả.
7. Hỏi mình có muốn thêm hai bộ công cụ sau không. Repo nào không tải được thì bỏ qua và nói cho mình biết:
   - Làm giao diện web/app đẹp hơn: clone https://github.com/Lier6/ui-ux-taste.git vào ~/apps/ui-ux-taste, rồi chép skills/ui-ux-taste vào ~/.the-assistant/skills/ui-ux-taste.
   - Thiết kế đồ in 3D: clone https://github.com/Lier6/3d-print-kit.git vào ~/workspaces/3d-print-kit.

PHẦN B - hướng dẫn mình từng việc một:
8. Nếu máy có agy: bảo mình mở cửa sổ terminal mới, chạy AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy login. Bot đọc đăng nhập ở chỗ riêng nên cần bước này dù mình đã đăng nhập agy rồi.
9. Bảo mình tạo app Discord tại https://discord.com/developers/applications, đặt tên, bấm Create; vào mục Bot ở cột trái, bấm Reset Token rồi copy. Nhắc mình không gửi token cho ai.
10. Bảo mình chạy lệnh này trong cửa sổ terminal mới, dán token ở đó, và làm theo chữ hiện ra (mở link mời bot vào server, nhấn Enter):
    cd ~/apps/the-assistant && node bin/the-assistant.ts setup
11. Bảo mình bật bot và để nguyên cửa sổ đó mở:
    bash ~/apps/the-assistant/deploy/start.sh
12. Khi mình báo bot đã online, đưa mình đúng dòng này để dán vào kênh Discord đã chọn, thay <HOME> bằng đường dẫn thật của thư mục cá nhân:
    /project bind name:du-an-dau-tien workdir:<HOME>/workspaces/du-an-dau-tien
    Nếu mình đã cài bộ in 3D: bảo mình tạo thêm một kênh chat, và đưa dòng tương tự với name:3d workdir:<HOME>/workspaces/3d-print-kit.
13. Cuối cùng nhắc mình: nhắn thử "chào bạn, bạn làm được gì?" trong kênh; mặc định bot chỉ đọc, muốn nó tự sửa file thì gõ /project config và chọn turbo.
```

---

## Việc 3 — Tạo bot Discord

AI sẽ dừng lại ở đây và nhắc bạn. Làm theo hình:

![Tạo app, lấy token, dán token và mời bot](./images/discord-bot-setup.vi.svg)

1. Mở <https://discord.com/developers/applications>, tạo app mới, đặt tên, bấm **Create**.
2. Ở cột trái chọn **Bot**, bấm **Reset Token**, copy token.
3. Mở **cửa sổ terminal mới**, chạy lệnh dưới và dán token vào **đó**, không dán vào khung chat AI:

   ```bash
   cd ~/apps/the-assistant && node bin/the-assistant.ts setup
   ```

4. Lệnh hiện một link mời. Mở link, chọn server riêng của bạn, đồng ý, rồi quay lại nhấn Enter.

Bạn **không** cần bật Developer Mode, copy ID hay tự chọn quyền như các hướng dẫn cũ: lệnh trên lấy ID và bật quyền đọc tin nhắn giúp bạn. Nếu Discord không cho bật tự động, lệnh sẽ chỉ đúng chỗ cần bấm.

---

## Việc 4 — Bật bot và nhắn thử

```bash
bash ~/apps/the-assistant/deploy/start.sh
```

Để nguyên cửa sổ này; đóng nó là bot tắt. Lần sau mở máy chỉ cần chạy lại đúng lệnh trên.

Trong kênh Discord đã chọn, dán dòng `/project bind …` AI đưa cho bạn, rồi nhắn như nói chuyện bình thường: *"làm cho mình trang web giới thiệu quán cà phê"*.

![Bảng /model, thẻ tiến độ và thẻ hỏi trước khi chạy lệnh nguy hiểm](./images/discord-workflow.svg)

- Project mới **chỉ đọc**. Muốn bot tự sửa file: `/project config` → chọn **turbo**.
- Lệnh nguy hiểm sẽ hiện thẻ **Cho chạy / Từ chối**. Không hiểu lệnh đó làm gì thì bấm **Từ chối** và hỏi lại bot.
- `/stop` dừng việc đang chạy, `/new` bắt đầu cuộc trò chuyện mới, `/usage` xem quota còn lại.

---

## Hay gặp

| Hiện tượng | Cách xử lý |
| --- | --- |
| `Discord từ chối token này` | Bấm **Reset Token** lại, copy token mới rồi dán lại. |
| Bot online nhưng không trả lời tin nhắn | Vào mục **Bot** của app, phần **Privileged Gateway Intents**, bật **Message Content Intent**, lưu, rồi bật lại bot. |
| Bot báo `agy` chưa đăng nhập | Chạy `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy login`. |
| Lỡ gửi token cho ai đó | Bấm **Reset Token** ngay, token cũ hết tác dụng. Mở file cấu hình bằng `nano ~/.config/the-assistant/the-assistant.env`, thay token ở dòng `DISCORD_BOT_TOKEN=`, nhấn `Ctrl+O`, `Enter`, `Ctrl+X`, rồi bật lại bot. |
| Muốn bot chạy 24/7, kể cả khi đóng cửa sổ | Xem [Bước 5 của hướng dẫn đầy đủ](./SETUP.vi.md#bước-5--chạy-nền-247-1-lệnh-duy-nhất-trên-linux-hoặc-windows-task-scheduler). |
