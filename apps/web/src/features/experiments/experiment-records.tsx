'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Button, Notice } from '../../components/form-controls';
import { StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import rowLink from '../../components/row-link.module.css';
import { Skeleton } from '../../components/skeleton';
import { useSystemScope } from '../../components/system-scope';
import controls from '../../components/form-controls.module.css';
import { api } from '../../lib/api';
import { useQueryState } from '../../lib/query-state';
import { formatUtcDateTime, formatRelativeTime, humanize } from '../../lib/format';
import {
  defaultExperimentName,
  resolveExperimentName,
  resolveRunResultName,
  setCustomRecordName,
  useExperimentNames,
  type NameMap,
} from './experiment-names';
import styles from './experiment-records.module.css';

type Kind = 'DRAFTS' | 'SNAPSHOTS' | 'RUNS';
export type Entry = {
  id: string;
  displayName?: string | null;
  targetName: string | null;
  scriptName: string | null;
  scriptVersion: number | null;
  revision: number;
  status: string;
  listedAt: string;
  draftId?: string | null;
  draftRevision?: number | null;
  verdict?: string | null;
  latencyMs?: number | null;
  latencyPercentile?: string | null;
  throughputRps?: number | null;
  cleanupVerified?: boolean | null;
};
type Page = { items: Entry[]; hasMore: boolean };

const route: Record<Kind, string> = {
  DRAFTS: '/experiments/new/?draft=',
  SNAPSHOTS: '/experiments/review/?snapshot=',
  RUNS: '/experiments/monitor/?run=',
};

export function recordLabel(entry: Entry) {
  return defaultExperimentName(entry);
}

export function useExperimentRecords(kind: Kind, limit = 20, enabled = true) {
  return useRecordPages(`/api/experiments/library?kind=${kind}&limit=${limit}`, limit, enabled);
}

export function useRunComparisonRecords(baseline: string) {
  return useRecordPages(`/api/assistant/runs/${encodeURIComponent(baseline)}/comparison-options`, 20, true);
}

function useRecordPages(path: string, limit: number, enabled: boolean) {
  const [items, setItems] = useState<Entry[]>([]);
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let active = true;
    const controller = new AbortController();
    setLoading(true);
    setError('');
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
  }, [path, offset, retry, enabled]);

  return { items, hasMore, loading, error, more: () => setOffset(value => value + limit), retry: () => setRetry(value => value + 1) };
}

function humanStatus(status: string, kind?: Kind) {
  if (kind === 'SNAPSHOTS' && status === 'FINALIZED') return 'Snapshot';
  return humanize(status);
}

function RunOutcome({ entry }: { entry: Entry }) {
  const verdict = entry.verdict && entry.verdict !== 'UNEVALUATED' ? entry.verdict : null;
  const finished = entry.status === 'COMPLETED' || entry.status === 'FINALIZED';
  const problem = entry.status === 'FAILED' || entry.status === 'RECOVERY_REQUIRED';
  return (
    <span className={styles.outcome}>
      {(!finished || !verdict) && <StatusBadge tone={problem ? 'danger' : 'neutral'}>{humanize(entry.status)}</StatusBadge>}
      {verdict && (
        <span className={styles.verdict} data-verdict={verdict}>
          {verdict === 'EVALUATING' ? 'Checking SLO' : verdict.includes('INSUFFICIENT') ? 'Insufficient data' : `SLO ${humanize(verdict).toLowerCase()}`}
        </span>
      )}
    </span>
  );
}

function RecordSearch({ value, label, onChange }: { value: string; label: string; onChange: (value: string) => void }) {
  return (
    <label className={styles.searchBox}>
      <Icon name="search" width={15} height={15} />
      <input type="search" aria-label={label} placeholder={label} value={value} onChange={event => onChange(event.target.value)} />
    </label>
  );
}

function matchDraftForRun(run: Entry, drafts: Entry[]): Entry | undefined {
  if (run.draftId) {
    const exact = drafts.find(d => d.id === run.draftId);
    if (exact) return exact;
  }
  return drafts.find(d =>
    d.targetName === run.targetName
    && d.scriptName === run.scriptName
    && d.scriptVersion === run.scriptVersion);
}

