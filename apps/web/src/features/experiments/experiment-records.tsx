'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { Button, Notice } from '../../components/form-controls';
import { StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import guide from '../../components/task-guide.module.css';
import { api } from '../../lib/api';
import styles from './experiment-records.module.css';

export type Kind = 'DRAFTS' | 'SNAPSHOTS' | 'RUNS';
export type Entry = { id: string; targetName: string | null; scriptName: string | null; scriptVersion: number | null; revision: number; status: string; listedAt: string };
type Page = { items: Entry[]; hasMore: boolean };

const dates = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const route: Record<Kind, string> = {
  DRAFTS: '/experiments/new/?draft=',
  SNAPSHOTS: '/experiments/review/?snapshot=',
  RUNS: '/experiments/monitor/?run=',
};
const actionCue: Record<Kind, string> = {
  DRAFTS: 'Continue draft',
  SNAPSHOTS: 'Review & start',
  RUNS: 'Open results',
};
const emptyCopy: Record<Kind, { title: string; body: string; ctaLabel?: string; ctaHref?: string }> = {
  DRAFTS: {
    title: 'No saved experiment drafts yet',
    body: 'Configure a target, SLO thresholds, load profile and limits to save your first reusable draft.',
    ctaLabel: 'Configure experiment',
    ctaHref: '/experiments/new/',
  },
  SNAPSHOTS: {
    title: 'No finalized inputs yet',
    body: 'Save an experiment draft, verify its effective settings and approved script, then finalize it to create an immutable input snapshot.',
    ctaLabel: 'Configure experiment',
    ctaHref: '/experiments/new/',
  },
  RUNS: {
    title: 'No test runs recorded yet',
    body: 'Start a finalized experiment snapshot to observe live telemetry and collect saved results here.',
    ctaLabel: 'Review saved inputs',
    ctaHref: '/experiments/review/',
  },
};
const statusTones: Partial<Record<string, 'neutral' | 'info' | 'warning' | 'success' | 'danger'>> = {
  DRAFT: 'warning',
  QUEUED: 'info',
  STARTING: 'info',
  RUNNING: 'info',
  STOPPING: 'warning',
  FINALIZED: 'success',
  COMPLETED: 'success',
  FAILED: 'danger',
  CANCELLED: 'neutral',
  RECOVERY_REQUIRED: 'danger',
};

export function recordLabel(entry: Entry) {
  return entry.scriptName ? `${entry.scriptName}${entry.scriptVersion === null ? '' : ` · v${entry.scriptVersion}`}` : 'Script not selected';
}

export function snapshotOption(entry: Entry) {
  return `${dates.format(new Date(entry.listedAt))} · ${entry.targetName ?? 'Unnamed system'} · ${recordLabel(entry)} · rev ${entry.revision}`;
}

export function useExperimentRecords(kind: Kind, limit = 20) {
  return useRecordPages(`/api/experiments/library?kind=${kind}&limit=${limit}`, limit);
}

export function useRunComparisonRecords(baseline: string) {
  return useRecordPages(`/api/assistant/runs/${encodeURIComponent(baseline)}/comparison-options`, 20);
}

function useRecordPages(path: string, limit: number) {
  const [items, setItems] = useState<Entry[]>([]);
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setLoading(true); setError('');
    const url = `${path}${path.includes('?') ? '&' : '?'}offset=${offset}`;
    void api<Page>(url, { signal: controller.signal })
      .then(page => {
        if (!active) return;
        setItems(previous => offset === 0 ? page.items : [...previous, ...page.items.filter(item => !previous.some(entry => entry.id === item.id))]);
        setHasMore(page.hasMore);
      })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : 'Cannot load these experiments.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; controller.abort(); };
  }, [path, offset, retry]);

  return { items, hasMore, loading, error, more: () => setOffset(value => value + limit), retry: () => setRetry(value => value + 1) };
}

function RecordRow({ kind, entry }: { kind: Kind; entry: Entry }) {
  return (
    <li>
      <Link href={route[kind] + encodeURIComponent(entry.id)} className={styles.record}>
        <span className={styles.identity}>
          <strong>{entry.targetName ?? 'Unnamed system'}</strong>
          <span className={styles.subline}>
            <span>{recordLabel(entry)}</span>
            {kind !== 'RUNS' && <span className={styles.revTag}>rev {entry.revision}</span>}
          </span>
        </span>
        <span className={styles.meta}>
          <StatusBadge tone={statusTones[entry.status]}>{entry.status.toLowerCase().replaceAll('_', ' ')}</StatusBadge>
          <time dateTime={entry.listedAt}>{dates.format(new Date(entry.listedAt))}</time>
          <span className={styles.cue}>{actionCue[kind]} <Icon name="arrow" width={13} height={13} /></span>
        </span>
      </Link>
    </li>
  );
}

