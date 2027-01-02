# Reference — the Assistant

[Tiếng Việt](./REFERENCE.vi.md) | **English** · [Back to README](../README.md)

Every feature and setting in detail. `THE_ASSISTANT_*` settings go in the env file (`~/.config/the-assistant/the-assistant.env`, or `/etc/the-assistant/the-assistant.env` for the system service); restart the bot after a change. Run `deploy/…` commands from `~/apps/the-assistant`.

- [Features in detail](#features-in-detail)
- [Discord commands](#discord-commands)
- [Parallel Tasks, Pre-Run Approval and Diff Review](#parallel-tasks-pre-run-approval-and-diff-review)
- [Curated Routing Preset & Auto Version Matching](#curated-routing-preset--auto-version-matching)
- [Shared and Per-Project Skills](#shared-and-per-project-skills)
- [Radar per Project](#radar-per-project)
- [Reading videos](#reading-videos)
- [VS Code and Terminal](#vs-code-and-terminal)
- [Developer & Architecture Reference](#developer--architecture-reference)

---

## Features in detail

- **Control projects from your phone:** send tasks in Discord threads, watch live progress cards, receive `@mention` alerts whenever the agent waits on you, send up to 10 attachments per message (PNG/JPEG/WebP/GIF images up to 10 MB; PDF & Office `.doc`/`.docx`/`.xls`/`.xlsx`/`.ppt`/`.pptx`/`.odt`/`.ods`/`.odp`/`.rtf` up to 20 MB with automatic text sidecar extraction for Office/RTF/UTF-16; text/code `.txt`/`.md`/`.csv`/`.json`… up to 10 MB; sensitive files like `.env`, keys, and credentials are blocked), get images/videos/PDF/Office (incl. `.doc`/`.xls`/`.ppt`/`.odt`/`.rtf`)/`.zip`/3D (2+ `.stl`/`.3mf`/`.obj`/`.step`/`.stp`/`.gcode` files are automatically bundled into a single `.zip`; if Discord rejects the zip as too large and Google Drive is off, the files are resent individually) and any workspace/worktree file back (use `[[file:/absolute/path]]` for `.txt`/code; oversized files go through Google Drive if enabled; credential files are refused), and stop or adjust anytime.
- **One session per CLI in each thread:** whether the bot picks the model or you pin one for a turn, the CLI that runs resumes its own session in that thread. A CLI new to the thread gets the full context and the earlier turns. When an old session is gone (its worktree was cleaned up, the CLI deleted it), the bot starts a new one within the same turn.
- **Per-project memory:** notes from finished tasks go to `projects/<project-id>/MEMORY.md` beside the shared `MEMORY.md` (6,000 characters each), so cleaning up a worktree never loses them. Each note carries the date it was saved, so the newer one wins; preferences that hold in every project still go to the shared file. When the file is full, the oldest notes move to `MEMORY.archive.md`. Each new session gets its project's notes and the lessons saved in the core; past 2,500 characters of notes, only rules, the newest notes and the relevant ones are sent (archived ones included), with the file paths so the CLI can read the rest. A note starting with `[rule]` is always sent, even when the request does not mention it (up to 1,200 characters, newest first). When a thread continues, its running session also gets notes it has not seen: ones another thread just saved, or ones that match the new message.
- **Self-tuning memory:** the CLI reports which notes helped with a task, and the bot keeps that request with the note (`MEMORY.usage.json`), so the note is found again when a later request uses other words (only your own words are kept, four or more; attachment, file and video blocks are dropped). After every 15 new notes, a tidy task merges notes that repeat or update each other and retires expired ones. The bot skips changes that add unknown numbers, touch rules, retire a note that has helped, or make a note harder to find for earlier requests. Originals always stay in `MEMORY.retired.md`; tidy right away with `/memory maintain action:tidy`, revert with `action:untidy`.
- **Learns by itself (`/learn` on its own):** once a thread has rested for about an hour with nothing running or waiting, and something went wrong in it since its last `/learn` (you pressed Stop or undid an edit, tests failed, an auto-review failed, a merge or PR was held by its checks), the bot runs `/learn` there on the `low` tier. Switching models and `/compact` do not count, and neither does anything older than 14 days. It reads only the part of the thread after the last `/learn`, runs at most 6 times in 24 hours for the whole bot, and gives way as soon as you have a task. It never opens an approval card for commands; a run that fails is tried again after 24 hours. Project notes and verified lessons are saved right away with a one-line notice and an **Undo** button that removes only what that run added (merged or edited items stay). Habits, `[global]` notes and unverified lessons wait on a card. With nothing to save, the bot stays silent. On by default; `/learn auto:off` turns it off, `auto:status` shows the result of each run of the last 24 hours.
- **Improves its own code (`/improve`):** the bot gathers its own errors and what you had to do by hand in the last 14 days (pressing Stop or Undo, running `/compact`, tasks that ended with failing tests, failed auto-reviews, merges held by their checks), picks one point worth fixing (or what you name in `focus`), fixes it in a worktree of its own repository, then **runs the whole test suite itself**. A change is held back when tests fail, when it brings no new test, edits existing tests, or touches command approval, safety or deployment code. The bot never merges or deploys: it sends you the description and the branch to merge. With `action:auto-on` it does this by itself when idle, at most once every 7 days and only when an error or a manual step was seen 3 times or more; `action:status` lists them and how much each merged change reduced its own.
- **Lightweight and private:** Node.js 24 with **0 npm packages**, outbound-only connection to Discord (no open ports unless you opt in to the GitHub webhook), your own `agy` / `claude` / `codex` accounts, and mobile-friendly rules in `config/SOUL.example.md` (each step in its own `Bước 1: …` card, each command in its own code block with a **📋 Copy** button that returns the raw command, plus a 1-line Context & Quota Guard).

---

## Discord commands

**Chat & Tasks**

| Command | What it does |
| --- | --- |
| `/help [topic]` | quick guide to every command (visible only to you). |
| `/run prompt [workflow:plan\|grill\|goal\|decompose] [workdir] [isolation] [harness] [tier] [split]` | queue a new task (`plan` reads safely, `grill` asks clarifying questions first, `goal` carries out the work, `decompose` splits a big task into 2–6 independent worktree subtasks with a **Run in parallel** button). Auto-creates a thread in bound channels (or reuses the active thread), posts the full reply inside the thread, and removes the Stop button once finished. |
| `/stop` | stop the task running right now. |
| `/compact [focus]` | summarize a long thread into a short note and start a fresh session to save quota. |
| `/new` | clear the current thread's session and start completely fresh. A Radar thread resumes its session only when the CLI about to run is the one that created it (Claude Code also needs the same directory); otherwise a new session starts. |

**Models & Routing**

| Command | What it does |
| --- | --- |
| `/model [test]` | interactive panel with dropdowns for **Model**, **CLI**, **Load Tier**, and **Phase Split**, plus buttons for **Reset to Auto**, **Flexible / Strict**, **Tier / Capability priority**, and the routing matrix. Use `/model test:<prompt>` for a 0-token preview. |

**Projects & Worktrees**

| Command | What it does |
| --- | --- |
| `/project <config\|bind\|forum\|kanban>` | edit project settings (`mode`, `isolation`, `busy`), connect a channel (`bind`), create a forum (`forum`), or open the Kanban board (`kanban`). |
| `/worktree <list\|inspect\|cleanup\|remove\|prune>` | inspect or clean up isolated git worktree branches. `list` groups worktrees by project with a live git status (running, unsaved, unmerged, done, error), a menu to view or remove one, and refresh and clean-up-finished buttons (only entries idle for over an hour with no local files). `inspect`/`remove` without `target` use the current thread's worktree when there is only one; otherwise they ask for `target:<id>`. |

Removing a worktree with uncommitted files, ignored files (such as `.env`) or unmerged commits always needs a second confirmation (`confirm:<id>` or the confirm button bound to the warned state). Commits on detached HEAD are also treated as unmerged. If the branch is kept or the directory is lost, the next task in that thread reopens the same branch. Merge/push/deploy/restart command blocks that match an active worktree also show a **✅ Đã chạy — Xóa worktree** button beside **📋 Copy**: it survives restarts, bypasses the 1-hour idle guard, cleans matching worktrees across repos and older threads (posting a 1-line note in the old thread), and opens a 2-step state-fingerprinted confirmation card when unmerged commits, unsaved files, or ignored files remain.

**Memory & Learning**

| Command | What it does |
| --- | --- |
| `/learn [auto:on\|off\|status] [focus]` | pull helpful personal notes, habits, and technical lessons from the thread into an approval card before saving. Code lessons are shared by every project; what is only true in one project stays there. |
| `/improve [run\|status\|auto-on\|auto-off] [focus]` | the bot finds and fixes one problem in its own code on a separate branch; you review and release it. |
| `/memory <view\|add\|edit\|find\|profile\|maintain>` | manage personal `MEMORY.md`, search past chats (`find`), edit `USER.md` (`profile`), or tidy **the Core** lessons (`maintain`). |
| `/skills <list\|audit\|candidates\|propose\|review\|preview\|decide>` | review and approve reusable AI skill guides. `audit` lists duplicate or misplaced skills (read-only); `decide` takes `scope:project\|shared`. |
| `/radar <profile\|enable\|disable\|status\|scan\|list\|reset\|cleanup>` | find useful open-source repositories per project, read-only ([see below](#radar-per-project)). |

**Monitoring**

| Command | What it does |
| --- | --- |
| `/status` | see active task, queue, open approval cards, cooldowns, and project settings (with Pause/Resume buttons). |
| `/usage [scope:limit\|project\|tasks] [period:all\|7d\|24h] [target:current\|all]` | check remaining AI quota bars, reset countdowns, and per-project usage; `scope:tasks` shows how often each model passes tests/CI the first time, completion rate, follow-ups, and duration (Claude usage is tracked separately from `agy` quota). |
| `/fleet [node]` | check health of your personal Tailscale machines (optional, read-only). |

<details>
<summary><b>Natural-language commands (no slash needed)</b></summary>

Inside any project-bound channel or thread, you can type plain English or Vietnamese (with or without diacritics) instead of memorizing slash flags:

- **Per-turn overrides** (leading phrase separated by comma/colon/space, `to`/`để`, or trailing/parenthesized):
  - `use opus for this prompt, ...` / `xài opus đọc 4 repo` → `claude • opus` (`high`)
  - `xài claude ...` / `use claude review this file` → `claude` harness (`auto` tier, clears project's pinned model for that turn; **Haiku only runs work delegated by Opus**, so direct `xài haiku` bumps to Sonnet `low` with a note)
  - `xài orchestrator neon ...` / `xài orchestrator carbon ...` / `neon high` / `carbon` / `helium` / `agy` / `codex`
  - Chain modifiers: `xài opus + worktree + chỉ đọc + bậc medium, ...`, `grill`, `goal`, `decompose` / `chia nhỏ` / `song song`, `phased`, `single`.
- **Standalone slash shortcuts** (single-line, no attachments): `compact` / `nén thread` (supports `focus ...` / `tập trung vào ...`), `learn` / `lưu bài học`, `new session` / `phiên mới`, `stop` / `dừng lại`, `status` / `xem trạng thái`, `usage` / `xem quota`, `model panel` / `mở bảng model`, `help` / `hướng dẫn`.
- **Persistent project settings:** `đổi mặc định sang claude|agy|codex|auto`, `ghim <model>` (`ghim haiku` is rejected), `gỡ ghim` / `clear model`, `quay về auto` / `reset model`, `đổi bậc mặc định sang ...`, `đổi chia pha sang ...`.
- **False-positive guards:** A directive at the end of a prompt must follow punctuation, sit in parentheses, or say `for this prompt`; negated ones (`review repo, don't use claude`) are ignored. Questions and comparisons (e.g., `tại sao opus tốn nhiều tiền?`, `xài claude hay neon tốt hơn?`) do not trigger overrides.

</details>

---

## Parallel Tasks, Pre-Run Approval and Diff Review

### Defaults enabled out of the box

| Feature | Default | Enable / tune with |
| --- | --- | --- |
| Parallel tasks | 2 slots | `THE_ASSISTANT_MAX_CONCURRENT_TASKS=1..8` |
| Turbo runs in a git worktree (git repos) | **on** | off: `THE_ASSISTANT_TURBO_REQUIRE_WORKTREE=false` |
| Approve dangerous commands **before they run** | **on** (`all`) | `THE_ASSISTANT_PREEXEC_GATE=off` or `claude,agy,codex` |
| Resume after a quota reset | **on**, waits up to 6 hours | `THE_ASSISTANT_QUOTA_RESUME_MAX_HOURS=0..168` (`0` = off) |
| Keep part of the Claude 5h limit | **on**, Claude does not start at 10% or less | `THE_ASSISTANT_CLAUDE_MIN_REMAINING_PERCENT=0..90` (`0` = only when empty) |

### Opt-in Diff Review & GitHub Loop

| Feature | Default | Enable / tune with |
| --- | --- | --- |
| Diff review page with line comments | off | `THE_ASSISTANT_REVIEW_PORT` (plus `_HOST`, `_URL`) |
| Merge / Create PR buttons on that page | off | `THE_ASSISTANT_REVIEW_ALLOW_PUBLISH=true` |
| Run the repository's tests before Merge / Create PR | **on**, up to 10 minutes | `THE_ASSISTANT_PUBLISH_CHECK_MINUTES=0..60` (`0` = no tests, still looks for credentials) |
| **Undo** button when a task edits a folder in place | **on** | off: `THE_ASSISTANT_CHECKPOINTS=false` |
| Second read-only model review of the diff (Claude first; auto-switches to another enabled CLI on quota/rate limit) | off | `THE_ASSISTANT_AUTO_REVIEW=true` |
| GitHub issue/PR intake (analysis only) | off | `THE_ASSISTANT_GITHUB_SECRET`, `_GITHUB_REPOS`, `_GITHUB_LABEL` |
| Send CI failures and PR comments back to the thread to be fixed | off | `THE_ASSISTANT_GITHUB_FOLLOWUP=true` (needs the webhook above) |
| Run review page and GitHub feedback at once, without asking | off | `THE_ASSISTANT_FEEDBACK_AUTORUN=true` |

### Opt-in Integrations & Maintenance

| Feature | Default | Enable / tune with |
| --- | --- | --- |
| "Open in VS Code" links | off | `THE_ASSISTANT_VSCODE_SSH_HOST=local` or an SSH host name |
| Send oversized files through Google Drive | off | `THE_ASSISTANT_DRIVE_REMOTE=gdrive:Folder` (needs a logged-in `rclone`; only your account can open the link) |
| Read videos and video links | **on** once the tools are installed | `sudo bash deploy/install-video-tools.sh` (Linux); change the folder with `THE_ASSISTANT_VIDEO_TOOLS_DIR` (default `/opt/video-tools`) and where videos are kept with `THE_ASSISTANT_VIDEO_LIBRARY_DIR`; optional Facebook cookies (off by default): `sudo bash deploy/set-facebook-cookies.sh <file>` and `THE_ASSISTANT_FACEBOOK_COOKIES` |
| Bring your own CLI | off | `THE_ASSISTANT_CLI_ADAPTERS=<JSON file>` |
| Scheduled memory maintenance | off | `THE_ASSISTANT_MEMORY_MAINTENANCE_HOURS` (needs an up-to-date `the-core`); revert with `/memory maintain action:undo` |
| Automatic tidy of project notes | **on**, after every 15 new notes | `THE_ASSISTANT_MEMORY_TIDY_NOTES=0..500` (`0` = off); revert with `/memory maintain action:untidy` |
| Learning after a thread rests | **on**, at most 6 runs in 24 hours | turn off with `/learn auto:off`, check with `auto:status` |
| Weekly self-improvement | off | `/improve action:auto-on` in the channel that should get the results; stop with `action:auto-off` |

**Key behaviors at a glance:**

- **Worktrees & parallelism:** shared threads/directories stay sequential; isolated worktree runs from `harness:all` (`discord:fanout`) and `workflow:decompose` (`discord:subtask`) run truly in parallel up to `THE_ASSISTANT_MAX_CONCURRENT_TASKS`. When `THE_ASSISTANT_WORKTREE_MAX_ACTIVE` worktrees exist (default 8), the bot reclaims the oldest one that is merged, holds no local files and has been idle for over an hour; worktrees with unsaved or unmerged work are always kept. The bot registers every worktree in this folder, including those made outside it: they appear in `/worktree list` and do not count toward the limit. Every hour it removes the ones that are merged, hold no local files and have been unused for `THE_ASSISTANT_WORKTREE_TTL_HOURS` (default 72). To treat extra ignored build/cache folders as disposable (in addition to `node_modules` and `THE_ASSISTANT_WORKTREE_LINK`), set `THE_ASSISTANT_WORKTREE_DISPOSABLE_IGNORED=dist,coverage`. `.env*` files are always kept, even inside a listed folder (except within `node_modules`), and shared paths are only ignored while they are still symlinks. If you explicitly ask for `worktree` on a non-git folder that holds several repos, the task still runs and the agent is told to create a worktree per repo before editing (an instruction, not enforced). A folder with no child repo still fails. The task card has a **Worktree** field: `✅ <branch>` when isolated, `⚠️` with the reason when there is no managed worktree, `➖` when read-only.
- **Checks before Merge / Create PR:** the bot commits, then runs the test commands from the repo's `.github/workflows`, or else `lint`, `typecheck`, `test` and `build` from `package.json`, `pytest` or `make test`. Commands that install packages, need secrets, deploy, or lack a tool on this machine are skipped. They run without the bot's secrets, and files they create are removed.
  - **A credential in any commit of the branch** always blocks. Mark a made-up value with `gitleaks:allow` on the same line.
  - **A failing test** stops it and sends a **Chạy sửa** (run the fix) card to the thread; you can still choose to go on.
  - **Loosened tests or CI** (skipped or deleted tests, edited workflows, changed coverage thresholds, lint turned off for a file) hold a merge and are pointed out on a PR. The bot also mentions them after each task when auto-review or the review page is on.
  - This covers only the buttons on the review page, not a `git push` or `git merge` typed by hand.
- **CI triage:** a run that failed because of the runner or the network is rerun once. When the base branch is red too, or three fixes left CI red, the card says so and always waits for your click, even with `FEEDBACK_AUTORUN`.
- **Undo:** a task that edits a folder in place (no worktree, git not needed) gets an undo/redo card. Files you changed after that turn are kept and listed. Not covered: ignored files, sensitive files, files over 50 MB and git repositories inside the folder; folders over 20,000 files or 500 MB get no undo. The last 20 turns per folder are kept in the bot's data folder.
- **Out-of-quota auto-resume:** when every model is exhausted, the task re-queues and runs after the reset (up to 3 times, surviving restarts; press Stop to cancel). A `turbo` task that already started is never rerun so changes are not duplicated.
- **Review anywhere & notifications:** tasks editing the main checkout, a plain parent folder, or another workspace repo also get a read-only diff link and auto-review. Commits on the branch of another task running at the same time (its name ends with that task's id) are left to that task's review. The bot `@mention`s your User ID when waiting on HITL, pre-run approval, `decompose`, or `grill`, and clears stale buttons on timeout/cancel. Result messages link straight to the thread, or to the progress card when the task has no thread.
- **Auto-review rounds that end:** only a [Chặn] (blocking) finding gives FAIL: ordinary use gives a wrong result, a crash, data loss or a leaked secret, or something that worked breaks. A real problem that only rare cases reach is marked [Hiếm] (rare), the rest [Góp ý] (suggestions); neither gives FAIL. Every finding says whether it is worth fixing ("Đáng sửa: có/không") and why. From the second round the reviewer gets the previous review and only what changed since. A long diff is split into at most 6 parts (100,000 characters each, two reviewed at a time) and merged into one verdict; files that could not be reviewed are named and picked up in the next review. After two FAILs in a row the bot asks you whether to keep fixing, accept it, or change approach. The verdict comes from the JSON field `verdict`, else from the text; PASS with a [Chặn] finding counts as FAIL, and the bot tells you when there is no clear verdict. Every review writes one log line: `journalctl --user -u the-assistant | grep auto_review_` (without `--user` for the system service).
- **CI failures & PR comments:** feedback arrives as one card in the original thread with **Chạy sửa** (Run) / **Bỏ qua** (Skip) buttons; review-page comments use the same card. Agents never push by themselves.

<details>
<summary><b>How worktrees, review-anywhere, and CI/PR follow-up behave</b></summary>

- **Worktree location:** `<THE_ASSISTANT_WORKDIR>/.worktrees` (skipped if the workdir is inside a git checkout without `WORKTREE_ROOT`, or if the repo has no commits).
- **Review in any folder:** the bot compares repositories in or directly under the allowed folders before and after the run (new commits on any branch and uncommitted files). A folder `name` may keep its git data beside it in `.git-name` instead of an inner `.git`. These links expire when the bot restarts.
- **Merge / PR guards:** Merge/PR is refused while a task uses the same thread or repo; anyone holding a review link can read/comment; creating a PR needs `git push` + `gh`.
- **CI & PR batching:** when CI fails on a branch the bot created, or someone with repo rights (owner, member, collaborator) comments on its PR, everything arriving within 20 seconds becomes one card. Nothing runs until you press Run (unless `THE_ASSISTANT_FEEDBACK_AUTORUN=true`). Review the edit, then press **Tạo PR** (Create PR) to update the PR. The webhook needs `Workflow runs`, `Pull requests`, `Pull request reviews`, `Pull request review comments`, and `Issue comments`, plus a reachable `/github` endpoint (e.g. Tailscale Funnel exposing only `/github`). With a signed-in `gh`, the failed log is attached.

</details>

<details>
<summary><b>Set up the GitHub webhook (CI failures, PR comments, issues)</b></summary>

1. Install [`gh`](https://cli.github.com) and sign in as the account that runs the bot. A fine-grained token needs only **Pull requests: Read and write**, **Contents: Read** and **Actions: Read and write** (with **Read** only, the bot cannot rerun CI) on the repos you use; agents run as the same account and can use it too.
2. Expose **only** the `/github` path to the internet, for example with Tailscale Funnel (the review page stays private): `sudo tailscale funnel --bg --https=443 --set-path=/github http://<REVIEW_HOST>:<REVIEW_PORT>/github`. Turn it off with `sudo tailscale funnel --https=443 --set-path=/github off`.
3. Create a secret with `openssl rand -hex 32`, set `THE_ASSISTANT_GITHUB_SECRET`, `THE_ASSISTANT_GITHUB_REPOS=owner/repo=ProjectName` and `THE_ASSISTANT_GITHUB_FOLLOWUP=true`, then restart the bot.
4. On GitHub, open **Settings → Webhooks → Add webhook**: URL `https://<machine>.<tailnet>.ts.net/github`, content type `application/json`, the same secret, and the 5 events listed above (plus `Issues` if you hand over issues by label). Requests with a bad signature are refused.

</details>

<details>
<summary><b>How the pre-run approval gate works (`THE_ASSISTANT_PREEXEC_GATE`)</b></summary>

**On by default (`all`)** for all 3 CLIs:
- `claude`: `PreToolUse` hook.
- `agy`: native `PreToolUse` plugin hook (created/removed dynamically) plus shims.
- `codex`: `PATH`/`SHELL` (`bash`/`sh`/`zsh`) + fast-filtered shims for `node`/`python`/`python3`/`perl`/`ruby`.
- Catches absolute paths (`/bin/rm`, `/usr/bin/git push`) and script deletions (`os.remove`, `shutil.rmtree`, `fs.rmSync`, `find -delete`, `shred`).
- Suppresses duplicate prompts for 15s (10 minutes when a command needing approval sits behind another one, as in `npm ci && npm publish` or `bash build.sh && npm publish`; plain `-c` shells and `env` do not count) when an approved wrapper command runs inner tools. A grant that cannot be bound to a process (outside Linux, or an unverifiable process) keeps only 15s. Commands over 1500 characters are shown on the card as their head and tail, with the hidden count. The next hook line (Claude, agy) revokes unbound leftovers; on Linux, once a shell shim (`bash`/`sh`/`zsh`) runs the approved line (including Codex), the grant is bound to that shell's process tree and ends immediately when the shell exits (so a failed first command cannot leak a leftover grant, and parallel hooks sharing a `runId` do not cancel an active shell's grant). Covered inner tools (each inner program is **single-use**; repeating it asks again): applies only to plain `bash -c` (no rcfile/interactive flags or extra parameters) and inner programs with **exactly the same arguments**, in the **same directory** with the same target variables (`HOME`, `XDG_CONFIG_HOME`, `BASH_ENV`, `TF_WORKSPACE`, `TF_VAR_*`, `KUBECONFIG`/`KUBE_*`, `AWS_*`, `AZURE_*`, `VAULT_*`, `PULUMI_*`, `DOCKER_*`, `PG*`, `GH_*`/`GITHUB_TOKEN`, `npm_config_*`/`NPM_CONFIG_*`, `YARN_*`, `BUN_CONFIG_*`, `DATABASE_URL`, `NPM_TOKEN`, `NODE_AUTH_TOKEN`…; only a SHA-256 hash is sent). An approved line that changes context (`cd`/`pushd`, `declare`/`read`/`printf -v`/`set -a`, inline target vars or `PATH`, `env -i`/`-u`/`-C`, `sudo`; `set -euo pipefail` does not count) never covers bare inner commands. When a shell has flags or arguments beyond a plain `-c` (`--rcfile`, `-i`…), the approval card shows the whole command.

**Commands that destroy or publish outside the worktree** (`src/policy/destructive-command.ts`) always need approval:

- Infrastructure: `terraform`/`tofu`/`terragrunt` `apply`, `destroy`; `kubectl delete`, `drain`; `helm uninstall`; `docker compose down -v`, `docker … prune`, `docker volume rm`.
- Databases (`psql`, `sqlite3`, `mysql`, `duckdb`, `wrangler d1`…): `DROP` (including `TEMPORARY`/`FOREIGN TABLE`, `PROCEDURE`, `OWNED BY`, `TABLESPACE`), `TRUNCATE`, `DELETE` without `WHERE`, `dropdb`; `wrangler delete`, `d1 delete`, `r2 bucket delete`, `r2 bucket notification delete`, `r2 bucket domain remove`, `kv key delete`, `secret delete`, `vectorize delete-vectors`… (only `wrangler delete --dry-run` runs directly).
- Publishing & GitHub: `npm`/`pnpm`/`yarn`/`bun publish`; `gh pr merge`, `gh repo delete`, `gh release delete`, `gh api -X DELETE`.
- Dry runs do not ask: `kubectl delete|drain --dry-run=client|server`, `npm`/`pnpm`/`bun publish --dry-run`.

The gate reads the line as a shell would (leading flags, `&&`, `;`, pipes (also through `cat`/`tee`), heredocs (also redirected into a `{ … }`/`( … )` group), a script fed to `ssh` on stdin, `${VAR}`, `$'…'`, `(( … ))`, `bash -c`, `docker exec`, `npm exec`, `pnpm terraform …`, `env -S`, `flock -c`, `su -c`, `runuser`, `chroot`, `systemd-run`, `unbuffer`, `find -exec`…), so `grep "DROP TABLE" src`, `terraform plan`, `kubectl get` and `SELECT` still run straight away. For `agy`/`codex` these programs get `PATH` shims through `SHIMMED_COMMANDS`.

**Known limits** (a safety net against mistakes, not a sandbox):

- File contents are not read: `python3 cleanup.py`, `bash deploy.sh`, `make destroy`, `npm run release`, `psql -f drop.sql`, `psql < drop.sql`. With `agy`/`codex`, a program the script starts through `PATH` still hits its shim; library calls (`shutil.rmtree`, cloud SDKs, database drivers) do not. With `claude`, nothing inside a script is seen.
- Variables and aliases are not expanded (`$TF destroy`, `npm pub`), and inline code is not parsed (`python3 -c "subprocess.run([...])"`).
- Not recognised yet: other tools (`aws`, `gcloud`, `pulumi`, `redis-cli`, `mongosh`, `curl -X DELETE`), wrapper binaries not listed in `WRAPPERS`, `gh api graphql` mutations, `kubectl replace --force`, `kubectl apply --prune`, `UPDATE` without `WHERE`, `DELETE … WHERE 1=1`.
- Shims exist only for programs on `PATH` when the bot started (restart after installing one). `codex` calling an absolute path without a shell skips the shim; SQL sent to `stdin` is only seen when it is on the same shell line.
- With the gate off, these commands raise a card only **after they have run**.

</details>

---

## Curated Routing Preset & Auto Version Matching

Copy `the-core/config/routing.preset.agy-claude.example.json` to `the-core/config/routing.local.json` (`claude-*` and `codex` groups start `"disabled": true`; set `claude-*` to `false` when `CLAUDE_CLI_ENABLED=true`). The tier table lives in [the Core README](https://github.com/Lier6/The-Core#curated-routing-preset).

- **Balancing by quota left:** with both `agy` and `claude` enabled, the bot reads the quota left on each (refreshed in the background every 5 minutes, never delaying a task) and passes it to the core. Weekly quota is weighed against its reset, so what expires soon is spent first. Projects on `auto` lean toward the CLI that fits the task and has more left; a CLI below 20% goes last. A CLI you fix for a project still wins.
- **Auto version matching:** once family names are in `config/routing.local.json`, **the Assistant** (`src/adapters/agy-model-resolver.ts`) automatically matches future version bumps from `agy models`, and Claude short aliases (`opus`/`sonnet`/`haiku`) track the latest release.

---

## Shared and Per-Project Skills

| Kind | Folder | Loaded by |
| --- | --- | --- |
| Project skill installed by the bot | `project-skills/<project id>/`, next to the shared skills folder, outside the repo | that project only, worktrees included |
| Project skill kept in the repo | `<project>/skills/<name>/SKILL.md` | that project only |
| Shared skill | `THE_ASSISTANT_SKILLS_DIR` (default `~/.the-assistant/skills`), `~/.gemini/config/skills`, enabled plugins | every project |

- When names clash, project skills win over shared ones, in table order. Skills installed earlier stay shared.
- **Bounded prompt:** the skill list only uses the space left (2,800 characters at most). When short, shared descriptions go first, then all descriptions, then it shows `+N more`.
- **Skill proposals** belong to the project the task ran in, not a keyword guess. The card goes to that project's channel: **Cài cho project này** (this project) is the main button, **Cài chung mọi project** (all projects) the second. If the project is unknown, it goes to the `skill` forum and can only be installed for everyone.
- `/skills audit` reports duplicate or misplaced skills and changes nothing.

---

## Radar per Project

Radar looks for repositories that may help each bound project. The schedule is **on** by default (every 3 days), but a project is only scanned after you approve its profile.

1. In the project channel, run `/radar profile`. The bot reads `README.md` and `package.json` locally and proposes topics (with the README section behind each), keywords and things to avoid. If the guess is off, choose up to 3 topics yourself: `/radar profile topics:3d-printing,openscad`.
2. Press **Duyệt và bật** (Approve and enable), **Chỉ duyệt** (Approve only) or **Bỏ** (Discard). Nothing is scanned before approval.
3. `/radar enable` / `/radar disable` turns it on or off per project. `/radar scan` in the project channel scans that project now (`dry_run:true` to preview; `limit` and `days` only apply to shared scans).

- **Privacy:** only approved topics (up to 3) are sent to GitHub. Terms that equal or contain a project, package or folder name are blocked (names under 4 characters: blocked when they are a whole segment, like `k7q` in `k7q-server`). Proposals come from a list of common technologies plus the `keywords` in `package.json`, so read them before approving.
- **Limits:** each scan searches up to 3 topics (up to 2 more pages each when page one has too few new, matching repos), reads 5 READMEs and posts 2 cards. Repos that already have a card (even a rejected one) are skipped; repos that match no topic, or fewer than two terms, are skipped for 30 days or until you approve a new profile. If nothing fits, nothing is posted.
- **Ranking:** repos matching more topics/keywords are picked first, then stars and recency. Repos mentioning an avoided word are dropped before picking. Keywords are only used locally.
- **Safety:** repos with prompt-injection signs, leaked secrets or dangerous commands are dropped. Repos with 1,000+ stars whose only finding is an ordinary `curl https://... | sh` install line are still posted, with a warning.
- **Cards:** posted in the project's forum (or in the channel itself if it is not a forum), with what the repo may help, its license, last update and origin (organization or individual owner, creation date). A repo at most 90 days old averaging 100+ stars a day gets a warning; this is an estimate. Missing data is shown as unknown. Chat in a card thread is always read-only.
- **Language:** repos in any language are considered. Cards follow your Discord language, or `THE_ASSISTANT_RADAR_LANG` when set; one light model call translates the summary before posting (the original is kept if that fails). Card labels exist in Vietnamese and English.
- **Schedule:** each approved and enabled project is scanned every `THE_ASSISTANT_RADAR_INTERVAL_HOURS` (default 72), one due project per tick. Set `THE_ASSISTANT_RADAR_ENABLED=false` to stop scheduled scans. Failures retry after 24 hours.
- `/radar scan` outside a project channel, or with `topic`, still runs a shared scan from `radar.*.json` and posts to the `radar` forum. The automatic shared schedule is gone.

---

## Reading videos

Optional, Linux only. Run once:

```bash
sudo bash ~/apps/the-assistant/deploy/install-video-tools.sh
```

Then restart the bot: `systemctl --user restart the-assistant`, or `sudo systemctl restart the-assistant` for the system service.

- **Tools:** ffmpeg, yt-dlp, sherpa-onnx and the speech models, about 2.4 GB in `/opt/video-tools`. Downloads are checked against their SHA-256 and tried out before they replace the old files. The `video-tools-update` timer refreshes ffmpeg and yt-dlp every week, because video sites keep changing.
- **What the AI sees:** up to 36 frames on 4 contact sheets (at most 2 frames per second), or 72 frames on 8 sheets above 30 minutes, plus 3 larger pictures from the start, middle and end, and a transcript with timestamps. It does not see what happens between frames.
- **Speech:** the video's own captions are used when it has them. Otherwise the sound is recognized on your machine (x86_64 only): the language is detected for every ten-minute piece and the best model for it is used. Vietnamese, English, French, German, Russian and some 20 other European languages, Chinese, Japanese and Korean are fast (about 1/8 of the video's length on an old 4-core CPU); other languages use a Qwen model that is much slower (more than half the length). Recognized speech can contain mistakes, above all in names. A piece that mixes languages is split into two-minute parts, each read in its main one.
- **Limits:** 2 links per message, 4 hours per video and 3 GB per download. Facebook share links redirecting to group posts (`/groups/<group>/permalink/<id>` or `/posts/<id>`) are followed, while login pages and foreign domains stay blocked. Live and private videos cannot be read; without cookies configured, login-required videos clearly report that sign-in is required. When link reading fails, the bot tells the AI worker that `ffmpeg`/`yt-dlp` are already installed along with the real failure reason.
- **Secondary Facebook account cookies (optional, off by default):** set `THE_ASSISTANT_FACEBOOK_COOKIES` to a Netscape `cookies.txt` file (prepare with `sudo bash deploy/set-facebook-cookies.sh <file>` to keep only `facebook.com` entries at `/etc/the-assistant/facebook-cookies.txt` with mode `root:the-assistant 640`). The bot always tries without cookies first and retries with cookies only when Facebook asks to log in (never used for YouTube or TikTok). `yt-dlp` receives a temporary `0600` copy in an isolated temp folder outside `.videos`; `page.info.json` stays in that same temp folder and is deleted on completion or error, so cookies never remain in `.videos`, logs, prompts, or Discord. Expired cookies or non-member accounts report a clear error.
- **Long videos in the background:** above 10 minutes the bot reports progress in the message's thread, keeps taking other work and answers when it is done. After a restart it continues where it stopped.
- **Library:** videos, pictures and transcripts are kept for good in `.videos` of the working folder (or `THE_ASSISTANT_VIDEO_LIBRARY_DIR`), so later questions and repeated links need no new download. When the working folder is inside a git checkout, they go next to the bot's attachments instead. Nothing is deleted automatically; below 20 GB of free space new videos are refused. To clean up, delete `link-…` or `file-…` folders.
- **Privacy:** videos are processed on your machine; your AI CLI reads the pictures and transcript like any other attachment. In a thread that has had a video, the AI can open the whole library.
- **Links inside code** (between `` ` `` marks) are not opened. Later messages in the same thread wait while a short video is read.

---

## Activity log

Everything the bot does goes to the service log, one JSON line each (`ts`, `level`, `eventType`, `message`, sometimes `runId`). Secrets, Discord tokens and the signature of review links are masked; long text is cut.

| `eventType` | What it records |
| --- | --- |
| `owner_message`, `owner_command`, `owner_button`, `owner_approval`, `owner_proposal`, `owner_stop` | what you asked for; the `…_done` / `…_failed` line holds the result |
| `task_status`, `run_status`, `run_result` | a task changing state and why; the files a run touched, its commands and tests |
| `task_step` | each step of the CLI, with the command or file name |
| `program_run` | programs the bot starts (CLIs, core, git…): exit code and time |
| `discord_call` | messages and cards sent or edited, with the result; calls that failed |
| `approval`, `proposal`, `worktree`, `project`, `thread`, `state`, `model_cooldown`, `lesson_project`, `memory_file` | approval cards, proposals, worktrees, settings, sessions, resting models, lessons, memory files |

```bash
journalctl --user -u the-assistant --since today -o cat
journalctl --user -u the-assistant -o cat | grep task_1a2b3c            # one task from start to end
journalctl --user -u the-assistant -f -o cat | grep -E 'owner_|task_status'  # live
```

Drop `--user` for the system service. What a CLI prints is not in the log, and neither are messages in channels the bot does not serve.

## VS Code and Terminal

- Open the repo in VS Code -> **Terminal -> Run Task**: `setup`, `check env`, `status`, `worktrees`, `test` (`.vscode/tasks.json`, reads `~/.config/the-assistant/the-assistant.env`).
- Set `THE_ASSISTANT_VSCODE_SSH_HOST` to get links that open the exact worktree from the review page and `worktree list` (`local`, or a Remote-SSH host).
- Terminal: `run --prompt "..."` (`plan` only) prints the AI's reply.

---

## Developer & Architecture Reference

- **Runtime:** Node.js `>=24` (`node:sqlite`, native TypeScript strip-types, native `WebSocket`, **0 npm dependencies**).
- **Entrypoint:** `bin/the-assistant.ts` (`setup`, `check-env`, `status`, `recall`, `run --dry-run`, `worktree`, `cooldown clear`, `register-commands --dry-run`, `smoke-hitl`, `start`).
- **Companion repo:** **the Core** (`bin/the-core.ts`), invoked strictly via CLI `--json`.
- **Note on `.env`:** `bin/the-assistant.ts` does not auto-load `.env` files. Pass `node --env-file=/path/to/the-assistant.env bin/the-assistant.ts ...` when running manually, or let `deploy/systemd/the-assistant.service` load it via `EnvironmentFile=`.
- **Claude & thread history:** when edits are allowed, Opus plans first and delegates edits to Sonnet/Haiku (unless `strict` or `split:single` is pinned). Thread turns carry recent history (up to 8 turns / 8000 chars) as untrusted data across CLI switches. Each turn also carries a JSON `Result:` line (test outcome, touched files, commands, what is left), its diff location and auto-review, so replying `fix` in the thread is enough to act on the findings.
- **Verification:** `npm test` runs the whole suite (`node:test`). While working on one area, `npm run test:radar`, `test:discord` or `test:policy` run a quick subset; still run `npm test` before committing.
- **Try the bot locally:** `node .claude/skills/run-the-assistant/driver.mjs --smoke` starts the real bot with a fake Discord and a fake agent in a temp folder. It needs no token and does not touch a running bot. How to send it commands: [`SKILL.md`](../.claude/skills/run-the-assistant/SKILL.md).

<details>
<summary><b>Modules (`src/`)</b></summary>

| Module | Responsibility |
| --- | --- |
| `src/store/` | SQLite (WAL) state for runs, handoffs, approvals, per-CLI sessions, worktrees, and secret-redacted logs |
| `src/policy/` | Fail-closed Safety Gate (`AUTO_APPROVE` vs `HITL_REQUIRED` for secrets, destructive git, deletions, privileged commands, repeated errors, or invalid handoffs). Single read-only `systemctl is-active\|is-enabled\|show` checks and one literal `/tmp/agy-*` cleanup do not trigger approval cards |
| `src/adapters/` | `CoreCliAdapter`, `AgyCliAdapter` (`stream-json` / `acp`), plus opt-in `ClaudeCodeCliAdapter` and `CodexCliAdapter` |
| `src/discord/` | Outbound-only Discord Gateway WebSocket, bilingual EN/VI slash commands, mobile-friendly command splitting, Embed cards, and strict `DISCORD_ALLOWED_USER_IDS` allowlist |
| `src/context/` | Prompt context, personal memory and user profile, skill installation and impact tracking |
| `src/media/` | Reading videos: finding links, downloading, frames, captions and speech recognition |
| `src/fleet/` | Optional read-only health monitor for your Tailscale machines |
| `src/review/` | Diff review page, GitHub webhook, and auto-review (opt-in) |
| `src/orchestrator/` | Parallel queue with thread/directory locks, 0-token NL intent router (`nl-intent.ts`), 3-stage load routing + quota failover + 2-phase `Architect -> Worker` splitting, worktree manager, `skill-proposals.ts`, and `hot-repo-proposals.ts` |

</details>