function RecordRow({
  kind,
  entry,
  names,
  matchedDraft,
}: {
  kind: Kind;
  entry: Entry;
  names: NameMap;
  matchedDraft?: Entry;
}) {
  const [renaming, setRenaming] = useState(false);
  const [nameInput, setNameInput] = useState('');

  const matchedDraftName = matchedDraft ? resolveExperimentName(matchedDraft, names) : undefined;
  const runDisplay = kind === 'RUNS' ? resolveRunResultName(entry, names, matchedDraftName) : null;
  const defaultTitle = defaultExperimentName(entry);
  const experimentTitle = kind === 'RUNS'
    ? runDisplay!.title
    : (entry.displayName?.trim() || names[entry.id]?.trim() || (entry.draftId ? names[entry.draftId]?.trim() : undefined) || matchedDraftName || defaultTitle);
  const href = route[kind] + encodeURIComponent(entry.id);

  function startRename() {
    setNameInput(names[entry.id] ?? experimentTitle);
    setRenaming(true);
  }

  function commitRename(event: FormEvent) {
    event.preventDefault();
    const cleaned = nameInput.trim();
    const fallback = kind === 'RUNS' ? `Result of ${runDisplay!.sourceName}` : defaultExperimentName(entry);
    setCustomRecordName(entry.id, cleaned && cleaned !== fallback ? cleaned : '');
    setRenaming(false);
  }

  if (renaming) {
    return (
      <li className={styles.recordRow}>
        <form className={styles.renameForm} onSubmit={commitRename}>
          <input
            className={styles.renameInput}
            aria-label="Name"
            type="text"
            value={nameInput}
            maxLength={120}
            autoFocus
            onChange={event => setNameInput(event.target.value)}
            onKeyDown={event => { if (event.key === 'Escape') setRenaming(false); }}
          />
          <Button variant="secondary" type="submit">Rename</Button>
          <Button variant="secondary" onClick={() => setRenaming(false)}>Cancel</Button>
        </form>
      </li>
    );
  }

  return (
    <li className={`${styles.recordRow} ${rowLink.row}`} data-kind={kind}>
      <Link href={href} className={`${styles.titleLink} ${rowLink.link}`}>{experimentTitle}</Link>
      <span className={styles.muted}>{entry.targetName}</span>
      {kind === 'RUNS' ? (
        <>
          <span className={styles.metric}>
            {entry.latencyMs != null && Number.isFinite(entry.latencyMs) && `${(entry.latencyPercentile ?? 'p95').toLowerCase()} ${entry.latencyMs.toLocaleString('en', { maximumFractionDigits: 1 })} ms`}
          </span>
          <span className={styles.metric}>
            {entry.throughputRps != null && Number.isFinite(entry.throughputRps) && `${entry.throughputRps.toLocaleString('en', { maximumFractionDigits: 1 })} req/s`}
          </span>
          <RunOutcome entry={entry} />
        </>
      ) : null}
      <time className={styles.muted} dateTime={entry.listedAt} title={formatUtcDateTime(entry.listedAt)}>{formatRelativeTime(entry.listedAt)}</time>
      <button type="button" className={`${styles.renameBtn} ${rowLink.control}`} aria-label={`Rename ${experimentTitle}`} title="Rename" onClick={startRename}>
        <Icon name="pencil" width={14} height={14} />
      </button>
      <Icon name="chevron" width={16} height={16} className={rowLink.chevron} />
    </li>
  );
}

