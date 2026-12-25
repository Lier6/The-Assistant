import crypto from 'node:crypto';
import http from 'node:http';
import { redactSecrets } from '../policy/redact.ts';
import type { AssistantStore, FleetNodeRecord } from '../store/sqlite-store.ts';
import type { FleetConfig } from './config.ts';

export const MAX_FLEET_BODY_BYTES = 64 * 1024;
const NODE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export interface FleetDiskMetric {
  mount: string;
  totalGb: number;
  usedGb: number;
  usedPct: number;
}

export interface FleetSensorMetric {
  name: string;
  valueC: number;
}

export interface FleetServiceMetric {
  name: string;
  status: string;
}

export interface FleetGpuMetric {
  name?: string;
  tempC?: number;
  powerW?: number;
  utilPct?: number;
  memUsedMb?: number;
  memTotalMb?: number;
}

export interface FleetMetricsPayload {
  hostname?: string;
  osVersion?: string;
  arch?: string;
  uptimeSec?: number;
  loadAvg?: [number, number, number];
  cpuPct?: number;
  cpuCores?: number;
  cpuTempC?: number;
  powerW?: number;
  powerSource?: string;
  memTotalMb?: number;
  memUsedMb?: number;
  memPct?: number;
  swapTotalMb?: number;
  swapUsedMb?: number;
  disks?: FleetDiskMetric[];
  sensors?: FleetSensorMetric[];
  services?: FleetServiceMetric[];
  gpu?: FleetGpuMetric;
  batteryPct?: number;
  batteryCharging?: boolean;
  pingMs?: number;
  extra?: Record<string, string | number | boolean>;
}

export interface FleetReportPayload {
  nodeId: string;
  displayName?: string;
  platform?: string;
  tailscaleIp?: string;
  lanIp?: string;
  metrics: FleetMetricsPayload;
}

function asFiniteNumber(value: unknown, min?: number, max?: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (min !== undefined && value < min) return undefined;
  if (max !== undefined && value > max) return undefined;
  return value;
}

function asCleanString(value: unknown, maxLen = 128): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return redactSecrets(trimmed.slice(0, maxLen));
}

