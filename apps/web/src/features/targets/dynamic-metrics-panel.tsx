'use client';

import Link from 'next/link';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { StatusBadge } from '../../components/console-ui';
import { Button, Notice } from '../../components/form-controls';
import formStyles from '../../components/form-controls.module.css';
import { Icon } from '../../components/icon';
import { ApiError, api, mutate } from '../../lib/api';
import { formatUtcDateTime } from '../../lib/format';
import { cleanUserMessage } from '../../lib/user-errors';
import type {
  CatalogMetric,
  MetricCatalog,
  MetricSeriesPoint,
  MetricSeriesResponse,
} from './connection-types';
import styles from './dynamic-metrics.module.css';

type WorkspaceTab = 'ALL' | 'APPLICATION' | 'RESOURCES' | 'K6';
type TimeRange = '15m' | '1h' | '6h' | '24h';

const RANGES: TimeRange[] = ['15m', '1h', '6h', '24h'];

const TABS: { id: WorkspaceTab; label: string }[] = [
  { id: 'ALL', label: 'All' },
  { id: 'APPLICATION', label: 'Application' },
  { id: 'RESOURCES', label: 'Resources' },
  { id: 'K6', label: 'k6 Runs' },
];

// Static Deployment/Pod snapshot KPIs already displayed in the top summary cards and Pods table.
const KPI_DUPLICATE_IDS = new Set([
  'k8s:ready_replicas',
  'k8s:desired_replicas',
  'k8s:ready_pods',
  'k8s:pod_restarts',
]);

function metricTab(item: CatalogMetric): Exclude<WorkspaceTab, 'ALL'> {
  if (item.source === 'K6_RESULTS') return 'K6';
  if (item.source === 'PROMETHEUS_APPLICATION') return 'APPLICATION';
  return 'RESOURCES';
}

function statusTone(status: string): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'AVAILABLE') return 'success';
  if (status === 'NO_DATA' || status === 'STALE' || status === 'NOT_CONFIGURED' || status === 'SCOPE_UNAVAILABLE') return 'warning';
  if (status === 'FORBIDDEN' || status === 'UNAVAILABLE' || status === 'INVALID_RESPONSE') return 'danger';
  return 'neutral';
}

function statusLabel(status: string, reasonCode?: string | null): string {
  switch (status) {
    case 'AVAILABLE': return 'Live';
    case 'SCOPE_UNAVAILABLE': return reasonCode === 'SERVICE_SCOPE_ONLY' ? 'Service scope only' : 'Scope limited';
    case 'NO_DATA': return reasonCode === 'CADVISOR_METRICS_MISSING' ? 'Collector missing' : 'No data';
    case 'STALE': return 'Stale';
    case 'NOT_CONFIGURED': return 'Not configured';
    case 'FORBIDDEN': return 'Access denied';
    case 'INVALID_RESPONSE': return 'Invalid data';
    default: return 'Unavailable';
  }
}

function formatScopeLabel(scope: string): string {
  switch (scope.toUpperCase()) {
    case 'SERVICE': return 'Service';
    case 'CONTAINER': return 'Container';
    case 'POD': return 'Pod';
    case 'DEPLOYMENT': return 'Deployment';
    case 'RUN': return 'Saved run';
    default: return scope;
  }
}

function formatNumber(value: number): string {
  if (value === 0) return '0';
  const abs = Math.abs(value);
  const maxFrac = abs >= 100 ? 1 : abs >= 1 ? 2 : 4;
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: maxFrac }).format(value);
}

function formatValueWithUnit(value: number | null | undefined, unit: string): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'Unavailable';
  if (unit === 'bytes' && Math.abs(value) >= 1048576) {
    return `${formatNumber(value / 1048576)} MiB`;
  }
  if (unit === 'bytes' && Math.abs(value) >= 1024) {
    return `${formatNumber(value / 1024)} KiB`;
  }
  const formatted = formatNumber(value);
  if (!unit) return formatted;
  if (unit === '%') return `${formatted}%`;
  if (unit === 'pods') return `${formatted} ${value === 1 ? 'pod' : 'pods'}`;
  if (unit === 'restarts') return `${formatted} ${value === 1 ? 'restart' : 'restarts'}`;
  return `${formatted} ${unit}`;
}

