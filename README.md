[Tiếng Việt](./README.vi.md) | **English**

# the Assistant

**Your private Discord remote control for AI coding helpers** — run it on your own computer, homelab, or small server with **zero extra packages** (`0` npm dependencies, Node.js 24+).

> **Understand it in 30 seconds:** Imagine texting your own private Discord channel from your phone: *"Fix this bug"*, *"Check why the server restarted"*, or *"Summarize this project"*. **the Assistant** receives the message, asks **the Core** to pick the right AI model and remember past lessons, runs your AI CLI inside an approved folder, and **always pauses to ask your permission with Approve / Reject buttons** before doing anything risky.

![How the Assistant and the Core work together](./docs/images/architecture.svg)

---

## What It Helps You Do

- **Control your coding projects from your phone:** Send tasks in Discord threads, watch live progress cards, and stop or adjust work anytime — no messy terminal needed for daily use.
- **Keep risky actions safe:** Deleting files, pushing code, touching password (`.env`) files, or running admin commands automatically stop and wait for you to tap **Approve**, **Reject**, or **Pause**.
- **Save AI quota without thinking about it:** Paired with **the Core**, easy questions go to fast/light models, hard tasks go to strong models (or split into *plan first -> build second*), and if one model hits its limit, it switches automatically.
- **Remember what worked before:** Personal notes stay separate from technical project lessons, so the setup gets more helpful over time without mixing up projects.
- **Built-in Discord UX rules (`config/SOUL.example.md`):** Ships ready with mobile-friendly command-block splitting (`---------` separators), automatic image attachment via absolute paths, and a 1-line Context & Quota Guard reminder at the end of every reply.

---

## Pros & Cons

### What You'll Love (Pros)
- **Lightweight and easy to trust:** Built with plain Node.js 24 and **0 third-party npm packages** — uses very little memory and has no hidden framework bloat.
- **No public internet ports needed:** It reaches *out* to Discord instead of exposing your computer to the internet. Even your home Wi-Fi or a mini PC works safely.
- **You stay in the driver's seat:** Only your Discord User ID is allowed to control it, and every high-risk step pauses for a manual button tap.
- **Gets smarter over time:** Saves verified lessons, proposes reusable skill guides for you to approve, and remembers personal preferences separately from code lessons.
- **Works with the AI tools you already have:** Uses `agy` by default, with optional support for `claude` and `codex` using your own accounts or API keys.
- **Cleanly separated from `the Core`:** **the Core** works by itself if you never want Discord; **the Assistant** talks to it cleanly via CLI JSON.

### Honest Trade-Offs (Cons)
- **Quick AI-assisted setup:** You need Node.js 24, a free Discord bot, and `config/routing.local.json` — clone into `~/apps` and paste one prompt so your AI CLI copies the curated preset (`routing.preset.agy-claude.example.json`) and configures everything automatically. Future model version bumps auto-match from `agy models`.
- **Not a visual code editor:** You review summaries, progress cards, and diffs in Discord threads — it does not replace VS Code for line-by-line editing.
- **Bring your own AI account:** This project is free (MIT), but it does not include free AI credits. You connect your own `agy`, `claude`, or `codex` subscription/API key.
- **Built for 1 person or a small team:** Uses simple local files and SQLite, not a giant multi-company cloud service.
- **Smart auto-picker isn't psychic:** It guesses task difficulty from your message wording; for tricky wording, tap `/model` to override it manually.
- **Memory appreciates light tidying:** Even with separate project folders and automatic aging, occasional cleanup keeps notes crisp.

---

## Setup Guide (AI-Assisted, Zero `/opt` Friction)

Start with the illustrated guide:

- **English:** [`docs/SETUP.md`](./docs/SETUP.md)
- **Tiếng Việt:** [`docs/SETUP.vi.md`](./docs/SETUP.vi.md)

The fast 3-step flow:
1. Clone both repos into `~/apps` (your normal user folder — never `/opt`, zero `sudo git clone`).
2. Paste **one prompt** into your existing AI CLI (`agy`, `claude`, or `codex`) to copy the curated routing preset (`the-core/config/routing.preset.agy-claude.example.json`), create `.env`, and run tests.
3. For 24/7 Linux `systemd` deployment, run **one single command**: `sudo bash ~/apps/the-assistant/deploy/install-linux.sh` (handles staging tests, backup, `/opt` runtime copies, `systemd`, and automatic rollback).
   Before using it: enable **Message Content Intent**, sign in `agy` for the `the-assistant` service user (see [SETUP](docs/SETUP.md)), and note that new projects start in read-only `plan`. In `turbo` the safety gate reviews results only **after** the run. Set `THE_ASSISTANT_DEFAULT_MODE` to change the mode for new projects; a bad token or missing intent stops the service (exit `78`).

