'use client';

import Link from 'next/link';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { StatusBadge } from '../../components/console-ui';
import { Button, Notice } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import { ApiError, api } from '../../lib/api';
import { formatUtcDateTime } from '../../lib/format';
import { cleanUserMessage } from '../../lib/user-errors';
import type {
  CatalogMetric,
  MetricCatalog,
  MetricCategory,
  MetricSeriesPoint,
  MetricSeriesResponse,
} from './connection-types';
import styles from './dynamic-metrics.module.css';

type CategoryFilter = 'ALL' | MetricCategory;
type TimeRange = '15m' | '1h' | '6h' | '24h';

const RANGES: TimeRange[] = ['15m', '1h', '6h', '24h'];

const CATEGORIES: { id: CategoryFilter; label: string }[] = [
  { id: 'ALL', label: 'All' },
  { id: 'APPLICATION', label: 'Application' },
  { id: 'CONTAINER', label: 'Container' },
  { id: 'POD', label: 'Pod' },
  { id: 'CLUSTER', label: 'Cluster' },
];

function statusTone(status: string): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'AVAILABLE') return 'success';
  if (status === 'NO_DATA' || status === 'STALE' || status === 'NOT_CONFIGURED') return 'warning';
  if (status === 'FORBIDDEN' || status === 'UNAVAILABLE' || status === 'INVALID_RESPONSE') return 'danger';
  return 'neutral';
}

function statusLabel(status: string): string {
  switch (status) {
    case 'AVAILABLE': return 'Live';
    case 'NO_DATA': return 'No data';
    case 'STALE': return 'Stale';
    case 'NOT_CONFIGURED': return 'Not configured';
    case 'FORBIDDEN': return 'Access denied';
    case 'INVALID_RESPONSE': return 'Invalid data';
    default: return 'Unavailable';
  }
}

function formatMetricValue(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'Unavailable';
  if (value === 0) return '0';
  const abs = Math.abs(value);
  const maxFrac = abs >= 100 ? 1 : abs >= 1 ? 2 : 4;
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: maxFrac }).format(value);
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

function HistoricalSeriesChart({ series }: { series: MetricSeriesResponse }) {
  const titleId = useId();
  const gradId = useId();
  const frameRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(520);
  const [hovered, setHovered] = useState<number | null>(null);

  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const measure = () => setWidth(Math.max(240, Math.floor(el.clientWidth)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const validPoints = series.points.filter((pt): pt is { timestamp: string; value: number } =>
    pt.value !== null && Number.isFinite(pt.value),
  );

  if (validPoints.length === 0) {
    return (
      <div className={styles.guidanceBox}>
        <strong>No historical samples in the last {series.range}</strong>
        <p>{cleanUserMessage(series.statusReason || 'No numeric data points were returned for this metric and time range.')}</p>
      </div>
    );
  }

  const height = 165;
  const values = validPoints.map(p => p.value);
  const rawMax = Math.max(...values, 0);
  const ceiling = rawMax === 0 ? 1 : rawMax * 1.15;
  const ticks = [0, ceiling / 2, ceiling];
  const left = 48;
  const right = width - 12;
  const top = 14;
  const bottom = height - 26;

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

  const activePoint = hovered !== null && hovered < series.points.length && series.points[hovered].value !== null
    ? series.points[hovered]
    : null;

  return (
    <div ref={frameRef} className={styles.chartFrame}>
      {activePoint && (
        <p className={styles.tileCode} role="status">
          {formatShortUtc(activePoint.timestamp)} UTC · {formatMetricValue(activePoint.value)} {series.unit}
        </p>
      )}
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-labelledby={titleId}
        onMouseLeave={() => setHovered(null)}
      >
        <title id={titleId}>
          {series.displayName} over the last {series.range} ({validPoints.length} samples)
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
              <text x={left - 6} y={py + 3.5} textAnchor="end" className={styles.chartLabel}>
                {formatMetricValue(tick)}
              </text>
            </g>
          );
        })}

        {areas.map((d, idx) => <path key={`area-${idx}`} d={d} fill={`url(#${gradId})`} />)}
        {segments.map((d, idx) => <path key={`seg-${idx}`} d={d} className={styles.chartLine} />)}

        {series.points.map((pt, idx) =>
          pt.value === null || !Number.isFinite(pt.value) ? null : (
            <circle
              key={`${pt.timestamp}-${idx}`}
              cx={x(pt.timestamp)}
              cy={y(pt.value)}
              r={hovered === idx ? 4.5 : series.points.length > 35 ? 2 : 3}
              className={styles.chartDot}
              onMouseEnter={() => setHovered(idx)}
            >
              <title>{`${formatShortUtc(pt.timestamp)} UTC: ${formatMetricValue(pt.value)}${series.unit ? ` ${series.unit}` : ''}`}</title>
            </circle>
          ),
        )}

        <text x={single ? (left + right) / 2 : left} y={height - 6} textAnchor={single ? 'middle' : 'start'} className={styles.chartLabel}>
          {formatShortUtc(series.points[0].timestamp)} UTC
        </text>
        {!single && (
          <text x={right} y={height - 6} textAnchor="end" className={styles.chartLabel}>
            {formatShortUtc(series.points.at(-1)!.timestamp)} UTC
          </text>
        )}
      </svg>
    </div>
  );
}

