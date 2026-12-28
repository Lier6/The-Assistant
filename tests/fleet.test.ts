import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FleetConfigError,
  FleetIngestServer,
  FleetMonitor,
  formatFleetAlertEmbed,
  formatFleetNodeDetailEmbed,
  formatFleetSummaryEmbed,
  parseFleetConfig,
  parseFleetPingTargets,
  sanitizeFleetReport,
  type FleetAlertEvent,
} from '../src/fleet/index.ts';
import { AssistantStore } from '../src/store/index.ts';

test('parseFleetConfig defaults to disabled and validates required token when enabled', () => {
  const disabled = parseFleetConfig({});
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.bindHost, '127.0.0.1');
  assert.equal(disabled.port, 8787);
  assert.equal(disabled.offlineSec, 180);

  assert.throws(
    () => parseFleetConfig({ THE_ASSISTANT_FLEET_ENABLED: 'true' }),
    FleetConfigError,
  );
  assert.throws(
    () => parseFleetConfig({
      THE_ASSISTANT_FLEET_ENABLED: 'true',
      THE_ASSISTANT_FLEET_TOKEN: 'too-short',
    }),
    FleetConfigError,
  );

  const enabled = parseFleetConfig({
    THE_ASSISTANT_FLEET_ENABLED: 'true',
    THE_ASSISTANT_FLEET_BIND_HOST: '100.64.0.1',
    THE_ASSISTANT_FLEET_PORT: '8790',
    THE_ASSISTANT_FLEET_TOKEN: '0123456789abcdef0123456789abcdef',
    THE_ASSISTANT_FLEET_OFFLINE_SEC: '120',
    THE_ASSISTANT_FLEET_CHECK_INTERVAL_SEC: '15',
    THE_ASSISTANT_FLEET_PING_TARGETS: 'phone-node-1:android=100.64.0.10,phone-node-2=100.64.0.11',
  });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.bindHost, '100.64.0.1');
  assert.equal(enabled.port, 8790);
  assert.equal(enabled.offlineMs, 120_000);
  assert.equal(enabled.pingTargets.length, 2);
  assert.equal(enabled.pingTargets[0].platform, 'android');
});

test('parseFleetPingTargets rejects malformed entries', () => {
  assert.throws(() => parseFleetPingTargets('missing-equals'), FleetConfigError);
  assert.throws(() => parseFleetPingTargets('bad id=100.1.2.3'), FleetConfigError);
});

test('sanitizeFleetReport rejects invalid nodeId and bounds metrics', () => {
  assert.ok('error' in sanitizeFleetReport({ nodeId: '../bad', metrics: {} }));
  const clean = sanitizeFleetReport({
    nodeId: 'linux-host-1',
    displayName: 'host',
    platform: 'linux',
    tailscaleIp: '100.64.0.1',
    metrics: {
      cpuPct: 12.34,
      cpuTempC: 37.5,
      powerW: 6.42,
      memTotalMb: 16000,
      memUsedMb: 4000,
      memPct: 25,
      disks: [{ mount: '/', totalGb: 100, usedGb: 40, usedPct: 40 }],
    },
  });
  assert.ok(!('error' in clean));
  assert.equal(clean.nodeId, 'linux-host-1');
  assert.equal(clean.metrics.powerW, 6.42);
  assert.equal(clean.metrics.cpuPct, 12.3);
});