---

## Curated Routing Preset & Auto Version Matching

Copy `the-core/config/routing.preset.agy-claude.example.json` straight to `the-core/config/routing.local.json` (`claude-*` groups start `disabled: true` — flip to `false` when `CLAUDE_CLI_ENABLED=true`):

| Tier | Primary -> Fallback Order | Typical Role |
| --- | --- | --- |
| `high` | `neon-coding` → `orchestrator-neon` → `claude-opus` *(opt-in)* → `carbon-deep` → `orchestrator-carbon` → `claude-sonnet` *(opt-in)* | Single-repo coding/architecture (`neon-coding`), `deep_audit` (`claude-opus`), `system_architect` (`carbon-deep` / `orchestrator-carbon`) |
| `medium` | `orchestrator-neon` → `claude-sonnet` *(opt-in)* → `neon-coding` → `light-ops` | Multi-file feature work & tests |
| `low` | `light-ops` (`gemini-helium-medium`) → `claude-sonnet` *(opt-in)* → `fast-triage` | Targeted edits, ops checks, config tweaks |
| `fast` | `fast-triage` (`gemini-helium-low`) → `light-ops` → `claude-sonnet` *(opt-in, delegated Haiku only)* | Triage, log compression, quick lookups |

> **Auto version matching:** Once family names are in `config/routing.local.json`, **the Assistant** (`src/adapters/agy-model-resolver.ts`) automatically matches future version bumps from `agy models` across releases, and Claude short aliases (`opus`/`sonnet`/`haiku`) track the latest release automatically.

---

## 15 Discord Slash Commands

Everything is organized into 15 clean commands:

### Chat & Tasks
- `/help [topic]` — quick guide to every command (visible only to you).
- `/run prompt [workflow:plan|grill|goal] [workdir] [isolation] [harness] [tier] [split]` — queue a new task (`plan` reads safely, `grill` asks clarifying questions first, `goal` carries out the work). Auto-creates a thread in bound channels (or reuses the active thread), posts the full reply inside the thread, and removes the Stop button once finished.
- `/stop` — stop the task running right now.
- `/compact [focus]` — summarize a long thread into a short note and start a fresh session to save quota.
- `/new` — clear the current thread's session and start completely fresh.

### Models & Routing
- `/model [test]` — interactive panel with dropdowns for **Model**, **CLI**, **Load Tier**, and **Phase Split**, plus buttons for **Reset to Auto**, **Flexible / Strict**, **Tier / Capability priority**, and the routing matrix. Use `/model test:<prompt>` for a 0-token preview.

### Projects & Worktrees
- `/project <config|bind|forum|kanban>` — edit project settings (`mode`, `isolation`, `busy`), connect a channel (`bind`), create a forum (`forum`), or open the Kanban board (`kanban`).
- `/worktree <list|inspect|cleanup|remove|prune>` — inspect or clean up isolated git worktree branches.

### Memory & Learning
- `/learn [focus]` — pull helpful personal notes, habits, and technical lessons from the thread into an approval card before saving.
- `/memory <view|add|edit|find|profile|maintain>` — manage personal `MEMORY.md`, search past chats (`find`), edit `USER.md` (`profile`), or tidy **the Core** lessons (`maintain`).
- `/skills <list|candidates|propose|review|preview|decide>` — review and approve reusable AI skill guides.
- `/radar <status|scan|list|reset|cleanup>` — optional read-only survey of interesting open-source repositories.

### Monitoring
- `/status` — see active task, queue, open approval cards, cooldowns, and project settings (with Pause/Resume buttons).
- `/usage [scope:limit|project] [period:all|7d|24h] [target:current|all]` — check remaining AI quota bars, reset countdowns, and per-project usage (Claude usage is tracked separately from `agy` quota).
- `/fleet [node]` — check health of your personal Tailscale machines (optional, read-only).

---

