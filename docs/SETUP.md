# Setup guide — the Assistant + the Core

[Tiếng Việt](./SETUP.vi.md) | **English** · [Back to README](../README.md)

- [1. One command (recommended)](#1-one-command-recommended)
- [2. Create the Discord bot](#2-create-the-discord-bot)
- [3. Install step by step](#3-install-step-by-step)
- [4. Keep it running 24/7](#4-keep-it-running-247)
- [5. First five minutes on Discord](#5-first-five-minutes-on-discord)
- [6. Troubleshooting](#6-troubleshooting)

---

## 1. One command (recommended)

For Linux, macOS and Ubuntu on Windows (WSL). You need `git`, `curl`, one AI CLI (`agy`, `claude` or `codex`) and a private Discord server. Messages are in Vietnamese.

```bash
curl -fsSL https://raw.githubusercontent.com/Lier6/The-Assistant/main/install.sh | bash
```

It runs as your normal user, without `sudo`, and in this order:

1. Checks the machine. If something is missing, it prints the exact command to run and stops.
2. Uses your Node.js 24+, or downloads the official build from nodejs.org (checked against its SHA-256) into a folder of its own.
3. Downloads or updates `the-core` and `the-assistant` in `~/apps`.
4. Asks for the Discord token ([section 2](#2-create-the-discord-bot)), then looks up the IDs, turns on Message Content Intent, writes the env file and sets up the [model preset](./REFERENCE.md#curated-routing-preset--auto-version-matching).
5. Checks the AI sign-in, then asks whether to keep the bot running in the background.

| To | Run |
| --- | --- |
| Update, or carry on after it stopped halfway | the same command again |
| Change the Discord token | `bash ~/apps/the-assistant/install.sh --token` |
| Install somewhere other than `~/apps` | `curl -fsSL … \| THE_ASSISTANT_HOME=~/bot bash` (and the same way next time) |

| What | Where |
| --- | --- |
| Settings, including the token | `~/.config/the-assistant/the-assistant.env` (mode `600`) |
| Data, logs, the downloaded Node.js | `~/.local/share/the-assistant/` |
| Projects the AI works on | `~/workspaces/` |
| Model routing | `~/apps/the-core/config/routing.local.json` |

Without a terminal (for example when an AI runs it for you) it still prepares the machine, then tells you to run it yourself to paste the token.

---

## 2. Create the Discord bot

![Create an app, get the token, paste it and invite the bot](./images/discord-bot-setup.svg)

1. Open <https://discord.com/developers/applications>, create an app, name it and press **Create**.
2. Choose **Bot** in the left sidebar, press **Reset Token** and copy the token. It is shown once; never share it, not even with an AI.
3. Paste it when the installer asks, open the invite link it prints, choose your server, then go back and press Enter.

If the bot is in several servers or the server has several channels, you are asked to choose.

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

## 3. Install step by step

You need Node.js 24+ (`node -v`) and Git. Keep the repos in a folder you own, not in `/opt`, and never use `sudo git clone`.

```bash
mkdir -p ~/apps && cd ~/apps
git clone https://github.com/Lier6/The-Core.git the-core
git clone https://github.com/Lier6/The-Assistant.git the-assistant
cd the-assistant
node bin/the-assistant.ts setup --workdir "$HOME/workspaces"
```

`setup` only fills in what is still empty, so you can run it as often as you like. Add `--yes` for no questions, or `--token` to change the token.

Sign in the AI CLIs you enabled:

```bash
AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy login   # agy: the bot reads a file-based sign-in
claude auth login                                 # claude
codex login                                       # codex
```

Start the bot. Closing the window stops it:

```bash
bash ~/apps/the-assistant/deploy/start.sh
```

<details>
<summary>Call it directly, without the script</summary>

`bin/the-assistant.ts` does **not** load the env file by itself, so pass `--env-file`:

```bash
cd ~/apps/the-assistant
node --env-file="$HOME/.config/the-assistant/the-assistant.env" bin/the-assistant.ts check-env --json
node --env-file="$HOME/.config/the-assistant/the-assistant.env" bin/the-assistant.ts start
```

To verify both repos, run `npm test` in each folder.

</details>

---

## 4. Keep it running 24/7

| | Option 1: your own service | Option 2: system service |
| --- | --- | --- |
| Good for | a personal machine, WSL | a server, or a machine several people use |
| `sudo` | not needed | needed |
| The bot runs as | you | a separate user, `the-assistant` |
| AI sign-in | uses yours | install outside `/home` and sign in again for that user |
| The AI can reach | all your files | only `/opt/workspaces` and the bot's data |

Use only one: two bots with the same token both answer.

### Option 1 — Your own service (recommended)

The one-command installer already offers this. To turn it on later, or after installing by hand:

```bash
bash ~/apps/the-assistant/deploy/install-user-service.sh
```

| To | Run |
| --- | --- |
| Watch the log | `journalctl --user -u the-assistant -f` |
| Stop | `systemctl --user stop the-assistant` |
| Restart, for example after editing the env file | `systemctl --user restart the-assistant` |
| Remove it (settings and data stay) | `bash ~/apps/the-assistant/deploy/install-user-service.sh --uninstall` |

- It needs systemd. Recent Ubuntu on WSL has it, but Windows shuts Ubuntu down when no window is open, so leave one Ubuntu window open.
- macOS has no background service yet: use `deploy/start.sh` and leave the window open.

### Option 2 — Separate system service (servers)

For Ubuntu 24.04 and other Linux systems with systemd. Node.js 24+ must be installed system-wide (not under `/home`, so neither nvm nor the Node.js downloaded by the one-command installer will do).

```bash
sudo bash ~/apps/the-assistant/deploy/install-linux.sh
```

Projects for the bot go in `/opt/workspaces`. The first run copies your env file to `/etc/the-assistant/the-assistant.env` and changes its paths; from then on, edit the one in `/etc`. Test-run history is not moved.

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

**Sign in the AI for the service user.** The service cannot use your sign-in. Install the CLI outside `/home` (such as `/usr/local/bin`), then sign in once:

```bash
# agy
sudo -u the-assistant -H env AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy login
# claude: also set CLAUDE_CONFIG_DIR=/var/lib/the-assistant/.claude in the env file in /etc
sudo -u the-assistant -H env CLAUDE_CONFIG_DIR=/var/lib/the-assistant/.claude claude auth login
sudo systemctl restart the-assistant
```

To add Claude later, also set `CLAUDE_CLI_ENABLED=true` in the env file in `/etc`, and `"disabled": false` on the `claude-*` groups in `/opt/the-core/config/routing.local.json`.

**Update:** `git pull` in `~/apps/the-core` and `~/apps/the-assistant`, then run `install-linux.sh` again. **Log:** `sudo journalctl -u the-assistant -f`.

### Native Windows (without WSL)

> **Note:** native Windows has no shims to stop dangerous commands before they run, and the `claude`/`agy` hooks are unverified there. Prefer Ubuntu on WSL.

Clone both repos ([section 3](#3-install-step-by-step)), then create the env file outside git. In it, set the 5 Discord values and use Windows paths for `THE_CORE_ENTRY`, `THE_CORE_ROOT`, `THE_ASSISTANT_DB_PATH`, `THE_ASSISTANT_LOG_DIR`, and `THE_ASSISTANT_WORKDIR`. Run from the `the-assistant` folder:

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

## 5. First five minutes on Discord

![Preview of the Discord /model panel, live progress, and safety card](./images/discord-workflow.svg)

1. `/project bind` — link a channel to a folder in `~/workspaces` (or `/opt/workspaces` with Option 2).
2. Write your task as you would to a person, or use `/run`. New projects are read-only (`plan`).
3. `/project config` → **turbo** when the AI should edit files. Git repos are edited on a separate branch, and dangerous commands wait for your approval.
4. `/model` to choose a model yourself, `/usage` for quota, `/help` for every command.

To set the mode for new projects: `THE_ASSISTANT_DEFAULT_MODE=plan|accept-edits|turbo`. Details: [Reference](./REFERENCE.md).

---

## 6. Troubleshooting

| Problem | Fix |
| --- | --- |
| The bot stops with code `78` | Wrong token, or **Message Content Intent** is off. Turn the intent on in the app's **Bot** page, or change the token: `bash ~/apps/the-assistant/install.sh --token`. |
| The bot stops with code `2` | A value in the env file is invalid; the log names it. |
| Online but not answering | Turn on **Message Content Intent**, and check that `DISCORD_ALLOWED_USER_IDS` is your User ID. |
| The AI says it is not signed in | Run the installer again, or a sign-in command from [section 3](#3-install-step-by-step). `agy` needs `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`. |
| `Không tự cập nhật được …` (could not update) | You edited the code in `~/apps`. Commit it on another branch, `git switch main`, then run the installer again. |
| `Missing required env: DISCORD_BOT_TOKEN` | The bot was started without `--env-file`. Use `deploy/start.sh`. |
| `node is required` from `install-linux.sh` | Node is under `/home`, where `sudo` does not look. Install Node.js 24 system-wide, or use [Option 1](#option-1--your-own-service-recommended). |
| `Permission denied` in `/opt` | Do not clone or edit code in `/opt`. Work in `~/apps`, then run `install-linux.sh` again. |
| The AI CLI rejects the model `heavy-high` | `routing.local.json` still has placeholder names. Replace it with the preset `config/routing.preset.agy-claude.example.json`. |
| `node:sqlite` or syntax error | Node.js is older than 24. |
| `403 Missing Permissions` on `/project forum` | Invite the bot again with **Manage Channels**, or create the forum yourself and run `/project bind`. |
| `selfcheck` warns about memory drift | Run `node bin/the-core.ts memory rebuild --json` in `~/apps/the-core`. |
