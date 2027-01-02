#!/usr/bin/env bash
# Installs, finishes or updates the Assistant + the Core with one command, without sudo:
#
#   curl -fsSL https://raw.githubusercontent.com/Lier6/The-Assistant/main/install.sh | bash
#
# After a "Reset Token" on Discord:  bash ~/apps/the-assistant/install.sh --token
#
# Linux, macOS and Ubuntu on Windows (WSL). Safe to run again: it picks up where it stopped.
#   1. checks git and your AI CLI (agy, claude or codex)
#   2. uses your Node.js 24+, or downloads the official build into ~/.local/share/the-assistant/node
#   3. clones or updates both repos in ~/apps (change it with THE_ASSISTANT_HOME)
#   4. runs `setup`, which asks for the Discord token and looks up everything else
#   5. offers to sign in the AI CLI and to keep the bot running in the background
# It never overwrites your settings, your notes or your own edits.
set -euo pipefail

APPS="${THE_ASSISTANT_HOME:-$HOME/apps}"
GITHUB=https://github.com/Lier6
NODE_DIR="$HOME/.local/share/the-assistant/node"
NODE_DIST=https://nodejs.org/dist/latest-v24.x
ENV_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/the-assistant/the-assistant.env"
FIRST_INSTALL=0
NEW_TOKEN=0
RERUN='curl -fsSL https://raw.githubusercontent.com/Lier6/The-Assistant/main/install.sh | bash'

step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
say() { printf '    %s\n' "$*"; }
die() { printf '\nLỖI: %s\n' "$*" >&2; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }

# With `curl | bash`, stdin is the script itself, so questions go through the terminal.
has_terminal() { { : </dev/tty; } 2>/dev/null; }
confirm() {
  local answer
  has_terminal || return 1
  printf '    %s [Y/n] ' "$1" >/dev/tty
  read -r answer </dev/tty || return 1
  [[ -z "$answer" || "$answer" == [yY]* ]]
}

check_machine() {
  [[ "$EUID" -ne 0 ]] || die "Đừng chạy bằng sudo hay root. Dùng tài khoản thường của bạn."
  case "$(uname -s)" in
    Linux) OS=linux ;;
    Darwin) OS=darwin ;;
    *) die "Chỉ hỗ trợ Linux và macOS. Trên Windows, hãy mở Ubuntu (WSL) rồi chạy lại: xem docs/AI-SETUP.vi.md." ;;
  esac

  local missing=() cmd
  for cmd in git curl tar; do has "$cmd" || missing+=("$cmd"); done
  if [[ ${#missing[@]} -gt 0 ]]; then
    if [[ "$OS" == darwin ]]; then
      die "Thiếu: ${missing[*]}. Chạy lệnh này rồi chạy lại: xcode-select --install"
    elif has apt-get; then
      die "Thiếu: ${missing[*]}. Chạy lệnh này rồi chạy lại: sudo apt-get update && sudo apt-get install -y ${missing[*]}"
    fi
    die "Thiếu: ${missing[*]}. Cài bằng trình quản lý gói của máy rồi chạy lại."
  fi

  if ! has agy && ! has claude && ! has codex; then
    printf '\nChưa có AI CLI nào. Cài MỘT trong hai, rồi chạy lại lệnh cài bot:\n' >&2
    printf '  Claude (gói Pro trở lên):    curl -fsSL https://claude.ai/install.sh | bash\n' >&2
    printf '  Antigravity (Google):        curl -fsSL https://antigravity.google/cli/install.sh | bash\n' >&2
    printf 'Chạy lại:\n  %s\n' "$RERUN" >&2
    exit 1
  fi
  say "Đủ công cụ. AI CLI: $(for cmd in agy claude codex; do has "$cmd" && printf '%s ' "$cmd"; done; true)"
}

node_ok() { [[ "$("$1" -p 'process.versions.node.split(".")[0] >= 24' 2>/dev/null)" == true ]]; }

sha256() { if has sha256sum; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }

find_node() {
  local candidate
  for candidate in "$(command -v node || true)" "$NODE_DIR/bin/node"; do
    if [[ -n "$candidate" ]] && node_ok "$candidate"; then
      NODE="$candidate"
      say "Dùng Node.js $("$NODE" -v) ở $NODE"
      return
    fi
  done

  local arch name want tmp
  case "$(uname -m)" in
    x86_64|amd64) arch=x64 ;;
    arm64|aarch64) arch=arm64 ;;
    *) die "Chưa có bản Node.js 24 dựng sẵn cho $(uname -m). Tự cài Node.js 24+ rồi chạy lại." ;;
  esac
  say "Chưa có Node.js 24+, đang tải bản chính thức (không đụng tới Node có sẵn)..."
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf -- '$tmp'" EXIT
  curl -fsSL "$NODE_DIST/SHASUMS256.txt" -o "$tmp/sums" || die "Không tải được từ nodejs.org. Kiểm tra mạng rồi chạy lại."
  read -r want name < <(grep -E " node-v[0-9.]+-$OS-$arch\.tar\.gz\$" "$tmp/sums") || die "Không thấy bản Node.js cho $OS-$arch."
  curl -fL --progress-bar "$NODE_DIST/$name" -o "$tmp/node.tar.gz" || die "Tải Node.js bị ngắt, chạy lại nhé."
  [[ "$(sha256 "$tmp/node.tar.gz")" == "$want" ]] || die "File Node.js tải về sai mã kiểm tra, chạy lại nhé."
  mkdir -p "$tmp/node"
  tar -xzf "$tmp/node.tar.gz" -C "$tmp/node" --strip-components=1
  node_ok "$tmp/node/bin/node" || die "Node.js tải về không chạy được trên máy này. Tự cài Node.js 24+ rồi chạy lại."
  mkdir -p "$(dirname "$NODE_DIR")"
  rm -rf -- "$NODE_DIR"
  mv "$tmp/node" "$NODE_DIR"
  NODE="$NODE_DIR/bin/node"
  say "Đã cài Node.js $("$NODE" -v) vào $NODE_DIR"
}

