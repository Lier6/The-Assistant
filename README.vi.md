**Tiếng Việt** | [English](./README.md)

# the Assistant

**Bảng điều khiển từ xa trên Discord dành cho trợ lý AI lập trình** — chạy ngay trên máy tính, homelab hoặc VPS nhỏ của riêng bạn với **0 thư viện npm bên ngoài** (Node.js 24+).

> **Hiểu nhanh trong 30 giây:** Hãy tưởng tượng bạn nhắn vào kênh Discord riêng trên điện thoại: *"Sửa giúp lỗi này"*, *"Kiểm tra sao máy vừa khởi động lại"*, hay *"Tóm tắt dự án này"*. **the Assistant** nhận tin, nhờ **the Core** chọn model AI phù hợp và lục lại bài học cũ, cho AI làm việc đúng trong thư mục cho phép, và **luôn tạm dừng hỏi ý kiến bạn bằng nút Approve / Reject** trước mọi thao tác rủi ro.

![Cách the Assistant và the Core phối hợp với nhau](./docs/images/architecture.svg)

---

## Nó giúp bạn làm được gì?

- **Giao việc từ điện thoại mọi lúc:** Nhắn trong thread Discord, xem thẻ tiến độ trực tiếp, bấm dừng hoặc đổi hướng ngay lập tức — không cần mở terminal mỗi ngày.
- **Tự động chặn việc nguy hiểm:** Trước khi xóa file, đẩy code lên GitHub, đụng vào file mật khẩu (`.env`) hay chạy lệnh quản trị máy chủ, bot tự dừng lại chờ bạn bấm **Approve**, **Reject**, hoặc **Pause**.
- **Tiết kiệm quota AI tự động:** Khi đi cùng **the Core**, câu hỏi dễ tự chuyển sang model nhẹ/nhanh, việc khó dùng model mạnh (hoặc *lập kế hoạch trước -> thi công sau*), và hết quota model này sẽ tự nhảy sang model khác.
- **Càng dùng càng hiểu việc:** Ghi chú cá nhân được tách riêng với bài học kỹ thuật của từng dự án nên bot hỗ trợ ngày càng sát ý mà không bị lẫn lộn.
- **Tích hợp sẵn 3 rule tiện ích Discord (`config/SOUL.example.md`):** Tự tách từng khối lệnh kèm dòng phân cách `---------` dễ copy trên điện thoại, đính kèm ảnh theo đường dẫn tuyệt đối, và gắn 1 dòng Context & Quota Guard nhắc nén phiên cuối mỗi câu trả lời.

---

## Ưu & Khuyết điểm

### Ưu điểm nổi bật
- **Nhẹ, sạch, dễ kiểm tra:** Chạy trực tiếp trên Node.js 24 với **0 gói npm bên ngoài** — tốn ít RAM và không cõng theo framework cồng kềnh.
- **Không cần mở port internet:** Bot chủ động kết nối *ra ngoài* tới Discord nên chạy an toàn ngay cả sau Wi-Fi nhà hoặc mini PC ở góc phòng.
- **Bạn luôn giữ quyền quyết định:** Chỉ duy nhất User ID Discord của bạn được phép điều khiển; mọi hành động rủi ro đều phải chờ bạn bấm nút duyệt.
- **Tự tích lũy kinh nghiệm:** Lưu bài học đã kiểm chứng, đề xuất hướng dẫn (skill) để bạn duyệt trước khi dùng lại, và tách riêng thói quen cá nhân với ghi chú kỹ thuật.
- **Tận dụng công cụ AI bạn đang có:** Mặc định chạy `agy`, hỗ trợ bật thêm `claude` và `codex` bằng tài khoản hoặc API key sẵn có của bạn.
- **Tách bạch rõ ràng với `the Core`:** **the Core** vẫn dùng riêng được nếu bạn không cần Discord; hai bên chỉ trao đổi qua JSON sạch sẽ.

