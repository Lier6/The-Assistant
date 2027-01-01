#!/usr/bin/env bash
# Installs what the bot needs to read videos into /opt/video-tools (about 500 MB):
#   ffmpeg, ffprobe  latest build of github.com/yt-dlp/FFmpeg-Builds
#   yt-dlp           latest release of github.com/yt-dlp/yt-dlp
#   sherpa-onnx      pinned version and Vietnamese speech model (x86_64 only)
# Every download is checked against its published or pinned SHA-256 and tried out as `nobody` before
# it replaces the old file. A weekly systemd timer runs `--update`, because video sites keep changing.
#
#   sudo bash deploy/install-video-tools.sh               install, or bring everything up to date
#   sudo bash deploy/install-video-tools.sh --if-missing  do nothing when it is already installed
#   sudo bash deploy/install-video-tools.sh --update      refresh ffmpeg and yt-dlp only
# Restart the bot after the first install.
set -euo pipefail

DEST="${VIDEO_TOOLS_DIR:-/opt/video-tools}"
UNIT=video-tools-update
MODE="${1:-}"

SHERPA_TAG=v2.0.4
SHERPA_SHA=cfcec5d93bf52bd3d4653fe766a6cf6018ca2986563a4245617b9353c1eb1327
MODEL=sherpa-onnx-zipformer-vi-int8-2025-04-20
MODEL_SHA=48d0fdc9b3515eb9b00c4dfec2883207ee5ebe5c95b1959e7afce87fc3391938
VAD_SHA=9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6
SHERPA=https://github.com/k2-fsa/sherpa-onnx/releases/download

log() { printf '[video-tools] %s\n' "$*"; }
die() { printf '[video-tools] ERROR: %s\n' "$*" >&2; exit 1; }

case "$MODE" in ''|--if-missing|--update) ;; *) die "unknown option: $MODE" ;; esac
[[ $EUID -eq 0 ]] || die "run with sudo: sudo bash $0"
for cmd in curl python3 sha256sum setpriv; do command -v "$cmd" >/dev/null || die "$cmd is required"; done

case "$(uname -m)" in
  x86_64) FF=ffmpeg-master-latest-linux64-gpl.tar.xz; YT=yt-dlp_linux ;;
  aarch64) FF=ffmpeg-master-latest-linuxarm64-gpl.tar.xz; YT=yt-dlp_linux_aarch64 ;;
  *) die "unsupported CPU: $(uname -m)" ;;
esac

if [[ "$MODE" == --if-missing && -x "$DEST/bin/ffmpeg" && -x "$DEST/bin/yt-dlp" ]] \
  && [[ "$(uname -m)" != x86_64 || -f "$DEST/models/vi/$MODEL" ]]; then
  log "already installed in $DEST"
  exit 0
fi

TMP="$(mktemp -d)"
trap 'rm -rf -- "$TMP"' EXIT
chmod 755 "$TMP"

get() { curl -fsSL --proto '=https' --retry 3 --connect-timeout 20 --max-time 900 -o "$2" "$1"; }
check() { [[ "$(sha256sum "$1" | cut -d' ' -f1)" == "$2" ]] || die "checksum mismatch: $(basename "$1")"; }
# SHA-256 of file $2 in the published list $1.
listed() { awk -v f="$2" '$2 == f || $2 == "*" f { print $1; exit }' "$1"; }
unpack() { # archive, folder; bzip2 and xz are often not installed, Python reads both
  mkdir -p "$2"
  python3 -I -c 'import sys, tarfile
with tarfile.open(sys.argv[1]) as t: t.extractall(sys.argv[2], filter="data")' "$1" "$2"
}
try() { (cd / && setpriv --reuid=nobody --regid=nogroup --clear-groups env -i PATH=/usr/bin:/bin HOME="$TMP" "$@") >/dev/null 2>&1; }
# Same folder first, then rename: a running bot never sees half a file.
place() { install -D -m "$3" "$1" "$2.new" && mv -f "$2.new" "$2"; }

install_ytdlp() {
  local base=https://github.com/yt-dlp/yt-dlp/releases/latest/download sum
  get "$base/SHA2-256SUMS" "$TMP/yt.sums"
  sum="$(listed "$TMP/yt.sums" "$YT")"
  [[ "$sum" =~ ^[0-9a-f]{64}$ ]] || die "no published checksum for $YT"
  if [[ -f "$DEST/bin/yt-dlp" && "$(sha256sum "$DEST/bin/yt-dlp" | cut -d' ' -f1)" == "$sum" ]]; then
    log "yt-dlp is up to date"
    return
  fi
  get "$base/$YT" "$TMP/yt-dlp"
  check "$TMP/yt-dlp" "$sum"
  chmod 755 "$TMP/yt-dlp"
  try "$TMP/yt-dlp" --ignore-config --version || die "the new yt-dlp does not run; the old one stays"
  place "$TMP/yt-dlp" "$DEST/bin/yt-dlp" 755
  log "yt-dlp installed"
}

