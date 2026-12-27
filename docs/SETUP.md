# Illustrated Setup Guide — the Assistant + the Core

This step-by-step guide walks you from zero to a working Discord remote control for your AI coding tools — written for both beginners and experienced users.

![How the Assistant and the Core work together](./images/architecture.svg)

---

## Step 0 — What You Need Before Starting

Check off these 4 items:

- [ ] **Node.js 24 or newer** (check with `node -v`). Both repositories use **0 external npm packages**.
- [ ] **Git** (check with `git --version`).
- [ ] **At least one AI CLI tool installed and signed in**:
  - `agy` (default), or optionally `claude` / `codex` using your own subscription or API key.
- [ ] **A free Discord account** and a **private Discord server** where only you (or your trusted teammates) are members.

> **No public internet ports required.** The Assistant connects outward to Discord, so it works behind home Wi-Fi, NAT, homelab routers, or a small VPS.

---

## Step 1 — Download Both Repositories

Put both repositories side by side (for example under `/opt/` on Linux, or any folder you prefer):

```bash
git clone https://github.com/Lier6/The-Core.git the-core
git clone https://github.com/Lier6/The-Assistant.git the-assistant
```

Quick health check:

```bash
node -v
cd the-core && npm test
cd ../the-assistant && npm test
```

You do **not** need to run `npm install`.

---

## Step 2 — Replace Placeholder Model Names in `the-core`

![Replace placeholder model names with real models](./images/model-mapping.svg)

The starter file `the-core/config/routing.example.json` uses neutral placeholder labels (`heavy-high`, `heavy-medium`, `light-low`, `fast-low`). If you skip this step, your AI CLI will receive those fake names and fail.

1. List the real models available on your account:

```bash
agy models
```

2. Copy the template to a private local file (already gitignored):

```bash
cd the-core
cp config/routing.example.json config/routing.local.json
```

3. Open `config/routing.local.json` and replace the placeholder strings in `models` and `defaultModel` (for `heavy-high`, `heavy-medium`, `light-low`, `fast-low`) with real names printed by `agy models`.
   - If you also use `claude` or `codex`, remove `"disabled": true` for that group and plug in your real model IDs.
4. Build the local search index and verify your config:

```bash
node bin/the-core.ts memory rebuild --json
node bin/the-core.ts selfcheck --strict --json
```

You should see `"ok": true` and `"error": 0`.

---

## Step 3 — Create Your Discord Bot & Copy 3 IDs

![4-step visual guide to creating a Discord Bot](./images/discord-bot-setup.svg)

1. Go to `https://discord.com/developers/applications` and click **New Application**.
2. On **General Information**, copy your **Application ID** (`DISCORD_APPLICATION_ID`).
3. Open the **Bot** tab, click **Reset Token**, and copy the token (`DISCORD_BOT_TOKEN`). **Never share or commit this token.**
   - You do **not** need to turn on *Message Content Intent* because slash commands handle everything cleanly.
4. Open **OAuth2 -> URL Generator**:
   - Under **Scopes**, tick `bot` and `applications.commands`.
   - Under **Bot Permissions**, tick `Send Messages`, `Create Public Threads`, `Send Messages in Threads`, `Read Message History`, `Attach Files`, and `Manage Channels` *(only needed if you want `/project forum` to create forum channels for you)*.
   - Open the generated URL and invite the bot to your private server.
5. In the Discord app, go to **User Settings -> Advanced** and turn **Developer Mode ON**.
6. Right-click to copy 3 IDs:
   - Your **Server icon** -> **Copy Server ID** (`DISCORD_GUILD_ID`)
   - A **Text Channel** -> **Copy Channel ID** (`DISCORD_CHANNEL_ID`)
   - **Your own avatar** -> **Copy User ID** (`DISCORD_ALLOWED_USER_IDS`)

---

## Step 4 — Create Your `.env` File Outside Git

Always store your secrets **outside** the repository folder (for example `/etc/the-assistant/the-assistant.env` on Linux):

```bash
mkdir -p /etc/the-assistant
cp the-assistant/.env.example /etc/the-assistant/the-assistant.env
chmod 600 /etc/the-assistant/the-assistant.env
```

Fill in the **essential variables** first:

```env
# 1. Discord Bot & access lock
DISCORD_BOT_TOKEN=paste_your_bot_token_here
DISCORD_APPLICATION_ID=paste_your_application_id_here
DISCORD_GUILD_ID=paste_your_server_id_here
DISCORD_CHANNEL_ID=paste_your_channel_id_here
DISCORD_ALLOWED_USER_IDS=paste_your_user_id_here
DISCORD_SLASH_COMMANDS_ENABLED=true

# 2. Where the Assistant stores its database & logs
THE_ASSISTANT_DB_PATH=/var/lib/the-assistant/data/the-assistant.sqlite
THE_ASSISTANT_LOG_DIR=/var/lib/the-assistant/logs

# 3. Link to the-core (adjust paths if you cloned elsewhere)
THE_CORE_BIN=node
THE_CORE_ENTRY=/opt/the-core/bin/the-core.ts
THE_CORE_ROOT=/opt/the-core

# 4. Default AI CLI & allowed project folder
AGY_CLI_BIN=agy
THE_ASSISTANT_WORKDIR=/opt/workspaces
```