### Khuyết điểm / Đánh đổi thực tế
- **Cần thiết lập 1 lần lúc đầu:** Cần Node.js 24, bot Discord miễn phí và `config/routing.local.json` — clone vào `~/apps` rồi dán 1 prompt để AI CLI copy preset phân loại sẵn (`routing.preset.agy-claude.example.json`) và tự cấu hình toàn bộ. Các đợt nâng cấp version model sau đó tự khớp qua `agy models`.
- **Không thay thế trình soạn code trên máy tính:** Bạn xem tóm tắt, tiến độ và thay đổi qua Discord thread — không có giao diện sửa từng dòng code như VS Code.
- **Tự chuẩn bị tài khoản AI:** Phần mềm miễn phí (MIT) nhưng không tặng sẵn credit AI; bạn dùng gói đăng ký hoặc API key riêng (`agy`, `claude`, `codex`).
- **Tối ưu cho 1 người hoặc nhóm nhỏ:** Dùng dữ liệu cục bộ đơn giản (file Markdown + SQLite), không hướng tới dịch vụ cloud đa công ty.
- **Bộ chọn model tự động đôi khi đoán lệch:** Với câu chữ quá lạ hoặc mơ hồ, AI có thể chọn nhầm mức nhẹ/mạnh — bạn chỉ cần mở `/model` để chọn tay.
- **Bộ nhớ vẫn cần dọn nhẹ định kỳ:** Dù đã tách theo từng dự án, thỉnh thoảng bảo trì lại sẽ giúp ghi nhớ gọn và chính xác hơn.

---

## Hướng dẫn cài đặt (Nhờ AI cấu hình + 1 lệnh deploy)

Xem hướng dẫn chi tiết kèm hình minh họa:

- **Tiếng Việt:** [`docs/SETUP.vi.md`](./docs/SETUP.vi.md)
- **English:** [`docs/SETUP.md`](./docs/SETUP.md)

Quy trình gọn 3 bước:
1. Clone 2 repo vào `~/apps` (thư mục user thường — không clone vào `/opt`, không cần `sudo git clone`).
2. Dán **1 prompt có sẵn** vào AI CLI (`agy`, `claude`, hoặc `codex`) để tự copy preset phân loại sẵn (`the-core/config/routing.preset.agy-claude.example.json`), tạo `.env` và chạy test.
3. Muốn chạy nền 24/7 trên Linux (`systemd`), chạy **1 lệnh duy nhất**: `sudo bash ~/apps/the-assistant/deploy/install-linux.sh` (tự test staging, backup, sync runtime `/opt`, cài service và auto-rollback nếu lỗi).
   Trước khi dùng: bật **Message Content Intent**, đăng nhập `agy` cho user service `the-assistant` (xem [SETUP](docs/SETUP.vi.md)); project mới bắt đầu ở `plan` chỉ đọc. Ở `turbo`, safety gate chỉ chấm kết quả **sau khi chạy**. Đổi mode cho project mới bằng `THE_ASSISTANT_DEFAULT_MODE`; token sai hoặc thiếu intent thì service dừng (mã `78`).

---

## Preset phân loại model & tự khớp version mới

Copy thẳng `the-core/config/routing.preset.agy-claude.example.json` sang `the-core/config/routing.local.json` (các nhóm `claude-*` mặc định `disabled: true`, chỉ đổi sang `false` khi bật `CLAUDE_CLI_ENABLED=true`):

| Bậc tải | Thứ tự chính → dự phòng | Vai trò điển hình |
| --- | --- | --- |
| `high` | `neon-coding` → `orchestrator-neon` → `claude-opus` *(tùy chọn)* → `carbon-deep` → `orchestrator-carbon` → `claude-sonnet` *(tùy chọn)* | Code/kiến trúc 1 repo (`neon-coding`), `deep_audit` (`claude-opus`), `system_architect` (`carbon-deep` / `orchestrator-carbon`) |
| `medium` | `orchestrator-neon` → `claude-sonnet` *(tùy chọn)* → `neon-coding` → `light-ops` | Làm tính năng nhiều file & test |
| `low` | `light-ops` (`gemini-helium-medium`) → `claude-sonnet` *(tùy chọn)* → `fast-triage` | Sửa nhỏ, kiểm tra vận hành, chỉnh config |
| `fast` | `fast-triage` (`gemini-helium-low`) → `light-ops` → `claude-sonnet` *(tùy chọn, Haiku chỉ chạy khi Opus giao)* | Phân loại nhanh, nén log, tra cứu ngắn |

