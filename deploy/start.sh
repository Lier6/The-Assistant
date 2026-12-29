#!/usr/bin/env bash
# Runs the bot in this window with the env file made by `setup`, and restarts it if it crashes.
#   bash deploy/start.sh [env file]        Ctrl+C stops it.
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${1:-${XDG_CONFIG_HOME:-$HOME/.config}/the-assistant/the-assistant.env}"
[[ -f "$ENV_FILE" ]] || { echo "Chưa có file cấu hình: $ENV_FILE. Chạy setup trước." >&2; exit 1; }

# setup records the Node it ran with; a new terminal may not have it on PATH.
NODE="$(sed -n 's/^THE_CORE_BIN=//p' "$ENV_FILE" | tail -n 1)"
[[ -x "$NODE" ]] || NODE="$(command -v node)" || { echo "Không tìm thấy Node.js 24+." >&2; exit 1; }
export PATH="$HOME/.local/bin:$(dirname "$NODE"):$PATH"

cd "$REPO" || exit 1
trap 'exit 130' INT TERM
while true; do
  "$NODE" --env-file="$ENV_FILE" bin/the-assistant.ts start
  code=$?
  case "$code" in
    0) exit 0 ;;
    2|78) echo "Cấu hình sai (mã $code): xem lỗi ở trên, sửa rồi chạy lại." >&2; exit "$code" ;;
  esac
  echo "Bot dừng (mã $code), chạy lại sau 5 giây. Ctrl+C để tắt hẳn." >&2
  sleep 5
done