export function sanitizeFleetReport(raw: unknown): FleetReportPayload | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Payload must be a JSON object.' };
  }
  const obj = raw as Record<string, unknown>;
  const nodeId = typeof obj.nodeId === 'string' ? obj.nodeId.trim() : '';
  if (!NODE_ID_RE.test(nodeId)) {
    return { error: 'Invalid or missing nodeId (allowed: a-zA-Z0-9._-, max 64).' };
  }

  const rawMetrics = obj.metrics && typeof obj.metrics === 'object' && !Array.isArray(obj.metrics)
    ? (obj.metrics as Record<string, unknown>)
    : {};

  const metrics: FleetMetricsPayload = {};
  const hostname = asCleanString(rawMetrics.hostname, 64);
  if (hostname) metrics.hostname = hostname;
  const osVersion = asCleanString(rawMetrics.osVersion, 96);
  if (osVersion) metrics.osVersion = osVersion;
  const arch = asCleanString(rawMetrics.arch, 32);
  if (arch) metrics.arch = arch;

  const uptimeSec = asFiniteNumber(rawMetrics.uptimeSec, 0, 1e10);
  if (uptimeSec !== undefined) metrics.uptimeSec = Math.floor(uptimeSec);

  if (Array.isArray(rawMetrics.loadAvg) && rawMetrics.loadAvg.length === 3) {
    const l0 = asFiniteNumber(rawMetrics.loadAvg[0], 0, 10000);
    const l1 = asFiniteNumber(rawMetrics.loadAvg[1], 0, 10000);
    const l2 = asFiniteNumber(rawMetrics.loadAvg[2], 0, 10000);
    if (l0 !== undefined && l1 !== undefined && l2 !== undefined) {
      metrics.loadAvg = [l0, l1, l2];
    }
  }

  const cpuPct = asFiniteNumber(rawMetrics.cpuPct, 0, 100);
  if (cpuPct !== undefined) metrics.cpuPct = Math.round(cpuPct * 10) / 10;
  const cpuCores = asFiniteNumber(rawMetrics.cpuCores, 1, 1024);
  if (cpuCores !== undefined) metrics.cpuCores = Math.floor(cpuCores);
  const cpuTempC = asFiniteNumber(rawMetrics.cpuTempC, -50, 150);
  if (cpuTempC !== undefined) metrics.cpuTempC = Math.round(cpuTempC * 10) / 10;
  const powerW = asFiniteNumber(rawMetrics.powerW, 0, 5000);
  if (powerW !== undefined) metrics.powerW = Math.round(powerW * 100) / 100;
  const powerSource = asCleanString(rawMetrics.powerSource, 48);
  if (powerSource) metrics.powerSource = powerSource;

  const memTotalMb = asFiniteNumber(rawMetrics.memTotalMb, 1, 1e8);
  if (memTotalMb !== undefined) metrics.memTotalMb = Math.round(memTotalMb);
  const memUsedMb = asFiniteNumber(rawMetrics.memUsedMb, 0, 1e8);
  if (memUsedMb !== undefined) metrics.memUsedMb = Math.round(memUsedMb);
  const memPct = asFiniteNumber(rawMetrics.memPct, 0, 100);
  if (memPct !== undefined) metrics.memPct = Math.round(memPct * 10) / 10;

  const swapTotalMb = asFiniteNumber(rawMetrics.swapTotalMb, 0, 1e8);
  if (swapTotalMb !== undefined) metrics.swapTotalMb = Math.round(swapTotalMb);
  const swapUsedMb = asFiniteNumber(rawMetrics.swapUsedMb, 0, 1e8);
  if (swapUsedMb !== undefined) metrics.swapUsedMb = Math.round(swapUsedMb);

  const batteryPct = asFiniteNumber(rawMetrics.batteryPct, 0, 100);
  if (batteryPct !== undefined) metrics.batteryPct = Math.round(batteryPct * 10) / 10;
  if (typeof rawMetrics.batteryCharging === 'boolean') {
    metrics.batteryCharging = rawMetrics.batteryCharging;
  }

  const pingMs = asFiniteNumber(rawMetrics.pingMs, 0, 60_000);
  if (pingMs !== undefined) metrics.pingMs = Math.round(pingMs * 10) / 10;

  if (Array.isArray(rawMetrics.disks)) {
    const disks: FleetDiskMetric[] = [];
    for (const item of rawMetrics.disks.slice(0, 12)) {
      if (!item || typeof item !== 'object') continue;
      const d = item as Record<string, unknown>;
      const mount = asCleanString(d.mount, 64);
      const totalGb = asFiniteNumber(d.totalGb, 0, 1e7);
      const usedGb = asFiniteNumber(d.usedGb, 0, 1e7);
      const usedPct = asFiniteNumber(d.usedPct, 0, 100);
      if (mount && totalGb !== undefined && usedGb !== undefined && usedPct !== undefined) {
        disks.push({
          mount,
          totalGb: Math.round(totalGb * 10) / 10,
          usedGb: Math.round(usedGb * 10) / 10,
          usedPct: Math.round(usedPct * 10) / 10,
        });
      }
    }
    if (disks.length > 0) metrics.disks = disks;
  }

  if (Array.isArray(rawMetrics.sensors)) {
    const sensors: FleetSensorMetric[] = [];
    for (const item of rawMetrics.sensors.slice(0, 16)) {
      if (!item || typeof item !== 'object') continue;
      const s = item as Record<string, unknown>;
      const name = asCleanString(s.name, 48);
      const valueC = asFiniteNumber(s.valueC, -50, 150);
      if (name && valueC !== undefined) {
        sensors.push({ name, valueC: Math.round(valueC * 10) / 10 });
      }
    }
    if (sensors.length > 0) metrics.sensors = sensors;
  }

  if (Array.isArray(rawMetrics.services)) {
    const services: FleetServiceMetric[] = [];
    for (const item of rawMetrics.services.slice(0, 20)) {
      if (!item || typeof item !== 'object') continue;
      const s = item as Record<string, unknown>;
      const name = asCleanString(s.name, 48);
      const status = asCleanString(s.status, 32);
      if (name && status) services.push({ name, status });
    }
    if (services.length > 0) metrics.services = services;
  }

  if (rawMetrics.gpu && typeof rawMetrics.gpu === 'object' && !Array.isArray(rawMetrics.gpu)) {
    const g = rawMetrics.gpu as Record<string, unknown>;
    const gpu: FleetGpuMetric = {};
    const name = asCleanString(g.name, 64);
    if (name) gpu.name = name;
    const tempC = asFiniteNumber(g.tempC, -50, 150);
    if (tempC !== undefined) gpu.tempC = Math.round(tempC * 10) / 10;
    const powerW = asFiniteNumber(g.powerW, 0, 2000);
    if (powerW !== undefined) gpu.powerW = Math.round(powerW * 10) / 10;
    const utilPct = asFiniteNumber(g.utilPct, 0, 100);
    if (utilPct !== undefined) gpu.utilPct = Math.round(utilPct * 10) / 10;
    const memUsedMb = asFiniteNumber(g.memUsedMb, 0, 1e7);
    if (memUsedMb !== undefined) gpu.memUsedMb = Math.round(memUsedMb);
    const memTotalMb = asFiniteNumber(g.memTotalMb, 0, 1e7);
    if (memTotalMb !== undefined) gpu.memTotalMb = Math.round(memTotalMb);
    if (Object.keys(gpu).length > 0) metrics.gpu = gpu;
  }

  if (rawMetrics.extra && typeof rawMetrics.extra === 'object' && !Array.isArray(rawMetrics.extra)) {
    const extra: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(rawMetrics.extra as Record<string, unknown>).slice(0, 16)) {
      const ck = asCleanString(k, 40);
      if (!ck) continue;
      if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
        extra[ck] = v;
      } else if (typeof v === 'string') {
        const cv = asCleanString(v, 96);
        if (cv) extra[ck] = cv;
      }
    }
    if (Object.keys(extra).length > 0) metrics.extra = extra;
  }

  return {
    nodeId,
    ...(asCleanString(obj.displayName, 64) ? { displayName: asCleanString(obj.displayName, 64) } : {}),
    ...(asCleanString(obj.platform, 32) ? { platform: asCleanString(obj.platform, 32) } : {}),
    ...(asCleanString(obj.tailscaleIp, 64) ? { tailscaleIp: asCleanString(obj.tailscaleIp, 64) } : {}),
    ...(asCleanString(obj.lanIp, 64) ? { lanIp: asCleanString(obj.lanIp, 64) } : {}),
    metrics,
  };
}