get_repo() {
  local dir="$APPS/$1" url="$GITHUB/$2.git" before
  if [[ ! -e "$dir" ]]; then
    git clone --quiet "$url" "$dir" || die "Không tải được $url. Kiểm tra mạng rồi chạy lại."
    say "Đã tải $1"
    return
  fi
  [[ -e "$dir/.git" ]] || die "$dir đã có nhưng không phải bản tải bằng git. Đổi tên thư mục đó rồi chạy lại."
  before="$(git -C "$dir" rev-parse HEAD)"
  git -C "$dir" pull --quiet --ff-only \
    || die "Không tự cập nhật được $dir (bạn đã sửa code, đang ở nhánh khác, hoặc mất mạng). Không có gì bị ghi đè; xem: git -C \"$dir\" status"
  if [[ "$(git -C "$dir" rev-parse HEAD)" == "$before" ]]; then say "$1 đã là bản mới nhất"; else say "Đã cập nhật $1"; fi
}

configured() { [[ -f "$ENV_FILE" ]] && "$NODE" --env-file="$ENV_FILE" bin/the-assistant.ts check-env >/dev/null 2>&1; }

configure() {
  cd "$APPS/the-assistant"
  if [[ "$NEW_TOKEN" -eq 1 ]]; then
    has_terminal || die "Cần chạy trong terminal để dán token."
    [[ -f "$ENV_FILE" ]] || die "Chưa cài lần nào. Chạy lại không kèm --token."
    "$NODE" bin/the-assistant.ts setup --token --no-next-steps </dev/tty
  fi
  if configured; then
    # Also refreshes the lesson index after an update.
    "$NODE" bin/the-assistant.ts setup --yes --no-next-steps
    return
  fi
  FIRST_INSTALL=1
  if ! has_terminal; then
    "$NODE" bin/the-assistant.ts setup --yes --no-next-steps --workdir "$HOME/workspaces"
    printf '\nĐã cài xong phần máy. Còn phần cần chính bạn làm: mở terminal và chạy lại lệnh này để dán token Discord:\n  %s\n' "$RERUN"
    exit 0
  fi
  say "Tạo bot trên Discord (chỉ làm một lần):"
  say "  1. Mở https://discord.com/developers/applications, tạo app mới, đặt tên, bấm Create."
  say "  2. Cột trái chọn Bot, bấm Reset Token, copy token."
  say "  3. Dán token vào đây. Không gửi token cho ai, kể cả AI."
  printf '\n'
  "$NODE" bin/the-assistant.ts setup --no-next-steps --workdir "$HOME/workspaces" </dev/tty
  if ! configured; then
    printf '\nCấu hình chưa đủ:\n' >&2
    "$NODE" --env-file="$ENV_FILE" bin/the-assistant.ts check-env >&2 || true
    die "Chạy lại lệnh cài để điền tiếp: $RERUN"
  fi
}

