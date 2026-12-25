#!/usr/bin/env bash
set -euo pipefail

# One-shot sudo setup for a Linux host (Ubuntu 24.04):
# 1. Updates /etc/the-assistant/the-assistant.env with THE_ASSISTANT_FLEET_* (generates token once)
# 2. Creates tiny root timer writing Intel RAPL CPU power (W) to /run/fleet-rapl.json (0644)
# 3. Installs unprivileged fleet-agent systemd timer pushing host metrics every 30s
# 4. Restarts the-assistant so /fleet & FleetIngestServer come online

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run with sudo: sudo bash $0" >&2
  exit 1
fi

ENV_FILE="/etc/the-assistant/the-assistant.env"
TS_IP="$(tailscale ip -4 | head -n1 | tr -d '[:space:]')"
if [[ -z "${TS_IP}" ]]; then
  echo "ERROR: Could not detect Tailscale IPv4 address." >&2
  exit 1
fi

# Generate or reuse fleet token
if grep -q '^THE_ASSISTANT_FLEET_TOKEN=' "${ENV_FILE}"; then
  FLEET_TOKEN="$(grep '^THE_ASSISTANT_FLEET_TOKEN=' "${ENV_FILE}" | head -n1 | cut -d= -f2-)"
else
  FLEET_TOKEN="$(openssl rand -hex 24)"
  cat >> "${ENV_FILE}" <<EOF

# Fleet telemetry monitor (bound to Tailscale IP only)
THE_ASSISTANT_FLEET_ENABLED=true
THE_ASSISTANT_FLEET_BIND_HOST=${TS_IP}
THE_ASSISTANT_FLEET_PORT=8787
THE_ASSISTANT_FLEET_TOKEN=${FLEET_TOKEN}
THE_ASSISTANT_FLEET_OFFLINE_SEC=180
THE_ASSISTANT_FLEET_CHECK_INTERVAL_SEC=30
THE_ASSISTANT_FLEET_PING_TARGETS=phone-node-1:android=100.64.0.10,phone-node-2:android=100.64.0.11
EOF
  chmod 600 "${ENV_FILE}"
fi

# Root-only Intel RAPL sampler -> /run/fleet-rapl.json (world-readable, no secrets)
cat > /usr/local/bin/fleet-rapl-sample.py <<'PY'
#!/usr/bin/env python3
import json, os, time
ENERGY = "/sys/class/powercap/intel-rapl:0/energy_uj"
OUT = "/run/fleet-rapl.json"
if not os.path.exists(ENERGY):
    raise SystemExit(0)
def read_int(p):
    with open(p, "r") as f:
        return int(f.read().strip())
e1 = read_int(ENERGY); t1 = time.monotonic()
time.sleep(1.0)
e2 = read_int(ENERGY); t2 = time.monotonic()
if e2 >= e1 and t2 > t1:
    watts = round((e2 - e1) / 1_000_000.0 / (t2 - t1), 2)
    tmp = OUT + ".tmp"
    with open(tmp, "w") as f:
        json.dump({"powerW": watts, "source": "intel-rapl:0", "ts": int(time.time())}, f)
    os.chmod(tmp, 0o644)
    os.replace(tmp, OUT)
PY
chmod 755 /usr/local/bin/fleet-rapl-sample.py

cat > /etc/systemd/system/fleet-rapl.service <<'UNIT'
[Unit]
Description=Sample Intel RAPL CPU package power (W) for fleet-agent

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 /usr/local/bin/fleet-rapl-sample.py
UNIT

cat > /etc/systemd/system/fleet-rapl.timer <<'UNIT'
[Unit]
Description=Sample Intel RAPL power every 30s

[Timer]
OnBootSec=15s
OnUnitActiveSec=30s

[Install]
WantedBy=timers.target
UNIT

# Local fleet-agent env & timer on linux-host-1
mkdir -p /etc/fleet-agent
cat > /etc/fleet-agent/linux-host.env <<EOF
FLEET_ENDPOINT=http://${TS_IP}:8787/api/fleet/report
FLEET_TOKEN=${FLEET_TOKEN}
FLEET_NODE_ID=linux-host-1
FLEET_DISPLAY_NAME=linux-host-1
FLEET_PLATFORM=linux
FLEET_MOUNTS=/
FLEET_SERVICES=the-assistant,tailscaled
EOF
chmod 600 /etc/fleet-agent/linux-host.env

install -m 755 /opt/the-assistant/deploy/fleet/agent-linux.py /usr/local/bin/fleet-agent.py

cat > /etc/systemd/system/fleet-agent.service <<'UNIT'
[Unit]
Description=Push linux-host-1 fleet telemetry to the-assistant
After=network-online.target the-assistant.service

[Service]
Type=oneshot
EnvironmentFile=/etc/fleet-agent/linux-host.env
ExecStart=/usr/bin/python3 /usr/local/bin/fleet-agent.py
UNIT

cat > /etc/systemd/system/fleet-agent.timer <<'UNIT'
[Unit]
Description=Run fleet-agent every 30s

[Timer]
OnBootSec=25s
OnUnitActiveSec=30s

[Install]
WantedBy=timers.target
UNIT

# Allow Tailscale interface traffic on port 8787 if ufw is active
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow in on tailscale0 to any port 8787 proto tcp comment "the-assistant fleet ingest"
fi

systemctl daemon-reload
systemctl enable --now fleet-rapl.timer
systemctl restart the-assistant
systemctl enable --now fleet-agent.timer
systemctl start fleet-rapl.service || true
systemctl start fleet-agent.service || true

echo ""
echo "DONE! linux-host-1 fleet ingest is live at http://${TS_IP}:8787"
echo "Copy this token to your other nodes (kept out of git):"
echo "  FLEET_TOKEN=${FLEET_TOKEN}"
echo "  FLEET_ENDPOINT=http://${TS_IP}:8787/api/fleet/report"
