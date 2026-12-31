# Setup Guide — the Assistant + the Core

This guide walks you through setting up **the Assistant** + **the Core** in a few minutes by keeping your repos in your normal user folder (`~/apps`), letting your existing AI CLI handle config & checks, and consolidating all Linux `sudo` steps into **one** installer command.

![How the Assistant and the Core work together](./images/architecture.svg)

---

## Step 0 — Prerequisites

- [ ] **Node.js 24 or newer** (`node -v`). Both repositories have **0 npm dependencies**.
- [ ] **Git** (`git --version`).
- [ ] **At least one AI CLI already signed in**: `agy`, `claude` or `codex`. You do not need the ones you don't use.
- [ ] **A Discord account** and a **private Discord server**.

> **No public inbound ports required.** **the Assistant** connects outward to Discord, so it runs cleanly behind home Wi-Fi, NAT, homelab routers, or a small VPS.

---

## Step 1 — Clone Both Repos Into Your User Folder (`~/apps`)

Always clone into a folder **you own** (such as `~/apps`), **not** `/opt`:

```bash
mkdir -p ~/apps && cd ~/apps
git clone https://github.com/Lier6/The-Core.git the-core
git clone https://github.com/Lier6/The-Assistant.git the-assistant
```

> **Why `~/apps` instead of `/opt`?** `/opt` is owned by `root`. Cloning there causes `Permission denied` errors or tempts you to run `sudo git clone`, which locks the repos under `root` and breaks AI editing, `npm test`, and `git pull` in a loop. Keeping your repos in `~/apps` keeps every file owned by you. The one-shot installer in Step 5 handles `/opt` safely for 24/7 systemd runtime copies.

---

## Step 2 — Let Your AI Configure Everything (Recommended)