## Natural-Language Commands (0-Token, No Slash Needed)

Inside any project-bound channel or thread, you can type plain English or Vietnamese (with or without diacritics) instead of memorizing slash flags:

- **Per-turn overrides** (leading phrase separated by comma/colon/space, `to`/`để`, or trailing/parenthesized):
  - `use opus for this prompt, ...` / `xài opus đọc 4 repo` → `claude • opus` (`high`)
  - `xài claude ...` / `use claude review this file` → `claude` harness (`auto` tier, clears project's pinned model for that turn; **Haiku only runs work delegated by Opus**, so direct `xài haiku` bumps to Sonnet `low` with a note)
  - `xài orchestrator neon ...` / `xài orchestrator carbon ...` / `neon high` / `carbon` / `helium` / `agy` / `codex`
  - Chain modifiers: `xài opus + worktree + chỉ đọc + bậc medium, ...`, `grill`, `goal`, `phased`, `single`.
- **Standalone slash shortcuts** (single-line, no attachments): `compact` / `nén thread` (supports `focus ...` / `tập trung vào ...`), `learn` / `lưu bài học`, `new session` / `phiên mới`, `stop` / `dừng lại`, `status` / `xem trạng thái`, `usage` / `xem quota`, `model panel` / `mở bảng model`, `help` / `hướng dẫn`.
- **Persistent project settings:** `đổi mặc định sang claude|agy|codex|auto`, `ghim <model>` (`ghim haiku` is rejected), `gỡ ghim` / `clear model`, `quay về auto` / `reset model`, `đổi bậc mặc định sang ...`, `đổi chia pha sang ...`.
- **False-positive guards:** A directive at the end of a prompt must follow punctuation, sit in parentheses, or say `for this prompt`; negated ones (`review repo, don't use claude`) are ignored. Questions and comparisons (e.g., `tại sao opus tốn nhiều tiền?`, `xài claude hay neon tốt hơn?`) do not trigger overrides.

---

## Developer & Architecture Reference

- **Runtime:** Node.js `>=24` (`node:sqlite`, native TypeScript strip-types, native `WebSocket`, **0 npm dependencies**).
- **Entrypoint:** `bin/the-assistant.ts` (CLI helpers: `check-env`, `status`, `run --dry-run`, `register-commands --dry-run`, `smoke-hitl`, `start`).
- **Companion repo:** **the Core** (`bin/the-core.ts`), invoked strictly via CLI `--json`.
- **Note on `.env`:** `bin/the-assistant.ts` does not auto-load `.env` files. Pass `node --env-file=/path/to/the-assistant.env bin/the-assistant.ts ...` when running manually, or let `deploy/systemd/the-assistant.service` load it via `EnvironmentFile=`.
- **Modules (`src/`):**
  - `src/store/` — SQLite (WAL) state for runs, handoffs, approvals, per-CLI sessions, worktrees, and secret-redacted logs.
  - `src/policy/` — Fail-closed Safety Gate (`AUTO_APPROVE` vs `HITL_REQUIRED` for secrets, destructive git, deletions, privileged commands, repeated errors, or invalid handoffs). Single read-only `systemctl is-active|is-enabled|show` checks and one literal `/tmp/agy-*` cleanup do not trigger approval cards.
  - `src/adapters/` — `CoreCliAdapter`, `AgyCliAdapter` (`stream-json` / `acp`), plus opt-in `ClaudeCodeCliAdapter` and `CodexCliAdapter`.
  - `src/discord/` — Outbound-only Discord Gateway WebSocket, bilingual EN/VI slash commands, mobile-friendly command message splitting, Embed cards, and strict `DISCORD_ALLOWED_USER_IDS` allowlist.
  - `src/orchestrator/` — Single-flight queue, 0-token NL intent router (`nl-intent.ts`), 3-stage load routing + quota failover + 2-phase `Architect -> Worker` splitting, worktree manager, skill proposals, and Hot-Repo Radar.
- **Claude & Thread History:** When edits are allowed, Opus plans first and delegates edits to Sonnet/Haiku (unless `strict` or `split:single` is pinned). Thread turns carry recent history (up to 8 turns / 8000 chars) as untrusted data across CLI switches.
- **Verification:** `npm test` (231 native `node:test` tests).

## License

MIT — see [LICENSE](./LICENSE).