export function ExperimentRecords({ kind, title, preview = false, searchable = false }: {
  kind: Kind;
  title: string;
  preview?: boolean;
  searchable?: boolean;
}) {
  const records = useExperimentRecords(kind, preview ? 5 : 20);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('');

  const statuses = useMemo(() => Array.from(new Set(records.items.map(item => item.status))), [records.items]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return records.items.filter(entry =>
      (!statusFilter || entry.status === statusFilter)
      && (!q || `${entry.targetName ?? ''} ${entry.scriptName ?? ''} ${entry.status}`.toLowerCase().includes(q)));
  }, [records.items, query, statusFilter]);

  const emptyState = emptyCopy[kind];

  return (
    <section className={styles.panel} aria-label={title}>
      <header className={styles.header}>
        <div className={styles.headerTitle}>
          <h2>{title}</h2>
          {!records.loading && !records.error && records.items.length > 0 && (
            <span className={styles.count}>{records.items.length}{records.hasMore ? '+' : ''}</span>
          )}
        </div>
        {preview && <Link className={styles.headerLink} href="/experiments/">All experiments <Icon name="arrow" width={14} height={14} /></Link>}
      </header>
      {searchable && records.items.length > 0 && (
        <div className={styles.filterBar}>
          <label className={styles.searchBox}>
            <Icon name="search" width={15} height={15} />
            <span className={styles.srOnly}>Filter {title.toLowerCase()}</span>
            <input type="search" value={query} onChange={event => setQuery(event.target.value)}
              placeholder={`Search ${title.toLowerCase()} by system or script…`} />
          </label>
          {statuses.length > 1 && (
            <label className={styles.statusSelect}>
              <span className={styles.srOnly}>Filter by status</span>
              <select value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
                <option value="">All statuses</option>
                {statuses.map(status => <option key={status} value={status}>{status.toLowerCase().replaceAll('_', ' ')}</option>)}
              </select>
            </label>
          )}
          {(query || statusFilter) && (
            <button type="button" className={styles.clearFilter} onClick={() => { setQuery(''); setStatusFilter(''); }}>
              Clear
            </button>
          )}
        </div>
      )}
      {filtered.length > 0 && (
        <ul className={styles.records}>
          {filtered.map(entry => <RecordRow key={entry.id} kind={kind} entry={entry} />)}
        </ul>
      )}
      {records.items.length > 0 && filtered.length === 0 && (
        <div className={styles.emptyBox}>
          <p>No loaded {title.toLowerCase()} match your current filter.</p>
          <Button variant="secondary" onClick={() => { setQuery(''); setStatusFilter(''); }}>Clear filter</Button>
        </div>
      )}
      {!records.items.length && !records.loading && !records.error && (
        <div className={styles.emptyBox}>
          <strong>{emptyState.title}</strong>
          <p>{emptyState.body}</p>
          {!preview && emptyState.ctaHref && emptyState.ctaLabel && (
            <Link className={guide.secondary} href={emptyState.ctaHref}>{emptyState.ctaLabel}</Link>
          )}
        </div>
      )}
      {records.loading && !records.items.length && (
        <div className={styles.loadingRows} role="status" aria-label={`Loading ${title.toLowerCase()}`}>
          <span className={styles.skeletonRow} />
          <span className={styles.skeletonRow} />
          <span className={styles.skeletonRow} />
        </div>
      )}
      {records.error && (
        <div className={styles.message}>
          <Notice title={`Cannot load ${title.toLowerCase()}`} tone="error">{records.error}</Notice>
          <Button onClick={records.retry}>Try again</Button>
        </div>
      )}
      {!preview && records.hasMore && !records.error && (
        <div className={styles.footer}>
          <Button variant="secondary" busy={records.loading} onClick={records.more}>Load more</Button>
        </div>
      )}
    </section>
  );
}

