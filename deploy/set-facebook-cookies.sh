#!/usr/bin/env bash
# Validates and installs a Netscape cookies.txt file from a secondary Facebook account
# for login-required Facebook video links. Keeps ONLY facebook.com cookies and never prints values.
#
#   sudo bash deploy/set-facebook-cookies.sh <cookies.txt>
#   bash deploy/set-facebook-cookies.sh --check <cookies.txt>
set -euo pipefail

DEST_DIR="${THE_ASSISTANT_ENV_DIR:-/etc/the-assistant}"
DEST_FILE="${THE_ASSISTANT_FACEBOOK_COOKIES_DEST:-$DEST_DIR/facebook-cookies.txt}"
SERVICE_GROUP="${THE_ASSISTANT_GROUP:-the-assistant}"
ENV_FILE="$DEST_DIR/the-assistant.env"
MAX_BYTES=$((10 * 1024 * 1024))

CHECK_ONLY=0
if [[ "${1:-}" == "--check" ]]; then
  CHECK_ONLY=1
  shift
fi

die() { printf '[facebook-cookies] ERROR: %s\n' "$*" >&2; exit 1; }
log() { printf '[facebook-cookies] %s\n' "$*"; }

[[ $# -eq 1 && -n "$1" ]] || die "usage: sudo bash $0 <cookies.txt> (or --check <cookies.txt>)"
SRC="$1"

command -v python3 >/dev/null || die "python3 is required"
[[ -f "$SRC" && -r "$SRC" ]] || die "file not found or unreadable: $SRC"
SIZE="$(wc -c < "$SRC" | tr -d '[:space:]')"
[[ "$SIZE" -gt 0 ]] || die "cookie file is empty"
[[ "$SIZE" -le "$MAX_BYTES" ]] || die "cookie file exceeds 10 MB limit"

if [[ "$CHECK_ONLY" -eq 0 ]]; then
  [[ $EUID -eq 0 ]] || die "run with sudo: sudo bash $0 <cookies.txt>"
  getent group "$SERVICE_GROUP" >/dev/null 2>&1 || die "group not found: $SERVICE_GROUP"
fi

TMP_OUT=""
cleanup() {
  if [[ -n "$TMP_OUT" && -e "$TMP_OUT" ]]; then
    rm -f -- "$TMP_OUT"
  fi
}
trap cleanup EXIT

if [[ "$CHECK_ONLY" -eq 0 ]]; then
  mkdir -p "$DEST_DIR"
  umask 077
  TMP_OUT="$(mktemp "$DEST_DIR/.facebook-cookies.XXXXXX")"
fi

python3 -I - "$SRC" "$TMP_OUT" <<'PY'
import re, sys

src_path, out_path = sys.argv[1], sys.argv[2]
try:
    with open(src_path, "r", encoding="utf-8-sig", errors="strict") as fh:
        raw = fh.read()
except OSError:
    print("[facebook-cookies] ERROR: could not read input file", file=sys.stderr)
    sys.exit(1)
except UnicodeDecodeError:
    print("[facebook-cookies] ERROR: input file is not valid UTF-8 text", file=sys.stderr)
    sys.exit(1)

cleaned = raw.replace("\r", "")
trimmed = cleaned.strip()
if not trimmed:
    print("[facebook-cookies] ERROR: cookie file is empty", file=sys.stderr)
    sys.exit(1)
if trimmed.startswith(("{", "[", "<")):
    print("[facebook-cookies] ERROR: expected Netscape cookies.txt format, not JSON or HTML", file=sys.stderr)
    sys.exit(1)

kept = []
skipped = 0
names = set()
for idx, line in enumerate(cleaned.split("\n"), start=1):
    if not line.strip():
        continue
    if line.startswith("#") and not line.startswith("#HttpOnly_"):
        continue
    fields = line.split("\t")
    if len(fields) != 7:
        print(f"[facebook-cookies] ERROR: invalid Netscape cookie entry on line {idx} (expected 7 tab-separated columns)", file=sys.stderr)
        sys.exit(1)
    raw_domain, flag, cookie_path, secure, expires, name, _value = fields
    if (
        flag not in ("TRUE", "FALSE")
        or secure not in ("TRUE", "FALSE")
        or not cookie_path.startswith("/")
        or not re.fullmatch(r"\d+", expires)
        or not name
        or any(ch.isspace() for ch in name)
    ):
        print(f"[facebook-cookies] ERROR: invalid Netscape cookie entry on line {idx}", file=sys.stderr)
        sys.exit(1)
    domain = raw_domain.removeprefix("#HttpOnly_").lstrip(".").lower()
    if domain == "facebook.com" or domain.endswith(".facebook.com"):
        kept.append(line)
        names.add(name)
    else:
        skipped += 1

if not kept:
    print("[facebook-cookies] ERROR: no facebook.com cookies found in file", file=sys.stderr)
    sys.exit(1)

if out_path:
    with open(out_path, "w", encoding="utf-8") as fh:
        fh.write("# Netscape HTTP Cookie File\n")
        fh.write("\n".join(kept))
        fh.write("\n")

print(f"[facebook-cookies] OK: kept {len(kept)} facebook.com cookie(s), skipped {skipped} other-domain cookie(s)")
missing = [k for k in ("c_user", "xs") if k not in names]
if missing:
    print(f"[facebook-cookies] WARNING: missing expected Facebook login cookie(s): {', '.join(missing)}", file=sys.stderr)
PY

if [[ "$CHECK_ONLY" -eq 1 ]]; then
  exit 0
fi

chown "root:${SERVICE_GROUP}" "$TMP_OUT"
chmod 0640 "$TMP_OUT"
mv -f -- "$TMP_OUT" "$DEST_FILE"
TMP_OUT=""

log "installed: $DEST_FILE (root:${SERVICE_GROUP} 640)"
log "next steps:"
log "  1. Set THE_ASSISTANT_FACEBOOK_COOKIES=$DEST_FILE in $ENV_FILE"
log "  2. Restart the service: sudo systemctl restart the-assistant"
log "  3. Delete the temporary exported file: rm -f -- \"$SRC\""
