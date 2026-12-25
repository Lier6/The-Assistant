#!/usr/bin/env bash
set -euo pipefail

# Installer for arm64-edge-node (ARM64 Linux)
# Usage: sudo FLEET_ENDPOINT=http://100.64.0.1:8787/api/fleet/report FLEET_TOKEN=<token> bash install-arm64-node.sh

if [[ -z "${FLEET_ENDPOINT:-}" || -z "${FLEET_TOKEN:-}" ]]; then
  echo "ERROR: Set FLEET_ENDPOINT and FLEET_TOKEN env vars first." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
install -m 755 "${SCRIPT_DIR}/agent-linux.py" /usr/local/bin/fleet-agent.py

mkdir -p /etc/fleet-agent
cat > /etc/fleet-agent/arm64-node.env <<EOF
FLEET_ENDPOINT=${FLEET_ENDPOINT}
FLEET_TOKEN=${FLEET_TOKEN}
FLEET_NODE_ID=${FLEET_NODE_ID:-arm64-edge-node}
FLEET_DISPLAY_NAME=${FLEET_DISPLAY_NAME:-arm64-edge-node}
FLEET_PLATFORM=linux-arm64
FLEET_MOUNTS=/
FLEET_SERVICES=tailscaled
EOF
chmod 600 /etc/fleet-agent/arm64-node.env

cat > /etc/systemd/system/fleet-agent.service <<'UNIT'
[Unit]
Description=Push arm64-edge-node fleet telemetry to linux-host-1
After=network-online.target tailscaled.service

[Service]
Type=oneshot
EnvironmentFile=/etc/fleet-agent/arm64-node.env
ExecStart=/usr/bin/python3 /usr/local/bin/fleet-agent.py
UNIT

cat > /etc/systemd/system/fleet-agent.timer <<'UNIT'
[Unit]
Description=Run fleet-agent every 60s

[Timer]
OnBootSec=30s
OnUnitActiveSec=60s

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable --now fleet-agent.timer
systemctl start fleet-agent.service || true
echo "DONE! arm64-edge-node fleet-agent installed and running."