function formatShortUtc(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleTimeString([], {
    timeZone: 'UTC',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function formatRowMeta(item: CatalogMetric): string {
  if (item.source === 'K6_RESULTS') {
    return item.lastSampleAt ? `Last run · ${formatShortUtc(item.lastSampleAt)} UTC` : 'Saved k6 run';
  }
  if (item.scope.toUpperCase() === 'SERVICE') {
    const raw = item.serviceBinding || item.scopeDetail.replace(/^Service\s*\(|\)$/g, '');
    const shortSvc = raw.includes('/') ? raw.slice(raw.indexOf('/') + 1) : raw;
    return `Service · ${shortSvc}`;
  }
  return `${item.sourceLabel} · ${formatScopeLabel(item.scope)}`;
}

function isOptionalUnavailable(item: CatalogMetric): boolean {
  return item.status === 'NO_DATA' || item.status === 'NOT_CONFIGURED';
}

function HistoricalSeriesChart({
  series,
  onClearPodFilter,
}: {
  series: MetricSeriesResponse;
  onClearPodFilter?: () => void;
}) {
  const titleId = useId();
  const gradId = useId();
  const frameRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(560);
  const [activeIdx, setActiveIdx] = useState<number | null>(null);

  useEffect(() => {
    setActiveIdx(null);
  }, [series.metricId, series.range, series.collectedAt]);

  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const measure = () => setWidth(Math.max(260, Math.floor(el.clientWidth)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const validIndices = useMemo(() => {
    const out: number[] = [];
    series.points.forEach((pt, idx) => {
      if (pt.value !== null && Number.isFinite(pt.value)) out.push(idx);
    });
    return out;
  }, [series.points]);

  if (validIndices.length === 0) {
    const isServiceScopeOnly = series.status === 'SCOPE_UNAVAILABLE' || series.reasonCode === 'SERVICE_SCOPE_ONLY';
    return (
      <div className={styles.guidanceBox}>
        <strong>
          {isServiceScopeOnly
            ? 'Service-scoped telemetry cannot be filtered to one Pod'
            : `No historical samples in the last ${series.range}`}
        </strong>
        <p>{cleanUserMessage(series.statusReason || 'No numeric data points were returned for this metric and time range.')}</p>
        {isServiceScopeOnly && onClearPodFilter && (
          <div className={styles.guidanceActions}>
            <Button variant="secondary" onClick={onClearPodFilter}>Show all owned Pods</Button>
          </div>
        )}
      </div>
    );
  }

  const height = 210;
  const values = validIndices.map(i => series.points[i].value as number);
  const rawMax = Math.max(...values, 0);
  const ceiling = rawMax === 0 ? 1 : rawMax * 1.15;
  const ticks = [0, ceiling / 2, ceiling];
  const left = 54;
  const right = width - 14;
  const top = 16;
  const bottom = height - 30;

  const startMs = Date.parse(series.points[0].timestamp);
  const endMs = Date.parse(series.points.at(-1)!.timestamp);
  const span = Math.max(1, endMs - startMs);
  const single = series.points.length === 1 || endMs === startMs;

  const x = (iso: string) => single ? (left + right) / 2 : left + ((Date.parse(iso) - startMs) / span) * (right - left);
  const y = (val: number) => bottom - (Math.max(0, val) / ceiling) * (bottom - top);

  const segments: string[] = [];
  const areas: string[] = [];
  let currentPath = '';
  let coords: { x: number; y: number }[] = [];

  series.points.forEach((pt: MetricSeriesPoint) => {
    if (pt.value === null || !Number.isFinite(pt.value)) {
      if (currentPath) segments.push(currentPath);
      if (coords.length >= 2) {
        areas.push(`M${coords[0].x},${bottom} ${coords.map(c => `L${c.x},${c.y}`).join(' ')} L${coords.at(-1)!.x},${bottom} Z`);
      }
      currentPath = '';
      coords = [];
    } else {
      const px = x(pt.timestamp);
      const py = y(pt.value);
      currentPath += `${currentPath ? ' L' : 'M'}${px},${py}`;
      coords.push({ x: px, y: py });
    }
  });
  if (currentPath) segments.push(currentPath);
  if (coords.length >= 2) {
    areas.push(`M${coords[0].x},${bottom} ${coords.map(c => `L${c.x},${c.y}`).join(' ')} L${coords.at(-1)!.x},${bottom} Z`);
  }

  const activePoint = activeIdx !== null && activeIdx < series.points.length && series.points[activeIdx].value !== null
    ? series.points[activeIdx]
    : null;

  function handleChartKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (validIndices.length === 0) return;
    const pos = activeIdx === null ? validIndices.length - 1 : validIndices.indexOf(activeIdx);
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      const next = pos <= 0 ? validIndices[0] : validIndices[pos - 1];
      setActiveIdx(next);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      const next = pos < 0 || pos >= validIndices.length - 1 ? validIndices[validIndices.length - 1] : validIndices[pos + 1];
      setActiveIdx(next);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveIdx(validIndices[0]);
    } else if (event.key === 'End') {
      event.preventDefault();
      setActiveIdx(validIndices[validIndices.length - 1]);
    } else if (event.key === 'Escape') {
      setActiveIdx(null);
    }
  }

  return (
    <div
      ref={frameRef}
      className={styles.chartFrame}
      tabIndex={0}
      role="region"
      aria-label={`${series.displayName} chart. Use left and right arrow keys to inspect ${validIndices.length} samples.`}
      onKeyDown={handleChartKeyDown}
      onBlur={() => setActiveIdx(null)}
    >
      <div className={styles.chartReadout} aria-live="polite">
        {activePoint ? (
          <span>
            <strong>{formatValueWithUnit(activePoint.value, series.unit)}</strong>
            {' · '}
            <time dateTime={activePoint.timestamp}>{formatShortUtc(activePoint.timestamp)} UTC</time>
          </span>
        ) : (
          <span>
            {validIndices.length} {validIndices.length === 1 ? 'sample' : 'samples'} · {series.stepSeconds}s step · last {series.range}
          </span>
        )}
        <span className={styles.chartHint}>Hover or ←/→ to scrub</span>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-labelledby={titleId}
        onMouseLeave={() => setActiveIdx(null)}
      >
        <title id={titleId}>
          {series.displayName} over the last {series.range} ({validIndices.length} samples)
        </title>
        <defs>
          <linearGradient id={gradId} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="var(--primary)" stopOpacity="0.22" />
            <stop offset="100%" stopColor="var(--primary)" stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {ticks.map((tick, idx) => {
          const py = y(tick);
          return (
            <g key={idx}>
              <line x1={left} x2={right} y1={py} y2={py} className={styles.chartGrid} />
              <text x={left - 8} y={py + 4} textAnchor="end" className={styles.chartLabel}>
                {formatNumber(tick)}
              </text>
            </g>
          );
        })}

        {areas.map((d, idx) => <path key={`area-${idx}`} d={d} fill={`url(#${gradId})`} />)}
        {segments.map((d, idx) => <path key={`seg-${idx}`} d={d} className={styles.chartLine} />)}

        {activePoint && (
          <line
            x1={x(activePoint.timestamp)}
            x2={x(activePoint.timestamp)}
            y1={top}
            y2={bottom}
            className={styles.chartCrosshair}
          />
        )}

        {series.points.map((pt, idx) =>
          pt.value === null || !Number.isFinite(pt.value) ? null : (
            <g key={`${pt.timestamp}-${idx}`}>
              <circle
                cx={x(pt.timestamp)}
                cy={y(pt.value)}
                r={activeIdx === idx ? 5 : series.points.length > 35 ? 2.5 : 3.5}
                className={styles.chartDot}
              />
              <circle
                cx={x(pt.timestamp)}
                cy={y(pt.value)}
                r={12}
                className={styles.chartHit}
                onMouseEnter={() => setActiveIdx(idx)}
              >
                <title>{`${formatShortUtc(pt.timestamp)} UTC: ${formatValueWithUnit(pt.value, series.unit)}`}</title>
              </circle>
            </g>
          ),
        )}

        <text x={single ? (left + right) / 2 : left} y={height - 8} textAnchor={single ? 'middle' : 'start'} className={styles.chartLabel}>
          {formatShortUtc(series.points[0].timestamp)} UTC
        </text>
        {!single && (
          <text x={right} y={height - 8} textAnchor="end" className={styles.chartLabel}>
            {formatShortUtc(series.points.at(-1)!.timestamp)} UTC
          </text>
        )}
      </svg>
    </div>
  );
}

export function DynamicMetricsPanel({
  targetId,
  targetRevision,
  connectionRevision,
  refreshTrigger,
}: {
  targetId: string;
  targetRevision?: number;
  connectionRevision: number;
  refreshTrigger: number;
}) {
  const [catalog, setCatalog] = useState<MetricCatalog | null>(null);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const [busyNote, setBusyNote] = useState('');
  const [bindingChoice, setBindingChoice] = useState('');
  const [bindingBusy, setBindingBusy] = useState(false);
  const [bindingRevision, setBindingRevision] = useState(targetRevision ?? 0);
  const [copiedId, setCopiedId] = useState('');

  const [tab, setTab] = useState<WorkspaceTab>('ALL');
  const [search, setSearch] = useState('');
  const [selectedPod, setSelectedPod] = useState('');
  const [selectedMetricId, setSelectedMetricId] = useState<string>('k8s:cpu_usage_millicores');
  const [range, setRange] = useState<TimeRange>('15m');

  const [series, setSeries] = useState<MetricSeriesResponse | null>(null);
  const [loadingSeries, setLoadingSeries] = useState(false);
  const [seriesError, setSeriesError] = useState('');

  const catalogTicketRef = useRef(0);
  const seriesTicketRef = useRef(0);
  const backoffUntilRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (targetRevision) setBindingRevision(targetRevision);
  }, [targetRevision]);

  // Reset scope state cleanly when switching services so stale data never bleeds across targets.
  useEffect(() => {
    setCatalog(null);
    setSeries(null);
    setTab('ALL');
    setSearch('');
    setSelectedPod('');
    setSelectedMetricId('k8s:cpu_usage_millicores');
    setCatalogError('');
    setSeriesError('');
    setBusyNote('');
    setBindingChoice('');
    setCopiedId('');
    backoffUntilRef.current = 0;
  }, [targetId]);

  // Press '/' outside form fields to jump straight into metric search.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
      const active = document.activeElement as HTMLElement | null;
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable)) {
        return;
      }
      if (searchInputRef.current) {
        event.preventDefault();
        searchInputRef.current.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const loadCatalog = useCallback(async (forceRefresh: boolean, signal?: AbortSignal) => {
    if (!connectionRevision) return;
    if (!forceRefresh && Date.now() < backoffUntilRef.current) return;
    const ticket = ++catalogTicketRef.current;
    setLoadingCatalog(true);
    setCatalogError('');
    try {
      const qs = new URLSearchParams();
      if (selectedPod) qs.set('pod', selectedPod);
      if (forceRefresh) qs.set('refresh', 'true');
      const queryStr = qs.toString();
      const result = await api<MetricCatalog>(
        `/api/integrations/targets/${encodeURIComponent(targetId)}/metrics/catalog${queryStr ? `?${queryStr}` : ''}`,
        { signal },
      );
      if (catalogTicketRef.current !== ticket || signal?.aborted) return;
      if (result.targetId !== targetId) return;
      setCatalog(result);
      setBusyNote('');
      backoffUntilRef.current = 0;
    } catch (reason) {
      if (catalogTicketRef.current !== ticket || signal?.aborted) return;
      if (reason instanceof ApiError && (reason.status === 429 || reason.code === 'INSPECTION_BUSY')) {
        const waitSec = reason.retryAfterSeconds ?? 5;
        backoffUntilRef.current = Date.now() + waitSec * 1000;
        setBusyNote(`Metrics discovery is busy; retaining last valid catalog (retrying after ${waitSec}s).`);
      } else {
        setCatalogError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Could not discover metrics.');
      }
    } finally {
      if (catalogTicketRef.current === ticket && !signal?.aborted) setLoadingCatalog(false);
    }
  }, [targetId, connectionRevision, selectedPod]);

  useEffect(() => {
    if (!connectionRevision) return;
    const controller = new AbortController();
    void loadCatalog(refreshTrigger > 0, controller.signal);
    return () => {
      catalogTicketRef.current++;
      controller.abort();
    };
  }, [connectionRevision, refreshTrigger, loadCatalog]);

  // Exclude static K8s snapshot duplicates already summarized in the 4-card top KPI strip & Pods table.
  const workspaceMetrics = useMemo(
    () => (catalog?.metrics ?? []).filter(item => !KPI_DUPLICATE_IDS.has(item.id)),
    [catalog],
  );

  const filteredMetrics = useMemo(() => {
    const q = search.trim().toLowerCase();
    return workspaceMetrics.filter(item => {
      if (tab !== 'ALL' && metricTab(item) !== tab) return false;
      if (!q) return true;
      return `${item.displayName} ${item.name} ${item.sourceLabel} ${item.unit} ${item.scopeDetail} ${item.serviceBinding ?? ''}`
        .toLowerCase()
        .includes(q);
    });
  }, [workspaceMetrics, tab, search]);

  const { primaryMetrics, optionalUnavailable } = useMemo(() => {
    const searching = search.trim().length > 0;
    const primary: CatalogMetric[] = [];
    const optional: CatalogMetric[] = [];
    for (const item of filteredMetrics) {
      if (!searching && isOptionalUnavailable(item)) {
        optional.push(item);
      } else {
        primary.push(item);
      }
    }
    if (primary.length === 0 && optional.length > 0) {
      return { primaryMetrics: optional, optionalUnavailable: [] as CatalogMetric[] };
    }
    return { primaryMetrics: primary, optionalUnavailable: optional };
  }, [filteredMetrics, search]);

  const groupedPrimary = useMemo(() => {
    const app = primaryMetrics.filter(m => metricTab(m) === 'APPLICATION');
    const res = primaryMetrics.filter(m => metricTab(m) === 'RESOURCES');
    const k6 = primaryMetrics.filter(m => metricTab(m) === 'K6');
    const groups: { id: string; label: string; items: CatalogMetric[] }[] = [];
    if (app.length > 0) groups.push({ id: 'app', label: 'Application & Service', items: app });
    if (res.length > 0) groups.push({ id: 'res', label: 'Container & Pod Resources', items: res });
    if (k6.length > 0) groups.push({ id: 'k6', label: 'Last k6 Run', items: k6 });
    return groups;
  }, [primaryMetrics]);

  // Resolve selection from filteredMetrics FIRST so switching tabs/search immediately syncs the chart.
  const selectedMetric: CatalogMetric | undefined = useMemo(() => {
    return filteredMetrics.find(m => m.id === selectedMetricId)
      ?? primaryMetrics[0]
      ?? filteredMetrics[0];
  }, [filteredMetrics, primaryMetrics, selectedMetricId]);

  useEffect(() => {
    if (!connectionRevision || !selectedMetric || !selectedMetric.queryableHistory) {
      setSeries(null);
      setSeriesError('');
      return;
    }
    const ticket = ++seriesTicketRef.current;
    const controller = new AbortController();
    setLoadingSeries(true);
    setSeriesError('');
    const qs = new URLSearchParams({ metricId: selectedMetric.id, range });
    if (selectedPod) qs.set('pod', selectedPod);
    void api<MetricSeriesResponse>(
      `/api/integrations/targets/${encodeURIComponent(targetId)}/metrics/query?${qs.toString()}`,
      { signal: controller.signal },
    )
      .then(data => {
        if (seriesTicketRef.current !== ticket || controller.signal.aborted) return;
        if (data.targetId !== targetId) return;
        setSeries(data);
      })
      .catch(reason => {
        if (seriesTicketRef.current !== ticket || controller.signal.aborted) return;
        setSeriesError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Could not query metric history.');
      })
      .finally(() => {
        if (seriesTicketRef.current === ticket && !controller.signal.aborted) setLoadingSeries(false);
      });
    return () => {
      seriesTicketRef.current++;
      controller.abort();
    };
  }, [targetId, connectionRevision, selectedMetric?.id, selectedMetric?.queryableHistory, range, selectedPod, refreshTrigger]);

  useEffect(() => {
    const candidates = catalog?.serviceBinding?.candidates ?? [];
    if (candidates.length > 0 && !bindingChoice) {
      setBindingChoice(catalog?.serviceBinding?.serviceName || candidates[0].serviceName);
    }
  }, [catalog?.serviceBinding, bindingChoice]);

  async function saveServiceBinding(serviceName: string) {
    if (!serviceName || !bindingRevision || bindingBusy) return;
    setBindingBusy(true);
    setCatalogError('');
    try {
      const result = await mutate<{ target: { revision: number } }>(
        `/api/integrations/targets/${encodeURIComponent(targetId)}/metrics/service-binding`,
        'PUT',
        { targetRevision: bindingRevision, serviceName },
      );
      if (result.target?.revision) setBindingRevision(result.target.revision);
      window.dispatchEvent(new Event('loadpilot:targets-changed'));
      await loadCatalog(true);
    } catch (reason) {
      setCatalogError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Could not bind monitoring Service.');
    } finally {
      setBindingBusy(false);
    }
  }

  async function copyMetricName(name: string) {
    try {
      await navigator.clipboard.writeText(name);
      setCopiedId(name);
      window.setTimeout(() => setCopiedId(prev => prev === name ? '' : prev), 1500);
    } catch {
      // Clipboard unavailable in restricted browser contexts.
    }
  }

  if (!connectionRevision) return null;

  const tabCount = (t: WorkspaceTab) =>
    t === 'ALL' ? workspaceMetrics.length : workspaceMetrics.filter(m => metricTab(m) === t).length;
  const liveCount = workspaceMetrics.filter(m => m.status === 'AVAILABLE').length;
  const missingCadvisorCount = optionalUnavailable.filter(m => m.reasonCode === 'CADVISOR_METRICS_MISSING').length;
  const hasActiveFilters = tab !== 'ALL' || search.trim().length > 0 || selectedPod.length > 0;

  function renderMetricRow(item: CatalogMetric) {
    const isSelected = selectedMetric?.id === item.id;
    const isWarningValue = item.id === 'k6:http_error_rate_pct' && item.latestValue !== null && item.latestValue > 0;
    const showExceptionBadge = item.status !== 'AVAILABLE';
    return (
      <li key={item.id}>
        <button
          type="button"
          className={styles.metricRow}
          data-selected={isSelected || undefined}
          data-unavailable={showExceptionBadge || undefined}
          aria-pressed={isSelected}
          onClick={() => setSelectedMetricId(item.id)}
        >
          <span className={styles.rowMain}>
            <span className={styles.rowTitle} title={item.displayName}>{item.displayName}</span>
            <span className={styles.rowMeta}>
              <span>{formatRowMeta(item)}</span>
              {showExceptionBadge && (
                <span className={styles.rowStatusTag} data-tone={statusTone(item.status)}>
                  {statusLabel(item.status, item.reasonCode)}
                </span>
              )}
            </span>
          </span>
          <span
            className={styles.rowValue}
            data-empty={item.latestValue === null || undefined}
            data-alert={isWarningValue ? 'warning' : undefined}
          >
            {formatValueWithUnit(item.latestValue, item.unit)}
          </span>
        </button>
      </li>
    );
  }

  return (
    <section className={styles.panel} aria-labelledby="dynamic-metrics-title">
      <div className={styles.header}>
        <div className={styles.titleBlock}>
          <div className={styles.titleRow}>
            <h2 id="dynamic-metrics-title">Discovered metrics</h2>
            {catalog && (
              <span className={styles.metaSummary}>
                {liveCount} of {workspaceMetrics.length} active
                {catalog.serviceBinding?.status === 'VERIFIED' && catalog.serviceBinding.serviceName
                  ? ` · Service ${catalog.namespace}/${catalog.serviceBinding.serviceName}`
                  : ''}
              </span>
            )}
          </div>
        </div>
        <div className={styles.headerControls}>
          {catalog && catalog.pods.length > 0 && (
            <label>
              <span className={styles.srOnly}>Filter metrics by Pod</span>
              <select
                className={styles.podSelect}
                aria-label="Filter metrics by Pod"
                value={selectedPod}
                onChange={event => setSelectedPod(event.target.value)}
              >
                <option value="">All owned Pods ({catalog.pods.length})</option>
                {catalog.pods.map(pod => (
                  <option key={pod} value={pod}>{pod}</option>
                ))}
              </select>
            </label>
          )}
          <Button variant="secondary" busy={loadingCatalog} onClick={() => void loadCatalog(true)}>
            <Icon name="refresh" width={13} height={13} />Discover metrics
          </Button>
        </div>
      </div>

      {busyNote && <Notice title="Metrics catalog busy" tone="warning">{busyNote}</Notice>}
      {catalogError && <Notice title="Could not load metric catalog" tone="error">{catalogError}</Notice>}

      {catalog?.warnings && catalog.warnings.length > 0 && (
        <Notice title={catalog.truncated ? 'Metric catalog truncated' : 'Monitoring notice'} tone="warning">
          {catalog.warnings.join(' · ')}
        </Notice>
      )}

      {catalog?.serviceBinding && (catalog.serviceBinding.status === 'AMBIGUOUS' || catalog.serviceBinding.status === 'UID_CHANGED') && (
        <div className={styles.bindingBar} role="region" aria-label="Kubernetes Service binding verification">
          <div className={styles.bindingText}>
            <strong>
              {catalog.serviceBinding.status === 'UID_CHANGED'
                ? 'Kubernetes Service identity changed'
                : 'Select monitoring Kubernetes Service'}
            </strong>
            <p>{cleanUserMessage(catalog.serviceBinding.message)}</p>
          </div>
          {catalog.serviceBinding.candidates.length > 0 && bindingRevision > 0 && (
            <div className={styles.bindingControls}>
              <label>
                <span className={styles.srOnly}>Verified Kubernetes Service</span>
                <select
                  className={styles.podSelect}
                  aria-label="Verified Kubernetes Service"
                  value={bindingChoice}
                  onChange={event => setBindingChoice(event.target.value)}
                >
                  {catalog.serviceBinding.candidates.map(cand => (
                    <option key={cand.serviceUid} value={cand.serviceName}>{cand.serviceName}</option>
                  ))}
                </select>
              </label>
              <Button variant="secondary" busy={bindingBusy} onClick={() => void saveServiceBinding(bindingChoice)}>
                {catalog.serviceBinding.status === 'UID_CHANGED' ? 'Re-verify binding' : 'Bind Service'}
              </Button>
            </div>
          )}
        </div>
      )}

      <div className={styles.toolbar}>
        <div className={styles.tabs} role="group" aria-label="Metric category">
          {TABS.map(item => (
            <button
              key={item.id}
              type="button"
              className={styles.tab}
              aria-pressed={tab === item.id}
              onClick={() => setTab(item.id)}
            >
              {item.label} <span className={styles.tabCount}>{tabCount(item.id)}</span>
            </button>
          ))}
        </div>
        <label className={styles.searchWrap}>
          <Icon name="search" width={15} height={15} />
          <span className={styles.srOnly}>Search discovered metrics</span>
          <input
            ref={searchInputRef}
            type="search"
            value={search}
            onChange={event => setSearch(event.target.value)}
            placeholder="Search metrics… (/)"
          />
        </label>
      </div>

      {loadingCatalog && !catalog ? (
        <p role="status" className={styles.loadingNote}>Discovering metrics across Kubernetes, Prometheus, and k6…</p>
      ) : filteredMetrics.length === 0 ? (
        <div className={styles.guidanceBox}>
          <strong>No metrics match the current filter</strong>
          <p>{search ? `No discovered metrics matched “${search}”.` : 'No metrics were discovered in this category yet.'}</p>
          {hasActiveFilters && (
            <div className={styles.guidanceActions}>
              <Button variant="secondary" onClick={() => { setTab('ALL'); setSearch(''); setSelectedPod(''); }}>
                Clear filters
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div className={styles.workspace}>
          <div className={styles.masterPane} aria-label="Metric selector list">
            {groupedPrimary.map(group => (
              <div key={group.id} className={styles.metricGroup}>
                <div className={styles.groupHeading}>{group.label}</div>
                <ul className={styles.metricList} role="list">
                  {group.items.map(renderMetricRow)}
                </ul>
              </div>
            ))}

            {optionalUnavailable.length > 0 && (
              <details className={styles.unavailableDisclosure}>
                <summary>
                  <span>
                    {optionalUnavailable.length} optional {optionalUnavailable.length === 1 ? 'metric' : 'metrics'} unavailable
                  </span>
                  <span className={styles.unavailableHint}>
                    {missingCadvisorCount > 0 ? 'Collector missing' : 'No data'}
                  </span>
                </summary>
                <ul className={styles.metricList} role="list">
                  {optionalUnavailable.map(renderMetricRow)}
                </ul>
              </details>
            )}
          </div>

          {selectedMetric && (
            <div className={styles.detailPane} aria-label="Selected metric details and trend" aria-live="polite">
              <div className={styles.detailHead}>
                <div className={styles.detailTitleGroup}>
                  <div className={styles.detailTitleRow}>
                    <h3>{selectedMetric.displayName}</h3>
                    {selectedMetric.source === 'K6_RESULTS' && selectedMetric.status === 'AVAILABLE' ? (
                      <StatusBadge tone="info">Last run</StatusBadge>
                    ) : (
                      <StatusBadge tone={statusTone(selectedMetric.status)}>
                        {statusLabel(selectedMetric.status, selectedMetric.reasonCode)}
                      </StatusBadge>
                    )}
                  </div>
                  <div className={styles.detailCodeRow}>
                    <code className={styles.detailCode} title={selectedMetric.name}>{selectedMetric.name}</code>
                    <button
                      type="button"
                      className={styles.copyBtn}
                      onClick={() => void copyMetricName(selectedMetric.name)}
                    >
                      {copiedId === selectedMetric.name ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <p className={styles.detailMeta}>
                    Source: {selectedMetric.sourceLabel} · Scope: {selectedMetric.scopeDetail}
                    {selectedMetric.lastSampleAt ? ` · Updated ${formatUtcDateTime(selectedMetric.lastSampleAt)}` : ''}
                  </p>
                </div>

                <div className={styles.detailSummaryRight}>
                  <div
                    className={styles.detailValue}
                    data-empty={selectedMetric.latestValue === null || undefined}
                  >
                    {formatValueWithUnit(selectedMetric.latestValue, selectedMetric.unit)}
                  </div>
                  {selectedMetric.queryableHistory && (
                    <div className={styles.rangeGroup} role="group" aria-label="Historical time range">
                      {RANGES.map(r => (
                        <button
                          key={r}
                          type="button"
                          className={styles.rangeBtn}
                          aria-pressed={range === r}
                          onClick={() => setRange(r)}
                        >
                          {r}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {selectedMetric.status !== 'AVAILABLE' && (selectedMetric.statusReason || selectedMetric.enableGuidance) && (
                <div className={styles.guidanceBox}>
                  <strong>
                    {selectedMetric.status === 'SCOPE_UNAVAILABLE'
                      ? 'Service-scoped metric — Pod filter unavailable'
                      : `${statusLabel(selectedMetric.status, selectedMetric.reasonCode)} — how to enable`}
                  </strong>
                  <p>
                    {cleanUserMessage(selectedMetric.statusReason || '')}
                    {selectedMetric.enableGuidance ? ` ${selectedMetric.enableGuidance}` : ''}
                    {selectedMetric.status === 'NOT_CONFIGURED' && (
                      <> <Link href={`/targets/detail/?id=${encodeURIComponent(targetId)}&screen=settings`}>Open connection settings</Link></>
                    )}
                  </p>
                  {selectedMetric.status === 'SCOPE_UNAVAILABLE' && selectedPod && (
                    <div className={styles.guidanceActions}>
                      <Button variant="secondary" onClick={() => setSelectedPod('')}>Show all owned Pods</Button>
                    </div>
                  )}
                </div>
              )}

              {selectedMetric.source === 'K6_RESULTS' && selectedMetric.status === 'AVAILABLE' && (
                <div className={styles.savedEvidenceBox}>
                  <p>
                    Recorded from the latest completed k6 load test run
                    {selectedMetric.lastSampleAt ? ` (${formatUtcDateTime(selectedMetric.lastSampleAt)})` : ''}.
                    This is historical run evidence, not live traffic.
                  </p>
                  <Link className={`${formStyles.button} ${formStyles.secondary}`} href="/experiments/">
                    Inspect runs
                  </Link>
                </div>
              )}

              {selectedMetric.queryableHistory && (
                loadingSeries && !series ? (
                  <p role="status" className={styles.loadingNote}>Loading {range} history…</p>
                ) : seriesError ? (
                  <Notice title="Could not load historical chart" tone="error">{seriesError}</Notice>
                ) : series ? (
                  <>
                    <HistoricalSeriesChart
                      series={series}
                      onClearPodFilter={selectedPod ? () => setSelectedPod('') : undefined}
                    />
                    {series.statusReason && series.status === 'AVAILABLE' && (
                      <p className={styles.detailFootnote}>{cleanUserMessage(series.statusReason)}</p>
                    )}
                    {series.warnings.length > 0 && (
                      <p className={styles.detailFootnote}>Warning: {series.warnings.join(' · ')}</p>
                    )}
                  </>
                ) : null
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
