[Tiếng Việt](./README.vi.md) | **English**

# the Assistant

**the Assistant** is a zero-dependency Node.js 24 (`node:sqlite`, native TypeScript strip-types, native `WebSocket`, **0 npm dependencies**) self-hosted orchestrator and outbound Discord HITL control plane designed for Linux servers, homelabs, and VPS hosts (Ubuntu 24.04). It pairs with **the Core** (`bin/the-core.ts`) as two independent MIT-licensed repositories connected strictly through CLI JSON outputs.

- CLI entrypoint: `bin/the-assistant.ts` (package: `the-assistant`)
- Companion knowledge & routing core: **the Core** (`bin/the-core.ts`, package: `the-core`)

## Quick Setup & `/setting` (Routing Policies)

Both routing policies can be chosen **at install time in `.env`** or **changed live in Discord via `/setting`** (no restart required, persisted in SQLite `daemon_state`):

| Setting | `.env` Install Default | Discord `/setting` Command | Behavior |
| --- | --- | --- | --- |
| **Pinned Model Policy** | `THE_ASSISTANT_PINNED_MODEL_POLICY=flexible` | `/setting pinned_policy:flexible\|strict` | `flexible` *(default)*: still allows failover, tier escalation & 2-phase split to bypass the pinned model when needed.<br>`strict`: locks the pinned model (disables phased split, failover & escalation while pinned). |
| **Capability Routing Mode** | `THE_ASSISTANT_CAPABILITY_MODE=tier_first` | `/setting capability_mode:tier_first\|capability_first` | `tier_first` *(default)*: keeps tier order (`tIdx`) ahead of capabilities; applies capability filtering only when `--capabilities` is explicit.<br>`capability_first`: prioritizes capability-matching groups ahead of tier order and auto-infers `reasoning`/`code` in `route auto`. |
| **Reset to `.env`** | — | `/setting reset:defaults` | Clears runtime overrides and falls back to `.env` install defaults. |

> Run `/setting` (with no arguments) to inspect active values and their source (`runtime /setting`, `.env`, or `default`). Also see `/help` and `/help topic:routing`.

## Self-Learning & Continuous Improvement

Rather than acting as a stateless command runner, **the Assistant + the Core** forms a closed, human-reviewed learning loop that compounds over time:

- **Dual-Memory Separation:** **the Assistant** keeps personal preferences (`USER.md`), operational/personal notes (`MEMORY.md`, max 2200 chars), and past conversation search (`session_recall_fts`, `/recall`) strictly local inside `~/.the-assistant/` and SQLite. **the Core** keeps only verified technical/code lessons with `project:<slug>` scoping, temporal decay, and reinforcement scoring. `/memory` provides full curation (`audit`, `compact` with auto-compact retry at the 2200-char cap, `archive`, `supersede`, `promote`, and `sync`).
- **Dynamic Skills Hub:** Recurring verified lessons can be proposed as draft skills (`/skills propose`), previewed inside a dedicated Discord Forum channel, and manually approved or rejected before installing reusable `SKILL.md` guides.
- **Dual-Sandbox Hot-Repo Radar:** Opt-in weekly scanning surfaces relevant open-source repositories, inspects them inside an isolated read-only clone first, and only evaluates approved ideas in a separate git worktree.
- **Multi-CLI Worktree Execution:** Runs `agy` by default and supports opt-in `claude` and `codex` CLI adapters using your own subscriptions or API keys. Each CLI maintains isolated session IDs in `threads.conversations_json` and can run in shared or per-CLI git worktrees (`/run harness:all isolation:worktree`).
- **3-Stage Load Tiering, Model Selection & Phased Splitting:** Pairs **the Core**'s 16-dimension EN/VI load classifier (`NHE` / `VUA` / `NANG`) with Unicode NFC normalization, structural guardrails (stack traces, multi-file refs, ambiguous turns, post-failure bumps, and ambiguity hints in `/model action:test`), generation-agnostic CLI catalog normalization, quota-family failover, and automatic 2-phase `Architect -> Worker` execution (`high/plan` read-only blueprint handed off to a `low`/`medium` implementation worker with 1-step failure tier escalation).

## Pros & Cons of the `the Core` + `the Assistant` Combo

