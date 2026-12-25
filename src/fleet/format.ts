import type { FleetNodeRecord } from '../store/sqlite-store.ts';
import type { FleetAlertEvent } from './monitor.ts';
import type { FleetMetricsPayload } from './server.ts';

function safeParseMetrics(json: string): FleetMetricsPayload {
  try {
    const parsed = JSON.parse(json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as FleetMetricsPayload;
    }
  } catch {
    // ignore invalid json
  }
  return {};
}

export function formatDurationCompact(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h${min % 60 > 0 ? `${min % 60}m` : ''}`;
  const days = Math.floor(hr / 24);
  return `${days}d${hr % 24 > 0 ? `${hr % 24}h` : ''}`;
}

export function formatRelativeAge(lastSeenMs: number, nowMs: number): string {
  if (!lastSeenMs) return 'chưa thấy';
  const diff = Math.max(0, nowMs - lastSeenMs);
  if (diff < 10_000) return 'vừa xong';
  return `${formatDurationCompact(diff)} trước`;
}

function formatMemory(m: FleetMetricsPayload): string | null {
  if (m.memUsedMb === undefined || m.memTotalMb === undefined) return null;
  const usedGb = (m.memUsedMb / 1024).toFixed(1);
  const totalGb = (m.memTotalMb / 1024).toFixed(1);
  const pct = m.memPct !== undefined
    ? m.memPct.toFixed(0)
    : ((m.memUsedMb / Math.max(1, m.memTotalMb)) * 100).toFixed(0);
  return `${usedGb}/${totalGb} GB (${pct}%)`;
}

function summarizeNodeField(node: FleetNodeRecord, nowMs: number, offlineMs: number): {
  name: string;
  value: string;
  inline: boolean;
} {
  const m = safeParseMetrics(node.metricsJson);
  const isOnline = node.status === 'online' && node.lastSeenMs > 0 && nowMs - node.lastSeenMs < offlineMs;
  const icon = isOnline ? '🟢' : '🔴';
  const label = node.displayName || node.nodeId;
  const platformTag = node.platform ? ` (${node.platform})` : '';
  const age = formatRelativeAge(node.lastSeenMs, nowMs);

  const lines: string[] = [];
  if (node.tailscaleIp) {
    lines.push(`IP: \`${node.tailscaleIp}\` • Seen: **${age}**`);
  } else {
    lines.push(`Seen: **${age}**`);
  }

  const perfParts: string[] = [];
  if (m.cpuPct !== undefined) perfParts.push(`CPU ${m.cpuPct}%`);
  if (m.loadAvg) perfParts.push(`load ${m.loadAvg[0].toFixed(2)}`);
  if (m.cpuTempC !== undefined) perfParts.push(`${m.cpuTempC.toFixed(1)}°C`);
  if (m.powerW !== undefined) perfParts.push(`⚡ ${m.powerW.toFixed(1)}W`);
  if (perfParts.length > 0) lines.push(perfParts.join(' • '));

  const mem = formatMemory(m);
  if (mem) lines.push(`RAM: ${mem}`);

  if (m.disks && m.disks.length > 0) {
    const dStr = m.disks
      .slice(0, 3)
      .map((d) => `${d.mount} ${d.usedPct.toFixed(0)}% (${d.usedGb.toFixed(0)}/${d.totalGb.toFixed(0)}G)`)
      .join(' | ');
    lines.push(`Disk: ${dStr}`);
  }

  if (m.gpu) {
    const gParts: string[] = [];
    if (m.gpu.utilPct !== undefined) gParts.push(`${m.gpu.utilPct}%`);
    if (m.gpu.tempC !== undefined) gParts.push(`${m.gpu.tempC}°C`);
    if (m.gpu.powerW !== undefined) gParts.push(`${m.gpu.powerW}W`);
    if (gParts.length > 0) lines.push(`GPU: ${gParts.join(' • ')}`);
  }

  const extraParts: string[] = [];
  if (m.uptimeSec !== undefined) extraParts.push(`up ${formatDurationCompact(m.uptimeSec * 1000)}`);
  if (m.batteryPct !== undefined) {
    extraParts.push(`🔋 ${m.batteryPct}%${m.batteryCharging ? '⚡' : ''}`);
  }
  if (m.pingMs !== undefined) extraParts.push(`ping ${m.pingMs}ms`);
  if (m.services && m.services.length > 0) {
    const bad = m.services.filter((s) => s.status !== 'active' && s.status !== 'running');
    if (bad.length > 0) {
      extraParts.push(`svc ⚠️ ${bad.map((s) => `${s.name}:${s.status}`).join(', ')}`);
    } else {
      extraParts.push(`svc OK (${m.services.length})`);
    }
  }
  if (extraParts.length > 0) lines.push(extraParts.join(' • '));

  return {
    name: `${icon} ${label}${platformTag}`,
    value: lines.join('\n').slice(0, 1024),
    inline: false,
  };
}