export function DynamicMetricsPanel({
  targetId,
  connectionRevision,
  refreshTrigger,
}: {
  targetId: string;
  connectionRevision: number;
  refreshTrigger: number;
}) {
  const [catalog, setCatalog] = useState<MetricCatalog | null>(null);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const [busyNote, setBusyNote] = useState('');

  const [category, setCategory] = useState<CategoryFilter>('ALL');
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

  // Reset scope state cleanly when switching services so stale data never bleeds across targets (F06).
  useEffect(() => {
    setCatalog(null);
    setSeries(null);
    setSelectedPod('');
    setSelectedMetricId('k8s:cpu_usage_millicores');
    setCatalogError('');
    setSeriesError('');
    setBusyNote('');
    backoffUntilRef.current = 0;
  }, [targetId]);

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

  const filteredMetrics = useMemo(() => {
    const items = catalog?.metrics ?? [];
    const q = search.trim().toLowerCase();
    return items.filter(item => {
      if (category !== 'ALL' && item.category !== category) return false;
      if (!q) return true;
      return `${item.displayName} ${item.name} ${item.sourceLabel} ${item.unit} ${item.scopeDetail}`
        .toLowerCase()
        .includes(q);
    });
  }, [catalog, category, search]);

  const selectedMetric: CatalogMetric | undefined = useMemo(() => {
    const items = catalog?.metrics ?? [];
    return items.find(m => m.id === selectedMetricId) ?? filteredMetrics[0] ?? items[0];
  }, [catalog, selectedMetricId, filteredMetrics]);

  // Query historical series whenever the selected queryable metric, range, or pod changes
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
  }, [targetId, connectionRevision, selectedMetric?.id, selectedMetric?.queryableHistory, range, selectedPod]);

  if (!connectionRevision) return null;

  const categoryCounts = (cat: CategoryFilter) => {
    const items = catalog?.metrics ?? [];
    return cat === 'ALL' ? items.length : items.filter(m => m.category === cat).length;
  };

  return (
    <section className={styles.panel} aria-labelledby="dynamic-metrics-title">
      <div className={styles.header}>
        <div className={styles.titleGroup}>
          <Icon name="activity" width={16} height={16} />
          <h2 id="dynamic-metrics-title">Discovered metrics</h2>
          {catalog && (
            <StatusBadge tone="info">
              {catalog.metrics.filter(m => m.status === 'AVAILABLE').length} / {catalog.metrics.length} live
            </StatusBadge>
          )}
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
        <Notice title={catalog.truncated ? 'Metric catalog truncated' : 'Monitoring warning'} tone="warning">
          {catalog.warnings.join(' · ')}
        </Notice>
      )}

      {catalog && catalog.sources.length > 0 && (
        <div className={styles.sourcesStrip} aria-label="Metric sources">
          {catalog.sources.map(src => (
            <span key={src.id} className={styles.sourceChip} title={src.reason}>
              <span className={styles.sourceDot} data-tone={statusTone(src.status)} aria-hidden="true" />
              <strong>{src.name}</strong>
              <span>{statusLabel(src.status)}</span>
            </span>
          ))}
        </div>
      )}

      <div className={styles.toolbar}>
        <div className={styles.tabs} role="group" aria-label="Metric category">
          {CATEGORIES.map(cat => (
            <button
              key={cat.id}
              type="button"
              className={styles.tab}
              aria-pressed={category === cat.id}
              onClick={() => setCategory(cat.id)}
            >
              {cat.label} ({categoryCounts(cat.id)})
            </button>
          ))}
        </div>
        <label className={styles.searchWrap}>
          <Icon name="search" width={15} height={15} />
          <span className={styles.srOnly}>Search discovered metrics</span>
          <input
            type="search"
            value={search}
            onChange={event => setSearch(event.target.value)}
            placeholder="Search metrics…"
          />
        </label>
      </div>

      {loadingCatalog && !catalog ? (
        <p role="status" className={styles.tileCode}>Discovering metrics across Kubernetes, Prometheus, and k6…</p>
      ) : filteredMetrics.length === 0 ? (
        <div className={styles.guidanceBox}>
          <strong>No metrics match the current filter</strong>
          <p>{search ? `No discovered metrics matched “${search}”.` : 'No metrics were discovered in this category yet.'}</p>
        </div>
      ) : (
        <div className={styles.catalogGrid} role="list" aria-label="Discovered metric catalog">
          {filteredMetrics.map(item => {
            const isSelected = selectedMetric?.id === item.id;
            const unavailable = item.status !== 'AVAILABLE';
            return (
              <button
                key={item.id}
                type="button"
                role="listitem"
                className={styles.metricTile}
                data-selected={isSelected || undefined}
                data-unavailable={unavailable || undefined}
                aria-pressed={isSelected}
                onClick={() => setSelectedMetricId(item.id)}
              >
                <div className={styles.tileTop}>
                  <div>
                    <div className={styles.tileTitle}>{item.displayName}</div>
                    <div className={styles.tileCode}>{item.name}</div>
                  </div>
                  <StatusBadge tone={statusTone(item.status)}>{statusLabel(item.status)}</StatusBadge>
                </div>
                <div className={styles.tileValue} data-empty={item.latestValue === null || undefined}>
                  {formatMetricValue(item.latestValue)}
                  {item.latestValue !== null && item.unit && <span className={styles.tileUnit}>{item.unit}</span>}
                </div>
                <div className={styles.tileFoot}>
                  <span>{item.sourceLabel}</span>
                  <span>{item.scope.toLowerCase()}</span>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {selectedMetric && (
        <div className={styles.chartSection} aria-label="Selected metric chart and details">
          <div className={styles.chartHead}>
            <div className={styles.chartMeta}>
              <h3>{selectedMetric.displayName} · <code>{selectedMetric.name}</code></h3>
              <small>
                Source: {selectedMetric.sourceLabel} · Scope: {selectedMetric.scopeDetail}
                {selectedMetric.lastSampleAt ? ` · Updated ${formatUtcDateTime(selectedMetric.lastSampleAt)}` : ''}
              </small>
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

          {selectedMetric.status !== 'AVAILABLE' && (selectedMetric.statusReason || selectedMetric.enableGuidance) && (
            <div className={styles.guidanceBox}>
              <strong>{statusLabel(selectedMetric.status)} — how to enable</strong>
              <p>
                {cleanUserMessage(selectedMetric.statusReason || '')}
                {selectedMetric.enableGuidance ? ` ${selectedMetric.enableGuidance}` : ''}
                {selectedMetric.status === 'NOT_CONFIGURED' && (
                  <> <Link href={`/targets/detail/?id=${encodeURIComponent(targetId)}&screen=settings`}>Open connection settings</Link></>
                )}
              </p>
            </div>
          )}

          {selectedMetric.queryableHistory && (
            loadingSeries && !series ? (
              <p role="status" className={styles.tileCode}>Loading {range} history…</p>
            ) : seriesError ? (
              <Notice title="Could not load historical chart" tone="error">{seriesError}</Notice>
            ) : series ? (
              <>
                <HistoricalSeriesChart series={series} />
                {series.statusReason && series.status === 'AVAILABLE' && (
                  <small className={styles.tileCode}>{cleanUserMessage(series.statusReason)}</small>
                )}
                {series.warnings.length > 0 && (
                  <small className={styles.tileCode}>Warning: {series.warnings.join(' · ')}</small>
                )}
              </>
            ) : null
          )}
        </div>
      )}
    </section>
  );
}
