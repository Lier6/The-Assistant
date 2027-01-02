#!/usr/bin/env bash
# Keeps the bot running in the background as YOU, without sudo (Linux and WSL with systemd).
# It uses the Node.js, the AI CLI sign-ins and the env file you already have, and starts with the machine.
#
#   bash deploy/install-user-service.sh [env file]     install, or restart after an update
#   bash deploy/install-user-service.sh --uninstall    stop it and remove the unit (config and data stay)
#
# For a separate locked-down system user, use install-linux.sh instead.
set -euo pipefail

SERVICE=the-assistant
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
UNIT="$CONFIG_HOME/systemd/user/$SERVICE.service"

say() { printf '%s\n' "$*"; }
die() { printf 'LỖI: %s\n' "$*" >&2; exit 1; }

[[ "$EUID" -ne 0 ]] || die "Đừng chạy bằng sudo: dịch vụ này chạy bằng chính tài khoản của bạn."
# A shell opened through su or cron has no XDG_RUNTIME_DIR, which systemctl --user needs.
[[ -n "${XDG_RUNTIME_DIR:-}" || ! -d "/run/user/$EUID" ]] || export XDG_RUNTIME_DIR="/run/user/$EUID"
systemctl --user show-environment >/dev/null 2>&1 \
  || die "Máy này không có systemd cho user. Hãy bật bot bằng: bash \"$REPO/deploy/start.sh\""

if [[ "${1:-}" == --uninstall ]]; then
  systemctl --user disable --now "$SERVICE" 2>/dev/null || true
  rm -f -- "$UNIT"
  systemctl --user daemon-reload
  say "Đã gỡ dịch vụ chạy nền. File cấu hình và dữ liệu vẫn còn."
  exit 0
fi

ENV_FILE="${1:-$CONFIG_HOME/the-assistant/the-assistant.env}"
[[ -f "$ENV_FILE" ]] || die "Chưa có file cấu hình: $ENV_FILE. Chạy setup trước."
ENV_FILE="$(cd "$(dirname "$ENV_FILE")" && pwd)/$(basename "$ENV_FILE")"
# Two bots with one token would both answer every message.
[[ ! -e "/etc/systemd/system/$SERVICE.service" ]] \
  || die "Máy này đã có bản cài bằng install-linux.sh. Cập nhật bằng: sudo bash \"$REPO/deploy/install-linux.sh\""

NODE="$(sed -n 's/^THE_CORE_BIN=//p' "$ENV_FILE" | tail -n 1)"
[[ -x "$NODE" ]] || NODE="$(command -v node)" || die "Không tìm thấy Node.js 24+."

# systemd starts with a bare PATH: add the folders of Node and of the AI CLIs you use.
SERVICE_PATH="$(dirname "$NODE"):$HOME/.local/bin"
for cli in agy claude codex; do
  found="$(command -v "$cli" || true)"
  [[ "$found" != /* ]] || SERVICE_PATH+=":$(dirname "$found")"
done
SERVICE_PATH="$(printf '%s' "$SERVICE_PATH:/usr/local/bin:/usr/bin:/bin" | tr ':' '\n' | awk '!seen[$0]++' | paste -sd: -)"

cd "$REPO"
PATH="$SERVICE_PATH" "$NODE" --env-file="$ENV_FILE" bin/the-assistant.ts check-env >/dev/null \
  || die "Cấu hình chưa đủ, xem dòng trên. Chạy lại setup để điền tiếp."

# % and quotes are special in unit files.
esc() { local v="${1//\\/\\\\}"; v="${v//\"/\\\"}"; printf '%s' "${v//%/%%}"; }
mkdir -p "$(dirname "$UNIT")"
cat > "$UNIT" <<UNIT_FILE
[Unit]
Description=the Assistant (Discord bot, runs as your user)

[Service]
WorkingDirectory=${REPO//%/%%}
Environment="PATH=$(esc "$SERVICE_PATH")"
ExecStart="$(esc "$NODE")" "--env-file=$(esc "$ENV_FILE")" bin/the-assistant.ts start
Restart=always
RestartSec=5
# 2 = invalid settings, 78 = bad Discord token or intent: restarting does not help.
RestartPreventExitStatus=2 78
# The bot and its AI can never gain root through sudo.
NoNewPrivileges=true

[Install]
WantedBy=default.target
UNIT_FILE

systemctl --user daemon-reload
systemctl --user enable "$SERVICE" >/dev/null 2>&1
systemctl --user reset-failed "$SERVICE" 2>/dev/null || true
started="$(date +%s)"
systemctl --user restart "$SERVICE"
say "Đang bật bot, chờ 15 giây để kiểm tra..."

show() { systemctl --user show "$SERVICE" -p "$1" --value; }
# The bot can take 10 seconds to give up on a rejected token.
for _ in {1..15}; do
  sleep 1
  [[ "$(show ActiveState)" == active && "$(show NRestarts)" == 0 ]] || break
done
if [[ "$(show ActiveState)" != active || "$(show NRestarts)" != 0 ]]; then
  journalctl --user -u "$SERVICE" --since "@$started" -n 20 --no-pager >&2 || true
  status="$(show ExecMainStatus)"
  systemctl --user stop "$SERVICE" || true
  [[ "$status" != 78 ]] || die "Discord từ chối token, hoặc chưa bật Message Content Intent. Bật intent ở trang Bot của app, hoặc đổi token bằng: bash \"$REPO/install.sh\" --token"
  die "Bot không chạy được, xem log ở trên. Đã dừng dịch vụ."
fi

# Without lingering, user services stop when you log out.
if [[ "$(loginctl show-user "$EUID" -p Linger --value 2>/dev/null)" != yes ]] && ! loginctl enable-linger 2>/dev/null; then
  say "Để bot chạy cả khi bạn đăng xuất, chạy thêm một lần: sudo loginctl enable-linger $(id -un)"
fi

say "Bot đang chạy nền và tự bật cùng máy."
say "  Xem log:  journalctl --user -u $SERVICE -f"
say "  Tắt:      systemctl --user stop $SERVICE"
say "  Bật lại:  systemctl --user restart $SERVICE"