install_ffmpeg() {
  local base=https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest sum dir
  get "$base/checksums.sha256" "$TMP/ff.sums"
  sum="$(listed "$TMP/ff.sums" "$FF")"
  [[ "$sum" =~ ^[0-9a-f]{64}$ ]] || die "no published checksum for $FF"
  if [[ -x "$DEST/bin/ffmpeg" && "$(cat "$DEST/ffmpeg.sha256" 2>/dev/null)" == "$sum" ]]; then
    log "ffmpeg is up to date"
    return
  fi
  get "$base/$FF" "$TMP/$FF"
  check "$TMP/$FF" "$sum"
  unpack "$TMP/$FF" "$TMP/ff"
  dir="$(dirname "$(find "$TMP/ff" -path '*/bin/ffmpeg' -type f | head -n 1)")"
  chmod -R a+rX "$TMP/ff"
  try "$dir/ffmpeg" -v error -f lavfi -i testsrc2=d=1 -vf 'scale=64:-2,tile=2x1' -frames:v 1 -f null - \
    || die "the new ffmpeg does not run; the old one stays"
  place "$dir/ffprobe" "$DEST/bin/ffprobe" 755
  place "$dir/ffmpeg" "$DEST/bin/ffmpeg" 755
  echo "$sum" > "$DEST/ffmpeg.sha256"
  log "ffmpeg installed"
}

install_speech() {
  if [[ "$(uname -m)" != x86_64 ]]; then
    log "speech recognition is only packaged for x86_64; videos without captions get no transcript"
    return
  fi
  if [[ -f "$DEST/models/vi/$MODEL" && "$(cat "$DEST/models/vi/$MODEL")" == "$SHERPA_TAG" ]]; then
    log "speech recognition is up to date"
    return
  fi
  local pkg="sherpa-onnx-$SHERPA_TAG-linux-x64-shared-no-tts" bin lib m part
  get "$SHERPA/$SHERPA_TAG/$pkg.tar.bz2" "$TMP/sherpa.tar.bz2"
  check "$TMP/sherpa.tar.bz2" "$SHERPA_SHA"
  get "$SHERPA/asr-models/$MODEL.tar.bz2" "$TMP/model.tar.bz2"
  check "$TMP/model.tar.bz2" "$MODEL_SHA"
  get "$SHERPA/asr-models/silero_vad.onnx" "$TMP/silero_vad.onnx"
  check "$TMP/silero_vad.onnx" "$VAD_SHA"
  unpack "$TMP/sherpa.tar.bz2" "$TMP/sherpa"
  unpack "$TMP/model.tar.bz2" "$TMP/model"
  chmod -R a+rX "$TMP/sherpa" "$TMP/model" "$TMP/silero_vad.onnx"
  bin="$TMP/sherpa/$pkg/bin/sherpa-onnx-vad-with-offline-asr"
  lib="$TMP/sherpa/$pkg/lib"
  m="$TMP/model/$MODEL"
  try LD_LIBRARY_PATH="$lib" "$bin" --silero-vad-model="$TMP/silero_vad.onnx" --tokens="$m/tokens.txt" \
    --encoder="$(echo "$m"/encoder-*.onnx)" --decoder="$(echo "$m"/decoder-*.onnx)" --joiner="$(echo "$m"/joiner-*.onnx)" \
    "$m/test_wavs/0.wav" || die "speech recognition does not run on this machine"
  for part in "$lib"/*.so*; do place "$part" "$DEST/lib/$(basename "$part")" 644; done
  for part in encoder decoder joiner; do place "$(echo "$m/$part"-*.onnx)" "$DEST/models/vi/$part.onnx" 644; done
  place "$m/tokens.txt" "$DEST/models/vi/tokens.txt" 644
  place "$TMP/silero_vad.onnx" "$DEST/models/silero_vad.onnx" 644
  place "$bin" "$DEST/bin/$(basename "$bin")" 755
  echo "$SHERPA_TAG" > "$DEST/models/vi/$MODEL"
  log "speech recognition installed"
}

install_timer() {
  [[ -d /run/systemd/system && "$DEST" == /opt/video-tools ]] || return 0
  # The timer runs this root-owned copy, never the file in the repository.
  place "$(readlink -f "${BASH_SOURCE[0]}")" "$DEST/install-video-tools.sh" 755
  cat > "/etc/systemd/system/$UNIT.service" <<UNIT_FILE
[Unit]
Description=Update ffmpeg and yt-dlp in $DEST
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=/bin/bash $DEST/install-video-tools.sh --update
ProtectSystem=strict
ReadWritePaths=$DEST
ProtectHome=true
PrivateTmp=true
NoNewPrivileges=true
UNIT_FILE
  cat > "/etc/systemd/system/$UNIT.timer" <<UNIT_FILE
[Unit]
Description=Weekly update of ffmpeg and yt-dlp

[Timer]
OnCalendar=weekly
RandomizedDelaySec=12h
Persistent=true

[Install]
WantedBy=timers.target
UNIT_FILE
  systemctl daemon-reload
  systemctl enable --now "$UNIT.timer" >/dev/null 2>&1
  log "weekly update: $UNIT.timer"
}

install -d -m 755 "$DEST" "$DEST/bin" "$DEST/lib" "$DEST/models" "$DEST/models/vi"
install_ytdlp
install_ffmpeg
[[ "$MODE" == --update ]] && exit 0
install_speech
install_timer
log "DONE: $DEST ($(du -sh "$DEST" | cut -f1))"