**Fastest path:** `cd ~/apps/the-assistant && node bin/the-assistant.ts setup` asks for the bot token from [Step 3](#step-3--create-your-discord-bot-token-only) (Enter to skip) and which AI CLIs to use, writes `~/.config/the-assistant/the-assistant.env` (mode `600`), copies the routing preset (with the Claude groups on if you choose Claude) and rebuilds the memory index. Its messages are in Vietnamese. The AI prompt below is the alternative that also runs the tests.

![Ready-made routing preset and automatic model version matching](./images/model-mapping.svg)

Start from the curated preset `config/routing.preset.agy-claude.example.json` instead of replacing placeholders by hand.

Since you already have an AI CLI (`agy`, `claude`, or `codex`), open it inside `~/apps` and paste this single prompt:

```text
Set up my local the-core and the-assistant repos inside ~/apps:
1. Check node -v (>= 24) and git --version.
2. Check which of `agy`, `claude`, `codex` are installed; if `agy` is, run `agy models`.
3. In `the-assistant`, run `node bin/the-assistant.ts setup --yes --workdir "$HOME/workspaces"`. It creates the env file and the routing config and never needs the token. Then compare the model names in `the-core/config/routing.local.json` with `agy models` and adjust only if my account uses different names.
4. Run `node bin/the-core.ts memory rebuild --json`, `node bin/the-core.ts selfcheck --strict --json`, and `npm test` inside `the-core`.
5. Run `npm test` inside `the-assistant`.
6. Tell me to create the Discord bot and to run `node bin/the-assistant.ts setup` in my own terminal, where I paste the token. Never ask me to paste it in this chat.
7. Never read, print, or modify any existing real `.env` files, keys, or tokens, and do not run `sudo`.
8. Summarize what passed and what I still have to do.
```

<details>
<summary>Prefer running commands manually?</summary>

```bash
cd ~/apps/the-core
test -f config/routing.local.json || cp config/routing.preset.agy-claude.example.json config/routing.local.json
node bin/the-core.ts memory rebuild --json
node bin/the-core.ts selfcheck --strict --json
npm test

cd ~/apps/the-assistant
npm test
mkdir -p ~/.config/the-assistant ~/.local/share/the-assistant/logs ~/workspaces
test -f ~/.config/the-assistant/the-assistant.env || cp .env.example ~/.config/the-assistant/the-assistant.env
chmod 600 ~/.config/the-assistant/the-assistant.env
```

Then edit these 5 lines in that file (the template points at `/opt` and `/var/lib`). Write full absolute paths, because `~` and `$HOME` are not expanded; replace `<HOME>` with the output of `echo $HOME`:

```ini
THE_CORE_ENTRY=<HOME>/apps/the-core/bin/the-core.ts
THE_CORE_ROOT=<HOME>/apps/the-core
THE_ASSISTANT_DB_PATH=<HOME>/.local/share/the-assistant/the-assistant.sqlite
THE_ASSISTANT_LOG_DIR=<HOME>/.local/share/the-assistant/logs
THE_ASSISTANT_WORKDIR=<HOME>/workspaces
```

</details>

---

## Step 3 — Create Your Discord Bot (Token Only)

![Create an app, get the token, paste it and invite the bot](./images/discord-bot-setup.svg)

1. Open `https://discord.com/developers/applications`, create an app, name it and press **Create**.
2. Choose **Bot** in the left sidebar, press **Reset Token** and copy the token. *(Keep it secret; it is shown once.)*
3. Run `node bin/the-assistant.ts setup` and paste the token. It looks up the Application ID and your User ID (the app owner), turns on **Message Content Intent**, prints an invite link with the right permissions, then finds the Server and Channel IDs. If the bot is in several servers or channels, it asks you to choose.

Running `setup` again on an existing env file only fills in Discord values that are still placeholders.

<details>
<summary>Fill in the values by hand</summary>

Needed when the Discord API cannot be reached, or when several people should control the bot.

- `DISCORD_APPLICATION_ID`: the app's **General Information** page.
- **Message Content Intent**: the **Bot** page, under **Privileged Gateway Intents**. Without it Discord closes the connection with code `4014`.
- Invite link: `https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot%20applications.commands&permissions=309237763088`. The number covers viewing channels, sending messages, embedding links, attaching files, reading history, creating and posting in threads, and managing channels (only needed for `/project forum`).
- `DISCORD_GUILD_ID`, `DISCORD_CHANNEL_ID`, `DISCORD_ALLOWED_USER_IDS`: turn on **Developer Mode** in Discord's settings, then right-click the server, channel and avatar to copy each ID. Separate several users with commas.

</details>

> **Choose your AI CLI:** set `AGY_CLI_ENABLED`, `CLAUDE_CLI_ENABLED` and/or `CODEX_CLI_ENABLED` to `true` (at least one; `setup` asks and fills this in). With one enabled, every task runs on it. With several, `auto` only picks among the enabled ones; to fix one, choose it in `/project config` or pass `harness:` to `/run`. Older env files without `AGY_CLI_ENABLED` still count `agy` as enabled.
>
> If using a Claude Pro/Max subscription, do **not** set `ANTHROPIC_API_KEY` (it overrides OAuth and bills pay-per-token).

---

## Step 4 — Quick Test Run (No `sudo`)

The short way:

```bash
bash ~/apps/the-assistant/deploy/start.sh
```

It reads the env file made by `setup`, restarts the bot after a crash and stops on a bad configuration. With `agy` enabled, sign in once for the bot: `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy login`. To call it directly instead:

`bin/the-assistant.ts` does **not** auto-load `.env` files. Pass Node 24's built-in `--env-file` flag when running directly:

```bash
cd ~/apps/the-assistant
node --env-file="$HOME/.config/the-assistant/the-assistant.env" bin/the-assistant.ts check-env --json
node --env-file="$HOME/.config/the-assistant/the-assistant.env" bin/the-assistant.ts start
```

Press `Ctrl+C` once the bot appears online in Discord and registers slash commands.

---

## Step 5 — Run 24/7 (One Command on Linux, or Windows Task Scheduler)

### Linux / Ubuntu 24.04 (`systemd` — 1 Command for Install & Future Upgrades)

One idempotent installer replaces the separate `sudo useradd`, `chown`, `cp`, `chmod`, and `systemctl` commands.

**Check before you run it:**

- [ ] **Message Content Intent** is enabled (Step 3).
- [ ] The test run in Step 4 worked.
- [ ] The projects the bot should work on will live in `/opt/workspaces`. On first install the service gets its own paths under `/opt` and `/var/lib`, replacing those in your `~/.config` env file; test-run history is not moved.

```bash
sudo bash ~/apps/the-assistant/deploy/install-linux.sh
```

<details>
<summary>What the installer does</summary>

1. Stages `the-assistant` and runs `npm test` as your **normal user** before touching `/opt`.
2. Creates the `the-assistant` system user/group (if missing), adds your user to the group, and sets up a shared setgid workspace folder (`/opt/workspaces`, mode `2775`; paths under `/home` are rejected because the service cannot see them) so both you/your AI and the daemon can collaborate without permission loops.
3. Seeds `/etc/the-assistant/the-assistant.env` from `~/.config/the-assistant/the-assistant.env` (only on first install; **never** overwrites an existing `/etc/the-assistant/the-assistant.env`, mode `600`).
4. Stops any running service and backs up existing runtime code + SQLite WAL/SHM state to `/var/backups/the-assistant/<timestamp>`.
5. Syncs clean runtime copies of `the-core` and `the-assistant` to `/opt/` (preserving `config/routing.local.json` and rebuilding the FTS5 index) — **your git repos in `~/apps/` stay 100% owned by you**.
6. Installs/updates `/etc/systemd/system/the-assistant.service`, verifies SHA-256 hashes, and starts/restarts the service (auto-rolling back on any failure).

**What the installer also sets up (only when missing):**
- `/opt/the-core/config/routing.local.json` from the `agy-claude` preset. Edit this file for routing changes after install.
- `/var/lib/the-assistant/.gitconfig` for the service user, with `safe.directory=*` (that user trusts every repo it opens) and a generic commit identity.
- A default ACL so new files in the workspace stay group-writable (needs `setfacl`, package `acl`).

</details>

**After the first install**

**Sign in the AI CLI for the service user.** The daemon runs as `the-assistant`, not as you, so it does not see your login. Install the CLI you enabled outside `/home` (e.g. `/usr/local/bin`), sign in once, then restart the service. The installer prints a warning when it cannot run. For `agy`:

```bash
sudo -u the-assistant -H env AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy
```

```bash
sudo systemctl restart the-assistant
```

**Mode and errors:** `THE_ASSISTANT_DEFAULT_MODE=plan|accept-edits|turbo` sets the mode for newly bound projects (default `plan`). A rejected bot token or missing intent stops the service with exit code `78`, and an invalid env value with exit code `2`, instead of restarting; check `journalctl -u the-assistant`.

**Use Claude:** install `claude` outside `/home`, set `CLAUDE_CLI_ENABLED=true` and `CLAUDE_CONFIG_DIR=/var/lib/the-assistant/.claude` in `/etc/the-assistant/the-assistant.env`, set `"disabled": false` on the `claude-*` groups in `/opt/the-core/config/routing.local.json`, sign in as below, then restart.

```bash
sudo -u the-assistant -H env CLAUDE_CONFIG_DIR=/var/lib/the-assistant/.claude claude auth login
```

**Upgrade later:** pull new commits in `~/apps/the-core` and `~/apps/the-assistant`, then run the installer again.

```bash
sudo bash ~/apps/the-assistant/deploy/install-linux.sh
```

**Live logs:** `sudo journalctl -u the-assistant -f`

### Windows 10/11 / Windows Server

> **Note:** native Windows has no shims to stop dangerous commands before they run, and the `claude`/`agy` hooks are unverified there. Prefer Ubuntu on WSL.

Clone both repos (Step 1), then create the env file outside git. In it, set the 5 Discord values and use Windows paths for `THE_CORE_ENTRY`, `THE_CORE_ROOT`, `THE_ASSISTANT_DB_PATH`, `THE_ASSISTANT_LOG_DIR`, and `THE_ASSISTANT_WORKDIR`. Run from the `the-assistant` folder:

```powershell
New-Item -ItemType Directory -Force C:\etc\the-assistant
if (-not (Test-Path C:\etc\the-assistant\the-assistant.env)) { Copy-Item .env.example C:\etc\the-assistant\the-assistant.env }
notepad C:\etc\the-assistant\the-assistant.env
```

Preview first, then register from an **Administrator** PowerShell. `-RepoDir` is required unless the repo is at `C:\the-assistant`.

```powershell
.\deploy\windows\register-task.ps1 -RepoDir $PWD.Path -WhatIf
.\deploy\windows\register-task.ps1 -RepoDir $PWD.Path -LogonType Password -StartNow
```

---

## Step 6 — First 5 Minutes on Discord

![Preview of the Discord /model panel, live progress, and safety card](./images/discord-workflow.svg)

1. `/help` — quick command reference (ephemeral).
2. `/project bind` — link a channel or forum to a project folder inside `THE_ASSISTANT_WORKDIR`.
3. `/model` — interactive panel for **Auto**, pinning a model/CLI, **Flexible / Strict**, **Tier / Capability**, and 0-token preview via `/model test:<prompt>`.
4. `/run` — queue a task in a dedicated thread (default mode is read-only `plan`; switch to `accept-edits` or `turbo` in `/project config` when ready). Newly bound projects also start in `plan`; already bound projects keep their mode. In `turbo`, git repositories are edited in a separate worktree and dangerous commands need approval before they run by default (`THE_ASSISTANT_PREEXEC_GATE=all`: `PreToolUse` hooks for `claude`/`agy`, plus `PATH`/`SHELL` and interpreter shims for `agy`/`codex`). Use `workflow:decompose` to split a large goal into parallel worktree subtasks. See [parallel tasks and review](../README.md#parallel-tasks-pre-run-approval-and-diff-review).
5. `/status` & `/usage` — monitor queue state and remaining AI quota.

---

## Step 7 — Troubleshooting FAQ

| Problem | Most Likely Cause | Quick Fix |
| --- | --- | --- |
| `Permission denied` when cloning or editing in `/opt` | Cloned directly into root-owned `/opt` or ran `sudo git clone` | Clone into `~/apps` instead (Step 1) and let `sudo bash ~/apps/the-assistant/deploy/install-linux.sh` manage `/opt` runtime copies. |
| Repeated `sudo` / root-owned file errors during AI edits | AI tried running `sudo` or editing files under `/opt` | Keep working repos in `~/apps` and run `install-linux.sh` once after changes. |
| `Missing required env: DISCORD_BOT_TOKEN` | Started `bin/the-assistant.ts` without `--env-file` | Pass `--env-file="$HOME/.config/the-assistant/the-assistant.env"` (Step 4). |
| AI CLI fails mentioning model `heavy-high` | `routing.local.json` still has placeholder names | Re-run the Step 2 prompt or replace placeholders with exact `agy models` names. |
| `node:sqlite` or syntax error | Node.js older than v24 | Install Node.js 24 LTS+ (`node -v`). |
| Bot ignores slash commands | `DISCORD_ALLOWED_USER_IDS` mismatch | Enable Developer Mode -> right-click your avatar -> Copy User ID and update `.env`. |
| `403 Missing Permissions` on `/project forum` | Bot lacks `Manage Channels` | Re-invite with `Manage Channels`, or create the forum manually and run `/project bind`. |
| `selfcheck` warns about memory drift | Edited or pulled new `data/memory/*.md` files | Run `node bin/the-core.ts memory rebuild --json` inside `~/apps/the-core`. |
