export const DEFAULT_FLEET_BIND_HOST = '127.0.0.1';
export const DEFAULT_FLEET_PORT = 8787;
export const DEFAULT_FLEET_OFFLINE_SEC = 180;
export const DEFAULT_FLEET_CHECK_INTERVAL_SEC = 30;
export const DEFAULT_FLEET_PING_TIMEOUT_MS = 2500;
export const MIN_FLEET_TOKEN_LEN = 16;

export class FleetConfigError extends Error {
  readonly code = 'INVALID_ENV';

  constructor(message: string) {
    super(message);
    this.name = 'FleetConfigError';
  }
}

export interface FleetPingTarget {
  nodeId: string;
  displayName?: string;
  ip: string;
  platform?: string;
}

export interface FleetConfig {
  enabled: boolean;
  bindHost: string;
  port: number;
  token?: string;
  offlineSec: number;
  offlineMs: number;
  checkIntervalSec: number;
  checkIntervalMs: number;
  alertChannelId?: string;
  pingTargets: FleetPingTarget[];
}

function parseBoolEnv(raw: string | undefined, defaultValue: boolean, key: string): boolean {
  const v = raw?.trim().toLowerCase();
  if (!v) return defaultValue;
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  throw new FleetConfigError(`${key} must be a boolean (true/false), got "${raw}".`);
}

function parseBoundedIntEnv(
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
  key: string,
): number {
  const v = raw?.trim();
  if (!v) return defaultValue;
  if (!/^\d+$/.test(v)) {
    throw new FleetConfigError(`${key} must be an integer between ${min} and ${max}, got "${v}".`);
  }
  const parsed = Number(v);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new FleetConfigError(`${key} must be an integer between ${min} and ${max}, got "${v}".`);
  }
  return parsed;
}

function parseOptionalSnowflake(raw: string | undefined, key: string): string | undefined {
  const v = raw?.trim();
  if (!v) return undefined;
  if (!/^\d{15,22}$/.test(v)) {
    throw new FleetConfigError(`${key} must be a 15-22 digit Discord snowflake, got "${v}".`);
  }
  return v;
}

const NODE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const IPV4_OR_HOST_RE = /^[a-zA-Z0-9.:-]{2,128}$/;

/**
 * Parses comma-separated ping targets:
 *   `phone-node-1=100.64.0.10`
 *   `phone-node-1:android=100.64.0.10`
 */
export function parseFleetPingTargets(raw: string | undefined): FleetPingTarget[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  const targets: FleetPingTarget[] = [];
  const seen = new Set<string>();
  for (const part of trimmed.split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    const eqIdx = entry.indexOf('=');
    if (eqIdx === -1) {
      throw new FleetConfigError(
        `THE_ASSISTANT_FLEET_PING_TARGETS entry "${entry}" must be formatted as node_id[:platform]=ip.`,
      );
    }
    const left = entry.slice(0, eqIdx).trim();
    const ip = entry.slice(eqIdx + 1).trim();
    const colonIdx = left.indexOf(':');
    const nodeId = (colonIdx === -1 ? left : left.slice(0, colonIdx)).trim();
    const platform = colonIdx === -1 ? undefined : left.slice(colonIdx + 1).trim() || undefined;
    if (!NODE_ID_RE.test(nodeId)) {
      throw new FleetConfigError(
        `THE_ASSISTANT_FLEET_PING_TARGETS invalid node_id "${nodeId}".`,
      );
    }
    if (!IPV4_OR_HOST_RE.test(ip)) {
      throw new FleetConfigError(
        `THE_ASSISTANT_FLEET_PING_TARGETS invalid host/ip "${ip}" for "${nodeId}".`,
      );
    }
    if (seen.has(nodeId)) continue;
    seen.add(nodeId);
    targets.push({
      nodeId,
      ip,
      ...(platform ? { platform } : {}),
    });
  }
  return targets;
}

export function parseFleetConfig(
  env: Record<string, string | undefined>,
): FleetConfig {
  const enabled = parseBoolEnv(env.THE_ASSISTANT_FLEET_ENABLED, false, 'THE_ASSISTANT_FLEET_ENABLED');
  const bindHost = env.THE_ASSISTANT_FLEET_BIND_HOST?.trim() || DEFAULT_FLEET_BIND_HOST;
  const port = parseBoundedIntEnv(
    env.THE_ASSISTANT_FLEET_PORT,
    DEFAULT_FLEET_PORT,
    1024,
    65535,
    'THE_ASSISTANT_FLEET_PORT',
  );
  const offlineSec = parseBoundedIntEnv(
    env.THE_ASSISTANT_FLEET_OFFLINE_SEC,
    DEFAULT_FLEET_OFFLINE_SEC,
    30,
    86_400,
    'THE_ASSISTANT_FLEET_OFFLINE_SEC',
  );
  const checkIntervalSec = parseBoundedIntEnv(
    env.THE_ASSISTANT_FLEET_CHECK_INTERVAL_SEC,
    DEFAULT_FLEET_CHECK_INTERVAL_SEC,
    10,
    3600,
    'THE_ASSISTANT_FLEET_CHECK_INTERVAL_SEC',
  );
  const alertChannelId = parseOptionalSnowflake(
    env.THE_ASSISTANT_FLEET_ALERT_CHANNEL_ID,
    'THE_ASSISTANT_FLEET_ALERT_CHANNEL_ID',
  );
  const pingTargets = parseFleetPingTargets(env.THE_ASSISTANT_FLEET_PING_TARGETS);
  const token = env.THE_ASSISTANT_FLEET_TOKEN?.trim() || undefined;

  if (enabled) {
    if (!token) {
      throw new FleetConfigError(
        'THE_ASSISTANT_FLEET_TOKEN is required when THE_ASSISTANT_FLEET_ENABLED=true.',
      );
    }
    if (token.length < MIN_FLEET_TOKEN_LEN) {
      throw new FleetConfigError(
        `THE_ASSISTANT_FLEET_TOKEN must be at least ${MIN_FLEET_TOKEN_LEN} characters.`,
      );
    }
  }

  return {
    enabled,
    bindHost,
    port,
    ...(token ? { token } : {}),
    offlineSec,
    offlineMs: offlineSec * 1000,
    checkIntervalSec,
    checkIntervalMs: checkIntervalSec * 1000,
    ...(alertChannelId ? { alertChannelId } : {}),
    pingTargets,
  };
}