export function formatFleetSummaryEmbed(
  nodes: FleetNodeRecord[],
  nowMs: number,
  offlineMs: number,
): Record<string, unknown> {
  if (nodes.length === 0) {
    return {
      title: 'Fleet Status — 0 nodes',
      description: 'Chưa có máy nào gửi heartbeat hoặc ping target nào được cấu hình.',
      color: 0x95a5a6,
      timestamp: new Date(nowMs).toISOString(),
    };
  }

  const onlineCount = nodes.filter(
    (n) => n.status === 'online' && n.lastSeenMs > 0 && nowMs - n.lastSeenMs < offlineMs,
  ).length;
  const allOnline = onlineCount === nodes.length;

  return {
    title: `Fleet Status — ${onlineCount}/${nodes.length} online`,
    color: allOnline ? 0x2ecc71 : onlineCount === 0 ? 0xe74c3c : 0xf39c12,
    fields: nodes.slice(0, 25).map((n) => summarizeNodeField(n, nowMs, offlineMs)),
    footer: { text: `Offline threshold: ${Math.round(offlineMs / 1000)}s` },
    timestamp: new Date(nowMs).toISOString(),
  };
}

export function formatFleetNodeDetailEmbed(
  node: FleetNodeRecord,
  nowMs: number,
  offlineMs: number,
): Record<string, unknown> {
  const m = safeParseMetrics(node.metricsJson);
  const isOnline = node.status === 'online' && node.lastSeenMs > 0 && nowMs - node.lastSeenMs < offlineMs;
  const fields: Array<{ name: string; value: string; inline: boolean }> = [
    {
      name: 'Node',
      value: [
        `ID: \`${node.nodeId}\``,
        `Platform: \`${node.platform ?? 'unknown'}\`${m.arch ? ` (${m.arch})` : ''}`,
        m.osVersion ? `OS: ${m.osVersion}` : null,
        `Source: \`${node.source}\``,
      ].filter(Boolean).join('\n'),
      inline: true,
    },
    {
      name: 'Network',
      value: [
        node.tailscaleIp ? `Tailscale: \`${node.tailscaleIp}\`` : null,
        node.lanIp ? `LAN: \`${node.lanIp}\`` : null,
        m.pingMs !== undefined ? `Ping: ${m.pingMs} ms` : null,
        `Last seen: **${formatRelativeAge(node.lastSeenMs, nowMs)}**`,
      ].filter(Boolean).join('\n'),
      inline: true,
    },
  ];

  const cpuLines: string[] = [];
  if (m.cpuPct !== undefined) cpuLines.push(`Usage: **${m.cpuPct}%**${m.cpuCores ? ` (${m.cpuCores} cores)` : ''}`);
  if (m.loadAvg) cpuLines.push(`Load avg: \`${m.loadAvg.map((x) => x.toFixed(2)).join(', ')}\``);
  if (m.cpuTempC !== undefined) cpuLines.push(`Temp: **${m.cpuTempC.toFixed(1)}°C**`);
  if (m.powerW !== undefined) {
    cpuLines.push(`Power: **${m.powerW.toFixed(2)}W**${m.powerSource ? ` (${m.powerSource})` : ''}`);
  }
  if (m.uptimeSec !== undefined) cpuLines.push(`Uptime: ${formatDurationCompact(m.uptimeSec * 1000)}`);
  if (cpuLines.length > 0) {
    fields.push({ name: 'CPU & Power', value: cpuLines.join('\n'), inline: false });
  }

  const mem = formatMemory(m);
  if (mem) {
    const swapLine = m.swapTotalMb && m.swapTotalMb > 0
      ? `\nSwap: ${((m.swapUsedMb ?? 0) / 1024).toFixed(1)}/${(m.swapTotalMb / 1024).toFixed(1)} GB`
      : '';
    fields.push({ name: 'Memory', value: `${mem}${swapLine}`, inline: true });
  }

  if (m.batteryPct !== undefined) {
    fields.push({
      name: 'Battery',
      value: `${m.batteryPct}%${m.batteryCharging ? ' (charging)' : ''}`,
      inline: true,
    });
  }

  if (m.disks && m.disks.length > 0) {
    fields.push({
      name: 'Disks',
      value: m.disks
        .map((d) => `\`${d.mount}\`: ${d.usedGb.toFixed(1)}/${d.totalGb.toFixed(1)} GB (${d.usedPct.toFixed(1)}%)`)
        .join('\n')
        .slice(0, 1024),
      inline: false,
    });
  }

  if (m.gpu) {
    const gLines: string[] = [];
    if (m.gpu.name) gLines.push(m.gpu.name);
    if (m.gpu.utilPct !== undefined) gLines.push(`Util: ${m.gpu.utilPct}%`);
    if (m.gpu.tempC !== undefined) gLines.push(`Temp: ${m.gpu.tempC}°C`);
    if (m.gpu.powerW !== undefined) gLines.push(`Power: ${m.gpu.powerW}W`);
    if (m.gpu.memUsedMb !== undefined && m.gpu.memTotalMb !== undefined) {
      gLines.push(`VRAM: ${m.gpu.memUsedMb}/${m.gpu.memTotalMb} MB`);
    }
    fields.push({ name: 'GPU', value: gLines.join(' • '), inline: false });
  }

  if (m.sensors && m.sensors.length > 0) {
    fields.push({
      name: 'Sensors',
      value: m.sensors.map((s) => `${s.name}: **${s.valueC.toFixed(1)}°C**`).join(' | ').slice(0, 1024),
      inline: false,
    });
  }

  if (m.services && m.services.length > 0) {
    fields.push({
      name: 'Services',
      value: m.services.map((s) => `${s.status === 'active' || s.status === 'running' ? '🟢' : '🔴'} \`${s.name}\`: ${s.status}`).join('\n').slice(0, 1024),
      inline: false,
    });
  }

  return {
    title: `${isOnline ? '🟢' : '🔴'} ${node.displayName || node.nodeId}`,
    color: isOnline ? 0x2ecc71 : 0xe74c3c,
    fields: fields.slice(0, 25),
    timestamp: new Date(nowMs).toISOString(),
  };
}

export function formatFleetAlertEmbed(event: FleetAlertEvent, nowMs: number): Record<string, unknown> {
  const label = event.node.displayName || event.node.nodeId;
  const isOffline = event.type === 'offline';
  const duration = event.offlineDurationMs !== undefined
    ? formatDurationCompact(event.offlineDurationMs)
    : undefined;
  return {
    title: isOffline
      ? `🔴 [OFFLINE ALERT] ${label}`
      : `🟢 [BACK ONLINE] ${label}`,
    description: isOffline
      ? `Máy \`${event.node.nodeId}\` không phản hồi${duration ? ` (${duration})` : ''}.`
      : `Máy \`${event.node.nodeId}\` đã kết nối lại${duration ? ` (offline ~${duration})` : ''}.`,
    color: isOffline ? 0xe74c3c : 0x2ecc71,
    fields: [
      ...(event.node.tailscaleIp ? [{ name: 'Tailscale IP', value: `\`${event.node.tailscaleIp}\``, inline: true }] : []),
      { name: 'Source', value: `\`${event.node.source}\``, inline: true },
      { name: 'Last seen', value: formatRelativeAge(event.node.lastSeenMs, nowMs), inline: true },
    ],
    timestamp: new Date(nowMs).toISOString(),
  };
}
