#!/usr/bin/env bash
# One-shot, idempotent Linux installer & upgrader for the-assistant + the-core.
#
# Keep your working git repos in a normal user-owned folder (e.g. ~/apps/the-assistant
# and ~/apps/the-core). This script NEVER modifies files or ownership inside your git repos.
# It consolidates every sudo step into ONE command:
#   1. Stages the-assistant & runs npm test unprivileged as $SUDO_USER
#   2. Ensures system user/group, /opt runtime dirs, /var/lib state dirs, and setgid WORKDIR
#   3. Creates /etc/the-assistant/the-assistant.env (once, never overwrites existing)
#   4. Stops the service (if active) and backs up runtime code + SQLite WAL/SHM state
#   5. Syncs clean runtime copies of the-core and the-assistant to /opt/ & rebuilds FTS5 index
#   6. Installs/updates the systemd unit and verifies SHA-256 hashes (auto-rollback on failure)
#
# Never touches existing real .env files (/etc/the-assistant/the-assistant.env), data/, logs/,
# .git/, or keys.
#
# Usage (first install AND future upgrades):
#   sudo bash ~/apps/the-assistant/deploy/install-linux.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ASSISTANT_SRC="${THE_ASSISTANT_SRC:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
CORE_SRC="${THE_CORE_SRC:-$(cd "${ASSISTANT_SRC}/.." && pwd)/the-core}"
ASSISTANT_DEST="${THE_ASSISTANT_DEST:-/opt/the-assistant}"
CORE_DEST="${THE_CORE_DEST:-/opt/the-core}"
SERVICE="${THE_ASSISTANT_SERVICE:-the-assistant}"
SERVICE_USER="${THE_ASSISTANT_USER:-the-assistant}"
SERVICE_GROUP="${THE_ASSISTANT_GROUP:-the-assistant}"
ENV_DIR="${THE_ASSISTANT_ENV_DIR:-/etc/the-assistant}"
ENV_FILE="${ENV_DIR}/the-assistant.env"
STATE_DIR="${THE_ASSISTANT_STATE:-/var/lib/the-assistant}"
BACKUP_ROOT="${THE_ASSISTANT_BACKUP_ROOT:-/var/backups/the-assistant}"
UNIT_FILE="/etc/systemd/system/${SERVICE}.service"

RUN_USER="${SUDO_USER:-}"
TS="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="${BACKUP_ROOT}/${TS}"
STAGE_DIR="$(mktemp -d /var/tmp/the-assistant-stage.XXXXXX)"
ARMED=0
UNIT_WRITTEN=0
SERVICE_WAS_ACTIVE=0
SERVICE_STOPPED=0
COPIED_ASSISTANT=0
COPIED_CORE=0

log() { printf '[install] %s\n' "$*"; }
die() { printf '[install] ERROR: %s\n' "$*" >&2; exit 1; }

if [[ "${EUID}" -ne 0 ]]; then
  die "run with sudo: sudo bash $0"
fi
[[ -n "${RUN_USER}" ]] || die "SUDO_USER is empty; run via sudo from your normal user so tests run unprivileged"
id "${RUN_USER}" >/dev/null 2>&1 || die "unknown SUDO_USER: ${RUN_USER}"

for cmd in rsync node systemctl python3 sha256sum find sort xargs; do
  command -v "${cmd}" >/dev/null || die "${cmd} is required"
done