> **Tự khớp version mới:** Khi đã có tên họ model trong `config/routing.local.json`, **the Assistant** (`src/adapters/agy-model-resolver.ts`) tự khớp version mới từ `agy models` qua từng đợt cập nhật mà không cần sửa JSON tay; alias ngắn của Claude (`opus`/`sonnet`/`haiku`) cũng tự bám bản mới nhất.

---

## 15 lệnh Discord Slash hiện hành

Toàn bộ tính năng đã được gom gọn thành đúng 15 lệnh:

### Trò chuyện & Giao việc
- `/help [topic]` — hướng dẫn nhanh toàn bộ lệnh (chỉ mình bạn thấy).
- `/run prompt [workflow:plan|grill|goal] [workdir] [isolation] [harness] [tier] [split]` — xếp hàng tác vụ mới (`plan` chỉ đọc an toàn, `grill` hỏi chốt yêu cầu trước, `goal` tự chủ triển khai). Tự tạo thread mới trong kênh đã gắn project (hoặc dùng lại thread hiện tại), gửi đầy đủ `reply` vào thread và gỡ nút `Stop` khi hoàn tất.
- `/stop` — dừng ngay tác vụ đang chạy.
- `/compact [focus]` — tóm tắt thread dài thành bản ghi ngắn rồi mở phiên mới cho nhẹ quota.
- `/new` — xóa phiên hội thoại hiện tại để bắt đầu mới hoàn toàn.

### Chọn Model & Định tuyến
- `/model [test]` — mở bảng điều khiển tương tác gồm dropdown **Model**, **CLI**, **Bậc tải**, **Chia pha** và các nút **Về Tự động**, **Linh hoạt / Khóa cứng**, **Ưu tiên Bậc tải / Năng lực**, xem ma trận định tuyến. Dùng `/model test:<nội dung>` để chạy thử 0-token.

### Dự án & Nhánh làm việc
- `/project <config|bind|forum|kanban>` — chỉnh cấu hình dự án (`mode`, `isolation`, `busy`), gắn kênh (`bind`), tạo forum (`forum`), hoặc xem bảng Kanban (`kanban`).
- `/worktree <list|inspect|cleanup|remove|prune>` — xem và dọn các nhánh git worktree cô lập.

### Ghi nhớ & Tự học
- `/learn [focus]` — rút trích ghi chú cá nhân, thói quen và bài học kỹ thuật từ thread thành thẻ bấm duyệt trước khi lưu.
- `/memory <view|add|edit|find|profile|maintain>` — quản lý `MEMORY.md`, tìm hội thoại cũ (`find`), hồ sơ `USER.md` (`profile`), và bảo trì bài học của **the Core** (`maintain`).
- `/skills <list|candidates|propose|review|preview|decide>` — xem và duyệt các hướng dẫn kỹ năng (skill) tái sử dụng.
- `/radar <status|scan|list|reset|cleanup>` — tính năng tùy chọn khảo sát chỉ-đọc các repo mã nguồn mở hữu ích.

### Giám sát
- `/status` — xem tác vụ đang chạy, hàng chờ, thẻ HITL đang mở, cooldown và cấu hình dự án (kèm nút Tạm dừng / Tiếp tục).
- `/usage [scope:limit|project] [period:all|7d|24h] [target:current|all]` — xem thanh quota AI còn lại, đếm ngược reset và tỷ trọng dùng theo từng dự án (usage Claude được tách riêng với quota `agy`).
- `/fleet [node]` — xem sức khỏe các máy cá nhân qua Tailscale (tùy chọn, chỉ đọc).

---

## Ra lệnh tự nhiên (0 tốn token, không cần gõ slash)

