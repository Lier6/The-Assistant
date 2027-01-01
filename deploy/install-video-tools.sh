#!/usr/bin/env bash
# Installs what the bot needs to read videos into /opt/video-tools (about 2.3 GB):
#   ffmpeg, ffprobe  latest build of github.com/yt-dlp/FFmpeg-Builds
#   yt-dlp           latest release of github.com/yt-dlp/yt-dlp
#   sherpa-onnx      pinned version and speech models for about 60 languages (x86_64 only)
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
# folder, SHA-256 and archive of every model; a `.version` file marks a finished install.
MODELS=(
  "vi        48d0fdc9b3515eb9b00c4dfec2883207ee5ebe5c95b1959e7afce87fc3391938 sherpa-onnx-zipformer-vi-int8-2025-04-20"
  "parakeet  45894326b0394a80b928be7f80dad937e94275acd0ebbd8de356c95f4d539f9d sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"
  "sense     7305f7905bfcf77fa0b39388a313f3da35c68d971661a65475b56fb2162c8e63 sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09"
  "qwen      393f8a14e2f5fb96746aaab342997a40641001fbd5bf9592a080a8329178ee96 sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25"
  "language  c46116994e539aa165266d96b325252728429c12535eb9d8b6a2b10f129e66b1 sherpa-onnx-whisper-tiny"
)
VAD_SHA=9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6
SHERPA=https://github.com/k2-fsa/sherpa-onnx/releases/download

log() { printf '[video-tools] %s\n' "$*"; }
die() { printf '[video-tools] ERROR: %s\n' "$*" >&2; exit 1; }

speech_is_current() {
  local folder sum name entry
  [[ "$(cat "$DEST/lib/.version" 2>/dev/null)" == "$SHERPA_TAG" && -f "$DEST/models/silero_vad.onnx" ]] || return 1
  for entry in "${MODELS[@]}"; do
    read -r folder sum name <<<"$entry"
    [[ "$(cat "$DEST/models/$folder/.version" 2>/dev/null)" == "$name" ]] || return 1
  done
}

case "$MODE" in ''|--if-missing|--update) ;; *) die "unknown option: $MODE" ;; esac
[[ $EUID -eq 0 ]] || die "run with sudo: sudo bash $0"
for cmd in curl python3 sha256sum setpriv; do command -v "$cmd" >/dev/null || die "$cmd is required"; done

case "$(uname -m)" in
  x86_64) FF=ffmpeg-master-latest-linux64-gpl.tar.xz; YT=yt-dlp_linux ;;
  aarch64) FF=ffmpeg-master-latest-linuxarm64-gpl.tar.xz; YT=yt-dlp_linux_aarch64 ;;
  *) die "unsupported CPU: $(uname -m)" ;;
esac

if [[ "$MODE" == --if-missing && -x "$DEST/bin/ffmpeg" && -x "$DEST/bin/yt-dlp" ]] \
  && { [[ "$(uname -m)" != x86_64 ]] || speech_is_current; }; then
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
  if speech_is_current; then
    log "speech recognition is up to date"
    return
  fi
  local pkg="sherpa-onnx-$SHERPA_TAG-linux-x64-shared-no-tts" run="$TMP/sherpa" part entry folder sum name new
  get "$SHERPA/$SHERPA_TAG/$pkg.tar.bz2" "$TMP/sherpa.tar.bz2"
  check "$TMP/sherpa.tar.bz2" "$SHERPA_SHA"
  get "$SHERPA/asr-models/silero_vad.onnx" "$TMP/silero_vad.onnx"
  check "$TMP/silero_vad.onnx" "$VAD_SHA"
  unpack "$TMP/sherpa.tar.bz2" "$run"
  chmod -R a+rX "$run" "$TMP/silero_vad.onnx"
  try LD_LIBRARY_PATH="$run/$pkg/lib" "$run/$pkg/bin/sherpa-onnx-vad-with-offline-asr" --help \
    || die "speech recognition does not run on this machine"
  for part in "$run/$pkg"/lib/*.so*; do place "$part" "$DEST/lib/$(basename "$part")" 644; done
  for part in sherpa-onnx-vad sherpa-onnx-vad-with-offline-asr sherpa-onnx-offline-language-identification; do
    place "$run/$pkg/bin/$part" "$DEST/bin/$part" 755
  done
  place "$TMP/silero_vad.onnx" "$DEST/models/silero_vad.onnx" 644
  echo "$SHERPA_TAG" > "$DEST/lib/.version"

  for entry in "${MODELS[@]}"; do
    read -r folder sum name <<<"$entry"
    [[ "$(cat "$DEST/models/$folder/.version" 2>/dev/null)" == "$name" ]] && continue
    get "$SHERPA/asr-models/$name.tar.bz2" "$TMP/model.tar.bz2"
    check "$TMP/model.tar.bz2" "$sum"
    rm -rf -- "$TMP/model"
    unpack "$TMP/model.tar.bz2" "$TMP/model"
    rm -rf -- "$TMP/model/$name/test_wavs"
    # The language model also ships in full precision, which is not used.
    [[ "$folder" == language ]] && rm -f -- "$TMP/model/$name"/tiny-{encoder,decoder}.onnx
    echo "$name" > "$TMP/model/$name/.version"
    new="$DEST/models/$folder.new"
    rm -rf -- "$new"
    cp -r "$TMP/model/$name" "$new"
    chown -R 0:0 "$new"
    chmod -R u=rwX,go=rX "$new"
    rm -rf -- "${DEST:?}/models/$folder"
    mv "$new" "$DEST/models/$folder"
    log "speech model installed: $folder"
  done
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

install -d -m 755 "$DEST" "$DEST/bin" "$DEST/lib" "$DEST/models"
install_ytdlp
install_ffmpeg
[[ "$MODE" == --update ]] && exit 0
install_speech
install_timer
log "DONE: $DEST ($(du -sh "$DEST" | cut -f1))"