function timingSafeBearerMatch(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice(7).trim();
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

export interface FleetServerOptions {
  store: AssistantStore;
  config: FleetConfig;
  now?: () => number;
  onReport?: (node: FleetNodeRecord, wasOfflineAlerted: boolean) => void | Promise<void>;
  onLog?: (level: 'info' | 'warn' | 'error', eventType: string, message: string) => void;
}

export class FleetIngestServer {
  private readonly store: AssistantStore;
  private readonly config: FleetConfig;
  private readonly now: () => number;
  private readonly onReport?: FleetServerOptions['onReport'];
  private readonly onLog: NonNullable<FleetServerOptions['onLog']>;
  private server: http.Server | null = null;

  constructor(options: FleetServerOptions) {
    this.store = options.store;
    this.config = options.config;
    this.now = options.now ?? (() => Date.now());
    this.onReport = options.onReport;
    this.onLog = options.onLog ?? (() => {});
  }

  async start(): Promise<{ host: string; port: number } | null> {
    if (!this.config.enabled || !this.config.token) return null;
    if (this.server) {
      const addr = this.server.address();
      if (addr && typeof addr === 'object') {
        return { host: addr.address, port: addr.port };
      }
    }

    const token = this.config.token;
    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (req.method === 'GET' && url.pathname === '/healthz') {
          sendJson(res, 200, { ok: true });
          return;
        }

        if (!timingSafeBearerMatch(req.headers.authorization, token)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/fleet/nodes') {
          const nodes = this.store.listFleetNodes().map((n) => ({
            nodeId: n.nodeId,
            displayName: n.displayName,
            platform: n.platform,
            tailscaleIp: n.tailscaleIp,
            lanIp: n.lanIp,
            source: n.source,
            status: n.status,
            lastSeenMs: n.lastSeenMs,
            metrics: JSON.parse(n.metricsJson || '{}'),
          }));
          sendJson(res, 200, { ok: true, nodes });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/fleet/report') {
          let body: unknown;
          try {
            body = await readJsonBody(req, MAX_FLEET_BODY_BYTES);
          } catch (err) {
            const msg = err instanceof Error ? err.message : '';
            if (msg === 'PAYLOAD_TOO_LARGE') {
              sendJson(res, 413, { ok: false, error: 'Payload too large' });
              return;
            }
            sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
            return;
          }

          const sanitized = sanitizeFleetReport(body);
          if ('error' in sanitized) {
            sendJson(res, 400, { ok: false, error: sanitized.error });
            return;
          }

          const existing = this.store.getFleetNode(sanitized.nodeId);
          const wasOfflineAlerted = Boolean(existing?.offlineAlerted);
          const record = this.store.upsertFleetNode({
            nodeId: sanitized.nodeId,
            ...(sanitized.displayName !== undefined ? { displayName: sanitized.displayName } : {}),
            ...(sanitized.platform !== undefined ? { platform: sanitized.platform } : {}),
            ...(sanitized.tailscaleIp !== undefined ? { tailscaleIp: sanitized.tailscaleIp } : {}),
            ...(sanitized.lanIp !== undefined ? { lanIp: sanitized.lanIp } : {}),
            source: 'agent',
            status: 'online',
            offlineAlerted: false,
            lastSeenMs: this.now(),
            metricsJson: JSON.stringify(sanitized.metrics),
          });

          if (this.onReport) {
            await this.onReport(record, wasOfflineAlerted);
          }
          sendJson(res, 200, { ok: true, nodeId: record.nodeId, receivedAtMs: record.lastSeenMs });
          return;
        }

        sendJson(res, 404, { ok: false, error: 'Not found' });
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        this.onLog('error', 'fleet.server_error', msg);
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: 'Internal server error' });
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.config.port, this.config.bindHost, () => {
        server.off('error', reject);
        resolve();
      });
    });

    this.server = server;
    const addr = server.address();
    const boundPort = addr && typeof addr === 'object' ? addr.port : this.config.port;
    const boundHost = addr && typeof addr === 'object' ? addr.address : this.config.bindHost;
    this.onLog('info', 'fleet.server_started', `Fleet ingest listening on http://${boundHost}:${boundPort}`);
    return { host: boundHost, port: boundPort };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }
}