### Strengths (Pros)
- **Zero npm dependencies on Node.js >=24:** Native `node:sqlite`, native TypeScript strip-types, and native `WebSocket` keep memory usage low and make security auditing straightforward on low-spec homelabs or VPS nodes.
- **Compounding self-learning loop & Dual-Memory:** Project-scoped Markdown lessons with temporal decay/reinforcement, FTS5 retrieval (strictly separated from personal `MEMORY.md` and `/recall`), human-gated dynamic skills, and dual-sandbox hot-repo radar turn solved problems into reusable project guidance.
- **Outbound-only Discord control plane + fail-closed HITL:** Connects outbound to Discord Gateway with zero public inbound ports (opt-in Fleet telemetry binds a token-protected HTTP ingest endpoint to `127.0.0.1:8787` or a private network by default) and pauses automatically for explicit approval before touching secrets, git history, deletions, or system commands.
- **Multi-CLI flexibility, load splitting & quota protection:** Orchestrates `agy` plus opt-in `claude` and `codex` CLIs in isolated git worktrees backed by **the Core**'s 16-dimension load routing (`tier_first`/`capability_first`), 2-phase `Architect -> Worker` splitting, live `/setting` overrides, per-project `/usage` analytics, and 3-state `429`/quota circuit breaker.
- **Clean 2-repo MIT boundary:** **the Core** contains zero daemon, bot, or network code and can be adopted standalone; **the Assistant** invokes it only via `--json` CLI calls.

### Trade-offs (Cons)
- **No desktop visual diff GUI:** Even with rich Discord Embeds for `/help`, `/model`, `/usage`, `/kanban`, and live progress, code diff review still happens through Discord threads, `/worktree action:inspect`, or your local terminal rather than an embedded desktop editor.
- **Bring-your-own Node 24 & CLIs:** Requires Node.js `>=24` plus installed agent CLIs (`agy`, optional `claude`/`codex`) and user subscriptions/API keys; upstream CLI flag changes need periodic smoke checks.
- **Initial remote setup overhead:** Full remote operation requires creating a Discord bot/guild, setting allowlisted user IDs, hardening a systemd service + env file (and deploying node agents/tokens if enabling Fleet).
- **Single-operator / small-team focus:** Built around local SQLite and a single-flight queue per project (with read-only `/fleet` health monitoring for personal nodes) — not multi-tenant SaaS or visual no-code workflows.
- **Memory still benefits from periodic curation:** Despite `project:<slug>` scoping, Dual-Memory separation, and temporal decay, keeping recall sharp still relies on periodic `/memory` curation and keeping `MEMORY.md` under 2200 chars.
- **Claude usage is reported separately:** Tokens and estimated cost come from Claude CLI reports and are not counted in the `agy` quota percentage.
- **Automatic tier selection is heuristic:** Routing uses EN/VI heuristics (Unicode NFC normalized in both **the Core** and **the Assistant**, backed by structural guardrails); unusual phrasing can still pick the wrong tier, so force it with `/tier` or the `tier` option of `/run` when it matters.

## 3-Layer Architecture

```mermaid
flowchart LR
    U["Operator (Discord Forum / Slash Commands)"] -->|Outbound WebSocket only| A["the Assistant (bin/the-assistant.ts)"]
    A -->|"CLI --json (no internal imports)"| C["the Core (bin/the-core.ts)"]
    A --> W1["agy CLI (stream-json)"]
    A --> W2["claude CLI (opt-in)"]
    A --> W3["codex CLI (opt-in)"]
    C --> M["Markdown SSOT + node:sqlite FTS5"]
    C --> R["Dynamic Router + Circuit Breaker"]
```

## 5 Core Modules (`src/`)

- **`src/store/`** — SQLite (`node:sqlite`, WAL mode) tracking `runs`, `handoffs`, `hitl_queue`, `event_logs`, per-CLI `threads.conversations_json`, `worktrees`, and `consecutive_errors` with secret redaction before writes.
- **`src/policy/`** — Fail-closed Policy Gate classifying risk:
  - `LOW`: auto-approved (`AUTO_APPROVE`).
  - `HIGH`: pauses for Discord HITL (`HITL_REQUIRED`) when touching `.env`/secrets (except `*.env.example`/`sample`/`template`), `git push`/`merge main`/`reset --hard`, deletions, system commands (`sudo`, `systemctl`, `chmod`, `apt`, ...), malformed/missing handoff JSON, reviewer rejection, or `consecutive_errors >= 2` (default; `THE_ASSISTANT_MAX_CONSECUTIVE_ERRORS`, minimum 2).
  - Exceptions: a single unchained `systemctl is-active` / `is-enabled` / `show -p <state>` check, and read-only inspection commands that merely mention those words, do not require approval. Exactly one `rm -rf` on an explicit path under `/tmp/agy-*` is auto-approved (checked on the command string only).
  - `verifyStatus=FAIL` or `status=blocked` alone does **not** raise a HITL card; the reply carries a warning instead, so read it before using the result.
