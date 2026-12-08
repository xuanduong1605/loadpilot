'use client';

import Link from 'next/link';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import { StatusBadge } from '../../components/console-ui';
import { useSystemScope } from '../../components/system-scope';
import { useConnectionChecks } from '../targets/connection-checks';
import {
  aggregateClusterMetrics,
  appendClusterObservation,
  type ResourcePoint,
} from '../targets/resources';
import styles from './cluster-metrics.module.css';

const MAX_AUTO_INSPECT = 6;
const STALE_MS = 30_000;

function formatUtcTime(iso: string, subSecond = false) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleTimeString([], {
    timeZone: 'UTC',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    fractionalSecondDigits: subSecond ? 3 : undefined,
  });
}

function niceCeiling(rawMax: number): number {
  const target = Math.max(rawMax * 1.15, 3);
  const rawStep = target / 3;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const stepFactor = normalized <= 1 ? 1 : normalized <= 1.5 ? 1.5 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
  return stepFactor * magnitude * 3;
}

type MetricKey = 'cpuMillicores' | 'memoryBytes' | 'diskBytes' | 'networkBytesPerSec';
type MetricTone = 'primary' | 'success' | 'warning' | 'network';

function MetricGraph({
  title,
  icon,
  unit,
  tone,
  history,
  metric,
  currentValue,
  requestValue,
  secondaryMeta,
  divisor = 1,
  emptyTitle,
  emptyDetail,
}: {
  title: string;
  icon: 'chart' | 'memory' | 'server' | 'activity';
  unit: string;
  tone: MetricTone;
  history: ResourcePoint[];
  metric: MetricKey;
  currentValue: number | null;
  requestValue?: number | null;
  secondaryMeta?: string | null;
  divisor?: number;
  emptyTitle: string;
  emptyDetail: string;
}) {
  const titleId = useId();
  const gradId = useId();
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(520);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const resize = () => setWidth(Math.max(220, Math.floor(element.clientWidth)));
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const values = history.map(point => {
    const raw = point[metric];
    return raw == null ? null : raw / divisor;
  });
  const validValues = values.filter((v): v is number => v !== null);
  const refValue = requestValue != null && Number.isFinite(requestValue) && requestValue > 0
    ? requestValue / divisor
    : null;

  const activePoint = hoveredIndex !== null && hoveredIndex < history.length && values[hoveredIndex] !== null
    ? { value: values[hoveredIndex]!, at: history[hoveredIndex].collectedAt }
    : null;

  const displayValue = activePoint ? activePoint.value : (currentValue !== null ? currentValue / divisor : null);
  const strokeVar = tone === 'success'
    ? 'var(--success)'
    : tone === 'warning'
      ? 'var(--warning)'
      : tone === 'network'
        ? 'var(--chart-network)'
        : 'var(--primary)';

  const height = width < 380 ? 148 : 158;
  const left = width < 380 ? 40 : 48;
  const right = width - 12;
  const top = 14;
  const bottom = height - 26;

  const maxObserved = Math.max(...validValues, refValue ?? 0, 1);
  const maximum = niceCeiling(maxObserved);

  const first = history.length ? Date.parse(history[0].collectedAt) : 0;
  const last = history.length ? Date.parse(history.at(-1)!.collectedAt) : 0;
  const singleInstant = last === first;
  const subSecond = !singleInstant && last - first < 1000;

  const x = (index: number) =>
    singleInstant
      ? (left + right) / 2
      : left + ((Date.parse(history[index].collectedAt) - first) / (last - first)) * (right - left);
  const y = (value: number) => bottom - (value / maximum) * (bottom - top);

  const segments: string[] = [];
  const areaPaths: string[] = [];
  let currentPath = '';
  let coords: { x: number; y: number }[] = [];

  values.forEach((value, index) => {
    if (value === null) {
      if (currentPath) segments.push(currentPath);
      if (coords.length >= 2) {
        areaPaths.push(
          `M${coords[0].x},${bottom} ${coords.map(pt => `L${pt.x},${pt.y}`).join(' ')} L${coords[coords.length - 1].x},${bottom} Z`,
        );
      }
      currentPath = '';
      coords = [];
    } else {
      const px = x(index);
      const py = y(value);
      currentPath += `${currentPath ? ' L' : 'M'}${px},${py}`;
      coords.push({ x: px, y: py });
    }
  });
  if (currentPath) segments.push(currentPath);
  if (coords.length >= 2) {
    areaPaths.push(
      `M${coords[0].x},${bottom} ${coords.map(pt => `L${pt.x},${pt.y}`).join(' ')} L${coords[coords.length - 1].x},${bottom} Z`,
    );
  }

  const singleValue = validValues.length === 1 ? validValues[0] : null;
  const formatTick = (v: number) =>
    new Intl.NumberFormat(undefined, { maximumFractionDigits: v >= 100 ? 0 : 1 }).format(v);

  return (
    <div className={styles.graphPane}>
      <div className={styles.graphHeader}>
        <div className={styles.graphTitleRow}>
          <span className={styles.graphSwatch} data-tone={tone} aria-hidden="true" />
          <h3>{title}</h3>
        </div>
        <div className={styles.graphReading}>
          <strong className={styles.graphValue}>
            {displayValue !== null ? formatTick(displayValue) : '—'}
            {displayValue !== null && <span className={styles.graphUnit}>{unit}</span>}
          </strong>
          {activePoint ? (
            <span className={styles.graphMeta}>{formatUtcTime(activePoint.at, subSecond)} UTC</span>
          ) : refValue !== null ? (
            <span className={styles.graphMeta}>/ {formatTick(refValue)} {unit} req</span>
          ) : secondaryMeta ? (
            <span className={styles.graphMeta}>{secondaryMeta}</span>
          ) : null}
        </div>
      </div>

      <div ref={frame} className={styles.chartFrame}>
        {validValues.length === 0 ? (
          <div className={styles.chartEmpty}>
            <Icon name={icon} width={16} height={16} />
            <strong>{emptyTitle}</strong>
            <p>{emptyDetail}</p>
          </div>
        ) : (
          <svg
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-labelledby={titleId}
            onMouseLeave={() => setHoveredIndex(null)}
          >
            <title id={titleId}>
              {title} in {unit}; {validValues.length} valid observation{validValues.length === 1 ? '' : 's'}
            </title>
            <defs>
              <linearGradient id={gradId} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0%" stopColor={strokeVar} stopOpacity="0.24" />
                <stop offset="100%" stopColor={strokeVar} stopOpacity="0.01" />
              </linearGradient>
            </defs>

            {[0, 1, 2, 3].map(step => {
              const tick = (maximum * step) / 3;
              const py = y(tick);
              return (
                <g key={step}>
                  <line x1={left} x2={right} y1={py} y2={py} className={styles.chartGrid} />
                  <text x={left - 8} y={py + 3.5} textAnchor="end" className={styles.chartLabel}>
                    {formatTick(tick)}
                  </text>
                </g>
              );
            })}

            {refValue !== null && (
              <g>
                <line x1={left} x2={right} y1={y(refValue)} y2={y(refValue)} className={styles.refLine} />
                <text x={right - 2} y={y(refValue) - 4} textAnchor="end" className={styles.refLabel}>
                  Req {formatTick(refValue)}
                </text>
              </g>
            )}

            {singleValue !== null && singleInstant && (
              <line
                x1={left}
                x2={right}
                y1={y(singleValue)}
                y2={y(singleValue)}
                stroke={strokeVar}
                strokeOpacity="0.35"
                strokeWidth="1.25"
                strokeDasharray="4 4"
              />
            )}

            {areaPaths.map((area, idx) => (
              <path key={`area-${idx}`} d={area} fill={`url(#${gradId})`} />
            ))}
            {segments.map((seg, idx) => (
              <path key={`line-${idx}`} d={seg} fill="none" stroke={strokeVar} className={styles.chartLine} />
            ))}

            {values.map((value, idx) =>
              value === null ? null : (
                <circle
                  key={`${history[idx].collectedAt}-${idx}`}
                  cx={x(idx)}
                  cy={y(value)}
                  r={hoveredIndex === idx ? 5 : 3.5}
                  fill={strokeVar}
                  className={styles.chartDot}
                  tabIndex={0}
                  onMouseEnter={() => setHoveredIndex(idx)}
                  onFocus={() => setHoveredIndex(idx)}
                  onBlur={() => setHoveredIndex(null)}
                >
                  <title>
                    {formatUtcTime(history[idx].collectedAt, subSecond)} UTC: {formatTick(value)} {unit}
                  </title>
                </circle>
              ),
            )}

            <text
              x={singleInstant ? (left + right) / 2 : left}
              y={height - 7}
              textAnchor={singleInstant ? 'middle' : 'start'}
              className={styles.chartLabel}
            >
              {formatUtcTime(history[0].collectedAt, subSecond)} UTC
            </text>
            {!singleInstant && (
              <text x={right} y={height - 7} textAnchor="end" className={styles.chartLabel}>
                {formatUtcTime(history.at(-1)!.collectedAt, subSecond)} UTC
              </text>
            )}
          </svg>
        )}
      </div>
    </div>
  );
}

