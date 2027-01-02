# Tham khảo — the Assistant

**Tiếng Việt** | [English](./REFERENCE.md) · [Về README](../README.vi.md)

Chi tiết từng tính năng và cấu hình. Mọi biến `THE_ASSISTANT_*` đặt trong file env (`~/.config/the-assistant/the-assistant.env`, hoặc `/etc/the-assistant/the-assistant.env` với dịch vụ hệ thống); sửa xong thì bật lại bot. Các lệnh `deploy/…` chạy trong thư mục `~/apps/the-assistant`.

- [Tính năng chi tiết](#tính-năng-chi-tiết)
- [Lệnh Discord](#lệnh-discord)
- [Chạy song song, duyệt trước và review diff](#chạy-song-song-duyệt-trước-và-review-diff)
- [Preset phân loại model & tự khớp version mới](#preset-phân-loại-model--tự-khớp-version-mới)
- [Skill chung và skill theo project](#skill-chung-và-skill-theo-project)
- [Radar theo project](#radar-theo-project)
- [Đọc video](#đọc-video)
- [Dùng với VS Code và terminal](#dùng-với-vs-code-và-terminal)
- [Tham khảo kỹ thuật cho lập trình viên](#tham-khảo-kỹ-thuật-cho-lập-trình-viên)

---

## Tính năng chi tiết

- **Giao việc từ điện thoại:** nhắn trong thread Discord, xem thẻ tiến độ trực tiếp, nhận `@mention` đẩy khi agent chờ bạn, gửi cho bot tối đa 10 file đính kèm mỗi tin (ảnh PNG/JPEG/WebP/GIF tối đa 10 MB; PDF & Office `.doc`/`.docx`/`.xls`/`.xlsx`/`.ppt`/`.pptx`/`.odt`/`.ods`/`.odp`/`.rtf` tối đa 20 MB, tự trích xuất văn bản sidecar cho Office/RTF/UTF-16; văn bản/code `.txt`/`.md`/`.csv`/`.json`… tối đa 10 MB; chặn file nhạy cảm như `.env`, khóa riêng, credentials), nhận lại ảnh/video/PDF/Office (gồm `.doc`/`.xls`/`.ppt`/`.odt`/`.rtf`)/`.zip`/file 3D (khi gửi từ 2 file `.stl`/`.3mf`/`.obj`/`.step`/`.stp`/`.gcode` trở lên sẽ tự gom vào 1 file `.zip`; nếu Discord từ chối zip vì quá lớn và không bật Google Drive thì gửi lại từng file) và mọi file trong workspace/worktree (file `.txt`/code dùng cú pháp `[[file:/đường/dẫn]]`; file quá lớn gửi qua Google Drive nếu bật; chặn file chứa khóa hoặc mật khẩu), dừng hoặc đổi hướng bất cứ lúc nào.
- **Memory theo project:** ghi chú rút ra từ task được lưu vào `projects/<project-id>/MEMORY.md` cạnh `MEMORY.md` dùng chung (mỗi file tối đa 6000 ký tự), nên không mất khi worktree bị dọn. Mỗi mục có ngày lưu để biết mục nào mới hơn; sở thích áp dụng cho mọi project vẫn vào file chung. Khi đầy, mục cũ nhất chuyển sang `MEMORY.archive.md`. Mỗi phiên mới nhận lại ghi chú của project và các bài học đã lưu trong core; khi ghi chú dài quá 2500 ký tự, bot chỉ gửi quy tắc, các mục mới nhất và mục liên quan (kể cả trong file lưu trữ), kèm đường dẫn để CLI tự đọc phần còn lại. Mục bắt đầu bằng `[rule]` là quy tắc: luôn được gửi (tối đa 1200 ký tự, ưu tiên mục mới) dù yêu cầu không nhắc tới. Khi chat tiếp trong một thread, phiên đang chạy nhận thêm những ghi chú nó chưa thấy: mục thread khác vừa lưu, hoặc mục khớp với tin nhắn mới.
- **Memory tự tối ưu:** CLI báo ghi chú nào đã giúp task; bot nhớ yêu cầu đó cùng ghi chú (`MEMORY.usage.json`) nên lần sau hỏi bằng từ khác vẫn tìm ra (chỉ giữ lời bạn nhắn từ 4 từ trở lên, bỏ khối ảnh/file/video đính kèm). Cứ 15 ghi chú mới, một task dọn sẽ gộp các mục trùng hoặc cập nhật nhau và cất mục hết đúng. Bot bỏ thay đổi nào thêm số lạ, đụng tới quy tắc, cất mục đã từng giúp task, hoặc làm khó tìm lại ghi chú cho các yêu cầu cũ. Bản gốc luôn còn trong `MEMORY.retired.md`; dọn ngay bằng `/memory maintain action:tidy`, hoàn tác bằng `action:untidy`.
- **Tự học (`/learn` tự chạy):** khi một thread đã nghỉ khoảng 1 giờ, không có task đang chạy hay đang chờ, và từ lần `/learn` trước của thread đó có ít nhất một dấu hiệu (bạn bấm Stop hoặc Hoàn tác phần bot sửa, test hỏng, auto-review không đạt, merge/PR bị bước kiểm tra giữ lại), bot tự chạy `/learn` ở bậc `low`. Đổi model và `/compact` không tính; dấu hiệu cũ hơn 14 ngày bị bỏ qua. Lượt tự học chỉ đọc phần thread sau lần học trước, tối đa 6 lượt trong 24 giờ cho cả bot, và nhường chỗ ngay khi bạn có task. Lượt tự học không bao giờ mở thẻ duyệt lệnh; lượt hỏng được thử lại sau 24 giờ. Ghi chú project và bài học đã kiểm chứng được lưu luôn, kèm một dòng báo có nút **Hoàn tác** chỉ gỡ mục của lượt đó (mục đã bị gộp hoặc sửa thì giữ lại). Thói quen, ghi chú `[global]` và bài chưa kiểm chứng (không bao giờ lên global) nằm trên thẻ chờ bạn duyệt. Không có gì để lưu thì bot im lặng. Bật sẵn; `/learn auto:off` để tắt, `auto:status` để xem kết quả từng lượt trong 24 giờ.
- **Tự sửa code (`/improve`):** bot gom lỗi của chính nó và những việc bạn phải làm tay trong 14 ngày (bấm Stop hoặc Hoàn tác, tự `/compact`, task xong mà test hỏng, auto-review không đạt, merge bị bước kiểm tra giữ lại), chọn một điểm đáng sửa (hoặc điều bạn nêu ở `focus`), sửa trong worktree riêng của repo bot rồi **tự chạy lại toàn bộ test**. Bản sửa bị giữ lại nếu test hỏng, không có test mới, sửa test cũ, hoặc đụng tới phần duyệt lệnh, an toàn, triển khai. Bot không tự merge hay triển khai: nó gửi mô tả và tên nhánh để bạn merge. `action:auto-on` cho bot tự làm khi rảnh, tối đa một lần mỗi 7 ngày và chỉ khi có lỗi hoặc việc làm tay lặp lại từ 3 lần; `action:status` xem danh sách này và mỗi bản đã merge giúp giảm bao nhiêu.
- **Nhẹ và riêng tư:** Node.js 24 với **0 gói npm**, chỉ kết nối *ra ngoài* tới Discord (không mở port, trừ khi bạn tự bật webhook GitHub), dùng tài khoản `agy` / `claude` / `codex` của bạn, kèm rule Discord gọn cho điện thoại ở `config/SOUL.example.md` (mỗi bước một thẻ `Bước 1: …`, mỗi lệnh một khung code riêng kèm nút **📋 Copy** trả về lệnh sạch, 1 dòng Context & Quota Guard).

---

## Lệnh Discord

**Trò chuyện & Giao việc**

| Lệnh | Tác dụng |
| --- | --- |
| `/help [topic]` | hướng dẫn nhanh toàn bộ lệnh (chỉ mình bạn thấy). |
| `/run prompt [workflow:plan\|grill\|goal\|decompose] [workdir] [isolation] [harness] [tier] [split]` | xếp hàng tác vụ mới (`plan` chỉ đọc an toàn, `grill` hỏi chốt yêu cầu trước, `goal` tự chủ triển khai, `decompose` chia việc lớn thành 2–6 subtask độc lập kèm nút **Chạy song song**). Tự tạo thread mới trong kênh đã gắn project (hoặc dùng lại thread hiện tại), gửi đầy đủ `reply` vào thread và gỡ nút `Stop` khi hoàn tất. |
| `/stop` | dừng ngay tác vụ đang chạy. |
| `/compact [focus]` | tóm tắt thread dài thành bản ghi ngắn rồi mở phiên mới cho nhẹ quota. |
| `/new` | xóa phiên hội thoại hiện tại để bắt đầu mới hoàn toàn. Thread Radar chỉ nối lại phiên khi CLI sắp chạy đúng là CLI đã tạo phiên đó (Claude Code còn phải cùng thư mục), nếu không thì tự mở phiên mới. |

**Chọn Model & Định tuyến**

| Lệnh | Tác dụng |
| --- | --- |
| `/model [test]` | mở bảng điều khiển tương tác gồm dropdown **Model**, **CLI**, **Bậc tải**, **Chia pha** và các nút **Về Tự động**, **Linh hoạt / Khóa cứng**, **Ưu tiên Bậc tải / Năng lực**, xem ma trận định tuyến. Dùng `/model test:<nội dung>` để chạy thử 0-token. |

**Dự án & Nhánh làm việc**

| Lệnh | Tác dụng |
| --- | --- |
| `/project <config\|bind\|forum\|kanban>` | chỉnh cấu hình dự án (`mode`, `isolation`, `busy`), gắn kênh (`bind`), tạo forum (`forum`), hoặc xem bảng Kanban (`kanban`). |
| `/worktree <list\|inspect\|cleanup\|remove\|prune>` | xem và dọn các nhánh git worktree cô lập. `list` mở bảng theo project với trạng thái đọc trực tiếp từ git (đang chạy, chưa lưu, chưa merge, xong, lỗi), menu chọn để xem/xóa, nút **Làm mới** và **Dọn cái đã xong** (chỉ mục nghỉ từ 1 giờ, không còn file riêng). `inspect`/`remove` bỏ trống `target` thì lấy worktree của thread hiện tại nếu chỉ có 1 mục; nếu thread có nhiều worktree thì hỏi rõ `target:<id>`. |

Xóa worktree còn file chưa commit, file bị ignore (như `.env`) hoặc commit chưa merge luôn cần xác nhận lần hai (`confirm:<id>` hoặc nút **Xác nhận xóa** gắn với trạng thái đã cảnh báo). Commit trên detached HEAD cũng bị giữ lại như chưa merge. Nếu nhánh được giữ lại hoặc thư mục bị mất, task sau trong cùng thread mở lại đúng nhánh đó. Các khung lệnh merge/push/deploy/restart khớp với worktree đang mở còn có nút **✅ Đã chạy — Xóa worktree** cạnh **📋 Copy**: bền qua restart bot, bỏ qua mốc nghỉ 1 giờ, xóa được worktree khớp ở repo/thread cũ (kèm báo 1 dòng vào thread cũ), và hiện thẻ xác nhận 2 bước kèm kiểm tra fingerprint nếu còn commit chưa merge, file chưa lưu hoặc file ignore.

**Ghi nhớ & Tự học**

| Lệnh | Tác dụng |
| --- | --- |
| `/learn [auto:on\|off\|status] [focus]` | rút trích ghi chú cá nhân, thói quen và bài học kỹ thuật từ thread thành thẻ bấm duyệt trước khi lưu. Bài học code dùng được ở mọi project; điều riêng của project nằm lại trong project. |
| `/improve [run\|status\|auto-on\|auto-off] [focus]` | bot tìm và sửa một lỗi trong code của chính nó trên nhánh riêng; bạn duyệt và triển khai. |
| `/memory <view\|add\|edit\|find\|profile\|maintain>` | quản lý `MEMORY.md`, tìm hội thoại cũ (`find`), hồ sơ `USER.md` (`profile`), và bảo trì bài học của **the Core** (`maintain`). |
| `/skills <list\|audit\|candidates\|propose\|review\|preview\|decide>` | xem và duyệt các hướng dẫn kỹ năng (skill) tái sử dụng. `audit` liệt kê skill trùng hoặc nên chuyển về project (chỉ đọc); `decide` có `scope:project\|shared`. |
| `/radar <profile\|enable\|disable\|status\|scan\|list\|reset\|cleanup>` | tìm repo mã nguồn mở hữu ích theo từng project, chỉ đọc ([xem dưới](#radar-theo-project)). |

**Giám sát**

| Lệnh | Tác dụng |
| --- | --- |
| `/status` | xem tác vụ đang chạy, hàng chờ, thẻ HITL đang mở, cooldown và cấu hình dự án (kèm nút Tạm dừng / Tiếp tục). |
| `/usage [scope:limit\|project\|tasks] [period:all\|7d\|24h] [target:current\|all]` | xem thanh quota AI còn lại, đếm ngược reset và tỷ trọng dùng theo từng dự án; `scope:tasks` xem tỉ lệ test/CI xanh ngay lần đầu theo model, tỉ lệ xong, số lượt sửa và thời gian (usage Claude được tách riêng với quota `agy`). |
| `/fleet [node]` | xem sức khỏe các máy cá nhân qua Tailscale (tùy chọn, chỉ đọc). |

<details>
<summary><b>Ra lệnh tự nhiên (không cần gõ slash)</b></summary>

Trong kênh hoặc thread đã gắn project, bạn có thể nhắn tiếng Việt (có/không dấu) hoặc tiếng Anh tự nhiên thay vì nhớ cú pháp slash:

- **Đổi model/CLI/chế độ cho 1 lượt** (đầu câu có dấu phẩy/hai chấm/khoảng trắng, kèm `để`, hoặc cuối câu/ngoặc đơn):
  - `xài opus cho prompt này, ...` / `xài opus đọc 4 repo` → `claude • opus` (`high`)
  - `xài claude ...` / `xài claude review code này` → CLI `claude` (`auto`, không rò model ghim cũ của project; **Haiku chỉ chạy việc Opus giao**, gọi trực tiếp `xài haiku` sẽ tự nâng lên Sonnet bậc `low` kèm ghi chú)
  - `xài orchestrator neon ...` / `xài orchestrator carbon ...` / `neon high` / `carbon` / `helium` / `agy` / `codex`
  - Kết hợp modifier: `xài opus + worktree + chỉ đọc + bậc medium, ...`, `grill`, `goal`, `decompose` / `chia nhỏ` / `song song`, `chia 2 pha`, `1 lượt`.
- **Gọi nhanh lệnh slash bằng lời** (tin đơn, không kèm file đính kèm): `nén thread` (hỗ trợ `tập trung vào ...`), `lưu bài học`, `phiên mới`, `dừng lại`, `xem trạng thái`, `xem quota`, `mở bảng model`, `hướng dẫn`.
- **Đổi cấu hình project lâu dài:** `đổi mặc định sang claude|agy|codex|auto`, `ghim <model>` (`ghim haiku` bị từ chối), `gỡ ghim`, `quay về auto`, `đổi bậc mặc định sang ...`, `đổi chia pha sang ...`.
- **Chống hiểu nhầm:** Chỉ thị ở cuối câu phải đứng sau dấu câu, trong ngoặc, hoặc có `cho prompt này`; câu phủ định (`review repo, không dùng claude`) bị bỏ qua. Các câu hỏi/so sánh (`tại sao opus tốn nhiều tiền?`, `xài claude hay neon tốt hơn?`) không tự kích hoạt override.

</details>

---

## Chạy song song, duyệt trước và review diff

### Bật sẵn mặc định

| Tính năng | Mặc định | Bật / chỉnh bằng |
| --- | --- | --- |
| Chạy song song | 2 slot | `THE_ASSISTANT_MAX_CONCURRENT_TASKS=1..8` |
| Turbo chạy trong git worktree (nếu là repo git) | **bật** | tắt: `THE_ASSISTANT_TURBO_REQUIRE_WORKTREE=false` |
| Duyệt lệnh nguy hiểm **trước khi chạy** | **bật** (`all`) | `THE_ASSISTANT_PREEXEC_GATE=off` hoặc `claude,agy,codex` |
| Tự chạy lại khi quota reset | **bật**, chờ tối đa 6 giờ | `THE_ASSISTANT_QUOTA_RESUME_MAX_HOURS=0..168` (`0` = tắt) |
| Chừa lại limit 5h của Claude | **bật**, còn 10% là không chạy Claude nữa | `THE_ASSISTANT_CLAUDE_MIN_REMAINING_PERCENT=0..90` (`0` = chỉ chặn khi hết hẳn) |

### Review diff & vòng lặp GitHub (tùy chọn)

| Tính năng | Mặc định | Bật / chỉnh bằng |
| --- | --- | --- |
| Trang review diff, comment theo dòng | tắt | `THE_ASSISTANT_REVIEW_PORT` (kèm `_HOST`, `_URL`) |
| Nút Merge / Tạo PR trên trang review | tắt | `THE_ASSISTANT_REVIEW_ALLOW_PUBLISH=true` |
| Chạy test của repo trước khi Merge / Tạo PR | **bật**, tối đa 10 phút | `THE_ASSISTANT_PUBLISH_CHECK_MINUTES=0..60` (`0` = không chạy test, vẫn soát secret) |
| Nút **Hoàn tác** khi task sửa thẳng thư mục gốc | **bật** | tắt: `THE_ASSISTANT_CHECKPOINTS=false` |
| Model review lại diff (chỉ đọc; ưu tiên Claude, tự chuyển sang CLI khác đang bật khi hết quota/giới hạn) | tắt | `THE_ASSISTANT_AUTO_REVIEW=true` |
| Nhận issue/PR từ GitHub (chỉ phân tích) | tắt | `THE_ASSISTANT_GITHUB_SECRET`, `_GITHUB_REPOS`, `_GITHUB_LABEL` |
| Đưa lỗi CI và comment PR về thread để agent sửa | tắt | `THE_ASSISTANT_GITHUB_FOLLOWUP=true` (cần webhook ở dòng trên) |
| Chạy ngay phản hồi từ trang review và GitHub, không hỏi trước | tắt | `THE_ASSISTANT_FEEDBACK_AUTORUN=true` |

### Tích hợp & bảo trì (tùy chọn)

| Tính năng | Mặc định | Bật / chỉnh bằng |
| --- | --- | --- |
| Link "Mở trong VS Code" | tắt | `THE_ASSISTANT_VSCODE_SSH_HOST=local` hoặc tên host SSH |
| Gửi file quá lớn qua Google Drive | tắt | `THE_ASSISTANT_DRIVE_REMOTE=gdrive:Thư-mục` (cần `rclone` đã đăng nhập; link chỉ tài khoản của bạn mở được) |
| Đọc video và link video | **bật** khi đã cài công cụ | `sudo bash deploy/install-video-tools.sh` (Linux); đổi thư mục bằng `THE_ASSISTANT_VIDEO_TOOLS_DIR` (mặc định `/opt/video-tools`), nơi giữ video bằng `THE_ASSISTANT_VIDEO_LIBRARY_DIR`; cookie Facebook phụ (tùy chọn, mặc định tắt): `sudo bash deploy/set-facebook-cookies.sh <file>` rồi đặt `THE_ASSISTANT_FACEBOOK_COOKIES` |
| CLI tự khai báo | tắt | `THE_ASSISTANT_CLI_ADAPTERS=<file JSON>` |
| Dọn memory định kỳ | tắt | `THE_ASSISTANT_MEMORY_MAINTENANCE_HOURS` (cần triển khai core trước); hoàn tác bằng `/memory maintain action:undo` |
| Tự gộp ghi chú của project | **bật**, sau mỗi 15 ghi chú mới | `THE_ASSISTANT_MEMORY_TIDY_NOTES=0..500` (`0` = tắt); hoàn tác bằng `/memory maintain action:untidy` |
| Tự học sau khi thread nghỉ | **bật**, tối đa 6 lượt trong 24 giờ | tắt bằng `/learn auto:off`, xem bằng `auto:status` |
| Bot tự sửa code hằng tuần | tắt | `/improve action:auto-on` tại kênh muốn nhận kết quả; tắt bằng `action:auto-off` |

**Các hành vi chính cần nắm:**

- **Worktree & song song:** cùng thread/thư mục chạy tuần tự; riêng `harness:all` (`discord:fanout`) và subtask `workflow:decompose` (`discord:subtask`) dùng worktree riêng chạy song song tối đa `THE_ASSISTANT_MAX_CONCURRENT_TASKS`. Khi đủ `THE_ASSISTANT_WORKTREE_MAX_ACTIVE` worktree (mặc định 8), bot tự dọn cái cũ nhất đã merge, không còn file riêng và không dùng quá 1 giờ; worktree còn code chưa lưu hoặc chưa merge luôn được giữ. Bot tự nhận mọi worktree trong thư mục này, kể cả cái tạo ngoài bot: hiện trong `/worktree list`, không tính vào giới hạn. Mỗi giờ bot dọn những cái đã merge, không còn file riêng và không dùng quá `THE_ASSISTANT_WORKTREE_TTL_HOURS` (mặc định 72 giờ). Nếu muốn bỏ qua thêm thư mục build/cache bị ignore khi đánh giá "còn file riêng" (mặc định luôn bỏ `node_modules` và `THE_ASSISTANT_WORKTREE_LINK`), đặt `THE_ASSISTANT_WORKTREE_DISPOSABLE_IGNORED=dist,coverage`. File `.env*` luôn được giữ, kể cả nằm trong thư mục đã khai (ngoại lệ: bên trong `node_modules`); đường dẫn dùng chung chỉ được bỏ qua khi vẫn còn là symlink. Nếu yêu cầu rõ `worktree` trên thư mục không phải repo git nhưng chứa nhiều repo con, task vẫn chạy và agent được dặn tự tạo worktree cho từng repo trước khi sửa (chỉ là chỉ dẫn, không cưỡng chế). Thư mục không có repo con nào thì vẫn báo lỗi. Thẻ task có dòng **Worktree**: `✅ <nhánh>` khi được cô lập, `⚠️` kèm lý do khi không có worktree riêng, `➖` khi chỉ đọc.
- **Hết quota tự chạy lại:** khi mọi model hết lượt, task quay lại hàng chờ và tự chạy sau khi quota reset (tối đa 3 lần, giữ sau khi restart bot; bấm Stop để hủy). Task `turbo` đã bắt đầu chạy thì không tự chạy lại, tránh lặp thay đổi.
- **Kiểm tra trước khi Merge / Tạo PR:** bot commit rồi chạy lệnh test lấy từ `.github/workflows` của repo, thiếu thì lấy `lint`, `typecheck`, `test`, `build` trong `package.json`, `pytest` hoặc `make test`. Bỏ qua lệnh cài gói, cần secret, deploy, hoặc máy thiếu công cụ. Lệnh chạy không có secret của bot, file sinh ra được dọn.
  - **Có secret trong bất kỳ commit nào của nhánh:** chặn hẳn. Giá trị giả thì ghi `gitleaks:allow` cùng dòng.
  - **Test hỏng:** dừng lại, gửi thẻ **Chạy sửa** vào thread; bạn vẫn có thể bấm tiếp tục.
  - **Test/CI bị nới lỏng** (bỏ qua, xoá test, sửa workflow, đổi ngưỡng coverage, tắt lint cả file): dừng khi Merge, chỉ nhắc khi tạo PR. Bot cũng nhắc ngay sau mỗi task, khi bật auto-review hoặc trang review.
  - Chỉ áp dụng cho nút trên trang review; `git push` hay `git merge` gõ tay không đi qua bước này.
- **Phân loại lỗi CI:** lỗi máy chạy CI hoặc mạng thì cho chạy lại đúng một lần; nhánh gốc cũng đỏ, hoặc đã sửa 3 lần vẫn đỏ, thì thẻ ghi rõ và luôn chờ bạn bấm, kể cả khi bật `FEEDBACK_AUTORUN`.
- **Hoàn tác:** task sửa thẳng một thư mục (không qua worktree, không cần git) có thẻ **Hoàn tác** / **Làm lại**. File bạn sửa sau lượt đó được giữ nguyên và liệt kê ra. Không gồm file bị `.gitignore`, file nhạy cảm, file trên 50 MB và repo git nằm bên trong; thư mục trên 20.000 file hoặc 500 MB thì không có mốc. Giữ 20 lượt gần nhất mỗi thư mục, lưu trong thư mục dữ liệu của bot.
- **Review mọi nơi & thông báo:** task sửa ở checkout chính, thư mục cha không phải git hay repo khác trong workspace đều có link diff (chỉ xem) và auto-review. Bot `@mention` User ID khi chờ duyệt (HITL, pre-exec, `decompose`, hoặc `grill`) và tự đóng nút duyệt cũ khi hết giờ/hủy. Thông báo kết quả dẫn thẳng tới thread, hoặc tới thẻ tiến độ nếu task không có thread.
- **Vòng auto-review có điểm dừng:** chỉ FAIL khi có lỗi [Chặn] (dùng bình thường mà ra sai, crash, mất dữ liệu, lộ bí mật, hoặc làm hỏng thứ đang chạy), lỗi có thật nhưng hiếm gặp ghi [Hiếm], còn lại là [Góp ý]; hai loại này vẫn PASS. Mỗi lỗi ghi kèm "Đáng sửa: có/không" và lý do ngắn. Từ lần 2, reviewer nhận kết quả lần trước và chỉ phần vừa sửa. Diff dài được chia thành tối đa 6 phần (mỗi phần 100.000 ký tự, soát 2 phần một lúc) rồi gộp thành một kết luận; file chưa soát được thì bot nêu tên và soát tiếp ở lần sau. FAIL 2 lần liên tiếp thì bot hỏi bạn: sửa tiếp, nhận bản hiện tại, hay đổi cách làm.
  - Kết luận lấy từ trường JSON `verdict`, thiếu thì đọc trong nội dung; ghi PASS mà còn lỗi [Chặn] thì tính là FAIL, không rõ thì bot báo bạn. Mỗi lần review ghi một dòng log: `journalctl --user -u the-assistant | grep auto_review_` (bỏ `--user` với dịch vụ hệ thống).
- **Lỗi CI & comment PR:** phản hồi được gom thành một thẻ trong thread cũ kèm nút **Chạy sửa** / **Bỏ qua**; comment từ trang review cũng dùng thẻ này. Agent được dặn không tự push.

<details>
<summary><b>Chi tiết hành vi worktree, review mọi nơi và CI/PR</b></summary>

- **Vị trí worktree:** `<THE_ASSISTANT_WORKDIR>/.worktrees` (bỏ qua nếu workdir nằm trong repo git chưa đặt `WORKTREE_ROOT` hoặc repo chưa có commit).
- **Review ở mọi thư mục:** bot so các repo nằm trong hoặc ngay dưới thư mục được phép, trước và sau khi chạy: commit mới ở mọi branch và file chưa commit. Commit trên branch của task khác đang chạy cùng lúc (tên kết thúc bằng mã task đó) để task đó tự review. Thư mục `ten` có thể để git ở `.git-ten` ngay bên cạnh thay cho `.git` bên trong. Link này mất khi restart bot.
- **Chốt bảo vệ Merge / PR:** Merge/PR bị từ chối khi còn task dùng cùng thread hoặc repo; ai có link review đều xem/comment được; tạo PR cần `git push` + `gh`.
- **Gom lỗi CI & comment PR:** khi branch do bot tạo bị CI fail, hoặc người có quyền trên repo (owner, member, collaborator) comment vào PR, bot gom các phản hồi trong 20 giây thành một thẻ trong thread cũ. Chưa bấm thì chưa chạy gì (trừ khi bật `THE_ASSISTANT_FEEDBACK_AUTORUN=true`). Xem lại rồi bấm **Tạo PR** để cập nhật PR. Webhook cần các event `Workflow runs`, `Pull requests`, `Pull request reviews`, `Pull request review comments`, `Issue comments`, và một địa chỉ gọi vào được tới `/github` (ví dụ Tailscale Funnel chỉ mở `/github`). Có `gh` đã đăng nhập thì log lỗi được gửi kèm.

</details>

<details>
<summary><b>Bật webhook GitHub (lỗi CI, comment PR, issue)</b></summary>

1. Cài [`gh`](https://cli.github.com) và đăng nhập bằng đúng tài khoản chạy bot. Fine-grained token chỉ cần **Pull requests: Read and write**, **Contents: Read**, **Actions: Read and write** (chỉ **Read** thì bot không tự chạy lại CI được) trên các repo cần dùng; agent chạy cùng tài khoản cũng dùng được token này.
2. Đưa **chỉ** đường dẫn `/github` ra Internet, ví dụ với Tailscale Funnel (trang review vẫn riêng tư): `sudo tailscale funnel --bg --https=443 --set-path=/github http://<REVIEW_HOST>:<REVIEW_PORT>/github`. Tắt: `sudo tailscale funnel --https=443 --set-path=/github off`.
3. Tạo secret bằng `openssl rand -hex 32`, đặt `THE_ASSISTANT_GITHUB_SECRET`, `THE_ASSISTANT_GITHUB_REPOS=owner/repo=TênProject`, `THE_ASSISTANT_GITHUB_FOLLOWUP=true` rồi restart bot.
4. Trên GitHub, vào **Settings → Webhooks → Add webhook**: URL `https://<máy>.<tailnet>.ts.net/github`, content type `application/json`, cùng secret, và chọn 5 event nêu ở trên (thêm `Issues` nếu dùng nhãn để giao issue). Yêu cầu sai chữ ký bị từ chối.

</details>

<details>
<summary><b>Chi tiết bảo vệ cổng duyệt lệnh (`THE_ASSISTANT_PREEXEC_GATE`)</b></summary>

Mặc định **bật (`all`)** cho cả 3 CLI:
- `claude`: hook `PreToolUse`.
- `agy`: hook `PreToolUse` native (tự tạo/gỡ plugin tạm) kèm shim.
- `codex`: shim `PATH`/`SHELL` (`bash`/`sh`/`zsh`) + fast-filtered shim cho `node`/`python`/`python3`/`perl`/`ruby`.
- Chặn cả lệnh gọi bằng đường dẫn tuyệt đối (`/bin/rm`, `/usr/bin/git push`) và xóa file qua script (`os.remove`, `shutil.rmtree`, `fs.rmSync`, `find -delete`, `shred`).
- Gộp cảnh báo trùng trong 15 giây (10 phút khi lệnh cần duyệt đứng sau một lệnh khác, như `npm ci && npm publish` hay `bash build.sh && npm publish`; shell `-c` thuần và `env` không tính) khi lệnh bọc đã được duyệt. Lệnh tiếp theo đi qua hook (Claude, agy) huỷ phần chưa gắn tiến trình; trên Linux, khi shim shell (`bash`/`sh`/`zsh`) chạy dòng đã duyệt (gồm cả Codex), grant được gắn vào cây tiến trình của shell đó và tự hết hiệu lực ngay khi shell thoát (nên lệnh đầu lỗi không để sót quyền, và hook song song cùng `runId` không huỷ grant của shell đang chạy). Phần được gộp (mỗi chương trình con chỉ dùng **một lần**, lặp lại sẽ hỏi lại): chỉ áp dụng cho `bash -c` thuần (không có cờ rcfile/interactive hoặc tham số thừa) và chương trình bên trong với **đúng từng tham số**, trong **cùng thư mục** và cùng biến chọn đích (`HOME`, `XDG_CONFIG_HOME`, `BASH_ENV`, `TF_WORKSPACE`, `TF_VAR_*`, `KUBECONFIG`/`KUBE_*`, `AWS_*`, `AZURE_*`, `VAULT_*`, `PULUMI_*`, `DOCKER_*`, `PG*`, `GH_*`/`GITHUB_TOKEN`, `npm_config_*`/`NPM_CONFIG_*`, `YARN_*`, `BUN_CONFIG_*`, `DATABASE_URL`, `NPM_TOKEN`, `NODE_AUTH_TOKEN`…; chỉ gửi mã băm SHA-256). Dòng đã duyệt tự đổi ngữ cảnh (`cd`/`pushd`, `declare`/`read`/`printf -v`/`set -a`, gán biến đích hoặc `PATH`, `env -i`/`-u`/`-C`, `sudo`; `set -euo pipefail` không tính) không tự cho qua lệnh trần bên trong. Nếu shell có cờ hoặc tham số ngoài `-c` thuần (`--rcfile`, `-i`…), thẻ duyệt hiện đủ toàn bộ lệnh.

**Lệnh phá hủy hoặc phát hành ra ngoài worktree** (`src/policy/destructive-command.ts`) luôn cần duyệt:

- Hạ tầng: `terraform`/`tofu`/`terragrunt` `apply`, `destroy`; `kubectl delete`, `drain`; `helm uninstall`; `docker compose down -v`, `docker … prune`, `docker volume rm`.
- Database (`psql`, `sqlite3`, `mysql`, `duckdb`, `wrangler d1`…): `DROP` (gồm `PROCEDURE`, `OWNED BY`, `TABLESPACE`), `TRUNCATE`, `DELETE` không có `WHERE`, `dropdb`; `wrangler delete`, `d1 delete`, `r2 bucket delete`, `r2 bucket notification delete`, `r2 bucket domain remove`, `kv key delete`, `secret delete`, `vectorize delete-vectors`… (chỉ `wrangler delete --dry-run` được chạy thẳng).
- Phát hành & GitHub: `npm`/`pnpm`/`yarn`/`bun publish`; `gh pr merge`, `gh repo delete`, `gh release delete`, `gh api -X DELETE`.
- Chạy thử không hỏi: `kubectl delete|drain --dry-run=client|server`, `npm`/`pnpm`/`bun publish --dry-run`.

Cổng đọc lệnh theo cú pháp shell (cờ đứng trước, `&&`, `;`, pipe, heredoc, `${VAR}`, `$'…'`, `(( … ))`, `bash -c`, `docker exec`, `npm exec`, `pnpm terraform …`, `env -S`, `flock -c`, `su -c`, `runuser`, `chroot`, `systemd-run`, `unbuffer`, `find -exec`…), nên `grep "DROP TABLE" src`, `terraform plan`, `kubectl get` hay `SELECT` vẫn chạy thẳng. Với `agy`/`codex`, các chương trình này có shim `PATH` trong `SHIMMED_COMMANDS`.

**Giới hạn còn lại** (đây là lưới an toàn chống nhầm lẫn, không phải sandbox):

- Không đọc nội dung file: `python3 cleanup.py`, `bash deploy.sh`, `make destroy`, `npm run release`, `psql -f drop.sql`, `psql < drop.sql`. Với `agy`/`codex`, chương trình mà script gọi qua `PATH` vẫn gặp shim; thao tác bằng thư viện (`shutil.rmtree`, SDK cloud, driver database) thì không. Với `claude` thì không thấy gì bên trong script.
- Không mở rộng biến hay alias (`$TF destroy`, `npm pub`), không đọc lệnh nằm trong code inline (`python3 -c "subprocess.run([...])"`).
- Chưa nhận diện công cụ khác (`aws`, `gcloud`, `pulumi`, `redis-cli`, `mongosh`, `curl -X DELETE`), các wrapper ngoài danh sách `WRAPPERS`, `gh api graphql` mutation, `kubectl replace --force`, `kubectl apply --prune`, `UPDATE` không `WHERE`, `DELETE … WHERE 1=1`.
- Shim chỉ được tạo cho chương trình đã có trên `PATH` lúc bot khởi động (cài thêm thì restart). `codex` gọi thẳng đường dẫn tuyệt đối, không qua shell, sẽ bỏ qua shim; SQL đẩy vào `stdin` chỉ thấy được khi nằm trong cùng dòng lệnh shell.
- Cổng tắt thì các lệnh trên chỉ hiện thẻ **sau khi đã chạy**.

</details>

---

## Preset phân loại model & tự khớp version mới

Copy `the-core/config/routing.preset.agy-claude.example.json` sang `the-core/config/routing.local.json` (các nhóm `claude-*` và `codex` mặc định tắt; `setup` bật `claude-*` khi bạn chọn Claude, còn nếu tự copy thì đổi `"disabled"` sang `false`). Bảng bậc tải nằm ở [README của the Core](https://github.com/Lier6/The-Core/blob/main/README.vi.md#preset-định-tuyến-sẵn).

- **Tự chia việc theo quota:** khi bật cả `agy` và `claude`, bot đọc quota còn lại của hai bên (làm mới ngầm mỗi 5 phút, không làm chậm task) và gửi cho core. Quota tuần được tính theo ngày reset: phần sắp hết hạn được dùng trước. Project để `auto` sẽ nghiêng về CLI hợp việc và còn dư quota hơn; CLI còn dưới 20% bị xếp cuối. Chọn CLI cố định cho project thì lựa chọn đó vẫn được ưu tiên.
- **Tự khớp version mới:** khi đã có tên họ model trong `config/routing.local.json`, **the Assistant** (`src/adapters/agy-model-resolver.ts`) tự khớp version mới từ `agy models`; alias `opus`/`sonnet`/`haiku` cũng tự bám bản mới nhất.

---

## Skill chung và skill theo project

| Loại | Thư mục | Ai nạp |
| --- | --- | --- |
| Skill riêng do bot cài | `project-skills/<project id>/`, nằm cạnh thư mục skill chung, ngoài repo | chỉ project đó, kể cả khi chạy trong worktree |
| Skill riêng có sẵn trong repo | `<project>/skills/<tên>/SKILL.md` | chỉ project đó |
| Skill chung | `THE_ASSISTANT_SKILLS_DIR` (mặc định `~/.the-assistant/skills`), `~/.gemini/config/skills`, plugin đang bật | mọi project |

- Trùng tên thì skill riêng được dùng trước skill chung, theo thứ tự trong bảng. Skill đã cài từ trước vẫn là skill chung.
- **Không tràn prompt:** danh sách skill chỉ dùng phần còn trống (tối đa 2.800 ký tự). Thiếu chỗ thì bỏ mô tả skill chung, rồi mọi mô tả, sau đó mới ghi `+N more`.
- **Đề xuất skill** thuộc project nơi task đã chạy, không đoán theo từ khoá. Thẻ duyệt gửi vào kênh của project đó: nút chính **Cài cho project này**, nút phụ **Cài chung mọi project**. Chưa rõ project thì thẻ vào forum `skill` và chỉ có **Cài chung**.
- `/skills audit` báo skill trùng hoặc nên chuyển về project, không xoá hay chuyển gì.

---

## Radar theo project

Radar tìm repo theo từng project đã gắn kênh, lịch tự quét mặc định **bật** (3 ngày một lần), nhưng project chỉ được quét sau khi bạn duyệt hồ sơ.

1. Trong kênh project, chạy `/radar profile`. Bot đọc `README.md` và `package.json` tại máy rồi đề xuất chủ đề (kèm phần README liên quan), từ khoá và thứ cần tránh. Đoán chưa đúng thì tự chọn tối đa 3 chủ đề: `/radar profile topics:3d-printing,openscad`.
2. Bấm **Duyệt và bật**, **Chỉ duyệt** hoặc **Bỏ**. Chưa duyệt thì không quét.
3. `/radar enable` / `/radar disable` bật tắt từng project. `/radar scan` trong kênh project quét ngay project đó (`dry_run:true` để xem thử; `limit`, `days` chỉ dùng cho quét chung).

- **Riêng tư:** chỉ các chủ đề đã duyệt (tối đa 3) được gửi lên GitHub. Từ trùng hoặc chứa tên project, package hay thư mục bị chặn (tên dưới 4 ký tự: chặn khi là một đoạn của từ, như `k7q` trong `k7q-server`). Đề xuất chỉ lấy từ danh sách công nghệ phổ biến và `keywords` của `package.json`, nên hãy đọc kỹ trước khi duyệt.
- **Giới hạn:** mỗi lần quét tìm tối đa 3 chủ đề (mỗi chủ đề thêm tối đa 2 trang khi trang đầu không đủ repo mới và khớp), đọc 5 README và đăng 2 thẻ. Repo đã có thẻ (kể cả đã từ chối) bị bỏ; repo không khớp chủ đề nào, hoặc khớp dưới 2 từ, được bỏ qua 30 ngày hoặc đến khi duyệt hồ sơ mới. Không có repo đáng xem thì không gửi gì.
- **Xếp hạng:** repo khớp nhiều chủ đề/từ khoá hơn được chọn trước, sau đó mới tới sao và độ mới. Repo dính từ cần tránh bị loại trước khi chọn. Từ khoá chỉ dùng tại máy.
- **An toàn:** repo có dấu hiệu lừa AI, lộ secret hoặc lệnh nguy hiểm bị loại. Riêng repo từ 1.000 sao mà chỉ có lệnh cài `curl https://... | sh` thông thường vẫn được đăng kèm cảnh báo.
- **Thẻ:** đăng vào forum của project (hoặc chính kênh đó nếu không phải forum), ghi repo giúp được phần nào, giấy phép, ngày cập nhật cuối và nguồn gốc (chủ repo là tổ chức hay cá nhân, ngày tạo). Repo tối đa 90 ngày tuổi mà trung bình từ 100 sao/ngày bị ghi cảnh báo; đây là ước lượng. Thiếu dữ liệu thì ghi `Chưa rõ`. Chat trong thread thẻ luôn chỉ đọc.
- **Ngôn ngữ:** repo viết bằng ngôn ngữ nào cũng được xét. Thẻ hiện theo ngôn ngữ Discord của bạn, hoặc theo `THE_ASSISTANT_RADAR_LANG` nếu có đặt; một lượt gọi model nhẹ dịch phần tóm tắt trước khi đăng (lỗi thì giữ bản gốc). Nhãn trên thẻ có tiếng Việt và tiếng Anh.
- **Lịch:** project đã duyệt và bật được tự quét theo chu kỳ `THE_ASSISTANT_RADAR_INTERVAL_HOURS` (mặc định 72), mỗi tick một project đến hạn. Đặt `THE_ASSISTANT_RADAR_ENABLED=false` để tắt lịch. Lỗi thì thử lại sau 24 giờ.
- `/radar scan` ngoài kênh project, hoặc có `topic`, vẫn quét chung theo `radar.*.json` và đăng vào forum `radar`. Lịch quét chung tự động đã bỏ.

---

## Đọc video

Tùy chọn, chỉ cho Linux. Chạy một lần:

```bash
sudo bash ~/apps/the-assistant/deploy/install-video-tools.sh
```

Rồi bật lại bot: `systemctl --user restart the-assistant`, hoặc `sudo systemctl restart the-assistant` với dịch vụ hệ thống.

- **Công cụ:** ffmpeg, yt-dlp, sherpa-onnx và các model giọng nói, khoảng 2,4 GB trong `/opt/video-tools`. File tải về được kiểm tra SHA-256 và chạy thử trước khi thay bản cũ. Timer `video-tools-update` cập nhật ffmpeg và yt-dlp mỗi tuần vì các trang video hay thay đổi.
- **AI thấy gì:** tối đa 36 khung hình ghép thành 4 tấm ảnh (dày nhất 2 khung/giây), video trên 30 phút thì 72 khung trong 8 tấm; thêm 3 ảnh lớn ở đầu, giữa, cuối và lời thoại kèm mốc thời gian. AI không thấy từng khoảnh khắc giữa các khung hình.
- **Lời thoại:** lấy phụ đề của video nếu có. Không có phụ đề thì bot tự nghe trên máy (chỉ x86_64): dò ngôn ngữ cho từng đoạn 10 phút rồi chọn model hợp nhất. Tiếng Việt, Anh, Pháp, Đức, Nga và hơn 20 tiếng châu Âu khác, Trung, Nhật, Hàn chạy nhanh (khoảng 1/8 độ dài video trên CPU 4 nhân đời cũ); các tiếng còn lại dùng model Qwen, chậm hơn nhiều (hơn nửa độ dài video). Lời thoại tự nhận dạng có thể sai, nhất là tên riêng. Đoạn lẫn nhiều thứ tiếng được chia thành khúc 2 phút; trong mỗi khúc bot chỉ nghe theo tiếng chính.
- **Giới hạn:** tối đa 2 link mỗi tin, video dài tối đa 4 giờ, tải về tối đa 3 GB. Link share Facebook chuyển hướng tới bài nhóm (`/groups/<nhóm>/permalink/<id>` hoặc `/posts/<id>`) vẫn được theo dõi, còn trang đăng nhập và tên miền lạ vẫn bị chặn. Không đọc được video đang phát trực tiếp hoặc video riêng tư; khi chưa cấu hình cookie, video đòi đăng nhập sẽ báo rõ cần đăng nhập. Khi đọc link thất bại, bot báo rõ công cụ `ffmpeg`/`yt-dlp` đã có sẵn kèm lý do lỗi thực tế.
- **Cookie tài khoản Facebook phụ (tùy chọn, mặc định tắt):** đặt `THE_ASSISTANT_FACEBOOK_COOKIES` trỏ tới file `cookies.txt` định dạng Netscape (cài bằng `sudo bash deploy/set-facebook-cookies.sh <file>` để chỉ giữ dòng `facebook.com` và đặt tại `/etc/the-assistant/facebook-cookies.txt` với quyền `root:the-assistant 640`). Bot luôn thử không cookie trước, chỉ dùng cookie khi Facebook đòi đăng nhập (không dùng cho YouTube/TikTok). `yt-dlp` nhận bản tạm quyền `0600` trong thư mục tạm riêng ngoài `.videos`; `page.info.json` cũng nằm trong thư mục tạm đó và bị xóa ngay khi xong (kể cả lúc lỗi), nên cookie không nằm lại trong `.videos`, log, prompt hay Discord. Cookie hết hạn hoặc tài khoản không ở trong nhóm sẽ báo lỗi rõ ràng.
- **Video dài tải trước, đọc sau:** với video trên 10 phút, bot mở thread ngay, báo tiến độ trong đó và vẫn nhận việc khác trong lúc đọc, đọc xong thì tự trả lời. Bot khởi động lại giữa chừng thì làm tiếp từ đoạn dang dở.
- **Kho video:** video, ảnh và lời thoại được giữ lại hẳn trong `.videos` của thư mục làm việc (hoặc `THE_ASSISTANT_VIDEO_LIBRARY_DIR`; nếu thư mục làm việc nằm trong một repo git thì giữ cạnh file đính kèm của bot), nên hỏi tiếp hay gửi lại cùng link không phải tải lại. Bot không tự xóa; khi ổ còn dưới 20 GB thì bot ngừng nhận video mới. Muốn dọn, xóa thư mục con `link-…` hoặc `file-…`.
- **Riêng tư:** video được xử lý trên máy, không gửi cho dịch vụ nhận dạng nào; các tấm ảnh và lời thoại được CLI AI của bạn đọc như file đính kèm khác. Trong thread đã có video, AI mở được cả kho video.
- **Link trong code** (giữa dấu `` ` ``) không bị mở. Tin gửi sau trong cùng thread chờ video ngắn đọc xong.

---

## Log hoạt động

Mọi việc bot làm đều ra log hệ thống, mỗi việc một dòng JSON (`ts`, `level`, `eventType`, `message`, có thể kèm `runId`). Secret, token của Discord và chữ ký link review được che; nội dung dài bị cắt ngắn.

| `eventType` | Ghi gì |
| --- | --- |
| `owner_message`, `owner_command`, `owner_button`, `owner_approval`, `owner_proposal`, `owner_stop` | bạn yêu cầu gì; dòng `…_done` / `…_failed` là kết quả |
| `task_status`, `run_status`, `run_result` | task đổi trạng thái và vì sao; lượt chạy sửa file nào, chạy lệnh gì, test ra sao |
| `task_step` | từng bước CLI làm, kèm lệnh hoặc tên file |
| `program_run` | chương trình bot chạy (CLI, core, git…): mã thoát, thời gian |
| `discord_call` | tin nhắn, thẻ bot gửi hoặc sửa và kết quả; cuộc gọi lỗi |
| `approval`, `proposal`, `worktree`, `project`, `thread`, `state`, `model_cooldown`, `lesson_project`, `memory_file` | thẻ duyệt, đề xuất, worktree, cài đặt, phiên, model tạm nghỉ, bài học, file ghi nhớ |

```bash
journalctl --user -u the-assistant --since today -o cat
journalctl --user -u the-assistant -o cat | grep task_1a2b3c            # một task từ đầu đến cuối
journalctl --user -u the-assistant -f -o cat | grep -E 'owner_|task_status'  # theo dõi trực tiếp
```

Bỏ `--user` với dịch vụ hệ thống. Nội dung CLI in ra không nằm trong log. Tin nhắn ở kênh bot không phục vụ cũng không được ghi.

## Dùng với VS Code và terminal

- Mở repo trong VS Code -> **Terminal -> Run Task**: `setup`, `check env`, `status`, `worktrees`, `test` (`.vscode/tasks.json`, đọc env ở `~/.config/the-assistant/the-assistant.env`).
- Đặt `THE_ASSISTANT_VSCODE_SSH_HOST` để trang review và `worktree list` có link mở đúng worktree (`local`, hoặc host Remote-SSH).
- Terminal: `run --prompt "..."` (chỉ `plan`) in luôn câu trả lời của AI.

---

## Tham khảo kỹ thuật cho lập trình viên

- **Runtime:** Node.js `>=24` (`node:sqlite`, TypeScript strip-types, `WebSocket` native, **0 npm dependency**).
- **Entrypoint:** `bin/the-assistant.ts` (`setup`, `check-env`, `status`, `recall`, `run --dry-run`, `worktree`, `cooldown clear`, `register-commands --dry-run`, `smoke-hitl`, `start`).
- **Repo đi kèm:** **the Core** (`bin/the-core.ts`), giao tiếp hoàn toàn qua CLI `--json`.
- **Lưu ý `.env`:** `bin/the-assistant.ts` không tự nạp `.env`; khi chạy tay hãy truyền `node --env-file=/duong/dan/the-assistant.env bin/the-assistant.ts ...`, còn khi chạy systemd thì dùng `EnvironmentFile=` trong `deploy/systemd/the-assistant.service`.
- **Phiên của thread:** mỗi thread giữ một phiên riêng cho từng CLI. Dù bot tự chọn hay bạn ghim model cho một lượt, CLI nào chạy thì nối tiếp phiên của CLI đó; CLI mới vào thread nhận đủ ngữ cảnh và các lượt trước. Phiên cũ không còn (worktree đã dọn, CLI đã xóa) thì bot mở phiên mới ngay trong lượt đó.
- **Lịch sử thread & Claude:** khi được phép sửa, route Opus lập kế hoạch rồi giao Sonnet/Haiku thi công (trừ khi ghim `strict`/`split:single`). Lượt mới trong thread kèm tối đa 8 lượt gần nhất / 8000 ký tự dưới dạng dữ liệu không tin cậy. Mỗi lượt còn kèm một dòng `Result:` dạng JSON (kết quả test, file đã sửa, lệnh, việc còn lại), vị trí diff và nội dung auto-review, nên chỉ cần nhắn `fix` trong thread là bot biết phải sửa gì.
- **Kiểm thử:** `npm test` chạy toàn bộ (`node:test`). Khi đang sửa một mảng, chạy nhanh `npm run test:radar`, `test:discord` hoặc `test:policy`; trước khi commit vẫn chạy `npm test`.
- **Chạy thử bot trên máy:** `node .claude/skills/run-the-assistant/driver.mjs --smoke` bật bot thật với Discord giả và agent giả trong thư mục tạm, không cần token và không chạm bot đang chạy. Cách gõ lệnh cho bot: [`SKILL.md`](../.claude/skills/run-the-assistant/SKILL.md).

<details>
<summary><b>Module (`src/`)</b></summary>

| Module | Vai trò |
| --- | --- |
| `src/store/` | trạng thái SQLite (WAL) cho run, handoff, phê duyệt, session theo từng CLI, worktree và log đã che secret |
| `src/policy/` | Safety Gate fail-closed (`AUTO_APPROVE` hoặc `HITL_REQUIRED` với secret, git phá hoại, xóa file, lệnh đặc quyền, lỗi lặp lại, handoff không hợp lệ). Một lệnh chỉ đọc `systemctl is-active\|is-enabled\|show` hoặc một lần dọn đúng đường dẫn `/tmp/agy-*` không tạo thẻ duyệt |
| `src/adapters/` | `CoreCliAdapter`, `AgyCliAdapter` (`stream-json` / `acp`), và opt-in `ClaudeCodeCliAdapter`, `CodexCliAdapter` |
| `src/discord/` | Gateway WebSocket chỉ kết nối ra ngoài, slash command song ngữ EN/VI, tách khối lệnh dễ copy trên điện thoại, thẻ Embed và allowlist `DISCORD_ALLOWED_USER_IDS` |
| `src/context/` | ngữ cảnh prompt, bộ nhớ và hồ sơ cá nhân, cài skill và theo dõi hiệu quả |
| `src/media/` | đọc video: tìm link, tải, cắt khung hình, phụ đề và nhận dạng giọng nói |
| `src/fleet/` | theo dõi máy Tailscale (tùy chọn, chỉ đọc) |
| `src/review/` | trang review diff, GitHub webhook và auto-review (tùy chọn) |
| `src/orchestrator/` | hàng đợi song song có khóa thread/thư mục, `nl-intent.ts` phân tích ý định 0-token, định tuyến tải 3 giai đoạn + đổi model khi hết quota + chia pha `Architect -> Worker`, worktree manager, `skill-proposals.ts`, `hot-repo-proposals.ts` |

</details>
