[Tiếng Việt](./README.vi.md) | **English**

# the Assistant

**Hand coding tasks to your AI from Discord, even on your phone.** It runs on your machine, with your own AI account.

Node.js 24+ · 0 npm packages · No port open to the internet · MIT License · Companion: [the Core](https://github.com/Lier6/The-Core)

![How the Assistant and the Core work together](./docs/images/architecture.svg)

You write *"Fix this bug"* or *"Summarize this project"*. **the Assistant** takes the message, asks **the Core** for the right model and past lessons, lets the AI work inside an approved folder, and reports back. Anything dangerous stops and asks you with buttons.

---

## Install

**You need:** Linux, macOS, or Ubuntu on Windows (WSL); a private Discord server; and at least one AI CLI: [Claude Code](https://claude.com/product/claude-code), [Antigravity](https://antigravity.google) or Codex.

Open a terminal and paste one command (its messages are in Vietnamese):

```bash
curl -fsSL https://raw.githubusercontent.com/Lier6/The-Assistant/main/install.sh | bash
```

It needs no `sudo`. It downloads Node.js if you have none, puts both repos in `~/apps`, asks for your Discord token and looks up the IDs, checks the AI sign-in, and keeps the bot running in the background if you agree. If it stops halfway, run it again and it carries on from there.

| You want | See |
| --- | --- |
| Manual steps, a server, Windows, troubleshooting | [Setup guide](./docs/SETUP.md) |
| An illustrated beginner guide | [Cài cho người mới](./docs/AI-SETUP.vi.md) (Vietnamese) |
| To read the script first | [`install.sh`](./install.sh) |

**Update:** run the same command again. Your settings, notes and own code edits are never overwritten.

---

## First steps

1. Paste the `/project bind …` line the installer printed into the bot's Discord channel.
2. Write as you would to a person: *"what can you do?"*, *"summarize this project"*.
3. New projects are **read-only**. To let the AI edit files: `/project config` → **turbo**.

In `turbo`, git repos are edited on a separate branch (a git worktree). You look first, then merge; uncommitted files in the main checkout are not in that branch.

---

## What It Helps You Do

- **Work from anywhere:** watch live progress, get an `@mention` when the bot needs you, send and receive images, PDF, Office, code and 3D files.
- **Never pick a model:** light models for easy work, strong ones for hard work. Out of quota, it switches CLI, or waits for the reset and carries on.
- **Remember past work:** notes and lessons stay separate per project, and new skills wait for your approval.
- **Run in parallel:** split a big task into 2–6 parts, each on its own branch.
- **Review changes:** a diff page with line comments, a second model's review, and CI failures and PR comments sent back to the right thread *(optional)*.
- **Watch videos:** files or YouTube, Facebook and TikTok links, with optional secondary-account cookies for login-required Facebook links (`THE_ASSISTANT_FACEBOOK_COOKIES`, off by default) *(optional, Linux)*.
- **Find useful repos** for each project, and **fix its own bugs** on a separate branch *(optional)*.

Every feature in detail: [Reference](./docs/REFERENCE.md).

---

## Safety

- Only your Discord User ID can control the bot.
- New projects are read-only. Dangerous commands (deleting files, `git push`, dropping databases…) wait until you press **Cho chạy** (Run).
- `.env` files, keys and credentials are blocked from being sent or received, and tokens are hidden in logs.
- This is a safety net against mistakes, not a sandbox: the bot runs as your user on your machine. To separate it fully, use the [system service](./docs/SETUP.md#option-2--separate-system-service-servers). Known limits are in the [Reference](./docs/REFERENCE.md#parallel-tasks-pre-run-approval-and-diff-review).

---

## Discord commands

You do not have to memorize them: plain messages work too, such as `use opus for this prompt, …`, `stop`, `usage`.

| Command | What it does |
| --- | --- |
| `/run` | start a new task |
| `/stop` | stop the running task |
| `/new` | start a fresh conversation |
| `/compact` | summarize a long thread to save quota |
| `/status` | running tasks and the queue |
| `/usage` | quota left |
| `/model` | choose model, CLI and load tier |
| `/project` | bind a channel to a folder, change mode, open the Kanban board |
| `/worktree` | inspect and clean up working branches |
| `/memory` | view, add and search notes |
| `/learn` | pull lessons from a thread |
| `/skills` | review skills |
| `/radar` | find useful repos for a project |
| `/improve` | let the bot find and fix its own bugs |
| `/fleet` | health of your machines |
| `/help` | a guide inside Discord |

All options: [Discord commands](./docs/REFERENCE.md#discord-commands).

---

## Limits

- **Not a code editor:** you review summaries, progress cards, and diffs in Discord.
- **Bring your own AI account:** free (MIT), but no AI credits included.
- **Built for 1 person or a small team:** local files and SQLite, not a multi-company cloud service.
- **The auto-picker guesses** difficulty from your wording; use `/model` to override.
- **Memory needs light tidying** now and then.

---

## Documentation

- [Setup guide](./docs/SETUP.md) · [Reference: features, settings, architecture](./docs/REFERENCE.md)
- Every setting, explained: [`.env.example`](./.env.example)

## License

MIT — see [LICENSE](./LICENSE).
