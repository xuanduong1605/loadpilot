import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateClusterMetrics, appendClusterObservation } from '../apps/web/src/features/targets/resources.ts';

function inspection({
  collectedAt = '2026-12-08T10:00:00Z',
  cpu = 120,
  memory = 128 * 1048576,
  cpuReq = 250,
  memReq = 256 * 1048576,
  metricsState = 'READY',
  usageState = 'READY',
  promState = 'NOT_CONFIGURED',
  telemetry = null,
  ready = true,
} = {}) {
  return {
    targetId: 't-1',
    targetRevision: 1,
    connectionRevision: 1,
    collectedAt,
    api: { state: 'READY', message: 'ok', checkedAt: collectedAt, source: 'api', httpStatus: 200 },
    kubernetes: { state: 'READY', message: 'ok', checkedAt: collectedAt, source: 'k8s', httpStatus: 200 },
    metrics: { state: metricsState, message: 'ok', checkedAt: collectedAt, source: 'metrics', httpStatus: 200 },
    prometheus: { state: promState, message: 'prom', checkedAt: collectedAt, source: 'prom', httpStatus: promState === 'READY' ? 200 : null },
    workload: null,
    pods: [
      {
        name: 'pod-1',
        phase: 'Running',
        ready,
        restarts: 0,
        cpuRequestMillicores: cpuReq,
        cpuLimitMillicores: 500,
        memoryRequestBytes: memReq,
        memoryLimitBytes: 512 * 1048576,
        usage: {
          state: usageState,
          cpuMillicores: cpu,
          memoryBytes: memory,
          timestamp: collectedAt,
          window: '30s',
        },
      },
    ],
    telemetry,
  };
}

test('aggregates multiple connected services accurately and preserves zero usage', () => {
  const targets = [
    { id: 'a', revision: 1 },
    { id: 'b', revision: 2 },
  ];
  const checks = {
    a: { revision: 1, pending: false, snapshot: inspection({ collectedAt: '2026-12-08T10:00:00Z', cpu: 0, memory: 64 * 1048576, cpuReq: 100, memReq: 128 * 1048576 }) },
    b: { revision: 2, pending: false, snapshot: inspection({ collectedAt: '2026-12-08T10:00:05Z', cpu: 85.5, memory: 128 * 1048576, cpuReq: 200, memReq: 256 * 1048576 }) },
  };

  const agg = aggregateClusterMetrics(targets, checks);
  assert.ok(agg);
  assert.equal(agg.collectedAt, '2026-12-08T10:00:05Z');
  assert.equal(agg.cpuMillicores, 85.5);
  assert.equal(agg.memoryBytes, 192 * 1048576);
  assert.equal(agg.cpuRequestMillicores, 300);
  assert.equal(agg.memoryRequestBytes, 384 * 1048576);
  assert.equal(agg.readyPods, 2);
  assert.equal(agg.totalPods, 2);
  assert.equal(agg.connectedServices, 2);
  assert.equal(agg.sampledServices, 2);
  assert.equal(agg.unavailableServices, 0);
});

test('keeps unconfigured services separate without poisoning connected metrics', () => {
  const targets = [
    { id: 'connected', revision: 1 },
    { id: 'details-only', revision: 1 },
  ];
  const checks = {
    connected: { revision: 1, pending: false, snapshot: inspection({ cpu: 42, memory: 100 * 1048576 }) },
    'details-only': { revision: 1, pending: false, unconfigured: true },
  };

  const agg = aggregateClusterMetrics(targets, checks);
  assert.ok(agg);
  assert.equal(agg.connectedServices, 1);
  assert.equal(agg.sampledServices, 1);
  assert.equal(agg.unconfiguredServices, 1);
  assert.equal(agg.cpuMillicores, 42);
  assert.equal(agg.memoryBytes, 100 * 1048576);
});

test('returns null totals rather than partial drop when any connected service fails or is invalid', () => {
  const targets = [
    { id: 'ok', revision: 1 },
    { id: 'failing', revision: 1 },
  ];
  const checks = {
    ok: { revision: 1, pending: false, snapshot: inspection({ cpu: 150, memory: 200 * 1048576 }) },
    failing: { revision: 1, pending: false, error: 'Connection refused' },
  };

  const agg = aggregateClusterMetrics(targets, checks);
  assert.ok(agg);
  assert.equal(agg.connectedServices, 2);
  assert.equal(agg.sampledServices, 1);
  assert.equal(agg.unavailableServices, 1);
  assert.equal(agg.cpuMillicores, null);
  assert.equal(agg.memoryBytes, null);
});

