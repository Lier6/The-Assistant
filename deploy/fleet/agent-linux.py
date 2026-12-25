#!/usr/bin/env python3
"""Zero-dependency Linux / ARM64 / Termux fleet telemetry agent.

Sends a single JSON snapshot via HTTP POST to the the-assistant FleetIngestServer
over Tailscale. Safe to run as an unprivileged user (reads /run/fleet-rapl.json when
Intel RAPL energy_uj is root-only).
"""

import argparse
import glob
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request


def read_text(path):
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            return f.read().strip()
    except OSError:
        return None


def sample_cpu_pct(delay=0.35):
    def read_stat():
        line = read_text("/proc/stat")
        if not line:
            return None
        first = line.splitlines()[0].split()
        if len(first) < 5 or first[0] != "cpu":
            return None
        nums = [int(x) for x in first[1:9]]
        idle = nums[3] + (nums[4] if len(nums) > 4 else 0)
        total = sum(nums)
        return idle, total

    a = read_stat()
    if not a:
        return None
    time.sleep(delay)
    b = read_stat()
    if not b:
        return None
    dt = b[1] - a[1]
    di = b[0] - a[0]
    if dt <= 0:
        return None
    return round(max(0.0, min(100.0, (1.0 - (di / dt)) * 100.0)), 1)


def read_uptime_sec():
    raw = read_text("/proc/uptime")
    if not raw:
        return None
    try:
        return int(float(raw.split()[0]))
    except (ValueError, IndexError):
        return None


def read_loadavg():
    try:
        l1, l5, l15 = os.getloadavg()
        return [round(l1, 2), round(l5, 2), round(l15, 2)]
    except OSError:
        return None


def read_memory():
    raw = read_text("/proc/meminfo")
    if not raw:
        return {}
    info = {}
    for line in raw.splitlines():
        parts = line.split()
        if len(parts) >= 2:
            key = parts[0].rstrip(":")
            try:
                info[key] = int(parts[1])  # kB
            except ValueError:
                pass
    total_kb = info.get("MemTotal")
    avail_kb = info.get("MemAvailable", info.get("MemFree"))
    out = {}
    if total_kb and avail_kb is not None:
        used_kb = max(0, total_kb - avail_kb)
        out["memTotalMb"] = round(total_kb / 1024)
        out["memUsedMb"] = round(used_kb / 1024)
        out["memPct"] = round((used_kb / total_kb) * 100.0, 1)
    swap_total = info.get("SwapTotal")
    swap_free = info.get("SwapFree")
    if swap_total is not None and swap_free is not None:
        out["swapTotalMb"] = round(swap_total / 1024)
        out["swapUsedMb"] = round(max(0, swap_total - swap_free) / 1024)
    return out


def read_disks(mounts):
    disks = []
    seen = set()
    for mount in mounts:
        if not os.path.exists(mount):
            continue
        try:
            st = os.statvfs(mount)
            # Deduplicate identical filesystems unless explicitly requested
            key = (st.f_blocks, st.f_bsize, mount)
            if key in seen:
                continue
            seen.add(key)
            total = st.f_blocks * st.f_frsize
            avail = st.f_bavail * st.f_frsize
            if total <= 0:
                continue
            used = total - (st.f_bfree * st.f_frsize)
            denom = used + avail if (used + avail) > 0 else total
            disks.append({
                "mount": mount,
                "totalGb": round(total / (1024 ** 3), 1),
                "usedGb": round(used / (1024 ** 3), 1),
                "usedPct": round(max(0.0, min(100.0, (used / denom) * 100.0)), 1),
            })
        except OSError:
            continue
    return disks


