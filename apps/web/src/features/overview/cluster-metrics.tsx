'use client';

import Link from 'next/link';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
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
const POLL_INTERVAL_MS = 10_000;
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
  const target = Math.max(rawMax * 1.15, 2);
  const rawStep = target / 2;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const stepFactor = normalized <= 1 ? 1 : normalized <= 1.5 ? 1.5 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 3 ? 3 : normalized <= 5 ? 5 : 10;
  return stepFactor * magnitude * 2;
}

type MetricKey =
  | 'cpuMillicores'
  | 'memoryBytes'
  | 'diskBytes'
  | 'networkBytesPerSec'
  | 'networkRxBytesPerSec'
  | 'networkTxBytesPerSec';
type MetricTone = 'primary' | 'success' | 'warning' | 'network' | 'networkOut';

function toneColor(tone: MetricTone): string {
  if (tone === 'success') return 'var(--success)';
  if (tone === 'warning') return 'var(--warning)';
  if (tone === 'network') return 'var(--chart-network)';
  if (tone === 'networkOut') return 'var(--chart-network-out)';
  return 'var(--primary)';
}

function buildSeriesPaths(
  values: (number | null)[],
  x: (idx: number) => number,
  y: (val: number) => number,
  bottom: number,
  includeArea: boolean,
) {
  const segments: string[] = [];
  const areaPaths: string[] = [];
  let currentPath = '';
  let coords: { x: number; y: number }[] = [];

  values.forEach((value, index) => {
    if (value === null) {
      if (currentPath) segments.push(currentPath);
      if (includeArea && coords.length >= 2) {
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
  if (includeArea && coords.length >= 2) {
    areaPaths.push(
      `M${coords[0].x},${bottom} ${coords.map(pt => `L${pt.x},${pt.y}`).join(' ')} L${coords[coords.length - 1].x},${bottom} Z`,
    );
  }
  return { segments, areaPaths };
}

type SecondarySeries = {
  metric: MetricKey;
  label: string;
  tone: MetricTone;
  currentValue: number | null;
  dashed?: boolean;
};

function MetricGraph({
  title,
  icon,
  unit,
  tone,
  history,
  metric,
  primaryLabel,
  currentValue,
  secondary,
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
  primaryLabel?: string;
  currentValue: number | null;
  secondary?: SecondarySeries;
  requestValue?: number | null;
  secondaryMeta?: string | null;
  divisor?: number;
  emptyTitle: string;
  emptyDetail: string;
}) {
  const titleId = useId();
  const gradId = useId();
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(260);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const resize = () => setWidth(Math.max(180, Math.floor(element.clientWidth)));
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const values = history.map(point => {
    const raw = point[metric];
    return raw == null ? null : raw / divisor;
  });
  const secondaryValues = secondary
    ? history.map(point => {
      const raw = point[secondary.metric];
      return raw == null ? null : raw / divisor;
    })
    : [];

  const validValues = values.filter((v): v is number => v !== null);
  const validSecondaryValues = secondaryValues.filter((v): v is number => v !== null);
  const hasAnyValid = validValues.length > 0 || validSecondaryValues.length > 0;
  const observationCount = Math.max(validValues.length, validSecondaryValues.length);

  const refValue = requestValue != null && Number.isFinite(requestValue) && requestValue > 0
    ? requestValue / divisor
    : null;

  const activePoint = hoveredIndex !== null && hoveredIndex < history.length
    && (values[hoveredIndex] !== null || (secondary && secondaryValues[hoveredIndex] !== null))
    ? {
      value: values[hoveredIndex],
      secondaryValue: secondary ? secondaryValues[hoveredIndex] : null,
      at: history[hoveredIndex].collectedAt,
    }
    : null;

  const displayValue = activePoint ? activePoint.value : (currentValue !== null ? currentValue / divisor : null);
  const displaySecondaryValue = secondary
    ? (activePoint ? activePoint.secondaryValue : (secondary.currentValue !== null ? secondary.currentValue / divisor : null))
    : null;

  const strokeVar = toneColor(tone);
  const secondaryStrokeVar = secondary ? toneColor(secondary.tone) : null;

  const formatTick = (v: number) =>
    new Intl.NumberFormat(undefined, { maximumFractionDigits: v >= 100 ? 0 : 1 }).format(v);

  const maxObserved = Math.max(...validValues, ...validSecondaryValues, refValue ?? 0, 1);
  const maximum = niceCeiling(maxObserved);
  const yTicks = [0, maximum / 2, maximum];
  const maxTickChars = Math.max(...yTicks.map(t => formatTick(t).length));

  const height = 94;
  const left = Math.max(30, maxTickChars * 7 + 10);
  const right = width - 8;
  const top = 12;
  const bottom = height - 20;

  const first = history.length ? Date.parse(history[0].collectedAt) : 0;
  const last = history.length ? Date.parse(history.at(-1)!.collectedAt) : 0;
  const singleInstant = last === first;
  const subSecond = !singleInstant && last - first < 1000;

  const x = (index: number) =>
    singleInstant
      ? (left + right) / 2
      : left + ((Date.parse(history[index].collectedAt) - first) / (last - first)) * (right - left);
  const y = (value: number) => bottom - (value / maximum) * (bottom - top);

  const primaryPaths = buildSeriesPaths(values, x, y, bottom, true);
  const secondaryPaths = secondary
    ? buildSeriesPaths(secondaryValues, x, y, bottom, false)
    : { segments: [], areaPaths: [] };

  const singleValue = validValues.length === 1 ? validValues[0] : null;
  const singleSecondaryValue = validSecondaryValues.length === 1 ? validSecondaryValues[0] : null;

  return (
    <div className={styles.graphPane}>
      <div className={styles.graphHeader}>
        <div className={styles.graphTitleRow}>
          {!secondary && hasAnyValid && <span className={styles.graphSwatch} data-tone={tone} aria-hidden="true" />}
          <h3>{title}</h3>
        </div>
        <div className={styles.graphReading}>
          {secondary ? (
            <>
              <span className={styles.seriesItem}>
                {hasAnyValid && <span className={styles.graphSwatch} data-tone={tone} aria-hidden="true" />}
                {primaryLabel && <span className={styles.seriesLabel}>{primaryLabel}</span>}
                <strong className={styles.graphValue}>
                  {displayValue !== null ? formatTick(displayValue) : '—'}
                </strong>
              </span>
              <span className={styles.seriesItem}>
                {hasAnyValid && <span className={styles.graphSwatch} data-tone={secondary.tone} aria-hidden="true" />}
                <span className={styles.seriesLabel}>{secondary.label}</span>
                <strong className={styles.graphValue}>
                  {displaySecondaryValue !== null ? formatTick(displaySecondaryValue) : '—'}
                  {(displayValue !== null || displaySecondaryValue !== null) && (
                    <span className={styles.graphUnit}>{unit}</span>
                  )}
                </strong>
              </span>
            </>
          ) : (
            <>
              <strong className={styles.graphValue}>
                {displayValue !== null ? formatTick(displayValue) : '—'}
                {displayValue !== null && <span className={styles.graphUnit}>{unit}</span>}
              </strong>
              {activePoint ? (
                <span className={styles.graphMeta}>{formatUtcTime(activePoint.at, subSecond)} UTC</span>
              ) : refValue !== null ? (
                <span className={styles.graphMeta}>/ {formatTick(refValue)} req</span>
              ) : secondaryMeta ? (
                <span className={styles.graphMeta}>{secondaryMeta}</span>
              ) : null}
            </>
          )}
        </div>
      </div>

      <div ref={frame} className={styles.chartFrame}>
        {!hasAnyValid ? (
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
              {secondary
                ? `${title}: ${primaryLabel ?? 'In'} ${displayValue !== null ? formatTick(displayValue) : '—'} ${unit}, ${secondary.label} ${displaySecondaryValue !== null ? formatTick(displaySecondaryValue) : '—'} ${unit}; ${observationCount} observation${observationCount === 1 ? '' : 's'}`
                : `${title}: ${displayValue !== null ? `${formatTick(displayValue)} ${unit}` : 'no data'}; ${observationCount} observation${observationCount === 1 ? '' : 's'}`}
            </title>
            <defs>
              <linearGradient id={gradId} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0%" stopColor={strokeVar} stopOpacity={secondary ? '0.16' : '0.24'} />
                <stop offset="100%" stopColor={strokeVar} stopOpacity="0.01" />
              </linearGradient>
            </defs>

            {yTicks.map((tick, step) => {
              const py = y(tick);
              return (
                <g key={step}>
                  <line x1={left} x2={right} y1={py} y2={py} className={styles.chartGrid} />
                  <text x={left - 6} y={py + 3.5} textAnchor="end" className={styles.chartLabel}>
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
            {singleSecondaryValue !== null && singleInstant && secondaryStrokeVar && (
              <line
                x1={left}
                x2={right}
                y1={y(singleSecondaryValue)}
                y2={y(singleSecondaryValue)}
                stroke={secondaryStrokeVar}
                strokeOpacity="0.4"
                strokeWidth="1.25"
                strokeDasharray="3 3"
              />
            )}

            {primaryPaths.areaPaths.map((area, idx) => (
              <path key={`area-${idx}`} d={area} fill={`url(#${gradId})`} />
            ))}
            {primaryPaths.segments.map((seg, idx) => (
              <path key={`line-${idx}`} d={seg} fill="none" stroke={strokeVar} className={styles.chartLine} />
            ))}
            {secondary && secondaryStrokeVar && secondaryPaths.segments.map((seg, idx) => (
              <path
                key={`sec-line-${idx}`}
                d={seg}
                fill="none"
                stroke={secondaryStrokeVar}
                className={secondary.dashed ? styles.chartLineDashed : styles.chartLine}
              />
            ))}

            {values.map((value, idx) =>
              value === null ? null : (
                <circle
                  key={`${history[idx].collectedAt}-${idx}`}
                  cx={x(idx)}
                  cy={y(value)}
                  r={hoveredIndex === idx ? 4.5 : values.length > 10 ? 2.25 : 3}
                  fill={strokeVar}
                  className={styles.chartDot}
                  onMouseEnter={() => setHoveredIndex(idx)}
                >
                  <title>
                    {secondary
                      ? `${formatUtcTime(history[idx].collectedAt, subSecond)} UTC — ${primaryLabel ?? 'In'}: ${formatTick(value)} ${unit}${secondaryValues[idx] != null ? `, ${secondary.label}: ${formatTick(secondaryValues[idx]!)} ${unit}` : ''}`
                      : `${formatUtcTime(history[idx].collectedAt, subSecond)} UTC: ${formatTick(value)} ${unit}`}
                  </title>
                </circle>
              ),
            )}
            {secondary && secondaryStrokeVar && secondaryValues.map((value, idx) =>
              value === null ? null : (
                <circle
                  key={`sec-${history[idx].collectedAt}-${idx}`}
                  cx={x(idx)}
                  cy={y(value)}
                  r={hoveredIndex === idx ? 4.5 : secondaryValues.length > 10 ? 2.25 : 3}
                  fill={secondaryStrokeVar}
                  className={styles.chartDot}
                  onMouseEnter={() => setHoveredIndex(idx)}
                >
                  <title>
                    {formatUtcTime(history[idx].collectedAt, subSecond)} UTC — {secondary.label}: {formatTick(value)} {unit}{values[idx] != null ? `, ${primaryLabel ?? 'In'}: ${formatTick(values[idx]!)} ${unit}` : ''}
                  </title>
                </circle>
              ),
            )}

            <text
              x={singleInstant ? (left + right) / 2 : left}
              y={height - 4}
              textAnchor={singleInstant ? 'middle' : 'start'}
              className={styles.chartLabel}
            >
              {formatUtcTime(history[0].collectedAt, subSecond)} UTC
            </text>
            {!singleInstant && (
              <text x={right} y={height - 4} textAnchor="end" className={styles.chartLabel}>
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
  const { scopedSystems: targets, projects, selectedProject, loading: targetsLoading } = useSystemScope();
  const { checks, inspect } = useConnectionChecks();

  const [selectedServiceId, setSelectedServiceId] = useState<string>('all');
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

  const onlyUnconfigured = Boolean(
    aggregate && aggregate.connectedServices === 0 && aggregate.unconfiguredServices > 0 && aggregate.pendingServices === 0,
  );

  useEffect(() => {
    if (monitoredTargets.length === 0 || onlyUnconfigured) return;
    const poll = () => {
      if (document.visibilityState === 'visible') void refreshAll();
    };
    const timer = window.setInterval(poll, POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void refreshAll();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [monitoredTargets.length, onlyUnconfigured, refreshAll]);

  const anyPending = monitoredTargets.some(target => checks[target.id]?.pending);
  const stale = Boolean(aggregate?.collectedAt && now - Date.parse(aggregate.collectedAt) > STALE_MS);
  const capped = selectedServiceId === 'all' && activeTargets.length > MAX_AUTO_INSPECT;

  const hasUnavailable = Boolean(aggregate && aggregate.unavailableServices > 0);
  const hasBusy = Boolean(aggregate && aggregate.busyServices > 0);

  const coverageBadge = (() => {
    if (activeTargets.length === 0) return null;
    if (anyPending && !aggregate?.collectedAt) return { tone: 'info' as const, label: 'Sampling…' };
    if (onlyUnconfigured) return { tone: 'warning' as const, label: 'Not connected' };
    if (hasBusy && !hasUnavailable) {
      return {
        tone: 'warning' as const,
        label: aggregate?.collectedAt ? 'Platform busy · last sample' : 'Platform busy',
      };
    }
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
      ? 'Connect a project or service cluster to stream live CPU and memory usage.'
      : hasUnavailable
        ? 'One or more connected services could not report valid pod metrics.'
        : 'Waiting for the next live cluster sample…';

  const telemetryEmptyTitle = anyPending
    ? 'Sampling Prometheus telemetry…'
    : onlyUnconfigured || aggregate?.telemetryState === 'NOT_CONFIGURED'
      ? 'Requires Prometheus'
      : aggregate?.telemetryState === 'NO_DATA'
        ? 'No container data yet'
        : 'Prometheus unavailable';

  const telemetryEmptyDetail = anyPending
    ? 'Querying container network metrics from Prometheus.'
    : onlyUnconfigured || aggregate?.telemetryState === 'NOT_CONFIGURED'
      ? 'Add a Prometheus URL in connection settings to monitor network I/O.'
      : aggregate?.telemetryState === 'NO_DATA'
        ? 'Prometheus is connected, but container network metrics are not available for these pods yet.'
        : 'Check Prometheus connection settings for this service.';

  const maxNetBytes = Math.max(
    aggregate?.networkRxBytesPerSec ?? 0,
    aggregate?.networkTxBytesPerSec ?? 0,
    ...history.map(p => Math.max(p.networkRxBytesPerSec ?? 0, p.networkTxBytesPerSec ?? 0)),
  );
  const netInMiB = maxNetBytes >= 1048576;
  const netDivisor = netInMiB ? 1048576 : 1024;
  const netUnit = netInMiB ? 'MiB/s' : 'KiB/s';

  const hasAnyLiveSample = Boolean(
    aggregate?.cpuMillicores != null
    || aggregate?.memoryBytes != null
    || aggregate?.networkRxBytesPerSec != null
    || aggregate?.networkTxBytesPerSec != null
    || history.some(p =>
      p.cpuMillicores != null
      || p.memoryBytes != null
      || p.networkRxBytesPerSec != null
      || p.networkTxBytesPerSec != null),
  );

  const addServiceHref = selectedProject
    ? `/targets/detail/?new=1&project=${encodeURIComponent(selectedProject.namespace)}`
    : '/targets/detail/?new=1';

  const clusterConnected = selectedProject ? selectedProject.hasClusterConnection : projects.some(project => project.hasClusterConnection);
  const connectHref = selectedProject ? `/projects/?wizard=1&project=${encodeURIComponent(selectedProject.namespace)}` : '/projects/?wizard=1';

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
        </div>

        {(coverageBadge || aggregate?.totalPods != null || onlyUnconfigured || hasUnavailable) && (
          <div className={styles.headControls}>
            {aggregate?.totalPods != null && (
              <span className={styles.podsPill} title="Ready pods / total pods">
                Pods <strong>{aggregate.readyPods}/{aggregate.totalPods}</strong>
              </span>
            )}
            {coverageBadge && <StatusBadge tone={coverageBadge.tone}>{coverageBadge.label}</StatusBadge>}
            {(onlyUnconfigured || hasUnavailable) && (
              <Link className={styles.headLink} href={settingsHref}>
                <span>{onlyUnconfigured ? 'Connect' : 'Inspect'}</span>
                <Icon name="arrow" width={12} height={12} />
              </Link>
            )}
          </div>
        )}
      </div>

      {targetsLoading && activeTargets.length === 0 ? (
        <div className={styles.compactStatusRow} role="status">
          <div className={styles.emptyText}>
            <strong>Checking cluster telemetry…</strong>
            <p>Loading services and connection status.</p>
          </div>
        </div>
      ) : activeTargets.length === 0 ? (
        <div className={styles.emptyPanel}>
          <div className={styles.emptyText}>
            <strong>{selectedProject ? `No services in ${selectedProject.name}` : 'No services registered yet'}</strong>
            <p>{clusterConnected ? 'Add a service to see live container CPU, memory, and network usage.' : 'Connect your cluster to see live container CPU, memory, and network usage.'}</p>
          </div>
          <Link className={styles.actionLink} href={clusterConnected ? addServiceHref : connectHref}>
            <Icon name={clusterConnected ? 'plus' : 'activity'} width={14} height={14} />
            <span>{clusterConnected ? 'Add service' : 'Connect cluster'}</span>
          </Link>
        </div>
      ) : !hasAnyLiveSample ? (
        <div className={styles.compactStatusRow}>
          <div className={styles.emptyText}>
            <strong>{coreEmptyTitle}</strong>
            <p>{coreEmptyDetail}</p>
          </div>
          <div className={styles.compactStatusActions}>
            <button
              type="button"
              className={styles.refreshBtn}
              disabled={anyPending}
              onClick={() => void refreshAll()}
            >
              <Icon name="refresh" width={13} height={13} />
              <span>{anyPending ? 'Checking…' : 'Refresh'}</span>
            </button>
            <Link className={styles.headLink} href={settingsHref}>
              <span>{onlyUnconfigured ? 'Connect cluster' : 'Connection settings'}</span>
              <Icon name="arrow" width={12} height={12} />
            </Link>
          </div>
        </div>
      ) : (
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
            title="Network I/O"
            icon="activity"
            unit={netUnit}
            tone="network"
            history={history}
            metric="networkRxBytesPerSec"
            primaryLabel="In"
            currentValue={aggregate?.networkRxBytesPerSec ?? null}
            secondary={{
              metric: 'networkTxBytesPerSec',
              label: 'Out',
              tone: 'networkOut',
              currentValue: aggregate?.networkTxBytesPerSec ?? null,
              dashed: true,
            }}
            divisor={netDivisor}
            emptyTitle={telemetryEmptyTitle}
            emptyDetail={telemetryEmptyDetail}
          />
        </div>
      )}
    </section>
  );
}