export function ClusterMetrics() {
  const { scopedSystems: targets, selectedProject } = useSystemScope();
  const { checks, inspect } = useConnectionChecks();

  const [selectedServiceId, setSelectedServiceId] = useState<string>('all');
  const [auto, setAuto] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [history, setHistory] = useState<ResourcePoint[]>([]);
  const inspectedScopeRef = useRef<string>('');

  const activeTargets = useMemo(
    () => targets.filter(target => !target.archivedAt),
    [targets],
  );

  useEffect(() => {
    if (selectedServiceId !== 'all' && !activeTargets.some(target => target.id === selectedServiceId)) {
      setSelectedServiceId('all');
    }
  }, [activeTargets, selectedServiceId]);

  const monitoredTargets = useMemo(() => {
    if (selectedServiceId !== 'all') {
      const match = activeTargets.find(target => target.id === selectedServiceId);
      return match ? [match] : [];
    }
    return activeTargets.slice(0, MAX_AUTO_INSPECT);
  }, [activeTargets, selectedServiceId]);

  const scopeKey = useMemo(
    () => `${selectedProject?.namespace ?? 'all'}|${selectedServiceId}|${monitoredTargets.map(t => `${t.id}:${t.revision}`).join(',')}`,
    [selectedProject?.namespace, selectedServiceId, monitoredTargets],
  );

  useEffect(() => {
    setHistory([]);
    inspectedScopeRef.current = '';
  }, [scopeKey]);

  const refreshAll = useCallback(async () => {
    if (monitoredTargets.length === 0) return;
    await Promise.allSettled(monitoredTargets.map(target => inspect(target)));
  }, [monitoredTargets, inspect]);

  useEffect(() => {
    if (monitoredTargets.length === 0) return;
    if (inspectedScopeRef.current === scopeKey) return;
    inspectedScopeRef.current = scopeKey;
    const needsCheck = monitoredTargets.filter(target => {
      const existing = checks[target.id];
      return !existing || existing.revision !== target.revision || (!existing.snapshot && !existing.unconfigured && !existing.error && !existing.pending);
    });
    if (needsCheck.length > 0) {
      void Promise.allSettled(needsCheck.map(target => inspect(target)));
    }
  }, [monitoredTargets, scopeKey, checks, inspect]);

  const aggregate = useMemo(
    () => aggregateClusterMetrics(monitoredTargets, checks),
    [monitoredTargets, checks],
  );

  useEffect(() => {
    if (!aggregate?.collectedAt) return;
    setHistory(previous => appendClusterObservation(previous, aggregate));
    setNow(Date.now());
  }, [aggregate]);

  useEffect(() => {
    const clock = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(clock);
  }, []);

  useEffect(() => {
    if (!auto || monitoredTargets.length === 0) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshAll();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [auto, monitoredTargets.length, refreshAll]);

  useEffect(() => {
    if (auto && aggregate && aggregate.pendingServices === 0 && aggregate.connectedServices === 0) {
      setAuto(false);
    }
  }, [auto, aggregate]);

  const anyPending = monitoredTargets.some(target => checks[target.id]?.pending);
  const stale = Boolean(aggregate?.collectedAt && now - Date.parse(aggregate.collectedAt) > STALE_MS);
  const capped = selectedServiceId === 'all' && activeTargets.length > MAX_AUTO_INSPECT;

  const hasCoreSamples = history.some(pt => pt.cpuMillicores !== null || pt.memoryBytes !== null);
  const hasTelemetrySamples = history.some(pt => pt.diskBytes != null || pt.networkBytesPerSec != null);
  const onlyUnconfigured = Boolean(
    aggregate && aggregate.connectedServices === 0 && aggregate.unconfiguredServices > 0 && aggregate.pendingServices === 0,
  );
  const hasUnavailable = Boolean(aggregate && aggregate.unavailableServices > 0);

  const coverageBadge = (() => {
    if (activeTargets.length === 0) return null;
    if (anyPending && !aggregate?.collectedAt) return { tone: 'info' as const, label: 'Sampling…' };
    if (onlyUnconfigured) return { tone: 'warning' as const, label: 'Not connected' };
    if (hasUnavailable && aggregate?.cpuMillicores === null) return { tone: 'danger' as const, label: 'Unavailable' };
    if (stale) return { tone: 'warning' as const, label: 'Stale' };
    if (aggregate && aggregate.sampledServices > 0) {
      return {
        tone: 'success' as const,
        label: `${aggregate.sampledServices}/${aggregate.connectedServices} live`,
      };
    }
    return { tone: 'neutral' as const, label: 'Not checked' };
  })();

  const coreEmptyTitle = anyPending
    ? 'Sampling live cluster metrics…'
    : onlyUnconfigured
      ? 'No cluster connection'
      : hasUnavailable
        ? 'Metrics unavailable'
        : 'No observations yet';

  const coreEmptyDetail = anyPending
    ? 'Reading Kubernetes pod metrics from connected services.'
    : onlyUnconfigured
      ? 'Connect a project or service cluster to plot live CPU and memory usage.'
      : hasUnavailable
        ? 'One or more connected services could not report valid pod metrics.'
        : 'Click Refresh to sample live usage.';

  const telemetryEmptyTitle = anyPending
    ? 'Sampling Prometheus telemetry…'
    : onlyUnconfigured || aggregate?.telemetryState === 'NOT_CONFIGURED'
      ? 'Requires Prometheus'
      : aggregate?.telemetryState === 'NO_DATA'
        ? 'No cAdvisor series'
        : 'Prometheus unavailable';

  const telemetryEmptyDetail = anyPending
    ? 'Querying container disk and network metrics from Prometheus.'
    : onlyUnconfigured || aggregate?.telemetryState === 'NOT_CONFIGURED'
      ? 'Configure a Prometheus URL in connection settings to plot disk and network.'
      : aggregate?.telemetryState === 'NO_DATA'
        ? 'Prometheus is ready, but no container disk or network series matched.'
        : 'Check Prometheus connection diagnostics for this service.';

  const maxDiskBytes = Math.max(
    aggregate?.diskBytes ?? 0,
    ...history.map(p => p.diskBytes ?? 0),
  );
  const diskInGiB = maxDiskBytes >= 1024 * 1048576;
  const diskDivisor = diskInGiB ? 1024 * 1048576 : 1048576;
  const diskUnit = diskInGiB ? 'GiB' : 'MiB';

  const maxNetBytes = Math.max(
    aggregate?.networkBytesPerSec ?? 0,
    ...history.map(p => p.networkBytesPerSec ?? 0),
  );
  const netInMiB = maxNetBytes >= 1048576;
  const netDivisor = netInMiB ? 1048576 : 1024;
  const netUnit = netInMiB ? 'MiB/s' : 'KiB/s';

  const fmtRate = (v: number) =>
    new Intl.NumberFormat(undefined, { maximumFractionDigits: v >= 100 ? 0 : 1 }).format(v / netDivisor);

  const networkBreakdown = aggregate?.networkRxBytesPerSec != null && aggregate?.networkTxBytesPerSec != null
    ? `RX ${fmtRate(aggregate.networkRxBytesPerSec)} · TX ${fmtRate(aggregate.networkTxBytesPerSec)}`
    : null;

  const addServiceHref = selectedProject
    ? `/targets/detail/?new=1&project=${encodeURIComponent(selectedProject.namespace)}`
    : '/targets/detail/?new=1';

  const singleTarget = monitoredTargets.length === 1 ? monitoredTargets[0] : null;
  const settingsHref = singleTarget
    ? `/targets/detail/?id=${encodeURIComponent(singleTarget.id)}&screen=settings`
    : '/projects/';

  return (
    <section className={styles.clusterPanel} aria-labelledby="dashboard-cluster-metrics-title">
      <div className={styles.panelHead}>
        <div className={styles.headLeft}>
          <Icon name="chart" width={15} height={15} />
          <h2 id="dashboard-cluster-metrics-title">Cluster metrics</h2>
          {activeTargets.length > 1 ? (
            <label className={styles.scopeSelect}>
              <span className={styles.srOnly}>Select service scope for cluster metrics</span>
              <select
                value={selectedServiceId}
                onChange={event => setSelectedServiceId(event.target.value)}
                aria-label="Cluster metrics service scope"
              >
                <option value="all">
                  All services ({Math.min(activeTargets.length, MAX_AUTO_INSPECT)}{capped ? ` of ${activeTargets.length}` : ''})
                </option>
                {activeTargets.map(target => (
                  <option key={target.id} value={target.id}>
                    {target.name} ({target.namespace})
                  </option>
                ))}
              </select>
            </label>
          ) : singleTarget ? (
            <Link className={styles.scopeChip} href={`/targets/detail/?id=${encodeURIComponent(singleTarget.id)}`}>
              <Icon name="server" width={12} height={12} />
              <span>{singleTarget.name}</span>
              <span className={styles.scopeNs}>· {singleTarget.namespace}</span>
            </Link>
          ) : null}
          {coverageBadge && <StatusBadge tone={coverageBadge.tone}>{coverageBadge.label}</StatusBadge>}
          {aggregate?.totalPods != null && (
            <span className={styles.podsPill} title="Ready pods / total pods">
              Pods <strong>{aggregate.readyPods}/{aggregate.totalPods}</strong>
            </span>
          )}
        </div>

        {activeTargets.length > 0 && (
          <div className={styles.headControls}>
            <label className={styles.autoToggle}>
              <input
                type="checkbox"
                checked={auto}
                disabled={onlyUnconfigured}
                onChange={event => {
                  const next = event.target.checked;
                  setAuto(next);
                  if (next) void refreshAll();
                }}
              />
              <span>Auto · 15s</span>
            </label>
            <Button
              variant="secondary"
              busy={anyPending}
              onClick={() => void refreshAll()}
              aria-label="Refresh cluster metrics"
            >
              <Icon name="refresh" width={14} height={14} />
              Refresh
            </Button>
          </div>
        )}
      </div>

      {activeTargets.length === 0 ? (
        <div className={styles.emptyPanel}>
          <div className={styles.emptyText}>
            <strong>{selectedProject ? `No services in ${selectedProject.name}` : 'No services registered yet'}</strong>
            <p>Add a service with a Kubernetes connection to monitor live CPU, memory, hard drive, and network graphs here.</p>
          </div>
          <Link className={styles.actionLink} href={addServiceHref}>
            <Icon name="plus" width={14} height={14} />
            <span>Add service</span>
          </Link>
        </div>
      ) : (
        <>
          <div className={styles.graphsGrid} data-stale={stale ? 'true' : undefined}>
            <MetricGraph
              title="CPU usage"
              icon="chart"
              unit="mCPU"
              tone="primary"
              history={history}
              metric="cpuMillicores"
              currentValue={aggregate?.cpuMillicores ?? null}
              requestValue={aggregate?.cpuRequestMillicores ?? null}
              emptyTitle={coreEmptyTitle}
              emptyDetail={coreEmptyDetail}
            />
            <MetricGraph
              title="Memory usage"
              icon="memory"
              unit="MiB"
              tone="success"
              history={history}
              metric="memoryBytes"
              divisor={1048576}
              currentValue={aggregate?.memoryBytes ?? null}
              requestValue={aggregate?.memoryRequestBytes ?? null}
              emptyTitle={coreEmptyTitle}
              emptyDetail={coreEmptyDetail}
            />
            <MetricGraph
              title="Hard drive"
              icon="server"
              unit={diskUnit}
              tone="warning"
              history={history}
              metric="diskBytes"
              divisor={diskDivisor}
              currentValue={aggregate?.diskBytes ?? null}
              emptyTitle={telemetryEmptyTitle}
              emptyDetail={telemetryEmptyDetail}
            />
            <MetricGraph
              title="Network I/O"
              icon="activity"
              unit={netUnit}
              tone="network"
              history={history}
              metric="networkBytesPerSec"
              divisor={netDivisor}
              currentValue={aggregate?.networkBytesPerSec ?? null}
              secondaryMeta={networkBreakdown}
              emptyTitle={telemetryEmptyTitle}
              emptyDetail={telemetryEmptyDetail}
            />
          </div>

          <div className={styles.panelFoot}>
            <span className={styles.footHint}>
              {hasCoreSamples && history.length === 1
                ? `Sampled ${formatUtcTime(aggregate?.collectedAt ?? '')} UTC · ${hasTelemetrySamples ? 'Kubernetes PodMetrics + Prometheus cAdvisor' : 'Kubernetes PodMetrics'} · enable Auto (15s) or click Refresh to build a trend.`
                : hasCoreSamples
                  ? `${history.length} observations · last sample ${formatUtcTime(aggregate?.collectedAt ?? '')} UTC · ${hasTelemetrySamples ? 'Kubernetes PodMetrics + Prometheus cAdvisor' : 'Kubernetes PodMetrics'}.`
                  : onlyUnconfigured
                    ? 'Configure a read-only Kubernetes connection to stream live metrics.'
                    : hasUnavailable
                      ? 'Missing or invalid pod metrics remain blank gaps instead of zeros.'
                      : 'Observations stay local to this browser session.'}
              {aggregate && aggregate.unconfiguredServices > 0 && aggregate.connectedServices > 0
                ? ` (${aggregate.unconfiguredServices} unconfigured service${aggregate.unconfiguredServices === 1 ? '' : 's'} excluded.)`
                : ''}
            </span>
            <Link
              className={styles.footLink}
              href={onlyUnconfigured || hasUnavailable ? settingsHref : (singleTarget ? `/targets/detail/?id=${encodeURIComponent(singleTarget.id)}` : '/targets/')}
            >
              <span>{onlyUnconfigured ? 'Connect cluster' : hasUnavailable ? 'Inspect connection' : singleTarget ? 'Service metrics' : 'All services'}</span>
              <Icon name="arrow" width={13} height={13} />
            </Link>
          </div>
        </>
      )}
    </section>
  );
}