- **`src/adapters/`** — `WorkerAdapter` interface + fail-closed `parseHandoffJson`:
  - `CoreCliAdapter`: invokes **the Core** solely through CLI `--json`.
  - `AgyCliAdapter`: headless `agy` CLI wrapper (`stream-json` NDJSON or `acp` JSON-RPC).
  - Opt-in `ClaudeCodeCliAdapter` (`claude -p --output-format stream-json --verbose`) and `CodexCliAdapter` (`codex exec --json ... -`) supporting BYO subscriptions/API keys; fail-closed (`NOT_IMPLEMENTED`) until `CLAUDE_CLI_ENABLED=true` / `CODEX_CLI_ENABLED=true`.
- **`src/discord/`** — Outbound-only Discord Gateway WebSocket (`WebSocket` native, no open inbound ports), bilingual EN/VI slash command localizations, ephemeral ACKs for read-only views, rich Embed cards (`/help`, `/model`, `/usage`, `/kanban`, live task progress with `Load Tier`, `Model / CLI`, and `Load Split Phases`), HITL cards (`Approve` / `Reject` / `Pause`), and strict `DISCORD_ALLOWED_USER_IDS` allowlist enforcement.
- **`src/orchestrator/`** — Single-flight task queue, 3-stage load routing + quota-family failover + 2-phase `Architect -> Worker` load splitter, worktree manager (shared thread handoff or per-CLI parallel worktrees), non-blocking skill proposal pipeline, hot-repo radar coordinator, and `Worker -> Reviewer -> Policy Gate -> HITL / Auto-Approve` loop.

## Claude CLI & Thread History

- With edits allowed, an Opus route only writes the blueprint in plan mode and delegates implementation to Sonnet or Haiku (not when `strict` or `split:single` is pinned). Haiku only serves as a delegated worker, never for direct chat turns.
- When `agy` runs out of quota and Claude is enabled, failover goes to the Claude CLI.
- Claude usage (tokens, cache hit %, and CLI-reported estimated cost) is tracked separately from `agy` quota; `/usage` adds a 24h digest on `scope:limit`, per-project share on `target:all`, live plan reset countdowns (`<t:unix:R>`), and a 60s cache TTL.
- Tasks in a Discord thread receive earlier turns (up to 8 turns / 8000 characters) as untrusted data, so context survives a CLI or session switch. This adds tokens to each turn.
- Shell command blocks (and single-line unlabelled code fences) are sent as separate raw messages so they are easy to copy on Discord mobile.

## CLI & Discord Slash Commands

```bash
npm test
node bin/the-assistant.ts check-env --json
node bin/the-assistant.ts status --json
node bin/the-assistant.ts run --prompt "summarize repo" --mode plan --dry-run --json
node bin/the-assistant.ts register-commands --dry-run --json
node bin/the-assistant.ts smoke-hitl --timeout 60
```