def read_sensors():
    sensors = []
    cpu_temp = None
    # 1. hwmon temp*_input
    for inp in sorted(glob.glob("/sys/class/hwmon/hwmon*/temp*_input")):
        raw = read_text(inp)
        if not raw:
            continue
        try:
            val_c = int(raw) / 1000.0
        except ValueError:
            continue
        if not (-50 < val_c < 150):
            continue
        label_path = inp.replace("_input", "_label")
        name_path = os.path.join(os.path.dirname(inp), "name")
        label = read_text(label_path) or read_text(name_path) or os.path.basename(inp)
        sensors.append({"name": label[:48], "valueC": round(val_c, 1)})
        if cpu_temp is None and any(k in label.lower() for k in ("package", "tctl", "tdie", "cpu", "soc")):
            cpu_temp = round(val_c, 1)

    # 2. thermal_zone fallback / supplement (e.g. ARM64 TV Box arm64)
    if not sensors:
        for zone in sorted(glob.glob("/sys/class/thermal/thermal_zone*")):
            raw = read_text(os.path.join(zone, "temp"))
            if not raw:
                continue
            try:
                val_c = int(raw) / 1000.0
            except ValueError:
                continue
            if not (-50 < val_c < 150):
                continue
            ztype = read_text(os.path.join(zone, "type")) or os.path.basename(zone)
            sensors.append({"name": ztype[:48], "valueC": round(val_c, 1)})
            if cpu_temp is None:
                cpu_temp = round(val_c, 1)

    if cpu_temp is None and sensors:
        cpu_temp = sensors[0]["valueC"]
    return cpu_temp, sensors[:16]


def read_rapl_power(rapl_snapshot_path="/run/fleet-rapl.json"):
    # First check unprivileged snapshot file written by root timer (e.g. linux-host-1)
    raw = read_text(rapl_snapshot_path)
    if raw:
        try:
            data = json.loads(raw)
            pw = data.get("powerW")
            if isinstance(pw, (int, float)) and 0 <= pw <= 5000:
                return round(float(pw), 2), str(data.get("source") or "intel-rapl")
        except (ValueError, TypeError):
            pass

    # Fallback: read directly if process has permission (e.g. root or udev rule)
    energy_path = "/sys/class/powercap/intel-rapl:0/energy_uj"
    e1 = read_text(energy_path)
    if e1 is not None:
        try:
            v1 = int(e1)
            t1 = time.monotonic()
            time.sleep(0.5)
            e2 = read_text(energy_path)
            t2 = time.monotonic()
            if e2 is not None and t2 > t1:
                v2 = int(e2)
                if v2 >= v1:
                    watts = (v2 - v1) / 1_000_000.0 / (t2 - t1)
                    if 0 <= watts <= 5000:
                        return round(watts, 2), "intel-rapl"
        except (ValueError, OSError):
            pass
    return None, None


def read_battery():
    for path in sorted(glob.glob("/sys/class/power_supply/BAT*")):
        cap = read_text(os.path.join(path, "capacity"))
        if cap is not None:
            try:
                pct = float(cap)
                status = (read_text(os.path.join(path, "status")) or "").lower()
                return round(pct, 1), status in ("charging", "full")
            except ValueError:
                pass
    if shutil.which("termux-battery-status"):
        try:
            out = subprocess.check_output(["termux-battery-status"], timeout=3, text=True)
            data = json.loads(out)
            pct = data.get("percentage")
            status = str(data.get("status") or "").lower()
            if isinstance(pct, (int, float)):
                return round(float(pct), 1), status in ("charging", "full")
        except Exception:
            pass
    return None, None


def read_tailscale_ip():
    if not shutil.which("tailscale"):
        return None
    try:
        out = subprocess.check_output(["tailscale", "ip", "-4"], timeout=3, text=True).strip()
        return out.splitlines()[0].strip() if out else None
    except Exception:
        return None


def read_lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(1)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return None


def read_services(service_names):
    if not service_names or not shutil.which("systemctl"):
        return []
    result = []
    for name in service_names:
        try:
            proc = subprocess.run(
                ["systemctl", "is-active", name],
                capture_output=True,
                text=True,
                timeout=3,
            )
            status = (proc.stdout or proc.stderr or "unknown").strip() or "unknown"
            result.append({"name": name, "status": status})
        except Exception:
            result.append({"name": name, "status": "error"})
    return result