env_on() { grep -qiE "^$1_CLI_ENABLED=(true|1|yes)" "$ENV_FILE"; }
quiet() { if has timeout; then timeout 60 "$@"; else "$@"; fi </dev/null >/dev/null 2>&1; }

sign_in() {
  local cli="$1" login="$2"
  shift 2
  if quiet "$@"; then say "$cli đã đăng nhập"; return; fi
  say "$cli chưa đăng nhập cho bot."
  if confirm "Đăng nhập $cli ngay?" && bash -c "$login" </dev/tty && quiet "$@"; then
    say "$cli đã đăng nhập"
  else
    say "Nhớ tự chạy trước khi dùng bot: $login"
  fi
}

check_sign_in() {
  # The bot reads agy's file-based login, which a plain `agy login` does not write.
  if env_on AGY; then
    sign_in agy "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy login" env AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy models
  fi
  if env_on CLAUDE; then sign_in claude "claude auth login" claude auth status; fi
  if env_on CODEX; then sign_in codex "codex login" codex login status; fi
}

start_bot() {
  local deploy="$APPS/the-assistant/deploy"
  local unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/the-assistant.service"
  if [[ -e /etc/systemd/system/the-assistant.service ]]; then
    say "Máy này chạy bot bằng dịch vụ hệ thống. Đưa bản mới vào bằng:"
    say "  sudo bash \"$deploy/install-linux.sh\""
    return
  fi
  [[ -n "${XDG_RUNTIME_DIR:-}" || ! -d "/run/user/$EUID" ]] || export XDG_RUNTIME_DIR="/run/user/$EUID"
  if has systemctl && systemctl --user show-environment >/dev/null 2>&1; then
    if [[ -e "$unit" ]] || confirm "Cho bot chạy nền và tự bật cùng máy?"; then
      bash "$deploy/install-user-service.sh" "$ENV_FILE"
      return
    fi
  fi
  say "Bật bot bằng lệnh này và để cửa sổ mở (đóng cửa sổ là bot tắt):"
  say "  bash \"$deploy/start.sh\""
}

main() {
  case "${1:-}" in
    '') ;;
    --token) NEW_TOKEN=1 ;;
    *) die "Chỉ nhận --token (đổi token Discord)." ;;
  esac
  # AI CLI installers put their program here; a shell opened earlier does not see it yet.
  export PATH="$HOME/.local/bin:$PATH"
  step "1/5 Kiểm tra máy"; check_machine
  step "2/5 Node.js"; find_node
  PATH="$(dirname "$NODE"):$PATH"
  step "3/5 Tải the Core và the Assistant vào $APPS"
  mkdir -p "$APPS"
  get_repo the-core The-Core
  get_repo the-assistant The-Assistant
  step "4/5 Cấu hình"; configure
  step "5/5 Đăng nhập AI và bật bot"; check_sign_in; start_bot

  step "Xong!"
  if [[ "$FIRST_INSTALL" -eq 1 ]]; then
    local project
    project="$(sed -n 's/^THE_ASSISTANT_WORKDIR=//p' "$ENV_FILE" | tail -n 1)/du-an-dau-tien"
    mkdir -p "$project"
    say "Khi bot online, dán dòng này vào kênh Discord của bot để mở dự án đầu tiên:"
    say "  /project bind name:du-an-dau-tien workdir:$project"
    say "Rồi nhắn thử: chào bạn, bạn làm được gì?"
  fi
  say "Cập nhật sau này: chạy lại đúng lệnh cài."
}

# Called last, so a download cut off halfway runs nothing.
main "$@"