test('bounded history deduplicates identical timestamps, keeps gaps, and drops out-of-order samples', () => {
  let history = [];
  const t1 = aggregateClusterMetrics([{ id: 'a', revision: 1 }], {
    a: { revision: 1, pending: false, snapshot: inspection({ collectedAt: '2026-12-08T10:00:00Z', cpu: 50, memory: 100 * 1048576 }) },
  });
  const t1Updated = aggregateClusterMetrics([{ id: 'a', revision: 1 }], {
    a: { revision: 1, pending: false, snapshot: inspection({ collectedAt: '2026-12-08T10:00:00Z', cpu: 55, memory: 100 * 1048576 }) },
  });
  const t2Gap = aggregateClusterMetrics([{ id: 'a', revision: 1 }], {
    a: { revision: 1, pending: false, snapshot: inspection({ collectedAt: '2026-12-08T10:00:15Z', metricsState: 'CONNECTION_UNAVAILABLE', usageState: 'UNAVAILABLE', cpu: null, memory: null }) },
  });
  const tOld = aggregateClusterMetrics([{ id: 'a', revision: 1 }], {
    a: { revision: 1, pending: false, snapshot: inspection({ collectedAt: '2026-12-08T09:59:50Z', cpu: 10, memory: 10 * 1048576 }) },
  });

  history = appendClusterObservation(history, t1);
  history = appendClusterObservation(history, t1Updated);
  history = appendClusterObservation(history, t2Gap);
  history = appendClusterObservation(history, tOld);

  assert.equal(history.length, 2);
  assert.equal(history[0].cpuMillicores, 55);
  assert.equal(history[1].cpuMillicores, null);
  assert.equal(history[1].memoryBytes, null);
});

test('aggregates Prometheus disk and network telemetry independently of CPU and memory', () => {
  const targets = [
    { id: 'a', revision: 1 },
    { id: 'b', revision: 1 },
  ];
  const liveChecks = {
    a: {
      revision: 1,
      pending: false,
      snapshot: inspection({
        promState: 'READY',
        telemetry: { state: 'READY', collectedAt: '2026-12-08T10:00:00Z', source: 'Prometheus cAdvisor', diskBytes: 100 * 1048576, networkRxBytesPerSec: 12000, networkTxBytesPerSec: 8000 },
      }),
    },
    b: {
      revision: 1,
      pending: false,
      snapshot: inspection({
        promState: 'READY',
        telemetry: { state: 'READY', collectedAt: '2026-12-08T10:00:00Z', source: 'Prometheus cAdvisor', diskBytes: 50 * 1048576, networkRxBytesPerSec: 0, networkTxBytesPerSec: 4000 },
      }),
    },
  };

  const live = aggregateClusterMetrics(targets, liveChecks);
  assert.ok(live);
  assert.equal(live.telemetryState, 'READY');
  assert.equal(live.diskBytes, 150 * 1048576);
  assert.equal(live.networkRxBytesPerSec, 12000);
  assert.equal(live.networkTxBytesPerSec, 12000);
  assert.equal(live.networkBytesPerSec, 24000);

  // Missing Prometheus keeps CPU/Memory valid while reporting NOT_CONFIGURED for disk/network
  const noProm = aggregateClusterMetrics([{ id: 'a', revision: 1 }], {
    a: { revision: 1, pending: false, snapshot: inspection({ promState: 'NOT_CONFIGURED', telemetry: { state: 'NOT_CONFIGURED', collectedAt: '2026-12-08T10:00:00Z', source: 'Prometheus', diskBytes: null, networkRxBytesPerSec: null, networkTxBytesPerSec: null } }) },
  });
  assert.ok(noProm);
  assert.equal(noProm.cpuMillicores, 120);
  assert.equal(noProm.telemetryState, 'NOT_CONFIGURED');
  assert.equal(noProm.diskBytes, null);
  assert.equal(noProm.networkBytesPerSec, null);

  // LP-13: Prometheus Ready with NO_DATA cAdvisor series keeps null (never fake zero)
  const noCAdvisor = aggregateClusterMetrics([{ id: 'a', revision: 1 }], {
    a: { revision: 1, pending: false, snapshot: inspection({ promState: 'READY', telemetry: { state: 'NO_DATA', collectedAt: '2026-12-08T10:00:00Z', source: 'Prometheus cAdvisor', diskBytes: null, networkRxBytesPerSec: null, networkTxBytesPerSec: null } }) },
  });
  assert.ok(noCAdvisor);
  assert.equal(noCAdvisor.cpuMillicores, 120);
  assert.equal(noCAdvisor.telemetryState, 'NO_DATA');
  assert.equal(noCAdvisor.diskBytes, null);
  assert.equal(noCAdvisor.networkBytesPerSec, null);
});

test('LP-07: transient platform busy (429) retains last valid sample without flagging unavailable error', () => {
  const targets = [
    { id: 'a', revision: 1 },
    { id: 'b', revision: 1 },
  ];
  const checks = {
    a: { revision: 1, pending: false, snapshot: inspection({ cpu: 100, memory: 128 * 1048576 }) },
    b: { revision: 1, pending: false, busy: true, busyMessage: 'Checking other systems', snapshot: inspection({ cpu: 50, memory: 64 * 1048576 }) },
  };
  const agg = aggregateClusterMetrics(targets, checks);
  assert.ok(agg);
  assert.equal(agg.busyServices, 1);
  assert.equal(agg.unavailableServices, 0);
  assert.equal(agg.cpuMillicores, 150);
  assert.equal(agg.memoryBytes, 192 * 1048576);
});