def read_os_version():
    raw = read_text("/etc/os-release")
    if raw:
        for line in raw.splitlines():
            if line.startswith("PRETTY_NAME="):
                return line.split("=", 1)[1].strip().strip('"')
    return f"{platform.system()} {platform.release()}"


def collect_snapshot(args):
    cpu_temp, sensors = read_sensors()
    power_w, power_src = read_rapl_power(args.rapl_file)
    battery_pct, battery_charging = read_battery()
    services = read_services([s.strip() for s in args.services.split(",") if s.strip()])
    mounts = [m.strip() for m in args.mounts.split(",") if m.strip()]

    metrics = {
        "hostname": socket.gethostname(),
        "osVersion": read_os_version(),
        "arch": platform.machine(),
        "cpuCores": os.cpu_count() or 1,
    }
    uptime = read_uptime_sec()
    if uptime is not None:
        metrics["uptimeSec"] = uptime
    load = read_loadavg()
    if load is not None:
        metrics["loadAvg"] = load
    cpu_pct = sample_cpu_pct()
    if cpu_pct is not None:
        metrics["cpuPct"] = cpu_pct
    if cpu_temp is not None:
        metrics["cpuTempC"] = cpu_temp
    if sensors:
        metrics["sensors"] = sensors
    if power_w is not None:
        metrics["powerW"] = power_w
        if power_src:
            metrics["powerSource"] = power_src

    metrics.update(read_memory())
    disks = read_disks(mounts)
    if disks:
        metrics["disks"] = disks
    if battery_pct is not None:
        metrics["batteryPct"] = battery_pct
        metrics["batteryCharging"] = battery_charging
    if services:
        metrics["services"] = services

    payload = {
        "nodeId": args.node_id,
        "displayName": args.display_name or args.node_id,
        "platform": args.platform,
        "metrics": metrics,
    }
    ts_ip = read_tailscale_ip()
    if ts_ip:
        payload["tailscaleIp"] = ts_ip
    lan_ip = read_lan_ip()
    if lan_ip:
        payload["lanIp"] = lan_ip
    return payload


def main():
    parser = argparse.ArgumentParser(description="Push Linux fleet telemetry to the-assistant.")
    parser.add_argument("--endpoint", default=os.environ.get("FLEET_ENDPOINT", ""))
    parser.add_argument("--token", default=os.environ.get("FLEET_TOKEN", ""))
    parser.add_argument("--node-id", default=os.environ.get("FLEET_NODE_ID", socket.gethostname()))
    parser.add_argument("--display-name", default=os.environ.get("FLEET_DISPLAY_NAME", ""))
    parser.add_argument("--platform", default=os.environ.get("FLEET_PLATFORM", "linux"))
    parser.add_argument("--mounts", default=os.environ.get("FLEET_MOUNTS", "/,/mnt/data"))
    parser.add_argument("--services", default=os.environ.get("FLEET_SERVICES", ""))
    parser.add_argument("--rapl-file", default=os.environ.get("FLEET_RAPL_FILE", "/run/fleet-rapl.json"))
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    payload = collect_snapshot(args)
    if args.dry_run:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return 0

    if not args.endpoint or not args.token:
        print("ERROR: --endpoint and --token (or FLEET_ENDPOINT / FLEET_TOKEN) are required.", file=sys.stderr)
        return 2

    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        args.endpoint,
        data=data,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {args.token}",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            body = resp.read().decode("utf-8", errors="ignore")
            if 200 <= resp.status < 300:
                return 0
            print(f"ERROR: HTTP {resp.status}: {body[:200]}", file=sys.stderr)
            return 1
    except urllib.error.HTTPError as e:
        print(f"ERROR: HTTP {e.code}: {e.read().decode('utf-8', errors='ignore')[:200]}", file=sys.stderr)
        return 1
    except Exception as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