export function ExperimentRecords({ kind, title, searchable = false }: {
  kind: Kind;
  title: string;
  searchable?: boolean;
}) {
  const { selectedProject, scopedSystems } = useSystemScope();
  const names = useExperimentNames();
  const records = useExperimentRecords(kind, 20);
  const [query, setQuery] = useQueryState('q');
  const [statusFilter, setStatusFilter] = useQueryState('status');

  const scopedNames = useMemo(() => new Set(scopedSystems.map(s => s.name)), [scopedSystems]);
  const scopedItems = useMemo(
    () => (selectedProject ? records.items.filter(entry => entry.targetName != null && scopedNames.has(entry.targetName)) : records.items),
    [records.items, selectedProject, scopedNames],
  );

  const statuses = useMemo(() => Array.from(new Set(scopedItems.map(item => item.status))), [scopedItems]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return scopedItems.filter(entry => {
      const display = kind === 'RUNS' ? resolveRunResultName(entry, names).title : resolveExperimentName(entry, names);
      return (!statusFilter || entry.status === statusFilter)
        && (!q || `${display} ${entry.targetName ?? ''} ${entry.scriptName ?? ''} ${entry.status}`.toLowerCase().includes(q));
    });
  }, [scopedItems, query, statusFilter, kind, names]);

  return (
    <section className={styles.panel} aria-label={title}>
      {searchable && (scopedItems.length > 5 || query || statusFilter) && (
        <div className={styles.filterBar}>
          <RecordSearch value={query} label={`Search ${title.toLowerCase()}`} onChange={setQuery} />
          {statuses.length > 1 && (
            <label className={styles.statusSelect}>
              <span className={styles.srOnly}>Filter by status</span>
              <select value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
                <option value="">All statuses</option>
                {statuses.map(status => <option key={status} value={status}>{humanStatus(status, kind)}</option>)}
              </select>
            </label>
          )}
        </div>
      )}
      {filtered.length > 0 && (
        <ul className={styles.records}>
          {filtered.map(entry => <RecordRow key={entry.id} kind={kind} entry={entry} names={names} />)}
        </ul>
      )}
      {scopedItems.length > 0 && filtered.length === 0 && (
        <div className={styles.emptyBox}>
          <p>No {title.toLowerCase()} match these filters.</p>
          <Button variant="secondary" onClick={() => { setQuery(''); setStatusFilter(''); }}>Clear filters</Button>
        </div>
      )}
      {!scopedItems.length && !records.loading && !records.error && (
        <div className={styles.emptyBox}>
          <strong>{kind === 'RUNS' ? 'No runs yet' : 'No snapshots yet'}</strong>
        </div>
      )}
      {records.loading && !scopedItems.length && (
        <Skeleton label={`Loading ${title.toLowerCase()}`} height={48} />
      )}
      {records.error && (
        <div className={styles.message}>
          <Notice title={`Cannot load ${title.toLowerCase()}`} tone="error">{records.error}</Notice>
          <Button variant="secondary" onClick={records.retry}>Try again</Button>
        </div>
      )}
      {records.hasMore && !records.error && (
        <div className={styles.footer}>
          <Button variant="secondary" busy={records.loading} onClick={records.more}>Show more</Button>
        </div>
      )}
    </section>
  );
}

type DraftConfigItem = { kind: 'DRAFTS' | 'SNAPSHOTS'; entry: Entry };

