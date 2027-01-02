---
name: run-the-assistant
description: Run, start and drive the the-assistant Discord bot locally without Discord, a token or a paid AI CLI. Use when asked to run or start the bot, smoke test it, try a slash command, button or card, reproduce a bot bug, check a change in the real app, or run its tests.
---

The bot is a Node daemon that talks to Discord and to AI CLIs. `driver.mjs` starts the **unmodified** bot against a
fake Discord (REST + Gateway) and a fake `claude`; you then send messages, run slash commands and press buttons from
stdin and read what the bot posts.

Everything lives in a temp folder with its own HOME, database and git project. The driver does not pass your
environment on, so it never touches a live bot, a real token or a signed-in CLI.

Paths are relative to the repo root.

## Prerequisites

Node 24+ and `git`. There are no npm packages and there is no build. On a bare Ubuntu 24.04, as root:

```bash
apt-get update && apt-get install -y git curl xz-utils ca-certificates
v=$(curl -fsSL https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt | sed -n 's/.*\(node-v24[0-9.]*-linux-x64\).tar.xz/\1/p')
curl -fsSL "https://nodejs.org/dist/latest-v24.x/$v.tar.xz" | tar -xJ --strip-components=1 -C /usr/local
```

## Run (agent path)

Smoke test, about 10 s. It covers `/help`, binding a project, an edit in a worktree, an approval, a failing agent, Stop, a
restart and `/status`. Ends with `PASSED` or `FAILED` and exit code 0 or 1:

```bash
node .claude/skills/run-the-assistant/driver.mjs --smoke
```

Your own flow, one command per line:

```bash
node .claude/skills/run-the-assistant/driver.mjs <<'CMDS'
slash project bind name:demo workdir:demo
expect Bound channel
slash project config mode:turbo
settle
fake {"reply":"Wrote it","files":{"hello.txt":"hi\n"}}
say create hello.txt
expect TASK COMPLETED
settle
slash worktree list
settle
calls 1
sql select id, status, mode from task_queue
CMDS
```

`<<` is a new message, `<~` an edit, `!!` a problem. Piped input stops at the first problem.

| Command | Does |
|---|---|
| `say <text>` / `reply <text>` | message in the current channel / in the newest thread |
| `use main\|t1` | change the current channel |
| `slash <cmd> [sub] option:value option:"two words"` | slash command, checked against what the bot registered |
| `click <regex> [m12]` / `pick <value> [m12]` | press the newest matching button / choose in a menu |
| `expect <regex>` / `expect-button <regex>` | wait up to 12 s for a post or edit since your last action |
| `settle` | wait until the bot has been quiet for a second |
| `fake <json>` | what the agent does from now on: `reply`, `summary`, `files`, `actions`, `sleepMs`, `exit`, `stderr`, `raw`, or any handoff field |
| `calls [n]` | how the bot called the agent; with `n`, the full prompt |
| `show [m12]`, `log [n]`, `sql <query>`, `sh <command>` | full messages, bot log, database, shell in the demo project |
| `restart`, `quit` | restart on the same database, stop |

Flags: `--env NAME=value` (repeatable) sets a bot setting, `--core ../the-core` routes through a copy of the core
repo, `--keep` leaves the temp folder behind.

To try things one at a time, keep it open in tmux:

```bash
tmux new-session -d -s bot -x 200 -y 50 'node .claude/skills/run-the-assistant/driver.mjs'
sleep 3
tmux send-keys -t bot 'slash status' Enter
sleep 2
tmux capture-pane -p -t bot
tmux send-keys -t bot 'quit' Enter
```

## Direct invocation

Node runs the TypeScript as is, so a change inside one module needs no bot:

```bash
node --input-type=module -e "
import { parseNaturalLanguageIntent } from './src/orchestrator/nl-intent.ts';
console.log(parseNaturalLanguageIntent('dừng lại', { isInThread: true, hasAttachments: false }));"
```

## Run (human path)

`npm start` connects to the real Discord and needs a bot token; see `docs/SETUP.md`. It is not the way to try a change.

## Test

```bash
npm test
```

One area is faster: `npm run test:discord`, `npm run test:policy`, `npm run test:radar`, or `node --test tests/<file>`.

## Gotchas

- **A plain message is ignored until the channel is bound.** No error, no log line. Run `slash project bind` first.
- **The bot only reads in the default mode `plan`.** The fake agent then ignores `files`, like the real one. Use
  `slash project config mode:turbo`; edits land in `workspaces/.worktrees/demo/…`, not in the demo project.
- **`/run` does not use the bound project's folder.** Without `workdir:demo` it runs in the workspace root. A plain
  message does use the project folder.
- **A card is posted once and then edited.** "RUNNING" and "COMPLETED" are the same message, so match on the text, not on
  a new message. Use `settle` before the next action, or late edits count towards the next `expect`.
- **`AGY_CLI_ENABLED` is on when unset.** An env with only `CLAUDE_CLI_ENABLED=true` still picks agy and fails with
  `Missing required env: AGY_CLI_BIN`. The driver sets it to `false`.
- **The fake Discord rejects what the real one rejects**: too long titles and fields, duplicate `custom_id`, a second answer
  to one interaction, answers after 3 s. Such a line starts with `!!` and fails the run even if the bot carries on.
- **Not covered:** attachments, autocomplete, modals, rate limits, and agy/codex output.

## Troubleshooting

- `no message matching … after 12 s`: the lines under it are everything that changed since your last action. `(nothing)`
  usually means the channel is not bound.
- `fake Discord has no route for …`: the bot calls a Discord endpoint the driver does not know. Add it to `route()`.
- `the bot exited by itself`: rerun with `--keep` and read `bot.log` in the folder it prints.