# The unit runs with ProtectHome=true, so node must live outside /home and /root.
NODE_BIN="$(command -v node)"
case "$(readlink -f "${NODE_BIN}")" in
  /home/*|/root/*) die "node at ${NODE_BIN} is under a home directory; the service cannot run it. Install Node.js 24 system-wide" ;;
esac

NODE_MAJOR="$("${NODE_BIN}" -p 'process.versions.node.split(".")[0]')"
if [[ ! "${NODE_MAJOR}" =~ ^[0-9]+$ || "${NODE_MAJOR}" -lt 24 ]]; then
  die "Node.js >= 24 is required (found $(node -v))"
fi

[[ -d "${ASSISTANT_SRC}" && -f "${ASSISTANT_SRC}/bin/the-assistant.ts" ]] || die "the-assistant source not found: ${ASSISTANT_SRC}"
[[ -d "${CORE_SRC}" && -f "${CORE_SRC}/bin/the-core.ts" ]] || die "sibling the-core repo not found: ${CORE_SRC} (set THE_CORE_SRC=/path/to/the-core)"

SUDO_HOME="$(getent passwd "${RUN_USER}" | cut -d: -f6)"
[[ -n "${SUDO_HOME}" && -d "${SUDO_HOME}" ]] || die "could not resolve home directory for ${RUN_USER}"
# An existing env file is never rewritten, so its workdir wins over the installer default.
EXISTING_WORKDIR=""
if [[ -f "${ENV_FILE}" ]]; then
  EXISTING_WORKDIR="$(sed -n 's/^THE_ASSISTANT_WORKDIR=//p' "${ENV_FILE}" | tail -n 1 | tr -d "\"'\r")"
fi
WORKDIR="${EXISTING_WORKDIR:-${THE_ASSISTANT_WORKDIR:-/opt/workspaces}}"
[[ "${WORKDIR}" == /* && "${WORKDIR}" != "/" ]] || die "workdir must be an absolute path other than /: ${WORKDIR}"
case "$(realpath -m "${WORKDIR}")" in
  /|/home|/home/*|/root|/root/*|/run/user/*)
    die "workdir ${WORKDIR} is hidden from the service (ProtectHome=true). Set THE_ASSISTANT_WORKDIR=/opt/workspaces (in ${ENV_FILE} if it exists)" ;;
esac
USER_ENV_SEED="${SUDO_HOME}/.config/the-assistant/the-assistant.env"

# Paths deploy must never copy, delete, or overwrite on the destination.
# rsync uses the first matching rule, so .env.example include must stay ahead of '.env.*'.
ASSISTANT_EXCLUDES=(
  --include='.env.example'
  --exclude='.env'
  --exclude='.env.*'
  --exclude='*.pem'
  --exclude='*.key'
  --exclude='data/'
  --exclude='logs/'
  --exclude='.git/'
  --exclude='node_modules/'
)

CORE_EXCLUDES=(
  --exclude='.env'
  --exclude='.env.*'
  --exclude='*.pem'
  --exclude='*.key'
  --exclude='.git/'
  --exclude='node_modules/'
  --exclude='config/routing.local.json'
  --exclude='/data/'
)

manifest() {
  ( cd "$1" && find . -type f \
      -not -path './.git/*' -not -path './data/*' -not -path './logs/*' \
      -not -path './node_modules/*' \
      -not -name '.env' \( -name '.env.example' -o -not -name '.env.*' \) -not -name '*.pem' -not -name '*.key' \
      -print0 | sort -z | xargs -0 sha256sum )
}

restore_previous() {
  if [[ "${COPIED_ASSISTANT}" -eq 1 && -f "${BACKUP_DIR}/assistant/bin/the-assistant.ts" ]]; then
    rsync -a --delete "${ASSISTANT_EXCLUDES[@]}" "${BACKUP_DIR}/assistant/" "${ASSISTANT_DEST}/" \
      && log "restored ${ASSISTANT_DEST} from backup" \
      || log "WARNING: assistant restore failed; inspect ${BACKUP_DIR}/assistant"
  fi
  if [[ "${COPIED_CORE}" -eq 1 && -f "${BACKUP_DIR}/core/bin/the-core.ts" ]]; then
    rsync -a --delete "${CORE_EXCLUDES[@]}" "${BACKUP_DIR}/core/" "${CORE_DEST}/" \
      && log "restored ${CORE_DEST} from backup" \
      || log "WARNING: core restore failed; inspect ${BACKUP_DIR}/core"
  fi
  if [[ "${UNIT_WRITTEN}" -eq 1 && -f "${BACKUP_DIR}/unit.service" ]]; then
    cp -a "${BACKUP_DIR}/unit.service" "${UNIT_FILE}" && systemctl daemon-reload \
      && log "restored previous ${UNIT_FILE}" \
      || log "WARNING: unit restore failed; inspect ${BACKUP_DIR}/unit.service"
  fi
  if [[ "${SERVICE_STOPPED}" -eq 1 && "${SERVICE_WAS_ACTIVE}" -eq 1 ]]; then
    systemctl restart "${SERVICE}" && log "restarted ${SERVICE} on previous code" \
      || log "WARNING: failed to restart ${SERVICE}; check journalctl -u ${SERVICE}"
  fi
}

rollback() {
  log "ROLLBACK: $1"
  exit 1
}

on_exit() {
  local rc=$?
  trap - EXIT
  set +e
  if [[ "${rc}" -ne 0 && "${ARMED}" -eq 1 ]]; then
    log "install failed (exit ${rc}); restoring previous state"
    restore_previous
  fi
  rm -rf -- "${STAGE_DIR}"
  exit "${rc}"
}
trap on_exit EXIT
trap 'exit 130' INT TERM HUP

# 1. Stage the-assistant and run unit tests unprivileged BEFORE touching /opt or stopping service.
log "1/7 staging ${ASSISTANT_SRC} -> ${STAGE_DIR}"
rsync -a "${ASSISTANT_EXCLUDES[@]}" "${ASSISTANT_SRC}/" "${STAGE_DIR}/"
chown -R "${RUN_USER}" "${STAGE_DIR}"
log "1/7 running npm test in staging as ${RUN_USER}"
if ! runuser -u "${RUN_USER}" -- bash -c "cd '${STAGE_DIR}' && npm test" >"${STAGE_DIR}.test.log" 2>&1; then
  tail -n 40 "${STAGE_DIR}.test.log" >&2 || true
  die "staging tests failed; nothing was changed in /opt (log: ${STAGE_DIR}.test.log)"
fi
log "1/7 tests passed"

# 2. Prepare system account, group membership, runtime dirs, and setgid WORKDIR.
log "2/7 ensuring user/group (${SERVICE_USER}) and runtime directories"
if ! getent group "${SERVICE_GROUP}" >/dev/null 2>&1; then
  groupadd --system "${SERVICE_GROUP}"
fi
if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --system --gid "${SERVICE_GROUP}" --home "${STATE_DIR}" --create-home --shell /usr/sbin/nologin "${SERVICE_USER}"
fi
# Add invoking user to service group so both can collaborate cleanly inside setgid WORKDIR.
if ! id -nG "${RUN_USER}" | tr ' ' '\n' | grep -qx "${SERVICE_GROUP}"; then
  usermod -aG "${SERVICE_GROUP}" "${RUN_USER}"
  log "added ${RUN_USER} to group ${SERVICE_GROUP} (re-login to pick up new group membership)"
fi

mkdir -p "${ASSISTANT_DEST}" "${CORE_DEST}" "${ENV_DIR}" \
  "${STATE_DIR}/data" "${STATE_DIR}/logs" "${STATE_DIR}/skills" "${WORKDIR}"
chown -R "${SERVICE_USER}:${SERVICE_GROUP}" "${STATE_DIR}"
chmod 0750 "${STATE_DIR}" "${STATE_DIR}/data" "${STATE_DIR}/logs" "${STATE_DIR}/skills"
chown "${RUN_USER}:${SERVICE_GROUP}" "${WORKDIR}"
chmod 2775 "${WORKDIR}"
# New files under WORKDIR stay group-writable for both you and the service (existing files are untouched).
if command -v setfacl >/dev/null 2>&1; then
  setfacl -m "g:${SERVICE_GROUP}:rwX" -m "d:g:${SERVICE_GROUP}:rwX" "${WORKDIR}" \
    || log "WARNING: could not set ACL on ${WORKDIR}; files you create may be read-only for the service"
else
  log "WARNING: setfacl not found (apt install acl); files you create in ${WORKDIR} may be read-only for the service"
fi

# Git config for the service user only: repos in WORKDIR are owned by other users, and commits need an identity.
# Written once, as that user; an existing file is never changed.
if [[ ! -e "${STATE_DIR}/.gitconfig" && ! -L "${STATE_DIR}/.gitconfig" ]]; then
  printf '[safe]\n\tdirectory = *\n[user]\n\tname = the Assistant\n\temail = %s@localhost\n' "${SERVICE_USER}" \
    | runuser -u "${SERVICE_USER}" -- tee "${STATE_DIR}/.gitconfig" >/dev/null
fi

SERVICE_PATH="${STATE_DIR}/.local/bin:$(dirname "${NODE_BIN}"):/usr/local/bin:/usr/bin:/bin"
as_service() {
  runuser -u "${SERVICE_USER}" -- env HOME="${STATE_DIR}" PATH="${SERVICE_PATH}" \
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true AGY_CLI_DISABLE_AUTO_UPDATE=true "$@" </dev/null
}
# Prints the path of a CLI the service user can run (the unit hides /home and /root).
cli_path() {
  as_service bash -c 'cd "$HOME" && p="$(command -v "$1")" && case "$(readlink -f "$p")" in /home/*|/root/*) exit 1 ;; esac && printf "%s\n" "$p"' _ "$1" 2>/dev/null
}
env_value() { sed -n "s/^$1=//p" "${ENV_FILE}" | tail -n 1 | tr -d "\"' \r"; }

# 3. Create /etc/the-assistant/the-assistant.env once (never overwrite an existing real env file).
log "3/7 checking env file at ${ENV_FILE}"
if [[ ! -f "${ENV_FILE}" ]]; then
  FOUND_CLIS=()
  if [[ -f "${USER_ENV_SEED}" ]]; then
    cp "${USER_ENV_SEED}" "${ENV_FILE}"
    log "seeded ${ENV_FILE} from ${USER_ENV_SEED}"
  else
    cp "${ASSISTANT_SRC}/.env.example" "${ENV_FILE}"
    log "created ${ENV_FILE} from .env.example"
    # Enable the AI CLIs the service user can reach; edit the env file to change the choice.
    for cli in agy claude codex; do
      if cli_path "${cli}" >/dev/null; then
        FOUND_CLIS+=("${cli}")
        log "found ${cli}: enabled"
      fi
    done
  fi
  python3 - "${ENV_FILE}" "${CORE_DEST}" "${STATE_DIR}" "${WORKDIR}" "${NODE_BIN}" "${FOUND_CLIS[*]}" <<'PY'
import re, sys

env_path, core_dest, state_dir, workdir, node_bin, found_clis = sys.argv[1:7]
updates = {
    "THE_ASSISTANT_DB_PATH": f"{state_dir}/data/the-assistant.sqlite",
    "THE_ASSISTANT_LOG_DIR": f"{state_dir}/logs",
    "THE_CORE_BIN": node_bin,
    "THE_CORE_ENTRY": f"{core_dest}/bin/the-core.ts",
    "THE_CORE_ROOT": core_dest,
    "THE_ASSISTANT_WORKDIR": workdir,
    **{f"{cli.upper()}_CLI_ENABLED": "true" for cli in found_clis.split()},
}
with open(env_path, "r", encoding="utf-8") as f:
    lines = f.read().splitlines()

seen = set()
out = []
for line in lines:
    m = re.match(r'^([A-Z0-9_]+)=', line)
    if m and m.group(1) in updates:
        key = m.group(1)
        out.append(f"{key}={updates[key]}")
        seen.add(key)
    else:
        out.append(line)
for key, val in updates.items():
    if key not in seen:
        out.append(f"{key}={val}")

with open(env_path, "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
PY
  chown "root:${SERVICE_GROUP}" "${ENV_FILE}"
  chmod 0600 "${ENV_FILE}"
else
  chown "root:${SERVICE_GROUP}" "${ENV_FILE}"
  chmod 0600 "${ENV_FILE}"
  log "keeping existing ${ENV_FILE} untouched"
fi

# The service user needs its own reachable, signed-in AI CLI. Warn early (non-fatal).
# An unset AGY_CLI_ENABLED means true, as in older env files.
ENABLED_CLIS=()
for cli in agy claude codex; do
  flag="$(env_value "${cli^^}_CLI_ENABLED")"
  [[ -z "${flag}" && "${cli}" == agy ]] && flag=true
  case "${flag,,}" in true|1|yes) ENABLED_CLIS+=("${cli}") ;; *) continue ;; esac
  bin="$(env_value "${cli^^}_CLI_BIN")"
  bin="${bin:-${cli}}"
  probe=--version
  [[ "${cli}" == agy ]] && probe=models # also proves the sign-in
  if ! p="$(cli_path "${bin}")" || ! as_service bash -c 'cd "$HOME" && timeout 60 "$1" "$2"' _ "${p}" "${probe}" >/dev/null 2>&1; then
    log "WARNING: user ${SERVICE_USER} cannot run '${bin} ${probe}'. Install ${cli} outside /home and sign in as that user (see docs/SETUP.md)."
  fi
done

# 4. Stop active service (if running) and back up existing runtime trees + SQLite state.
if systemctl is-active --quiet "${SERVICE}" 2>/dev/null; then
  SERVICE_WAS_ACTIVE=1
  log "4/7 stopping active ${SERVICE}"
  ARMED=1
  SERVICE_STOPPED=1
  systemctl stop "${SERVICE}"
else
  log "4/7 ${SERVICE} is not currently running"
fi

mkdir -p "${BACKUP_DIR}/assistant" "${BACKUP_DIR}/core" "${BACKUP_DIR}/state"
if [[ -f "${ASSISTANT_DEST}/bin/the-assistant.ts" ]]; then
  rsync -a "${ASSISTANT_EXCLUDES[@]}" "${ASSISTANT_DEST}/" "${BACKUP_DIR}/assistant/"
fi
if [[ -f "${CORE_DEST}/bin/the-core.ts" ]]; then
  rsync -a "${CORE_EXCLUDES[@]}" "${CORE_DEST}/" "${BACKUP_DIR}/core/"
fi
if [[ -d "${STATE_DIR}" ]]; then
  find "${STATE_DIR}" -maxdepth 4 -type f \( -name '*.db' -o -name '*.sqlite' -o -name '*.sqlite-wal' -o -name '*.sqlite-shm' -o -name '*.db-wal' -o -name '*.db-shm' \) \
    -exec cp -a --parents {} "${BACKUP_DIR}/state/" \;
fi
if [[ -d "${CORE_DEST}/data" ]]; then
  cp -a "${CORE_DEST}/data" "${BACKUP_DIR}/core-data"
fi
if [[ -f "${UNIT_FILE}" ]]; then
  cp -a "${UNIT_FILE}" "${BACKUP_DIR}/unit.service"
fi
chmod -R go-rwx "${BACKUP_DIR}"
ARMED=1
log "backup saved to ${BACKUP_DIR}"

# 5. Sync runtime copies of the-core and the-assistant to /opt/ (preserving routing.local.json).
log "5/7 syncing runtime copies -> ${CORE_DEST} and ${ASSISTANT_DEST}"
COPIED_CORE=1
rsync -a --delete "${CORE_EXCLUDES[@]}" "${CORE_SRC}/" "${CORE_DEST}/" || rollback "the-core sync failed"
if [[ -f "${CORE_SRC}/config/routing.local.json" && ! -f "${CORE_DEST}/config/routing.local.json" ]]; then
  cp "${CORE_SRC}/config/routing.local.json" "${CORE_DEST}/config/routing.local.json"
fi
# Without a local routing file the-core falls back to the example config with placeholder model names.
ROUTING_PRESET="${CORE_SRC}/config/routing.preset.agy-claude.example.json"
if [[ ! -f "${CORE_DEST}/config/routing.local.json" && -f "${ROUTING_PRESET}" ]]; then
  cp "${ROUTING_PRESET}" "${CORE_DEST}/config/routing.local.json"
  log "created ${CORE_DEST}/config/routing.local.json from the agy-claude preset"
fi
mkdir -p "${CORE_DEST}/data/memory"
# Lessons in data/ belong to the running service: add new ones, never overwrite or delete.
if [[ -d "${CORE_SRC}/data" ]]; then
  rsync -a --ignore-existing --exclude='*.sqlite*' "${CORE_SRC}/data/" "${CORE_DEST}/data/" || rollback "the-core data seed failed"
fi
chown -R "${SERVICE_USER}:${SERVICE_GROUP}" "${CORE_DEST}"
runuser -u "${SERVICE_USER}" -- bash -c "cd '${CORE_DEST}' && '${NODE_BIN}' bin/the-core.ts memory rebuild --json >/dev/null" \
  || rollback "the-core memory rebuild failed"

COPIED_ASSISTANT=1
rsync -a --delete "${ASSISTANT_EXCLUDES[@]}" "${STAGE_DIR}/" "${ASSISTANT_DEST}/" || rollback "the-assistant sync failed"
mkdir -p "${ASSISTANT_DEST}/data" "${ASSISTANT_DEST}/logs"
chown -R "${SERVICE_USER}:${SERVICE_GROUP}" "${ASSISTANT_DEST}"

# 6. Install/update systemd unit with exact runtime paths.
log "6/7 installing systemd unit -> ${UNIT_FILE}"
UNIT_WRITTEN=1
python3 - "${ASSISTANT_SRC}/deploy/systemd/the-assistant.service" "${UNIT_FILE}" \
  "${SERVICE_USER}" "${SERVICE_GROUP}" "${ASSISTANT_DEST}" "${ENV_FILE}" "${STATE_DIR}" "${WORKDIR}" "${CORE_DEST}" "${NODE_BIN}" "${SERVICE_PATH}" <<'PY'
import sys

src, dst, user, group, dest_dir, env_file, state_dir, workdir, core_dest, node_bin, service_path = sys.argv[1:12]
with open(src, "r", encoding="utf-8") as f:
    text = f.read()

replacements = {
    "User=the-assistant": f"User={user}",
    "Group=the-assistant": f"Group={group}",
    "WorkingDirectory=/opt/the-assistant": f"WorkingDirectory={dest_dir}",
    "EnvironmentFile=/etc/the-assistant/the-assistant.env": f"EnvironmentFile={env_file}",
    "Environment=HOME=/var/lib/the-assistant": f"Environment=HOME={state_dir}",
    "Environment=XDG_CONFIG_HOME=/var/lib/the-assistant/.config": f"Environment=XDG_CONFIG_HOME={state_dir}/.config",
    "Environment=XDG_CACHE_HOME=/var/lib/the-assistant/.cache": f"Environment=XDG_CACHE_HOME={state_dir}/.cache",
    "ExecStart=/usr/bin/node /opt/the-assistant/bin/the-assistant.ts start": f"ExecStart={node_bin} {dest_dir}/bin/the-assistant.ts start",
    "Environment=PATH=/var/lib/the-assistant/.local/bin:/usr/local/bin:/usr/bin:/bin": f"Environment=PATH={service_path}",
    "ReadWritePaths=/var/lib/the-assistant /opt/workspaces /opt/the-core/data": f"ReadWritePaths={state_dir} {workdir} {core_dest}/data",
}
for old, new in replacements.items():
    text = text.replace(old, new)

with open(dst, "w", encoding="utf-8") as f:
    f.write(text)
PY
chmod 0644 "${UNIT_FILE}"
systemctl daemon-reload
systemctl enable "${SERVICE}" >/dev/null

# 7. Verify SHA-256 manifest, then start only if DISCORD_BOT_TOKEN is configured.
log "7/7 verifying deployed hashes"
if ! diff <(manifest "${STAGE_DIR}") <(manifest "${ASSISTANT_DEST}") >/dev/null; then
  diff <(manifest "${STAGE_DIR}") <(manifest "${ASSISTANT_DEST}") | head -n 20 >&2 || true
  rollback "hash mismatch between staged source and ${ASSISTANT_DEST}"
fi

HAS_REAL_TOKEN="$(python3 - "${ENV_FILE}" <<'PY'
import sys
val = ""
with open(sys.argv[1], "r", encoding="utf-8") as f:
    for line in f:
        s = line.strip()
        if s.startswith("DISCORD_BOT_TOKEN="):
            val = s.split("=", 1)[1].strip().strip('"').strip("'")
            break
print("yes" if val and "REPLACE_WITH" not in val else "no")
PY
)"

if [[ "${HAS_REAL_TOKEN}" != "yes" ]]; then
  log "OK: installed runtime copies ($(manifest "${ASSISTANT_DEST}" | wc -l) files) & systemd unit."
  log "Skipping service start because DISCORD_BOT_TOKEN in ${ENV_FILE} is still a placeholder."
  log "Next steps:"
  log "  1. Edit ${ENV_FILE} with your Discord token and 3 IDs (sudo nano ${ENV_FILE})"
  log "  2. Start the service: sudo systemctl start ${SERVICE}"
  exit 0
fi

if [[ ${#ENABLED_CLIS[@]} -eq 0 ]]; then
  log "OK: installed runtime copies & systemd unit."
  log "Skipping service start because no AI CLI is enabled in ${ENV_FILE}."
  log "Set AGY_CLI_ENABLED, CLAUDE_CLI_ENABLED or CODEX_CLI_ENABLED to true, then: sudo systemctl start ${SERVICE}"
  exit 0
fi

# Exit status 2 or 78 means the config is wrong, not the code: keep the new install and say how to fix it.
check_config_exit() {
  local status
  status="$(systemctl show "${SERVICE}" -p ExecMainStatus --value)"
  [[ "${status}" == "2" || "${status}" == "78" ]] || return 0
  ARMED=0
  journalctl -u "${SERVICE}" -n 20 --no-pager >&2 || true
  die "Invalid configuration (exit ${status}); see the log above. Fix ${ENV_FILE} (for exit 78 check DISCORD_BOT_TOKEN and enable Message Content Intent), then: sudo systemctl restart ${SERVICE}"
}

systemctl reset-failed "${SERVICE}" 2>/dev/null || true
systemctl restart "${SERVICE}" || rollback "service failed to start"
sleep 10
check_config_exit
systemctl is-active --quiet "${SERVICE}" || rollback "service not active after restart"

log "OK: deployed $(manifest "${ASSISTANT_DEST}" | wc -l) files; backup at ${BACKUP_DIR}"
log "service status: $(systemctl is-active "${SERVICE}")"
log "view logs: sudo journalctl -u ${SERVICE} -f"