Trong kênh hoặc thread đã gắn project, bạn có thể nhắn tiếng Việt (có/không dấu) hoặc tiếng Anh tự nhiên thay vì nhớ cú pháp slash:

- **Đổi model/CLI/chế độ cho 1 lượt** (đầu câu có dấu phẩy/hai chấm/khoảng trắng, kèm `để`, hoặc cuối câu/ngoặc đơn):
  - `xài opus cho prompt này, ...` / `xài opus đọc 4 repo` → `claude • opus` (`high`)
  - `xài claude ...` / `xài claude review code này` → CLI `claude` (`auto`, không rò model ghim cũ của project; **Haiku chỉ chạy việc Opus giao**, gọi trực tiếp `xài haiku` sẽ tự nâng lên Sonnet bậc `low` kèm ghi chú)
  - `xài orchestrator neon ...` / `xài orchestrator carbon ...` / `neon high` / `carbon` / `helium` / `agy` / `codex`
  - Kết hợp modifier: `xài opus + worktree + chỉ đọc + bậc medium, ...`, `grill`, `goal`, `chia 2 pha`, `1 lượt`.
- **Gọi nhanh lệnh slash bằng lời** (tin đơn, không kèm ảnh): `nén thread` (hỗ trợ `tập trung vào ...`), `lưu bài học`, `phiên mới`, `dừng lại`, `xem trạng thái`, `xem quota`, `mở bảng model`, `hướng dẫn`.
- **Đổi cấu hình project lâu dài:** `đổi mặc định sang claude|agy|codex|auto`, `ghim <model>` (`ghim haiku` bị từ chối), `gỡ ghim`, `quay về auto`, `đổi bậc mặc định sang ...`, `đổi chia pha sang ...`.
- **Chống hiểu nhầm:** Chỉ thị ở cuối câu phải đứng sau dấu câu, trong ngoặc, hoặc có `cho prompt này`; câu phủ định (`review repo, không dùng claude`) bị bỏ qua. Các câu hỏi/so sánh (`tại sao opus tốn nhiều tiền?`, `xài claude hay neon tốt hơn?`) không tự kích hoạt override.

---

## Tham khảo kỹ thuật cho lập trình viên

- **Runtime:** Node.js `>=24` (`node:sqlite`, TypeScript strip-types, `WebSocket` native, **0 npm dependency**).
- **Entrypoint:** `bin/the-assistant.ts` (`check-env`, `status`, `run --dry-run`, `register-commands --dry-run`, `smoke-hitl`, `start`).
- **Repo đi kèm:** **the Core** (`bin/the-core.ts`), giao tiếp hoàn toàn qua CLI `--json`.
- **Lưu ý `.env`:** `bin/the-assistant.ts` không tự nạp `.env`; khi chạy tay hãy truyền `node --env-file=/duong/dan/the-assistant.env bin/the-assistant.ts ...`, còn khi chạy systemd thì dùng `EnvironmentFile=` trong `deploy/systemd/the-assistant.service`.
- **5 module chính (`src/`):** `store/` (SQLite WAL), `policy/` (Safety Gate fail-closed), `adapters/` (`CoreCliAdapter`, `AgyCliAdapter`, opt-in `ClaudeCodeCliAdapter` & `CodexCliAdapter`), `discord/` (outbound Gateway + 15 lệnh song ngữ EN/VI + tách khối lệnh dễ copy trên điện thoại), `orchestrator/` (single-flight queue, `nl-intent.ts` phân tích ý định tự nhiên 0-token, chia pha `Architect -> Worker`, worktree manager, skill proposals, Hot-Repo Radar).
- **Lịch sử thread & Claude:** Khi được phép sửa, route Opus lập kế hoạch rồi giao Sonnet/Haiku thi công (trừ khi ghim `strict`/`split:single`). Lượt mới trong thread kèm tối đa 8 lượt gần nhất / 8000 ký tự dưới dạng dữ liệu không tin cậy.
- **Kiểm thử:** `npm test` (231 bài test `node:test`).

## Giấy phép

MIT — xem [LICENSE](./LICENSE).