export function ExperimentHub() {
  const runs = useExperimentRecords('RUNS', 20);
  const drafts = useExperimentRecords('DRAFTS', 20);
  const snapshots = useExperimentRecords('SNAPSHOTS', 20);
  const [tab, setTab] = useState<'RUNS' | 'DRAFTS' | 'SNAPSHOTS'>('RUNS');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('');

  const active = tab === 'RUNS' ? runs : tab === 'DRAFTS' ? drafts : snapshots;
  const tabMeta = [
    { key: 'RUNS' as const, label: 'Runs & results', count: runs.items.length, more: runs.hasMore, loading: runs.loading },
    { key: 'DRAFTS' as const, label: 'Saved drafts', count: drafts.items.length, more: drafts.hasMore, loading: drafts.loading },
    { key: 'SNAPSHOTS' as const, label: 'Finalized inputs', count: snapshots.items.length, more: snapshots.hasMore, loading: snapshots.loading },
  ];

  const statuses = useMemo(() => Array.from(new Set(active.items.map(item => item.status))), [active.items]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return active.items.filter(entry =>
      (!statusFilter || entry.status === statusFilter)
      && (!q || `${entry.targetName ?? ''} ${entry.scriptName ?? ''} ${entry.status}`.toLowerCase().includes(q)));
  }, [active.items, query, statusFilter]);

  function selectTab(next: 'RUNS' | 'DRAFTS' | 'SNAPSHOTS') {
    setTab(next);
    setStatusFilter('');
  }

  const emptyState = emptyCopy[tab];

  return (
    <section className={styles.hub} aria-label="Experiment records">
      <div className={styles.hubTop}>
        <div className={styles.segmented} role="tablist" aria-label="Experiment record categories">
          {tabMeta.map(item => (
            <button key={item.key} type="button" role="tab" aria-selected={tab === item.key}
              className={styles.segment} onClick={() => selectTab(item.key)}>
              <span>{item.label}</span>
              <span className={styles.segmentCount}>
                {item.loading && item.count === 0 ? '…' : `${item.count}${item.more ? '+' : ''}`}
              </span>
            </button>
          ))}
        </div>
        <div className={styles.hubFilters}>
          <label className={styles.searchBox}>
            <Icon name="search" width={15} height={15} />
            <span className={styles.srOnly}>Search experiments</span>
            <input type="search" value={query} onChange={event => setQuery(event.target.value)}
              placeholder="Search by system or script…" />
          </label>
          {statuses.length > 1 && (
            <label className={styles.statusSelect}>
              <span className={styles.srOnly}>Filter by status</span>
              <select value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
                <option value="">All statuses</option>
                {statuses.map(status => <option key={status} value={status}>{status.toLowerCase().replaceAll('_', ' ')}</option>)}
              </select>
            </label>
          )}
          {(query || statusFilter) && (
            <button type="button" className={styles.clearFilter} onClick={() => { setQuery(''); setStatusFilter(''); }}>Clear</button>
          )}
        </div>
      </div>

      <div className={styles.panel} role="tabpanel">
        {filtered.length > 0 && (
          <ul className={`${styles.records} ${styles.recordsFlush}`}>
            {filtered.map(entry => <RecordRow key={entry.id} kind={tab} entry={entry} />)}
          </ul>
        )}
        {active.items.length > 0 && filtered.length === 0 && (
          <div className={styles.emptyBox}>
            <p>No loaded items match your filter.</p>
            <Button variant="secondary" onClick={() => { setQuery(''); setStatusFilter(''); }}>Clear filter</Button>
          </div>
        )}
        {!active.items.length && !active.loading && !active.error && (
          <div className={styles.emptyBox}>
            <strong>{emptyState.title}</strong>
            <p>{emptyState.body}</p>
            {emptyState.ctaHref && emptyState.ctaLabel && (
              <Link className={guide.button} href={emptyState.ctaHref}>{emptyState.ctaLabel}</Link>
            )}
          </div>
        )}
        {active.loading && !active.items.length && (
          <div className={styles.loadingRows} role="status" aria-label="Loading experiments">
            <span className={styles.skeletonRow} />
            <span className={styles.skeletonRow} />
            <span className={styles.skeletonRow} />
          </div>
        )}
        {active.error && (
          <div className={styles.message}>
            <Notice title="Cannot load experiment records" tone="error">{active.error}</Notice>
            <Button onClick={active.retry}>Try again</Button>
          </div>
        )}
        {active.hasMore && !active.error && (
          <div className={styles.footer}>
            <Button variant="secondary" busy={active.loading} onClick={active.more}>Load more</Button>
          </div>
        )}
      </div>
    </section>
  );
}
