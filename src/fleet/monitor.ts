import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redactSecrets } from '../policy/redact.ts';
import type { AssistantStore, FleetNodeRecord } from '../store/sqlite-store.ts';
import { DEFAULT_FLEET_PING_TIMEOUT_MS, type FleetConfig, type FleetPingTarget } from './config.ts';

const execFileAsync = promisify(execFile);

export interface FleetAlertEvent {
  type: 'offline' | 'online';
  node: FleetNodeRecord;
  offlineDurationMs?: number;
}

export interface FleetPingResult {
  reachable: boolean;
  pingMs?: number;
}

export type FleetPingProbe = (target: FleetPingTarget) => Promise<FleetPingResult>;

export async function defaultTailscalePingProbe(target: FleetPingTarget): Promise<FleetPingResult> {
  const start = Date.now();
  try {
    const { stdout } = await execFileAsync(
      'tailscale',
      ['ping', '--c=1', `--timeout=${Math.ceil(DEFAULT_FLEET_PING_TIMEOUT_MS / 1000)}s`, target.ip],
      { timeout: DEFAULT_FLEET_PING_TIMEOUT_MS + 1000 },
    );
    const match = stdout.match(/in\s+(\d+(?:\.\d+)?)\s*ms/i);
    return {
      reachable: true,
      pingMs: match ? Math.round(Number(match[1]) * 10) / 10 : Math.max(0, Date.now() - start),
    };
  } catch {
    return { reachable: false };
  }
}

export interface FleetMonitorOptions {
  store: AssistantStore;
  config: FleetConfig;
  onAlert: (event: FleetAlertEvent) => Promise<void>;
  pingProbe?: FleetPingProbe;
  now?: () => number;
  onLog?: (level: 'info' | 'warn' | 'error', eventType: string, message: string) => void;
}

export class FleetMonitor {
  private readonly store: AssistantStore;
  private readonly config: FleetConfig;
  private readonly onAlert: (event: FleetAlertEvent) => Promise<void>;
  private readonly pingProbe: FleetPingProbe;
  private readonly now: () => number;
  private readonly onLog: NonNullable<FleetMonitorOptions['onLog']>;

  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private stopped = false;
  private running: Promise<void> = Promise.resolve();

  constructor(options: FleetMonitorOptions) {
    this.store = options.store;
    this.config = options.config;
    this.onAlert = options.onAlert;
    this.pingProbe = options.pingProbe ?? defaultTailscalePingProbe;
    this.now = options.now ?? (() => Date.now());
    this.onLog = options.onLog ?? (() => {});
  }

  start(): void {
    if (!this.config.enabled || this.timer) return;
    this.stopped = false;
    // Initial check shortly after startup without blocking boot
    this.runTick();
    this.timer = setInterval(() => this.runTick(), this.config.checkIntervalMs);
    this.timer.unref?.();
  }

  /** Waits for a check in progress, so the caller can close the store afterwards. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.running;
  }

  /** A failed check must not crash the daemon; the next one retries. */
  private runTick(): void {
    if (this.inFlight) return;
    this.running = this.tick().then(
      () => {},
      (err) => {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        this.onLog('warn', 'fleet.check_failed', `Fleet check failed: ${msg}`);
      },
    );
  }

  async notifyNodeRecovered(node: FleetNodeRecord, wasOfflineAlerted: boolean): Promise<void> {
    if (!wasOfflineAlerted) return;
    const offlineDurationMs = node.lastAlertMs !== null
      ? Math.max(0, this.now() - node.lastAlertMs)
      : undefined;
    try {
      await this.onAlert({
        type: 'online',
        node,
        ...(offlineDurationMs !== undefined ? { offlineDurationMs } : {}),
      });
      this.onLog('info', 'fleet.node_recovered', `Node ${node.nodeId} back online`);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.onLog('warn', 'fleet.alert_failed', `Failed to send recovery alert for ${node.nodeId}: ${msg}`);
    }
  }

  async tick(): Promise<FleetAlertEvent[]> {
    if (!this.config.enabled || this.inFlight) return [];
    this.inFlight = true;
    const emitted: FleetAlertEvent[] = [];
    try {
      // 1. Probe ping-only targets (e.g. Android devices over Tailscale)
      for (const target of this.config.pingTargets) {
        const existing = this.store.getFleetNode(target.nodeId);
        // If this node already has a fresh agent report within offlineMs, don't overwrite it with ping
        if (
          existing
          && existing.source === 'agent'
          && this.now() - existing.lastSeenMs < this.config.offlineMs
        ) {
          continue;
        }
        const probe = await this.pingProbe(target);
        if (this.stopped) return emitted;
        if (probe.reachable) {
          const wasOfflineAlerted = Boolean(existing?.offlineAlerted);
          let nextMetrics: Record<string, unknown> = {};
          if (existing?.metricsJson) {
            try {
              nextMetrics = JSON.parse(existing.metricsJson) as Record<string, unknown>;
            } catch {
              nextMetrics = {};
            }
          }
          if (probe.pingMs !== undefined) nextMetrics.pingMs = probe.pingMs;

          const updated = this.store.upsertFleetNode({
            nodeId: target.nodeId,
            ...(target.displayName ? { displayName: target.displayName } : {}),
            ...(target.platform ? { platform: target.platform } : {}),
            tailscaleIp: target.ip,
            source: existing?.source === 'agent' ? 'agent' : 'ping',
            status: 'online',
            offlineAlerted: false,
            lastSeenMs: this.now(),
            metricsJson: JSON.stringify(nextMetrics),
          });
          if (wasOfflineAlerted) {
            const event: FleetAlertEvent = {
              type: 'online',
              node: updated,
              ...(existing?.lastAlertMs ? { offlineDurationMs: Math.max(0, this.now() - existing.lastAlertMs) } : {}),
            };
            await this.onAlert(event);
            emitted.push(event);
          }
        } else if (!existing) {
          // Register target so it becomes visible and alertable once seen or offline
          this.store.upsertFleetNode({
            nodeId: target.nodeId,
            ...(target.displayName ? { displayName: target.displayName } : {}),
            ...(target.platform ? { platform: target.platform } : {}),
            tailscaleIp: target.ip,
            source: 'ping',
            status: 'offline',
            offlineAlerted: false,
            lastSeenMs: 0,
            metricsJson: '{}',
          });
        }
      }

      // 2. Detect stale nodes and fire offline alerts once per outage
      const currentMs = this.now();
      const nodes = this.store.listFleetNodes();
      for (const node of nodes) {
        if (node.lastSeenMs === 0) continue; // Never seen yet; avoid false alert on fresh boot
        const ageMs = currentMs - node.lastSeenMs;
        if (ageMs >= this.config.offlineMs && !node.offlineAlerted) {
          const updated = this.store.updateFleetNodeAlertState(node.nodeId, {
            status: 'offline',
            offlineAlerted: true,
            lastAlertMs: currentMs,
          }) ?? node;
          const event: FleetAlertEvent = {
            type: 'offline',
            node: updated,
            offlineDurationMs: ageMs,
          };
          try {
            await this.onAlert(event);
            emitted.push(event);
            this.onLog('warn', 'fleet.node_offline', `Node ${node.nodeId} marked offline (age=${Math.round(ageMs / 1000)}s)`);
          } catch (err) {
            const msg = redactSecrets(err instanceof Error ? err.message : String(err));
            this.onLog('warn', 'fleet.alert_failed', `Failed to send offline alert for ${node.nodeId}: ${msg}`);
          }
        }
      }
    } finally {
      this.inFlight = false;
    }
    return emitted;
  }
}
