import type { Inspection, Usage } from './connection-types';

export type ResourcePoint = {
  collectedAt: string;
  cpuMillicores: number | null;
  memoryBytes: number | null;
  diskBytes?: number | null;
  networkBytesPerSec?: number | null;
  networkRxBytesPerSec?: number | null;
  networkTxBytesPerSec?: number | null;
};
type ResourceSummary = ResourcePoint & { readyPods: number | null; totalPods: number | null; restarts: number | null };

const valid = (value: number | null): value is number => value !== null && Number.isFinite(value) && value >= 0;
export function validUsage(usage: Usage, collectedAt: string): boolean {
    const captured = Date.parse(collectedAt);
    const timestamp = Date.parse(usage.timestamp ?? '');
    const window = /^(?=.+)(?:([0-9]{1,4})h)?(?:([0-9]{1,4})m)?(?:([0-9]{1,4}(?:\.[0-9]{1,9})?)s)?$/.exec(usage.window ?? '');
    const duration = window ? Number(window[1] ?? 0) * 3600 + Number(window[2] ?? 0) * 60 + Number(window[3] ?? 0) : 0;
    return usage.state === 'READY' && valid(usage.cpuMillicores) && valid(usage.memoryBytes) && Number.isFinite(captured)
      && Number.isFinite(timestamp) && timestamp <= captured + 5000 && timestamp >= captured - 120000 && duration > 0;
}
export function resourceSummary(snapshot: Inspection): ResourceSummary {
  const scoped = snapshot.kubernetes.state === 'READY';
  const samples = scoped && snapshot.metrics.state === 'READY' && snapshot.pods.length > 0 && snapshot.pods.every(({ usage }) => validUsage(usage, snapshot.collectedAt));
  const sum = (field: 'cpuMillicores' | 'memoryBytes') => {
    if (!samples) return null;
    const total = snapshot.pods.reduce((value, pod) => value + (pod.usage[field] ?? 0), 0);
    return Number.isFinite(total) ? total : null;
  };
  const restartSum = scoped && snapshot.pods.every(pod => valid(pod.restarts) && Number.isInteger(pod.restarts))
    ? snapshot.pods.reduce((value, pod) => value + (pod.restarts ?? 0), 0) : null;
  return { collectedAt: snapshot.collectedAt, cpuMillicores: sum('cpuMillicores'), memoryBytes: sum('memoryBytes'),
    readyPods: scoped ? snapshot.pods.filter(pod => pod.ready === true).length : null,
    totalPods: scoped ? snapshot.pods.length : null, restarts: restartSum !== null && Number.isFinite(restartSum) ? restartSum : null };
}

/** Page-local observations only; invalid points remain gaps instead of fabricated zero usage. */
export function appendObservation(history: ResourcePoint[], snapshot: Inspection): ResourcePoint[] {
  const point = resourceSummary(snapshot), time = Date.parse(point.collectedAt);
  if (!Number.isFinite(time)) return history;
  const previous = history.at(-1);
  if (previous && time < Date.parse(previous.collectedAt)) return history;
  const next = previous && Date.parse(previous.collectedAt) === time ? history.slice(0, -1) : history;
  return [...next, { collectedAt: point.collectedAt, cpuMillicores: point.cpuMillicores, memoryBytes: point.memoryBytes }].slice(-40);
}

export type ClusterMetricCheck = {
  revision: number;
  pending: boolean;
  busy?: boolean;
  busyMessage?: string;
  unconfigured?: boolean;
  error?: string;
  snapshot?: Inspection;
};

export type ClusterMetricTarget = {
  id: string;
  revision: number;
  archivedAt?: string | null;
};

export type TelemetryState = 'READY' | 'NOT_CONFIGURED' | 'NO_DATA' | 'UNAVAILABLE';

export type ClusterMetricsAggregate = ResourcePoint & {
  diskBytes: number | null;
  networkBytesPerSec: number | null;
  networkRxBytesPerSec: number | null;
  networkTxBytesPerSec: number | null;
  telemetryState: TelemetryState;
  cpuRequestMillicores: number | null;
  memoryRequestBytes: number | null;
  readyPods: number | null;
  totalPods: number | null;
  connectedServices: number;
  sampledServices: number;
  unavailableServices: number;
  unconfiguredServices: number;
  pendingServices: number;
  busyServices: number;
  scopeCount: number;
};