> **Optional features (leave commented out until you need them):**
> - **Claude CLI / Codex CLI:** set `CLAUDE_CLI_ENABLED=true` or `CODEX_CLI_ENABLED=true`. If you use a Claude Pro/Max subscription, do **not** set `ANTHROPIC_API_KEY` (it overrides OAuth and bills pay-per-token).
> - **Skill auto-proposals & Hot-Repo Radar:** opt-in via `THE_ASSISTANT_AUTO_PROPOSE_SKILLS=true` and `THE_ASSISTANT_RADAR_ENABLED=true`.
> - **Fleet Monitor (multi-machine health checks):** opt-in via `THE_ASSISTANT_FLEET_ENABLED=true` over localhost or a private Tailscale VPN.

---

## Step 5 — Test Run Manually (Important: Use `--env-file`)

`bin/the-assistant.ts` does **not** automatically read `.env` files on its own. When running by hand (outside systemd), pass Node 24's built-in `--env-file` flag:

```bash
cd the-assistant
node --env-file=/etc/the-assistant/the-assistant.env bin/the-assistant.ts check-env --json
```

When `check-env` returns `"ok": true`, start the bot interactively to verify everything connects:

```bash
node --env-file=/etc/the-assistant/the-assistant.env bin/the-assistant.ts start
```

Press `Ctrl+C` once you see the bot come online in your Discord server and register slash commands.

---

## Step 6 — Run 24/7 (Linux systemd or Windows)

### Option A: Ubuntu 24.04 / Linux (`systemd`)

1. Create a dedicated low-privilege user (or use your own service account) and prepare writable folders:

```bash
sudo useradd --system --home /var/lib/the-assistant --create-home --shell /usr/sbin/nologin the-assistant
sudo chown root:the-assistant /etc/the-assistant/the-assistant.env
sudo chmod 600 /etc/the-assistant/the-assistant.env
```

2. Edit `deploy/systemd/the-assistant.service` if your repo paths differ from `/opt/the-assistant` and `/opt/workspaces`, then install it:

```bash
sudo cp deploy/systemd/the-assistant.service /etc/systemd/system/the-assistant.service
sudo systemctl daemon-reload
sudo systemctl enable --now the-assistant
```

3. Watch live logs:

```bash
sudo journalctl -u the-assistant -f
```

### Option B: Windows 10/11 / Windows Server

Run the included PowerShell helper (keeps your `.env` outside git and uses Task Scheduler):

```powershell
.\deploy\windows\register-task.ps1 -WhatIf
.\deploy\windows\register-task.ps1 -LogonType Password -StartNow
```

---

## Step 7 — Your First 5 Minutes on Discord

![Preview of the Discord /model panel, live progress, and safety card](./images/discord-workflow.svg)

Open your private Discord server and try these commands:

1. `/help` — opens the quick cheat sheet (visible only to you).
2. `/project bind` — connect a Discord channel or forum to a project folder inside `THE_ASSISTANT_WORKDIR`.
3. `/model` — opens the interactive dropdown panel to pick **Auto** (smart picker), force a specific model/CLI, toggle **Flexible / Strict** pinning, or run a 0-token routing test via `/model test:<your prompt>`.
4. `/run` — start a task in a dedicated thread (default mode is safe read-only `plan`; switch to `turbo` or `accept-edits` via `/project config` when you're ready for edits).
5. `/status` & `/usage` — check queue health, active runs, and remaining AI quota.

---

## Step 8 — Troubleshooting FAQ

| Problem | Most Likely Cause | Quick Fix |
| --- | --- | --- |
| `node:sqlite` or syntax error on start | Node.js is older than v24 | Install Node.js 24 LTS+ and verify with `node -v`. |
| `Missing required env: DISCORD_BOT_TOKEN` | Ran `node bin/the-assistant.ts` without `--env-file` | Add `--env-file=/path/to/the-assistant.env` before `bin/the-assistant.ts`. |
| AI CLI fails complaining about model `heavy-high` | Forgot to replace placeholder names in `routing.local.json` | Run `agy models`, copy `routing.example.json` to `routing.local.json`, and fill in real model names (see Step 2). |
| Bot ignores your slash commands | Your Discord User ID is missing or wrong | Re-check `DISCORD_ALLOWED_USER_IDS` (Developer Mode -> Right-click your avatar -> Copy User ID). |
| Discord `403 Missing Permissions` when using `/project forum` | Bot lacks `Manage Channels` | Re-invite the bot with `Manage Channels` checked, or create the forum channel manually and run `/project bind`. |
| `selfcheck` warns about memory index drift | Edited or pulled new `data/memory/*.md` lessons | Run `node bin/the-core.ts memory rebuild --json` inside `the-core`. |
