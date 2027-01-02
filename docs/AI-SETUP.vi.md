# Cài cho người mới: từng bước, có hình

Dành cho người không rành kỹ thuật. Xong bài này, bạn nhắn việc cho AI ngay trong Discord, kể cả từ điện thoại; AI chạy trên máy tính của bạn.

![4 bước: cài AI, dán lệnh cài, tạo bot Discord, nhắn thử](./images/ai-setup-overview.vi.svg)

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

Dán **một** trong hai lệnh để cài AI:

| Bạn có | Lệnh cài |
| --- | --- |
| Claude | `curl -fsSL https://claude.ai/install.sh \| bash` |
| Antigravity | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` |

---

## Việc 2 — Dán lệnh cài bot

```bash
curl -fsSL https://raw.githubusercontent.com/Lier6/The-Assistant/main/install.sh | bash
```

Lệnh tự tải những thứ còn thiếu và không cần mật khẩu máy. Nếu nó báo **Thiếu: …** thì chạy đúng dòng nó đưa, rồi dán lại lệnh trên. Khi thấy dòng `Discord bot token`, sang Việc 3.

---

## Việc 3 — Tạo bot Discord

![Tạo app, lấy token, dán token và mời bot](./images/discord-bot-setup.vi.svg)

1. Mở <https://discord.com/developers/applications>, tạo app mới, đặt tên, bấm **Create**.
2. Ở cột trái chọn **Bot**, bấm **Reset Token**, copy token.
3. Quay lại cửa sổ đang cài, dán token rồi nhấn Enter (không thấy chữ hiện ra là đúng).
4. Mở link mời nó hiện ra, chọn server riêng của bạn, đồng ý, rồi quay lại nhấn Enter.

Các câu hỏi sau đó cứ nhấn **Enter** để chọn sẵn:

- **AI CLI muốn dùng** — nó đã nhận ra AI trên máy.
- **Đăng nhập … ngay?** — trình duyệt mở ra để đăng nhập. Không tự mở thì copy link hiện trong cửa sổ.
- **Cho bot chạy nền và tự bật cùng máy?** — nên chọn có.

Trên Windows, hãy để một cửa sổ Ubuntu mở; đóng hết thì Windows tắt Ubuntu và bot tắt theo. Trên Mac, lệnh cài đưa bạn một dòng `bash …/start.sh` để bật bot: chạy dòng đó và để cửa sổ mở.

---

## Việc 4 — Nhắn thử

Lệnh cài kết thúc bằng một dòng `/project bind …`. Copy dòng đó, dán vào kênh Discord của bot, rồi nhắn như nói chuyện bình thường: *"chào bạn, bạn làm được gì?"*

![Bảng /model, thẻ tiến độ và thẻ hỏi trước khi chạy lệnh nguy hiểm](./images/discord-workflow.svg)

- Project mới **chỉ đọc**. Muốn bot tự sửa file: `/project config` → chọn **turbo**.
- Lệnh nguy hiểm sẽ hiện thẻ **Cho chạy / Từ chối**. Không hiểu lệnh đó làm gì thì bấm **Từ chối** và hỏi lại bot.
- `/stop` dừng việc đang chạy, `/new` bắt đầu cuộc trò chuyện mới, `/usage` xem quota còn lại.

---

## Bị kẹt? Nhờ AI trên máy xem giúp

Mở `claude` hoặc `agy` trong terminal và dán:

```text
Mình đang cài bot Discord "the Assistant" và bị kẹt. Mình không rành kỹ thuật, hãy giải thích ngắn bằng tiếng Việt và đưa MỘT việc mỗi lần.
- Đọc ~/apps/the-assistant/docs/SETUP.vi.md, nhất là mục "Lỗi thường gặp". Chưa có thư mục đó thì đọc https://github.com/Lier6/The-Assistant.
- Xem log bằng: journalctl --user -u the-assistant -n 50 --no-pager
- Không dùng sudo, không xóa hay ghi đè file. Cần sudo thì đưa lệnh và lý do để mình tự chạy.
- Không mở, in hay sửa ~/.config/the-assistant/the-assistant.env, và không bao giờ bảo mình dán token vào đây.
Lỗi mình thấy là: <dán dòng báo lỗi vào đây>
```

| Hiện tượng | Cách xử lý |
| --- | --- |
| `Discord từ chối token này` | Bấm **Reset Token** lại, copy token mới rồi dán lại. |
| Bot online nhưng không trả lời tin nhắn | Vào mục **Bot** của app, phần **Privileged Gateway Intents**, bật **Message Content Intent**, lưu, rồi chạy lại lệnh cài. |
| Lỡ gửi token cho ai đó | Bấm **Reset Token** ngay, token cũ hết tác dụng. Rồi chạy `bash ~/apps/the-assistant/install.sh --token` và dán token mới. |
| Muốn cập nhật bot | Dán lại đúng lệnh ở Việc 2. |

---

## Cài thêm (tùy chọn)

Nhắn cho bot, hoặc nhờ AI trên máy làm hộ:

- **Làm giao diện web/app đẹp hơn:** clone `https://github.com/Lier6/ui-ux-taste.git` vào `~/apps/ui-ux-taste`, rồi chép `skills/ui-ux-taste` vào `~/.the-assistant/skills/ui-ux-taste`.
- **Thiết kế đồ in 3D:** clone `https://github.com/Lier6/3d-print-kit.git` vào `~/workspaces/3d-print-kit`, tạo thêm một kênh Discord rồi gõ ở đó `/project bind name:3d workdir:<thư mục cá nhân>/workspaces/3d-print-kit`.