- `/help [topic]` — interactive categorized Embed guide (`quickstart`, `routing`, `projects`, `skills`, `ops`), delivered ephemerally.
- `/setting [pinned_policy] [capability_mode] [reset]` — inspect or live-toggle pinned-model policy (`flexible|strict`) and capability routing mode (`tier_first|capability_first`); use `reset:defaults` to restore `.env`.
- `/model [action] [model] [prompt]` — inspect active routing/overrides (`status`), list detected CLI models (`catalog`), run a 0-token load/model/split simulation (`test`), pin a model (`set`), or return to dynamic routing (`clear`).
- `/tier [tier] [split]` — inspect or update the routing load tier (`auto|fast|low|medium|high`) and load-splitting strategy (`auto|single|phased`).
- `/run prompt [workdir] [isolation] [harness] [tier] [split]` — queue a plan task on the single-flight SQLite queue (supports `harness:all` with `isolation:worktree` plus per-run tier/split overrides).
- `/status` — inspect daemon state (`RUNNING`/`PAUSED`), active task, queue depth, open HITL cards, cooldowns, and project mode/tier/model (ephemeral).
- `/usage [scope:limit|project] [period:all|7d|24h] [target:current|all]` — inspect live quota bars with `<t:unix:R>` reset countdowns, or detailed per-project `%` share, bucket, tier, model, and phased-split breakdowns across 24h/7d/all-time windows (ephemeral). Inside a thread it also shows that thread's own usage; `scope:limit` includes Claude plan limits when the Claude CLI is enabled.
- `/pause` / `/resume` — pause or resume pulling new tasks from the queue.
- `/bind name workdir [busy_mode] [mode] [harness] [tier]` — bind a Discord channel to a workspace (`default_mode=turbo`, Policy Gate + HITL remain active).
- `/mode <turbo|accept-edits|plan> [isolation] [harness] [split]` — change execution mode, isolation default, preferred CLI, or load-splitting strategy for the current channel/thread.
- `/busy <queue|steer>` — choose how new messages behave while a thread is busy.
- `/skills [action] [target]` — manage Dynamic Skills (`list`, `propose`, `candidates`, `preview`, `approve`, `reject`) via the non-blocking proposal queue.
- `/kanban` — view the current project's 5-column kanban Embed (ephemeral).
- `/memory <view|add|patch|remove|compact|audit|archive|supersede|promote|sync> [text] [match]` — manage personal `MEMORY.md` notes (max 2200 chars, 80% warning, auto-compact on cap) and curate **the Core** lessons (`audit`, `archive`, `supersede`, `promote`, `sync`).
- `/recall query [scope] [limit]` — search past conversations and completed task summaries via local SQLite FTS5 (ephemeral).
- `/fleet [action]` — inspect read-only Tailscale fleet node health (ephemeral).
- `/new` — reset conversation sessions in the current thread.
- `/stop` — stop the currently running task.

On daemon startup (`start`), guild slash commands are re-synced to the Discord API (best-effort).

## Environment Configuration

Copy `.env.example` to `/etc/the-assistant/the-assistant.env` (`chmod 600`). Key variables:

- **Discord:** `DISCORD_BOT_TOKEN`, `DISCORD_APPLICATION_ID`, `DISCORD_GUILD_ID`, `DISCORD_ALLOWED_USER_IDS`, `DISCORD_SLASH_COMMANDS_ENABLED=true` (keeps `intents=1`, no `MESSAGE_CONTENT` required).
- **Workspace boundaries:** `THE_ASSISTANT_WORKDIR` (required; blocks `..` and escaping symlinks), optional `THE_ASSISTANT_ALLOWED_WORKDIRS` (comma-separated).
- **Core & CLI workers:** `THE_CORE_BIN`, `THE_CORE_ENTRY`, `THE_CORE_ROOT`, `AGY_CLI_BIN`, `AGY_CLI_TIMEOUT_MS` (default `300000`), `AGY_CLI_DISABLE_SLASH_COMMANDS` (default `false`).
- **Opt-in multi-CLI adapters:** `CLAUDE_CLI_ENABLED` / `CLAUDE_CLI_BIN` and `CODEX_CLI_ENABLED` / `CODEX_CLI_BIN` (disabled by default; separate sessions stored per CLI in `threads.conversations_json`).
- **Context & skill path overrides:** `THE_ASSISTANT_SOUL_PATH` (fallback `~/.the-assistant/SOUL.md` then `config/SOUL.example.md`), `THE_ASSISTANT_USER_PATH` (fallback `~/.the-assistant/USER.md`), `THE_ASSISTANT_SKILLS_DIR` (fallback `~/.the-assistant/skills`; set a writable path such as `/var/lib/the-assistant/skills` when `ProtectHome=true`).
- **Claude Pro/Max (headless):** use `CLAUDE_CONFIG_DIR` (`claude auth login`) or `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`); do not set `ANTHROPIC_API_KEY` with a subscription, it overrides OAuth and bills per token.

## Linux Deployment (Ubuntu 24.04 + systemd)

1. Place your hardened env file at `/etc/the-assistant/the-assistant.env` (`chmod 600`).
2. Install `deploy/systemd/the-assistant.service` to `/etc/systemd/system/the-assistant.service` (keeps `ProtectHome=true`, uses `StateDirectory=the-assistant`, `HOME=/var/lib/the-assistant`, `XDG_CONFIG_HOME=/var/lib/the-assistant/.config`, and `ReadWritePaths=/var/lib/the-assistant /opt/workspaces`).
3. Enable and start:

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now the-assistant
```

## License

MIT — see [LICENSE](./LICENSE).