/**
 * Aggregates live resource observations across one or more scoped services.
 * Unconfigured services stay excluded from connected counts; any connected
 * service with missing, stale, or failed metrics yields null totals instead
 * of a fabricated zero or misleading partial drop. Disk and network telemetry
 * come from Prometheus cAdvisor queries and stay independent of CPU/Memory.
 */
export function aggregateClusterMetrics(
  targets: readonly ClusterMetricTarget[],
  checks: Readonly<Record<string, ClusterMetricCheck | undefined>>,
): ClusterMetricsAggregate | null {
  const activeTargets = targets.filter(target => !target.archivedAt);
  if (activeTargets.length === 0) return null;

  let connectedServices = 0;
  let sampledServices = 0;
  let unavailableServices = 0;
  let unconfiguredServices = 0;
  let pendingServices = 0;
  let busyServices = 0;

  let latestCollectedMs = -Infinity;
  let latestCollectedAt = '';

  let cpuTotal = 0;
  let memoryTotal = 0;
  let cpuReqTotal = 0;
  let memoryReqTotal = 0;
  let readyPodsTotal = 0;
  let totalPodsTotal = 0;

  let diskTotal = 0;
  let netRxTotal = 0;
  let netTxTotal = 0;

  let allUsageValid = true;
  let allCpuReqValid = true;
  let allMemoryReqValid = true;
  let allPodsValid = true;
  let allDiskValid = true;
  let allNetValid = true;

  let promConfiguredCount = 0;
  let promReadyCount = 0;
  let promNoDataCount = 0;

  for (const target of activeTargets) {
    const check = checks[target.id]?.revision === target.revision ? checks[target.id] : undefined;
    if (!check) {
      pendingServices++;
      continue;
    }
    if (check.unconfigured) {
      unconfiguredServices++;
      continue;
    }

    connectedServices++;
    if (check.busy) busyServices++;
    if ((check.pending || check.busy) && !check.snapshot) {
      pendingServices++;
      allUsageValid = false;
      allCpuReqValid = false;
      allMemoryReqValid = false;
      allPodsValid = false;
      allDiskValid = false;
      allNetValid = false;
      continue;
    }
    if (check.pending) pendingServices++;

    const snapshot = check.snapshot;
    if (!snapshot || check.error) {
      unavailableServices++;
      allUsageValid = false;
      allCpuReqValid = false;
      allMemoryReqValid = false;
      allPodsValid = false;
      allDiskValid = false;
      allNetValid = false;
      continue;
    }

    const collectedMs = Date.parse(snapshot.collectedAt);
    if (Number.isFinite(collectedMs) && collectedMs > latestCollectedMs) {
      latestCollectedMs = collectedMs;
      latestCollectedAt = snapshot.collectedAt;
    }

    const summary = resourceSummary(snapshot);
    const hasUsage = summary.cpuMillicores !== null && summary.memoryBytes !== null;
    if (hasUsage) {
      sampledServices++;
      cpuTotal += summary.cpuMillicores!;
      memoryTotal += summary.memoryBytes!;
    } else {
      unavailableServices++;
      allUsageValid = false;
    }

    if (summary.readyPods !== null && summary.totalPods !== null) {
      readyPodsTotal += summary.readyPods;
      totalPodsTotal += summary.totalPods;
    } else {
      allPodsValid = false;
    }

    const scopedReady = snapshot.kubernetes.state === 'READY' && snapshot.pods.length > 0;
    if (scopedReady && snapshot.pods.every(pod => valid(pod.cpuRequestMillicores))) {
      cpuReqTotal += snapshot.pods.reduce((acc, pod) => acc + (pod.cpuRequestMillicores ?? 0), 0);
    } else {
      allCpuReqValid = false;
    }

    if (scopedReady && snapshot.pods.every(pod => valid(pod.memoryRequestBytes))) {
      memoryReqTotal += snapshot.pods.reduce((acc, pod) => acc + (pod.memoryRequestBytes ?? 0), 0);
    } else {
      allMemoryReqValid = false;
    }

    // Prometheus disk & network telemetry (independent of CPU/Memory)
    const telemetry = snapshot.telemetry;
    const promConfigured = snapshot.prometheus.state !== 'NOT_CONFIGURED' && telemetry?.state !== 'NOT_CONFIGURED';
    if (promConfigured) promConfiguredCount++;
    if (telemetry?.state === 'READY') promReadyCount++;
    else if (telemetry?.state === 'NO_DATA') promNoDataCount++;

    if (telemetry?.state === 'READY' && valid(telemetry.diskBytes)) {
      diskTotal += telemetry.diskBytes;
    } else {
      allDiskValid = false;
    }

    if (telemetry?.state === 'READY' && valid(telemetry.networkRxBytesPerSec) && valid(telemetry.networkTxBytesPerSec)) {
      netRxTotal += telemetry.networkRxBytesPerSec;
      netTxTotal += telemetry.networkTxBytesPerSec;
    } else {
      allNetValid = false;
    }
  }

  const completeUsage = connectedServices > 0 && sampledServices === connectedServices && allUsageValid && latestCollectedAt !== '';
  const completePods = connectedServices > 0 && allPodsValid && latestCollectedAt !== '';
  const completeDisk = connectedServices > 0 && allDiskValid && latestCollectedAt !== '';
  const completeNet = connectedServices > 0 && allNetValid && latestCollectedAt !== '';

  const telemetryState: TelemetryState =
    connectedServices === 0 || promConfiguredCount === 0
      ? 'NOT_CONFIGURED'
      : completeDisk || completeNet || promReadyCount > 0
        ? 'READY'
        : promNoDataCount > 0
          ? 'NO_DATA'
          : 'UNAVAILABLE';

  return {
    collectedAt: latestCollectedAt,
    cpuMillicores: completeUsage && Number.isFinite(cpuTotal) ? cpuTotal : null,
    memoryBytes: completeUsage && Number.isFinite(memoryTotal) ? memoryTotal : null,
    diskBytes: completeDisk && Number.isFinite(diskTotal) ? diskTotal : null,
    networkRxBytesPerSec: completeNet && Number.isFinite(netRxTotal) ? netRxTotal : null,
    networkTxBytesPerSec: completeNet && Number.isFinite(netTxTotal) ? netTxTotal : null,
    networkBytesPerSec: completeNet && Number.isFinite(netRxTotal + netTxTotal) ? netRxTotal + netTxTotal : null,
    telemetryState,
    cpuRequestMillicores: connectedServices > 0 && allCpuReqValid && Number.isFinite(cpuReqTotal) ? cpuReqTotal : null,
    memoryRequestBytes: connectedServices > 0 && allMemoryReqValid && Number.isFinite(memoryReqTotal) ? memoryReqTotal : null,
    readyPods: completePods ? readyPodsTotal : null,
    totalPods: completePods ? totalPodsTotal : null,
    connectedServices,
    sampledServices,
    unavailableServices,
    unconfiguredServices,
    pendingServices,
    busyServices,
    scopeCount: activeTargets.length,
  };
}

/** Page-local bounded time series; invalid observations remain gaps instead of fake zeros. */
export function appendClusterObservation(
  history: ResourcePoint[],
  aggregate: ClusterMetricsAggregate | null,
): ResourcePoint[] {
  if (!aggregate || !aggregate.collectedAt) return history;
  const time = Date.parse(aggregate.collectedAt);
  if (!Number.isFinite(time)) return history;
  const previous = history.at(-1);
  if (previous && time < Date.parse(previous.collectedAt)) return history;
  const point: ResourcePoint = {
    collectedAt: aggregate.collectedAt,
    cpuMillicores: aggregate.cpuMillicores,
    memoryBytes: aggregate.memoryBytes,
    diskBytes: aggregate.diskBytes,
    networkBytesPerSec: aggregate.networkBytesPerSec,
    networkRxBytesPerSec: aggregate.networkRxBytesPerSec,
    networkTxBytesPerSec: aggregate.networkTxBytesPerSec,
  };
  const next = previous && Date.parse(previous.collectedAt) === time ? history.slice(0, -1) : history;
  return [...next, point].slice(-40);
}