test('FleetIngestServer enforces bearer auth and stores snapshots', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  const token = 'secret-fleet-token-0123456789';
  const server = new FleetIngestServer({
    store,
    config: parseFleetConfig({
      THE_ASSISTANT_FLEET_ENABLED: 'true',
      THE_ASSISTANT_FLEET_BIND_HOST: '127.0.0.1',
      THE_ASSISTANT_FLEET_PORT: '8789',
      THE_ASSISTANT_FLEET_TOKEN: token,
    }),
    now: () => 1_700_000_000_000,
  });

  const addr = await server.start();
  assert.ok(addr);
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);

    const unauth = await fetch(`${baseUrl}/api/fleet/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: 'linux-host-1', metrics: {} }),
    });
    assert.equal(unauth.status, 401);

    const okRes = await fetch(`${baseUrl}/api/fleet/report`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        nodeId: 'linux-host-1',
        platform: 'linux',
        tailscaleIp: '100.64.0.1',
        metrics: { cpuPct: 8.5, cpuTempC: 37, powerW: 5.2, memTotalMb: 8192, memUsedMb: 2048, memPct: 25 },
      }),
    });
    assert.equal(okRes.status, 200);

    const listRes = await fetch(`${baseUrl}/api/fleet/nodes`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(listRes.status, 200);
    const data = (await listRes.json()) as { ok: boolean; nodes: Array<{ nodeId: string }> };
    assert.equal(data.nodes.length, 1);
    assert.equal(data.nodes[0].nodeId, 'linux-host-1');
  } finally {
    await server.stop();
    store.close();
  }
});

test('FleetMonitor emits offline alert once and recovery alert when back online', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  let clock = 1_000_000;
  const alerts: FleetAlertEvent[] = [];

  const config = parseFleetConfig({
    THE_ASSISTANT_FLEET_ENABLED: 'true',
    THE_ASSISTANT_FLEET_TOKEN: '0123456789abcdef0123456789abcdef',
    THE_ASSISTANT_FLEET_OFFLINE_SEC: '120',
    THE_ASSISTANT_FLEET_CHECK_INTERVAL_SEC: '30',
    THE_ASSISTANT_FLEET_PING_TARGETS: 'phone-node-1:android=100.64.0.10',
  });

  let phoneReachable = true;
  const monitor = new FleetMonitor({
    store,
    config,
    now: () => clock,
    pingProbe: async () => (phoneReachable ? { reachable: true, pingMs: 24.5 } : { reachable: false }),
    onAlert: async (evt) => {
      alerts.push(evt);
    },
  });

  try {
    // Seed linux-host-1 as online at t=1_000_000
    store.upsertFleetNode({
      nodeId: 'linux-host-1',
      platform: 'linux',
      tailscaleIp: '100.64.0.1',
      source: 'agent',
      status: 'online',
      offlineAlerted: false,
      lastSeenMs: clock,
      metricsJson: JSON.stringify({ cpuTempC: 37, powerW: 5.1 }),
    });

    await monitor.tick();
    assert.equal(alerts.length, 0);
    assert.equal(store.getFleetNode('phone-node-1')?.status, 'online');

    // Advance past offline threshold with phone unreachable
    phoneReachable = false;
    clock += 130_000;
    await monitor.tick();
    assert.equal(alerts.length, 2);
    assert.equal(alerts.every((a) => a.type === 'offline'), true);

    // Next tick should NOT spam duplicate offline alerts
    clock += 30_000;
    await monitor.tick();
    assert.equal(alerts.length, 2);

    // Phone comes back online -> emits recovery alert
    phoneReachable = true;
    await monitor.tick();
    assert.equal(alerts.length, 3);
    assert.equal(alerts[2].type, 'online');
    assert.equal(alerts[2].node.nodeId, 'phone-node-1');

    // Format embeds sanity check
    const summary = formatFleetSummaryEmbed(store.listFleetNodes(), clock, config.offlineMs);
    assert.equal(summary.title, 'Fleet Status — 1/2 online');
    const detail = formatFleetNodeDetailEmbed(store.getFleetNode('linux-host-1')!, clock, config.offlineMs);
    assert.ok(String(detail.title).includes('linux-host-1'));
    const alertEmbed = formatFleetAlertEmbed(alerts[0], clock);
    assert.ok(String(alertEmbed.title).includes('OFFLINE ALERT'));
  } finally {
    await monitor.stop();
    store.close();
  }
});

test('FleetMonitor.stop() waits for a check in progress before the store closes', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  let finishProbe = (): void => {};
  const probing = new Promise<void>((resolve) => { finishProbe = resolve; });
  const logs: string[] = [];
  const monitor = new FleetMonitor({
    store,
    config: parseFleetConfig({
      THE_ASSISTANT_FLEET_ENABLED: 'true',
      THE_ASSISTANT_FLEET_TOKEN: '0123456789abcdef0123456789abcdef',
      THE_ASSISTANT_FLEET_PING_TARGETS: 'phone:android=100.64.0.1',
    }),
    pingProbe: async () => {
      await probing;
      return { reachable: true };
    },
    onAlert: async () => {},
    onLog: (_level, eventType) => logs.push(eventType),
  });
  monitor.start();
  let stopped = false;
  const stopping = monitor.stop().then(() => { stopped = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(stopped, false);
  finishProbe();
  await stopping;
  store.close();
  assert.deepEqual(logs, []);
});

test('FleetMonitor logs a failed check instead of crashing the daemon', async () => {
  const store = new AssistantStore({ dbPath: ':memory:' });
  const logs: string[] = [];
  const monitor = new FleetMonitor({
    store,
    config: parseFleetConfig({
      THE_ASSISTANT_FLEET_ENABLED: 'true',
      THE_ASSISTANT_FLEET_TOKEN: '0123456789abcdef0123456789abcdef',
      THE_ASSISTANT_FLEET_PING_TARGETS: 'phone:android=100.64.0.1',
    }),
    pingProbe: async () => { throw new Error('probe broke'); },
    onAlert: async () => {},
    onLog: (_level, eventType) => logs.push(eventType),
  });
  monitor.start();
  await monitor.stop();
  store.close();
  assert.deepEqual(logs, ['fleet.check_failed']);
});