export function ExperimentHub() {
  const { selectedProject, scopedSystems } = useSystemScope();
  const names = useExperimentNames();
  const [tabParam, setTab] = useQueryState('tab', 'runs');
  const tab = tabParam === 'drafts' ? 'DRAFTS' : 'RESULTS';
  const [draftsTabOpened, setDraftsTabOpened] = useState(false);
  const runs = useExperimentRecords('RUNS', 20, true);
  const drafts = useExperimentRecords('DRAFTS', 20, true);
  const snapshots = useExperimentRecords('SNAPSHOTS', 20, draftsTabOpened || tab === 'DRAFTS');
  const resultsTabRef = useRef<HTMLButtonElement>(null);
  const draftsTabRef = useRef<HTMLButtonElement>(null);

  const [query, setQuery] = useQueryState('q');
  const [statusFilter, setStatusFilter] = useQueryState('status');
  const [draftTypeFilter, setDraftTypeFilter] = useQueryState('type', 'ALL');

  const scopedNames = useMemo(() => new Set(scopedSystems.map(s => s.name)), [scopedSystems]);
  const scopedRuns = useMemo(
    () => (selectedProject ? runs.items.filter(entry => entry.targetName != null && scopedNames.has(entry.targetName)) : runs.items),
    [runs.items, selectedProject, scopedNames],
  );
  const scopedDrafts = useMemo(
    () => (selectedProject ? drafts.items.filter(entry => entry.targetName != null && scopedNames.has(entry.targetName)) : drafts.items),
    [drafts.items, selectedProject, scopedNames],
  );
  const scopedSnapshots = useMemo(
    () => (selectedProject ? snapshots.items.filter(entry => entry.targetName != null && scopedNames.has(entry.targetName)) : snapshots.items),
    [snapshots.items, selectedProject, scopedNames],
  );

  const combinedDraftConfigs = useMemo<DraftConfigItem[]>(() => {
    const merged: DraftConfigItem[] = [
      ...scopedDrafts.map(entry => ({ kind: 'DRAFTS' as const, entry })),
      ...scopedSnapshots.map(entry => ({ kind: 'SNAPSHOTS' as const, entry })),
    ];
    merged.sort((a, b) => (Date.parse(b.entry.listedAt) || 0) - (Date.parse(a.entry.listedAt) || 0));
    return merged;
  }, [scopedDrafts, scopedSnapshots]);

  const runStatuses = useMemo(() => Array.from(new Set(scopedRuns.map(item => item.status))), [scopedRuns]);

  const filteredRuns = useMemo(() => {
    const q = query.trim().toLowerCase();
    return scopedRuns.filter(entry => {
      const matched = matchDraftForRun(entry, scopedDrafts);
      const sourceName = matched ? resolveExperimentName(matched, names) : undefined;
      const { title } = resolveRunResultName(entry, names, sourceName);
      return (!statusFilter || entry.status === statusFilter)
        && (!q || `${title} ${sourceName ?? ''} ${entry.targetName ?? ''} ${entry.scriptName ?? ''} ${entry.status}`.toLowerCase().includes(q));
    });
  }, [scopedRuns, scopedDrafts, names, query, statusFilter]);

  const filteredDraftConfigs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return combinedDraftConfigs.filter(({ kind, entry }) => {
      if (draftTypeFilter !== 'ALL' && kind !== draftTypeFilter) return false;
      const display = resolveExperimentName(entry, names);
      return !q || `${display} ${entry.targetName ?? ''} ${entry.scriptName ?? ''} ${entry.status}`.toLowerCase().includes(q);
    });
  }, [combinedDraftConfigs, draftTypeFilter, names, query]);

  const draftsLoading = drafts.loading || snapshots.loading;
  const draftsError = drafts.error || snapshots.error;
  const draftsHasMore = drafts.hasMore || snapshots.hasMore;

  function selectTab(next: 'RESULTS' | 'DRAFTS', moveFocus = false) {
    if (next === 'DRAFTS') setDraftsTabOpened(true);
    setTab(next === 'DRAFTS' ? 'drafts' : 'runs');
    setStatusFilter('');
    setDraftTypeFilter('ALL');
    if (moveFocus) {
      (next === 'RESULTS' ? resultsTabRef : draftsTabRef).current?.focus();
    }
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      selectTab(tab === 'RESULTS' ? 'DRAFTS' : 'RESULTS', true);
    } else if (event.key === 'Home') {
      event.preventDefault();
      selectTab('RESULTS', true);
    } else if (event.key === 'End') {
      event.preventDefault();
      selectTab('DRAFTS', true);
    }
  }

  function refreshAll() {
    runs.retry();
    drafts.retry();
    if (draftsTabOpened || tab === 'DRAFTS') snapshots.retry();
  }

  return (
    <section className={styles.panel} aria-label="Experiments">
      <div className={styles.toolbar}>
        <div className={styles.segmented} role="tablist" aria-label="Experiment categories">
          <button
            ref={resultsTabRef}
            id="experiments-tab-runs"
            type="button"
            role="tab"
            aria-selected={tab === 'RESULTS'}
            aria-controls="experiments-panel-runs"
            tabIndex={tab === 'RESULTS' ? 0 : -1}
            className={styles.segment}
            onClick={() => selectTab('RESULTS')}
            onKeyDown={onTabKeyDown}
          >
            <span>Runs</span>
          </button>
          <button
            ref={draftsTabRef}
            id="experiments-tab-drafts"
            type="button"
            role="tab"
            aria-selected={tab === 'DRAFTS'}
            aria-controls="experiments-panel-drafts"
            tabIndex={tab === 'DRAFTS' ? 0 : -1}
            className={styles.segment}
            onClick={() => selectTab('DRAFTS')}
            onKeyDown={onTabKeyDown}
          >
            <span>Drafts &amp; snapshots</span>
          </button>
        </div>

        <div className={styles.toolbarFilters}>
          {(query || (tab === 'RESULTS' ? scopedRuns.length : scopedDrafts.length + scopedSnapshots.length) > 5) && (
            <RecordSearch value={query} label={tab === 'RESULTS' ? 'Search runs' : 'Search drafts'} onChange={setQuery} />
          )}

          {tab === 'RESULTS' && runStatuses.length > 1 && (
            <label className={styles.statusSelect}>
              <span className={styles.srOnly}>Filter by status</span>
              <select value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
                <option value="">All statuses</option>
                {runStatuses.map(status => <option key={status} value={status}>{humanStatus(status, 'RUNS')}</option>)}
              </select>
            </label>
          )}

          {tab === 'DRAFTS' && scopedDrafts.length > 0 && scopedSnapshots.length > 0 && (
            <label className={styles.statusSelect}>
              <span className={styles.srOnly}>Filter by type</span>
              <select value={draftTypeFilter} onChange={event => setDraftTypeFilter(event.target.value)}>
                <option value="ALL">All</option>
                <option value="DRAFTS">Drafts</option>
                <option value="SNAPSHOTS">Snapshots</option>
              </select>
            </label>
          )}


        </div>
      </div>

      {tab === 'RESULTS' ? (
        <div id="experiments-panel-runs" role="tabpanel" aria-labelledby="experiments-tab-runs">
          {filteredRuns.length > 0 && (
            <ul className={`${styles.records} ${styles.recordsFlush}`}>
              {filteredRuns.map(entry => (
                <RecordRow
                  key={entry.id}
                  kind="RUNS"
                  entry={entry}
                  names={names}
                  matchedDraft={matchDraftForRun(entry, scopedDrafts)}
                />
              ))}
            </ul>
          )}
          {scopedRuns.length > 0 && filteredRuns.length === 0 && (
            <div className={styles.emptyBox}>
              <p>No runs match these filters.</p>
              <Button variant="secondary" onClick={() => { setQuery(''); setStatusFilter(''); }}>Clear filters</Button>
            </div>
          )}
          {!scopedRuns.length && !runs.loading && !runs.error && (
            <div className={styles.emptyBox}>
              <strong>No runs yet</strong>
              {combinedDraftConfigs.length > 0 && (
                <div className={styles.emptyActions}>
                  <Button variant="secondary" onClick={() => selectTab('DRAFTS')}>View drafts</Button>
                </div>
              )}
            </div>
          )}
          {runs.loading && !scopedRuns.length && (
            <Skeleton label="Loading runs" height={48} />
          )}
          {runs.error && (
            <div className={styles.message}>
              <Notice title="Cannot load runs" tone="error">{runs.error}</Notice>
              <Button variant="secondary" onClick={runs.retry}>Try again</Button>
            </div>
          )}
          {runs.hasMore && !runs.error && (
            <div className={styles.footer}>
              <Button variant="secondary" busy={runs.loading} onClick={runs.more}>Show more</Button>
            </div>
          )}
        </div>
      ) : (
        <div id="experiments-panel-drafts" role="tabpanel" aria-labelledby="experiments-tab-drafts">
          {filteredDraftConfigs.length > 0 && (
            <ul className={`${styles.records} ${styles.recordsFlush}`}>
              {filteredDraftConfigs.map(({ kind, entry }) => (
                <RecordRow
                  key={`${kind}-${entry.id}`}
                  kind={kind}
                  entry={entry}
                  names={names}
                  matchedDraft={kind === 'SNAPSHOTS' ? matchDraftForRun(entry, scopedDrafts) : undefined}
                />
              ))}
            </ul>
          )}
          {combinedDraftConfigs.length > 0 && filteredDraftConfigs.length === 0 && (
            <div className={styles.emptyBox}>
              <p>No drafts match these filters.</p>
              <Button variant="secondary" onClick={() => { setQuery(''); setDraftTypeFilter('ALL'); }}>Clear filters</Button>
            </div>
          )}
          {!combinedDraftConfigs.length && !draftsLoading && !draftsError && (
            <div className={styles.emptyBox}>
              <strong>No drafts yet</strong>
              <Link className={`${controls.button} ${controls.secondary}`} href="/experiments/new/">New experiment</Link>
            </div>
          )}
          {draftsLoading && !combinedDraftConfigs.length && (
            <Skeleton label="Loading drafts" height={48} />
          )}
          {draftsError && (
            <div className={styles.message}>
              <Notice title="Cannot load drafts" tone="error">{draftsError}</Notice>
              <Button variant="secondary" onClick={refreshAll}>Try again</Button>
            </div>
          )}
          {draftsHasMore && !draftsError && (
            <div className={styles.footer}>
              <Button variant="secondary" busy={draftsLoading} onClick={() => { if (drafts.hasMore) drafts.more(); if (snapshots.hasMore) snapshots.more(); }}>
                Show more
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
