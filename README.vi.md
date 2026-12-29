**Tiếng Việt** | [English](./README.md)

# the Assistant

**Bảng điều khiển từ xa trên Discord dành cho trợ lý AI lập trình** — chạy ngay trên máy tính, homelab hoặc VPS nhỏ của riêng bạn với **0 thư viện npm bên ngoài** (Node.js 24+).

> **Hiểu nhanh trong 30 giây:** Hãy tưởng tượng bạn nhắn vào kênh Discord riêng trên điện thoại: *"Sửa giúp lỗi này"*, *"Kiểm tra sao máy vừa khởi động lại"*, hay *"Tóm tắt dự án này"*. **the Assistant** nhận tin, nhờ **the Core** chọn model AI phù hợp và lục lại bài học cũ, rồi cho AI làm việc đúng trong thư mục cho phép. Khi kết quả có dấu hiệu rủi ro, bot **dừng lại hỏi bạn bằng nút Approve / Reject**.

> **An toàn mặc định:** project mới bắt đầu ở `plan` (chỉ đọc). Khi chuyển sang `turbo`: repo git được sửa trong **git worktree riêng** (không đụng checkout chính), và lệnh nguy hiểm phải được duyệt **trước khi chạy** ([giới hạn](#chạy-song-song-duyệt-trước-và-review-diff)).

![Cách the Assistant và the Core phối hợp với nhau](./docs/images/architecture.svg)

---

## Bắt đầu nhanh

Cần Node.js 24+, Git, ít nhất một AI CLI đã đăng nhập (`agy`, `claude` hoặc `codex`, tùy bạn chọn) và server Discord riêng. Hướng dẫn đầy đủ kèm hình: [`docs/SETUP.vi.md`](./docs/SETUP.vi.md) · [English](./docs/SETUP.md).

1. **Clone** 2 repo vào `~/apps` (không clone vào `/opt`, không `sudo git clone`): [SETUP bước 1](./docs/SETUP.vi.md#bước-1--clone-2-repo-vào-thư-mục-cá-nhân-apps).
2. **Cấu hình** bằng 1 lệnh (`cd ~/apps/the-assistant && node bin/the-assistant.ts setup`): hỏi 5 giá trị Discord (Enter để bỏ qua) và AI CLI muốn dùng, tự điền đường dẫn, copy [preset định tuyến](#preset-phân-loại-model--tự-khớp-version-mới) và rebuild chỉ mục memory. Không ghi đè file đã có.
3. **Tạo bot Discord**, dán 5 giá trị vào file env và chạy thử: [SETUP bước 3–4](./docs/SETUP.vi.md#bước-3--tạo-bot-discord-và-dán-5-giá-trị).
4. **Chạy nền 24/7** trên Linux `systemd` (test staging, backup, sync runtime `/opt`, tự rollback nếu lỗi):

```bash
sudo bash ~/apps/the-assistant/deploy/install-linux.sh
```

**Kiểm tra trước khi deploy:**

- [ ] Đã bật **Message Content Intent** cho bot.
- [ ] Đã đăng nhập AI CLI bạn bật cho user service `the-assistant` (xem [SETUP](./docs/SETUP.vi.md)).
- [ ] Đã biết project mới bắt đầu ở `plan` chỉ đọc; muốn AI sửa file thì `/project config` đổi sang `turbo` (ở `plan`, `/run workflow:goal` cũng chỉ lập kế hoạch).
- [ ] Đã biết ở `turbo`, thay đổi nằm trên nhánh worktree và cần merge; file chưa commit ở checkout chính không có trong worktree.

Token sai hoặc thiếu intent thì service dừng (mã `78`).

---

## Nó giúp bạn làm được gì?

- **Giao việc từ điện thoại:** nhắn trong thread Discord, xem thẻ tiến độ trực tiếp, nhận `@mention` đẩy khi agent chờ duyệt hoặc hỏi lại, dừng/đổi hướng bất cứ lúc nào.
- **Cảnh báo việc nguy hiểm:** khi lượt chạy dính tới xóa file, đẩy code, file `.env` hay lệnh quản trị, bước tiếp theo phải chờ **Approve**, **Reject**, hoặc **Pause**. Chỉ User ID Discord của bạn điều khiển được bot.
- **Tiết kiệm quota AI:** đi cùng **the Core**, câu dễ sang model nhẹ, việc khó sang model mạnh (hoặc *lập kế hoạch trước -> thi công sau*), hết quota thì tự chuyển model.
- **Càng dùng càng hiểu việc:** ghi chú cá nhân tách riêng với bài học từng dự án, skill mới phải chờ bạn duyệt.
- **Nhẹ và riêng tư:** Node.js 24 với **0 gói npm**, chỉ kết nối *ra ngoài* tới Discord (không mở port, trừ khi bạn tự bật webhook GitHub), dùng tài khoản `agy` / `claude` / `codex` của bạn.
- **Rule Discord tiện cho điện thoại (`config/SOUL.example.md`):** tách khối lệnh bằng `---------`, gửi ảnh, video và mọi loại file trong workspace (chặn file chứa khóa hoặc mật khẩu), 1 dòng Context & Quota Guard cuối mỗi câu trả lời.

---

## Chạy song song, duyệt trước và review diff

| Tính năng | Mặc định | Bật / chỉnh bằng |
| --- | --- | --- |
| Chạy song song | 2 slot | `THE_ASSISTANT_MAX_CONCURRENT_TASKS=1..8` |
| Turbo chạy trong git worktree (nếu là repo git) | **bật** | tắt: `THE_ASSISTANT_TURBO_REQUIRE_WORKTREE=false` |
| Duyệt lệnh nguy hiểm **trước khi chạy** | **bật** (`all`) | `THE_ASSISTANT_PREEXEC_GATE=off` hoặc `claude,agy,codex` |
| Link "Mở trong VS Code" | tắt | `THE_ASSISTANT_VSCODE_SSH_HOST=local` hoặc tên host SSH |
| Trang review diff, comment theo dòng | tắt | `THE_ASSISTANT_REVIEW_PORT` (kèm `_HOST`, `_URL`) |
| Nút Merge / Tạo PR trên trang review | tắt | `THE_ASSISTANT_REVIEW_ALLOW_PUBLISH=true` |
| Model review lại diff (chỉ đọc; ưu tiên Claude, tự chuyển sang CLI khác đang bật khi hết quota/giới hạn) | tắt | `THE_ASSISTANT_AUTO_REVIEW=true` |
| Nhận issue/PR từ GitHub (chỉ phân tích) | tắt | `THE_ASSISTANT_GITHUB_SECRET`, `_GITHUB_REPOS`, `_GITHUB_LABEL` |
| Đưa lỗi CI và comment PR về thread để agent sửa | tắt | `THE_ASSISTANT_GITHUB_FOLLOWUP=true` (cần webhook ở dòng trên) |
| Chạy ngay phản hồi từ trang review và GitHub, không hỏi trước | tắt | `THE_ASSISTANT_FEEDBACK_AUTORUN=true` |
| CLI tự khai báo | tắt | `THE_ASSISTANT_CLI_ADAPTERS=<file JSON>` |
| Tự chạy lại khi quota reset | **bật**, chờ tối đa 6 giờ | `THE_ASSISTANT_QUOTA_RESUME_MAX_HOURS=0..168` (`0` = tắt) |
| Gửi file quá lớn qua Google Drive | tắt | `THE_ASSISTANT_DRIVE_REMOTE=gdrive:Thư-mục` (cần `rclone` đã đăng nhập; link chỉ tài khoản của bạn mở được) |
| Dọn memory định kỳ | tắt | `THE_ASSISTANT_MEMORY_MAINTENANCE_HOURS` (cần triển khai core trước); hoàn tác bằng `/memory maintain action:undo` |

- **Worktree & song song:** worktree mặc định ở `<THE_ASSISTANT_WORKDIR>/.worktrees` (bỏ qua nếu workdir nằm trong repo git chưa đặt `WORKTREE_ROOT` hoặc repo chưa có commit). Cùng thread/thư mục chạy tuần tự; riêng `harness:all` (`discord:fanout`) và subtask `workflow:decompose` (`discord:subtask`) dùng worktree riêng chạy song song tối đa `THE_ASSISTANT_MAX_CONCURRENT_TASKS`.
- **Hết quota:** khi mọi model đều hết lượt, task quay lại hàng chờ và tự chạy khi quota reset (tối đa 3 lần, còn sau khi restart bot, bấm Stop để hủy). Task `turbo` đã bắt đầu chạy thì không tự chạy lại, tránh lặp thay đổi.
- **Lỗi CI & comment PR:** khi branch do bot tạo bị CI fail, hoặc người có quyền trên repo (owner, member, collaborator) comment vào PR, bot gom các phản hồi trong 20 giây thành một thẻ trong thread cũ, có nút **Chạy sửa** / **Bỏ qua**. Comment gửi từ trang review cũng hiện thẻ này; chưa bấm thì chưa chạy gì. Agent được dặn không tự push; xem lại rồi bấm **Tạo PR** để cập nhật PR. Webhook GitHub cần các event `Workflow runs`, `Pull requests`, `Pull request reviews`, `Pull request review comments`, `Issue comments`, và một địa chỉ GitHub gọi vào được tới `/github` (ví dụ Tailscale Funnel chỉ mở đường dẫn này). Có `gh` đã đăng nhập thì log lỗi được gửi kèm.
- **Review ở mọi thư mục:** task sửa file ở checkout chính, ở thư mục cha không phải git, hay ở repo khác trong workspace đều có link diff (chỉ xem) và auto-review. Bot so các repo nằm trong hoặc ngay dưới thư mục được phép, trước và sau khi chạy: commit mới ở mọi branch và file chưa commit. Thư mục `ten` có thể để git ở `.git-ten` ngay bên cạnh thay cho `.git` bên trong. Link này mất khi restart bot.
- **Thông báo & review:** bot `@mention` User ID khi chờ duyệt (HITL, pre-exec, `decompose`, hoặc `grill`) và tự đóng nút duyệt cũ khi hết giờ/hủy. Merge/PR bị từ chối khi còn task dùng cùng thread hoặc repo; ai có link review đều xem/comment được; tạo PR cần `git push` + `gh`.

<details>
<summary><b>Bật webhook GitHub (lỗi CI, comment PR, issue)</b></summary>

1. Cài [`gh`](https://cli.github.com) và đăng nhập bằng đúng tài khoản chạy bot. Fine-grained token chỉ cần **Pull requests: Read and write**, **Contents: Read**, **Actions: Read** trên các repo cần dùng; agent chạy cùng tài khoản cũng dùng được token này.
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
- Gộp cảnh báo trùng trong 15 giây khi lệnh bọc đã được duyệt.

</details>

---

## Dùng với VS Code và terminal

- Mở repo trong VS Code -> **Terminal -> Run Task**: `setup`, `check env`, `status`, `worktrees`, `test` (`.vscode/tasks.json`, đọc env ở `~/.config/the-assistant/the-assistant.env`).
- Đặt `THE_ASSISTANT_VSCODE_SSH_HOST` để trang review và `worktree list` có link mở đúng worktree (`local`, hoặc host Remote-SSH).
- Terminal: `run --prompt "..."` (chỉ `plan`) in luôn câu trả lời của AI.

---

## 15 lệnh Discord Slash

**Trò chuyện & Giao việc**

| Lệnh | Tác dụng |
| --- | --- |
| `/help [topic]` | hướng dẫn nhanh toàn bộ lệnh (chỉ mình bạn thấy). |
| `/run prompt [workflow:plan\|grill\|goal\|decompose] [workdir] [isolation] [harness] [tier] [split]` | xếp hàng tác vụ mới (`plan` chỉ đọc an toàn, `grill` hỏi chốt yêu cầu trước, `goal` tự chủ triển khai, `decompose` chia việc lớn thành 2–6 subtask độc lập kèm nút **Chạy song song**). Tự tạo thread mới trong kênh đã gắn project (hoặc dùng lại thread hiện tại), gửi đầy đủ `reply` vào thread và gỡ nút `Stop` khi hoàn tất. |
| `/stop` | dừng ngay tác vụ đang chạy. |
| `/compact [focus]` | tóm tắt thread dài thành bản ghi ngắn rồi mở phiên mới cho nhẹ quota. |
| `/new` | xóa phiên hội thoại hiện tại để bắt đầu mới hoàn toàn. |

**Chọn Model & Định tuyến**

| Lệnh | Tác dụng |
| --- | --- |
| `/model [test]` | mở bảng điều khiển tương tác gồm dropdown **Model**, **CLI**, **Bậc tải**, **Chia pha** và các nút **Về Tự động**, **Linh hoạt / Khóa cứng**, **Ưu tiên Bậc tải / Năng lực**, xem ma trận định tuyến. Dùng `/model test:<nội dung>` để chạy thử 0-token. |

**Dự án & Nhánh làm việc**

| Lệnh | Tác dụng |
| --- | --- |
| `/project <config\|bind\|forum\|kanban>` | chỉnh cấu hình dự án (`mode`, `isolation`, `busy`), gắn kênh (`bind`), tạo forum (`forum`), hoặc xem bảng Kanban (`kanban`). |
| `/worktree <list\|inspect\|cleanup\|remove\|prune>` | xem và dọn các nhánh git worktree cô lập. |

**Ghi nhớ & Tự học**

| Lệnh | Tác dụng |
| --- | --- |
| `/learn [focus]` | rút trích ghi chú cá nhân, thói quen và bài học kỹ thuật từ thread thành thẻ bấm duyệt trước khi lưu. |
| `/memory <view\|add\|edit\|find\|profile\|maintain>` | quản lý `MEMORY.md`, tìm hội thoại cũ (`find`), hồ sơ `USER.md` (`profile`), và bảo trì bài học của **the Core** (`maintain`). |
| `/skills <list\|candidates\|propose\|review\|preview\|decide>` | xem và duyệt các hướng dẫn kỹ năng (skill) tái sử dụng. |
| `/radar <status\|scan\|list\|reset\|cleanup>` | tính năng tùy chọn khảo sát chỉ-đọc các repo mã nguồn mở hữu ích. |

**Giám sát**

| Lệnh | Tác dụng |
| --- | --- |
| `/status` | xem tác vụ đang chạy, hàng chờ, thẻ HITL đang mở, cooldown và cấu hình dự án (kèm nút Tạm dừng / Tiếp tục). |
| `/usage [scope:limit\|project\|tasks] [period:all\|7d\|24h] [target:current\|all]` | xem thanh quota AI còn lại, đếm ngược reset và tỷ trọng dùng theo từng dự án; `scope:tasks` xem tỉ lệ xong, số lượt sửa và thời gian (usage Claude được tách riêng với quota `agy`). |
| `/fleet [node]` | xem sức khỏe các máy cá nhân qua Tailscale (tùy chọn, chỉ đọc). |

<details>
<summary><b>Ra lệnh tự nhiên (không cần gõ slash)</b></summary>

Trong kênh hoặc thread đã gắn project, bạn có thể nhắn tiếng Việt (có/không dấu) hoặc tiếng Anh tự nhiên thay vì nhớ cú pháp slash:

- **Đổi model/CLI/chế độ cho 1 lượt** (đầu câu có dấu phẩy/hai chấm/khoảng trắng, kèm `để`, hoặc cuối câu/ngoặc đơn):
  - `xài opus cho prompt này, ...` / `xài opus đọc 4 repo` → `claude • opus` (`high`)
  - `xài claude ...` / `xài claude review code này` → CLI `claude` (`auto`, không rò model ghim cũ của project; **Haiku chỉ chạy việc Opus giao**, gọi trực tiếp `xài haiku` sẽ tự nâng lên Sonnet bậc `low` kèm ghi chú)
  - `xài orchestrator neon ...` / `xài orchestrator carbon ...` / `neon high` / `carbon` / `helium` / `agy` / `codex`
  - Kết hợp modifier: `xài opus + worktree + chỉ đọc + bậc medium, ...`, `grill`, `goal`, `decompose` / `chia nhỏ` / `song song`, `chia 2 pha`, `1 lượt`.
- **Gọi nhanh lệnh slash bằng lời** (tin đơn, không kèm ảnh): `nén thread` (hỗ trợ `tập trung vào ...`), `lưu bài học`, `phiên mới`, `dừng lại`, `xem trạng thái`, `xem quota`, `mở bảng model`, `hướng dẫn`.
- **Đổi cấu hình project lâu dài:** `đổi mặc định sang claude|agy|codex|auto`, `ghim <model>` (`ghim haiku` bị từ chối), `gỡ ghim`, `quay về auto`, `đổi bậc mặc định sang ...`, `đổi chia pha sang ...`.
- **Chống hiểu nhầm:** Chỉ thị ở cuối câu phải đứng sau dấu câu, trong ngoặc, hoặc có `cho prompt này`; câu phủ định (`review repo, không dùng claude`) bị bỏ qua. Các câu hỏi/so sánh (`tại sao opus tốn nhiều tiền?`, `xài claude hay neon tốt hơn?`) không tự kích hoạt override.

</details>

---

## Giới hạn

- **Không phải trình soạn code:** bạn xem tóm tắt, tiến độ và diff qua Discord.
- **Tự chuẩn bị tài khoản AI:** miễn phí (MIT) nhưng không kèm credit AI.
- **Dành cho 1 người hoặc nhóm nhỏ:** dùng file cục bộ + SQLite, không phải dịch vụ cloud đa công ty.
- **Bộ tự chọn model đoán** độ khó theo câu chữ; mở `/model` để chọn tay.
- **Bộ nhớ cần dọn nhẹ** thỉnh thoảng.

---

## Preset phân loại model & tự khớp version mới

Copy `the-core/config/routing.preset.agy-claude.example.json` sang `the-core/config/routing.local.json` (các nhóm `claude-*` mặc định `disabled: true`, đổi sang `false` khi bật `CLAUDE_CLI_ENABLED=true`). Bảng bậc tải nằm ở [README của the Core](https://github.com/Lier6/The-Core/blob/main/README.vi.md#preset-phân-loại-sẵn-configroutingpresetagy-claudeexamplejson).

> **Tự chia việc theo quota:** khi bật cả `agy` và `claude`, bot đọc quota còn lại của hai bên (làm mới ngầm mỗi 5 phút, không làm chậm task) và gửi cho core. Quota tuần được tính theo ngày reset: phần sắp hết hạn được dùng trước. Project để `auto` sẽ nghiêng về CLI hợp việc và còn dư quota hơn; CLI còn dưới 20% bị xếp cuối. Chọn CLI cố định cho project thì lựa chọn đó vẫn được ưu tiên.

> **Tự khớp version mới:** Khi đã có tên họ model trong `config/routing.local.json`, **the Assistant** (`src/adapters/agy-model-resolver.ts`) tự khớp version mới từ `agy models`; alias `opus`/`sonnet`/`haiku` cũng tự bám bản mới nhất.

---

## Tham khảo kỹ thuật cho lập trình viên

- **Runtime:** Node.js `>=24` (`node:sqlite`, TypeScript strip-types, `WebSocket` native, **0 npm dependency**).
- **Entrypoint:** `bin/the-assistant.ts` (`setup`, `check-env`, `status`, `run --dry-run`, `register-commands --dry-run`, `smoke-hitl`, `start`).
- **Repo đi kèm:** **the Core** (`bin/the-core.ts`), giao tiếp hoàn toàn qua CLI `--json`.
- **Lưu ý `.env`:** `bin/the-assistant.ts` không tự nạp `.env`; khi chạy tay hãy truyền `node --env-file=/duong/dan/the-assistant.env bin/the-assistant.ts ...`, còn khi chạy systemd thì dùng `EnvironmentFile=` trong `deploy/systemd/the-assistant.service`.
- **Lịch sử thread & Claude:** Khi được phép sửa, route Opus lập kế hoạch rồi giao Sonnet/Haiku thi công (trừ khi ghim `strict`/`split:single`). Lượt mới trong thread kèm tối đa 8 lượt gần nhất / 8000 ký tự dưới dạng dữ liệu không tin cậy.
- **Kiểm thử:** `npm test` (`node:test`).

<details>
<summary><b>Module (`src/`)</b></summary>

- `src/store/` — trạng thái SQLite (WAL) cho run, handoff, phê duyệt, session theo từng CLI, worktree và log đã che secret.
- `src/policy/` — Safety Gate fail-closed (`AUTO_APPROVE` hoặc `HITL_REQUIRED` với secret, git phá hoại, xóa file, lệnh đặc quyền, lỗi lặp lại, handoff không hợp lệ). Một lệnh chỉ đọc `systemctl is-active|is-enabled|show` hoặc một lần dọn đúng đường dẫn `/tmp/agy-*` không tạo thẻ duyệt.
- `src/adapters/` — `CoreCliAdapter`, `AgyCliAdapter` (`stream-json` / `acp`), và opt-in `ClaudeCodeCliAdapter`, `CodexCliAdapter`.
- `src/discord/` — Gateway WebSocket chỉ kết nối ra ngoài, slash command song ngữ EN/VI, tách khối lệnh dễ copy trên điện thoại, thẻ Embed và allowlist `DISCORD_ALLOWED_USER_IDS`.
- `src/context/` — ngữ cảnh prompt, bộ nhớ và hồ sơ cá nhân, cài skill và theo dõi hiệu quả.
- `src/fleet/` — theo dõi máy Tailscale (tùy chọn, chỉ đọc).
- `src/review/` — trang review diff, GitHub webhook, auto-review (tùy chọn).
- `src/orchestrator/` — hàng đợi song song có khóa thread/thư mục, `nl-intent.ts` phân tích ý định 0-token, định tuyến tải 3 giai đoạn + đổi model khi hết quota + chia pha `Architect -> Worker`, worktree manager, skill proposals (`skill-proposals.ts`), Hot-Repo Radar (`hot-repo-proposals.ts`).

</details>

## Giấy phép

MIT — xem [LICENSE](./LICENSE).
