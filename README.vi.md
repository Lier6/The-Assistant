**Tiếng Việt** | [English](./README.md)

# the Assistant

**Nhắn việc cho AI lập trình ngay trong Discord, kể cả từ điện thoại.** AI chạy trên máy của bạn, bằng tài khoản AI của bạn.

Node.js 24+ · 0 gói npm · Không mở port ra Internet · Giấy phép MIT · Đi kèm: [the Core](https://github.com/Lier6/The-Core/blob/main/README.vi.md)

![Cách the Assistant và the Core phối hợp với nhau](./docs/images/architecture.svg)

Bạn nhắn *"Sửa giúp lỗi này"* hay *"Tóm tắt dự án này"*. **the Assistant** nhận tin, nhờ **the Core** chọn model hợp việc và tìm lại bài học cũ, cho AI làm trong thư mục được phép, rồi báo kết quả. Việc nguy hiểm thì dừng lại hỏi bạn bằng nút bấm.

---

## Cài đặt

**Cần có:** Linux, macOS hoặc Ubuntu trên Windows (WSL); một server Discord riêng; và ít nhất một AI CLI: [Claude Code](https://claude.com/product/claude-code), [Antigravity](https://antigravity.google) hoặc Codex.

Mở terminal, dán một lệnh:

```bash
curl -fsSL https://raw.githubusercontent.com/Lier6/The-Assistant/main/install.sh | bash
```

Lệnh này không cần `sudo`. Nó tải Node.js nếu máy chưa có, tải hai repo vào `~/apps`, hỏi token Discord rồi tự lấy các ID, kiểm tra đăng nhập AI và cho bot chạy nền nếu bạn đồng ý. Dừng giữa chừng thì chạy lại, nó làm tiếp chỗ còn thiếu.

| Bạn muốn | Xem |
| --- | --- |
| Hướng dẫn từng bước, có hình, cho người mới | [Cài cho người mới](./docs/AI-SETUP.vi.md) |
| Tự cài từng bước, chạy trên máy chủ, Windows, sửa lỗi | [Hướng dẫn cài đặt](./docs/SETUP.vi.md) |
| Đọc script trước khi chạy | [`install.sh`](./install.sh) |

**Cập nhật:** chạy lại đúng lệnh trên. Cấu hình, ghi chú và code bạn tự sửa không bị ghi đè.

---

## Bắt đầu dùng

1. Dán dòng `/project bind …` mà lệnh cài in ra vào kênh Discord của bot.
2. Nhắn như nói chuyện: *"bạn làm được gì?"*, *"tóm tắt dự án này"*.
3. Project mới **chỉ đọc**. Muốn AI sửa file: `/project config` → chọn **turbo**.

Ở `turbo`, repo git được sửa trên một nhánh riêng (git worktree). Bạn xem rồi mới merge; file chưa commit ở thư mục chính không có trong nhánh đó.

---

## Nó giúp bạn làm được gì?

- **Làm việc từ xa:** xem tiến độ trực tiếp, được `@mention` khi bot cần bạn, gửi và nhận ảnh, PDF, Office, file code, file 3D.
- **Không phải chọn model:** việc dễ dùng model nhẹ, việc khó dùng model mạnh. Hết quota thì đổi sang CLI khác, hoặc chờ quota mới rồi chạy tiếp.
- **Nhớ việc cũ:** ghi chú và bài học tách riêng từng dự án; skill mới phải chờ bạn duyệt.
- **Chạy song song:** chia việc lớn thành 2–6 phần, mỗi phần một nhánh riêng.
- **Xem lại thay đổi:** trang diff có comment theo dòng, model thứ hai review, đưa lỗi CI và comment PR về đúng thread *(tùy chọn)*.
- **Đọc video:** file hoặc link YouTube, Facebook, TikTok, hỗ trợ cookie tài khoản phụ cho link Facebook cần đăng nhập (`THE_ASSISTANT_FACEBOOK_COOKIES`, mặc định tắt) *(tùy chọn, Linux)*.
- **Tìm repo hữu ích** cho từng dự án, và **tự sửa lỗi của chính bot** trên nhánh riêng *(tùy chọn)*.

Chi tiết từng tính năng: [Tham khảo](./docs/REFERENCE.vi.md).

---

## An toàn

- Chỉ User ID Discord của bạn điều khiển được bot.
- Project mới chỉ đọc. Lệnh nguy hiểm (xóa file, `git push`, xóa database…) phải chờ bạn bấm **Cho chạy**.
- File `.env`, khóa và mật khẩu bị chặn khi gửi nhận; token bị che trong log.
- Đây là lưới chặn sai sót, không phải hộp cách ly: bot chạy bằng tài khoản của bạn trên máy. Muốn tách hẳn, dùng [dịch vụ hệ thống riêng](./docs/SETUP.vi.md#cách-2--dịch-vụ-hệ-thống-tách-riêng-máy-chủ). Các giới hạn đã biết nằm ở [Tham khảo](./docs/REFERENCE.vi.md#chạy-song-song-duyệt-trước-và-review-diff).

---

## Lệnh Discord

Không cần nhớ lệnh: cứ nhắn bình thường, ví dụ `xài opus cho prompt này, …`, `dừng lại`, `xem quota`.

| Lệnh | Tác dụng |
| --- | --- |
| `/run` | giao việc mới |
| `/stop` | dừng việc đang chạy |
| `/new` | bắt đầu cuộc trò chuyện mới |
| `/compact` | tóm tắt thread dài cho nhẹ quota |
| `/status` | việc đang chạy và hàng chờ |
| `/usage` | quota còn lại |
| `/model` | chọn model, CLI, bậc tải |
| `/project` | gắn kênh với thư mục, đổi chế độ, mở Kanban |
| `/worktree` | xem và dọn các nhánh làm việc |
| `/memory` | xem, thêm, tìm ghi chú |
| `/learn` | rút bài học từ thread |
| `/skills` | duyệt skill |
| `/radar` | tìm repo hữu ích cho dự án |
| `/improve` | bot tự tìm và sửa lỗi của nó |
| `/fleet` | sức khỏe các máy của bạn |
| `/help` | hướng dẫn ngay trong Discord |

Tham số đầy đủ: [Lệnh Discord](./docs/REFERENCE.vi.md#lệnh-discord).

---

## Giới hạn

- **Không phải trình soạn code:** bạn xem tóm tắt, tiến độ và diff qua Discord.
- **Tự chuẩn bị tài khoản AI:** miễn phí (MIT) nhưng không kèm credit AI.
- **Dành cho 1 người hoặc nhóm nhỏ:** dùng file cục bộ + SQLite, không phải dịch vụ cloud đa công ty.
- **Bộ tự chọn model đoán** độ khó theo câu chữ; mở `/model` để chọn tay.
- **Bộ nhớ cần dọn nhẹ** thỉnh thoảng.

---

## Tài liệu

- [Cài cho người mới](./docs/AI-SETUP.vi.md) · [Hướng dẫn cài đặt](./docs/SETUP.vi.md) · [Tham khảo: tính năng, cấu hình, kiến trúc](./docs/REFERENCE.vi.md)
- Mọi biến cấu hình kèm giải thích: [`.env.example`](./.env.example)

## Giấy phép

MIT — xem [LICENSE](./LICENSE).
