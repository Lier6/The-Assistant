[Tiếng Việt](./README.vi.md) | **English**

# the Assistant

**Your private Discord remote control for AI coding helpers** — run it on your own computer, homelab, or small server with **zero extra packages** (`0` npm dependencies, Node.js 24+).

> **Understand it in 30 seconds:** Imagine texting your own private Discord channel from your phone: *"Fix this bug"*, *"Check why the server restarted"*, or *"Summarize this project"*. **the Assistant** receives the message, asks **the Core** to pick the right AI model and remember past lessons, and runs your AI CLI inside an approved folder. When a result looks risky, it **stops and asks you with Approve / Reject buttons**.

> **Safe defaults:** new projects start in read-only `plan`. Once you switch to `turbo`, git repositories are edited in a **separate git worktree** (your main checkout is untouched) and dangerous commands need approval **before they run** ([limits](#parallel-tasks-pre-run-approval-and-diff-review)).

![How the Assistant and the Core work together](./docs/images/architecture.svg)

---

## Quick Start

You need Node.js 24+, Git, at least one signed-in AI CLI (`agy`, `claude` or `codex`, your choice), and a private Discord server. Full illustrated guide: [`docs/SETUP.md`](./docs/SETUP.md) · [Tiếng Việt](./docs/SETUP.vi.md).

1. **Clone** both repos into `~/apps` (never `/opt`, no `sudo git clone`): [SETUP step 1](./docs/SETUP.md#step-1--clone-both-repos-into-your-user-folder-apps).
2. **Configure** with one command (`cd ~/apps/the-assistant && node bin/the-assistant.ts setup`): it asks for the 5 Discord values (Enter to skip) and which AI CLIs to use, fills in paths, copies the [routing preset](#curated-routing-preset--auto-version-matching) and rebuilds the memory index. It never overwrites an existing file.
3. **Create the Discord bot**, paste its 5 values into the env file, and do a test run: [SETUP steps 3–4](./docs/SETUP.md#step-3--create-your-discord-bot--paste-5-values).
4. **Run 24/7** on Linux `systemd` (staging tests, backup, `/opt` runtime copy, automatic rollback):

```bash
sudo bash ~/apps/the-assistant/deploy/install-linux.sh
```

**Check before you deploy:**

- [ ] **Message Content Intent** is enabled for the bot.
- [ ] The AI CLI you enabled is signed in for the `the-assistant` service user (see [SETUP](./docs/SETUP.md)).
- [ ] You know new projects start in read-only `plan`; switch a project to `turbo` in `/project config` to let the AI edit (in `plan`, `/run workflow:goal` only plans).
- [ ] You know that `turbo` changes land on a worktree branch that you merge; uncommitted files in the main checkout are not in the worktree.

A bad token or missing intent stops the service (exit `78`).

---

## What It Helps You Do

- **Control projects from your phone:** send tasks in Discord threads, watch live progress cards, get `@mention` push alerts whenever the agent waits on you, and stop or adjust anytime.
- **Flag risky actions:** when a run involves deleting files, pushing code, `.env` files, or admin commands, the follow-up waits for **Approve**, **Reject**, or **Pause**. Only your Discord User ID can control the bot.
- **Save AI quota:** with **the Core**, easy questions go to light models, hard tasks to strong ones (or *plan first -> build second*), with automatic failover when a model hits its limit.
- **Remember what worked:** personal notes stay separate from per-project lessons, and new skill guides wait for your approval.
- **Light and private:** Node.js 24 with **0 npm packages**, outbound-only connection to Discord (no open ports unless you opt in to the GitHub webhook), and your own `agy` / `claude` / `codex` accounts.
- **Mobile-friendly Discord rules (`config/SOUL.example.md`):** command blocks split with `---------`, images, video, and any workspace file sent to the chat (credential files are refused), and a 1-line Context & Quota Guard after each reply.

---

## Parallel Tasks, Pre-Run Approval and Diff Review

| Feature | Default | Enable / tune with |
| --- | --- | --- |
| Parallel tasks | 2 slots | `THE_ASSISTANT_MAX_CONCURRENT_TASKS=1..8` |
| Turbo runs in a git worktree (git repos) | **on** | off: `THE_ASSISTANT_TURBO_REQUIRE_WORKTREE=false` |
| Approve dangerous commands **before they run** | **on** (`all`) | `THE_ASSISTANT_PREEXEC_GATE=off` or `claude,agy,codex` |
| "Open in VS Code" links | off | `THE_ASSISTANT_VSCODE_SSH_HOST=local` or an SSH host name |
| Diff review page with line comments | off | `THE_ASSISTANT_REVIEW_PORT` (plus `_HOST`, `_URL`) |
| Merge / Create PR buttons on that page | off | `THE_ASSISTANT_REVIEW_ALLOW_PUBLISH=true` |
| Second read-only model review of the diff (Claude first; auto-switches to another enabled CLI on quota/rate limit) | off | `THE_ASSISTANT_AUTO_REVIEW=true` |
| GitHub issue/PR intake (analysis only) | off | `THE_ASSISTANT_GITHUB_SECRET`, `_GITHUB_REPOS`, `_GITHUB_LABEL` |
| Send CI failures and PR comments back to the thread to be fixed | off | `THE_ASSISTANT_GITHUB_FOLLOWUP=true` (needs the webhook above) |
| Run review page and GitHub feedback at once, without asking | off | `THE_ASSISTANT_FEEDBACK_AUTORUN=true` |
| Bring your own CLI | off | `THE_ASSISTANT_CLI_ADAPTERS=<JSON file>` |
| Resume after a quota reset | **on**, waits up to 6 hours | `THE_ASSISTANT_QUOTA_RESUME_MAX_HOURS=0..168` (`0` = off) |
| Send oversized files through Google Drive | off | `THE_ASSISTANT_DRIVE_REMOTE=gdrive:Folder` (needs a logged-in `rclone`; only your account can open the link) |
| Scheduled memory maintenance | off | `THE_ASSISTANT_MEMORY_MAINTENANCE_HOURS` (needs an up-to-date `the-core`); revert with `/memory maintain action:undo` |

- **Worktrees & parallelism:** worktrees live in `<THE_ASSISTANT_WORKDIR>/.worktrees` (skipped if the workdir is inside a git checkout without `WORKTREE_ROOT` or has no commits). Shared threads/directories stay sequential; isolated worktree runs from `harness:all` (`discord:fanout`) and `workflow:decompose` (`discord:subtask`) run truly in parallel up to `THE_ASSISTANT_MAX_CONCURRENT_TASKS`.
- **Out of quota:** when every model is exhausted, the task goes back to the queue and runs by itself after the reset (up to 3 times, also across bot restarts; press Stop to cancel). A `turbo` task that already started is not rerun, so changes are never repeated.
- **CI failures & PR comments:** when CI fails on a branch the bot created, or someone with rights on the repo (owner, member, collaborator) comments on its PR, everything that arrives within 20 seconds becomes one card in the original thread with **Chạy sửa** (Run) / **Bỏ qua** (Skip) buttons. Comments sent from the review page show the same card; nothing runs until you press Run. The agent is told not to push by itself; review the change, then press **Tạo PR** (Create PR) to update the PR. The GitHub webhook needs the events `Workflow runs`, `Pull requests`, `Pull request reviews`, `Pull request review comments` and `Issue comments`, and an address GitHub can reach for `/github` (for example Tailscale Funnel exposing only that path). With a signed-in `gh`, the failed log is attached.
- **Review in any folder:** a task that edits the main checkout, a plain parent folder, or another repository in the workspace also gets a read-only diff link and auto-review. The bot compares repositories in or directly under the allowed folders before and after the run: new commits on any branch, and uncommitted files. A folder `name` may keep its git data beside it in `.git-name` instead of an inner `.git`. These links expire when the bot restarts.
- **Notifications & review:** the bot `@mention`s your allowlisted User ID when waiting (HITL, pre-run approval, `decompose`, or `grill`) and clears stale buttons on timeout/cancel. Merge/PR is refused while a task uses the same thread or repo; anyone holding a review link can read/comment; creating a PR needs `git push` + `gh`.

<details>
<summary><b>Set up the GitHub webhook (CI failures, PR comments, issues)</b></summary>

1. Install [`gh`](https://cli.github.com) and sign in as the account that runs the bot. A fine-grained token needs only **Pull requests: Read and write**, **Contents: Read** and **Actions: Read** on the repos you use; agents run as the same account and can use it too.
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
- Suppresses duplicate prompts for 15s when an approved wrapper command runs inner tools.

</details>

---

## VS Code and Terminal

- Open the repo in VS Code -> **Terminal -> Run Task**: `setup`, `check env`, `status`, `worktrees`, `test` (`.vscode/tasks.json`, reads `~/.config/the-assistant/the-assistant.env`).
- Set `THE_ASSISTANT_VSCODE_SSH_HOST` to get links that open the exact worktree from the review page and `worktree list` (`local`, or a Remote-SSH host).
- Terminal: `run --prompt "..."` (`plan` only) prints the AI's reply.

---

## 15 Discord Slash Commands

**Chat & Tasks**

| Command | What it does |
| --- | --- |
| `/help [topic]` | quick guide to every command (visible only to you). |
| `/run prompt [workflow:plan\|grill\|goal\|decompose] [workdir] [isolation] [harness] [tier] [split]` | queue a new task (`plan` reads safely, `grill` asks clarifying questions first, `goal` carries out the work, `decompose` splits a big task into 2–6 independent worktree subtasks with a **Run in parallel** button). Auto-creates a thread in bound channels (or reuses the active thread), posts the full reply inside the thread, and removes the Stop button once finished. |
| `/stop` | stop the task running right now. |
| `/compact [focus]` | summarize a long thread into a short note and start a fresh session to save quota. |
| `/new` | clear the current thread's session and start completely fresh. |

**Models & Routing**

| Command | What it does |
| --- | --- |
| `/model [test]` | interactive panel with dropdowns for **Model**, **CLI**, **Load Tier**, and **Phase Split**, plus buttons for **Reset to Auto**, **Flexible / Strict**, **Tier / Capability priority**, and the routing matrix. Use `/model test:<prompt>` for a 0-token preview. |

**Projects & Worktrees**

| Command | What it does |
| --- | --- |
| `/project <config\|bind\|forum\|kanban>` | edit project settings (`mode`, `isolation`, `busy`), connect a channel (`bind`), create a forum (`forum`), or open the Kanban board (`kanban`). |
| `/worktree <list\|inspect\|cleanup\|remove\|prune>` | inspect or clean up isolated git worktree branches. |

**Memory & Learning**

| Command | What it does |
| --- | --- |
| `/learn [focus]` | pull helpful personal notes, habits, and technical lessons from the thread into an approval card before saving. |
| `/memory <view\|add\|edit\|find\|profile\|maintain>` | manage personal `MEMORY.md`, search past chats (`find`), edit `USER.md` (`profile`), or tidy **the Core** lessons (`maintain`). |
| `/skills <list\|candidates\|propose\|review\|preview\|decide>` | review and approve reusable AI skill guides. |
| `/radar <status\|scan\|list\|reset\|cleanup>` | optional read-only survey of interesting open-source repositories. |

**Monitoring**

| Command | What it does |
| --- | --- |
| `/status` | see active task, queue, open approval cards, cooldowns, and project settings (with Pause/Resume buttons). |
| `/usage [scope:limit\|project\|tasks] [period:all\|7d\|24h] [target:current\|all]` | check remaining AI quota bars, reset countdowns, and per-project usage; `scope:tasks` shows completion rate, follow-ups, and duration (Claude usage is tracked separately from `agy` quota). |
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

## Limits

- **Not a code editor:** you review summaries, progress cards, and diffs in Discord.
- **Bring your own AI account:** free (MIT), but no AI credits included.
- **Built for 1 person or a small team:** local files and SQLite, not a multi-company cloud service.
- **The auto-picker guesses** difficulty from your wording; use `/model` to override.
- **Memory needs light tidying** now and then.

---

## Curated Routing Preset & Auto Version Matching

Copy `the-core/config/routing.preset.agy-claude.example.json` to `the-core/config/routing.local.json` (`claude-*` groups start `disabled: true`; set `false` when `CLAUDE_CLI_ENABLED=true`). The tier table lives in [the Core README](https://github.com/Lier6/The-Core#curated-routing-preset-configroutingpresetagy-claudeexamplejson).

> **Balancing by quota left:** with both `agy` and `claude` enabled, the bot reads the quota left on each (refreshed in the background every 5 minutes, never delaying a task) and passes it to the core. Weekly quota is weighed against its reset, so what expires soon is spent first. Projects on `auto` lean toward the CLI that fits the task and has more left; a CLI below 20% goes last. A CLI you fix for a project still wins.

> **Auto version matching:** Once family names are in `config/routing.local.json`, **the Assistant** (`src/adapters/agy-model-resolver.ts`) automatically matches future version bumps from `agy models`, and Claude short aliases (`opus`/`sonnet`/`haiku`) track the latest release.

---

## Developer & Architecture Reference

- **Runtime:** Node.js `>=24` (`node:sqlite`, native TypeScript strip-types, native `WebSocket`, **0 npm dependencies**).
- **Entrypoint:** `bin/the-assistant.ts` (CLI helpers: `setup`, `check-env`, `status`, `run --dry-run`, `register-commands --dry-run`, `smoke-hitl`, `start`).
- **Companion repo:** **the Core** (`bin/the-core.ts`), invoked strictly via CLI `--json`.
- **Note on `.env`:** `bin/the-assistant.ts` does not auto-load `.env` files. Pass `node --env-file=/path/to/the-assistant.env bin/the-assistant.ts ...` when running manually, or let `deploy/systemd/the-assistant.service` load it via `EnvironmentFile=`.
- **Claude & Thread History:** When edits are allowed, Opus plans first and delegates edits to Sonnet/Haiku (unless `strict` or `split:single` is pinned). Thread turns carry recent history (up to 8 turns / 8000 chars) as untrusted data across CLI switches.
- **Verification:** `npm test` (native `node:test`).

<details>
<summary><b>Modules (`src/`)</b></summary>

- `src/store/` — SQLite (WAL) state for runs, handoffs, approvals, per-CLI sessions, worktrees, and secret-redacted logs.
- `src/policy/` — Fail-closed Safety Gate (`AUTO_APPROVE` vs `HITL_REQUIRED` for secrets, destructive git, deletions, privileged commands, repeated errors, or invalid handoffs). Single read-only `systemctl is-active|is-enabled|show` checks and one literal `/tmp/agy-*` cleanup do not trigger approval cards.
- `src/adapters/` — `CoreCliAdapter`, `AgyCliAdapter` (`stream-json` / `acp`), plus opt-in `ClaudeCodeCliAdapter` and `CodexCliAdapter`.
- `src/discord/` — Outbound-only Discord Gateway WebSocket, bilingual EN/VI slash commands, mobile-friendly command message splitting, Embed cards, and strict `DISCORD_ALLOWED_USER_IDS` allowlist.
- `src/context/` — Prompt context, personal memory and user profile, skill installation and impact tracking.
- `src/fleet/` — Optional read-only health monitor for your Tailscale machines.
- `src/review/` — Diff review page, GitHub webhook, auto-review (opt-in).
- `src/orchestrator/` — Parallel queue with thread/directory locks, 0-token NL intent router (`nl-intent.ts`), 3-stage load routing + quota failover + 2-phase `Architect -> Worker` splitting, worktree manager, skill proposals (`skill-proposals.ts`), and Hot-Repo Radar (`hot-repo-proposals.ts`).

</details>

## License

MIT — see [LICENSE](./LICENSE).
