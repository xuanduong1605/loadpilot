'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Button, Notice } from '../../components/form-controls';
import { StatusBadge } from '../../components/console-ui';
import { Icon, type IconName } from '../../components/icon';
import { useSystemScope } from '../../components/system-scope';
import controls from '../../components/form-controls.module.css';
import { api } from '../../lib/api';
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

const kindIcon: Record<Kind, IconName> = {
  RUNS: 'activity',
  DRAFTS: 'sliders',
  SNAPSHOTS: 'shield',
};

const statusTones: Partial<Record<string, 'neutral' | 'info' | 'warning' | 'success' | 'danger'>> = {
  DRAFT: 'warning',
  QUEUED: 'info',
  SUBMITTING: 'info',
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
  return defaultExperimentName(entry);
}

export function snapshotOption(entry: Entry) {
  const version = entry.scriptVersion == null ? '' : ` · v${entry.scriptVersion}`;
  return `${entry.targetName ?? 'Unnamed service'} · ${recordLabel(entry)}${version} (${formatUtcDateTime(entry.listedAt)})`;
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

function verdictTone(verdict?: string | null): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (!verdict) return 'neutral';
  const upper = verdict.toUpperCase();
  if (upper === 'PASS' || upper === 'PASSED') return 'success';
  if (upper === 'FAIL' || upper === 'FAILED') return 'danger';
  if (upper === 'EVALUATING') return 'info';
  if (upper.includes('INSUFFICIENT')) return 'warning';
  return 'neutral';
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
  const hasCustomDraftTitle = kind !== 'RUNS' && experimentTitle !== defaultTitle;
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

  const draftIdForLink = entry.draftId ?? matchedDraft?.id;

  return (
    <li className={styles.recordRow}>
      <div className={styles.recordLead}>
        <span className={styles.rowIcon} data-kind={kind}>
          <Icon name={kindIcon[kind]} width={16} height={16} />
        </span>
        <div className={styles.identity}>
          {renaming ? (
            <form className={styles.renameForm} onSubmit={commitRename}>
              <label className={styles.srOnly} htmlFor={`rename-${entry.id}`}>Name</label>
              <input
                id={`rename-${entry.id}`}
                className={styles.renameInput}
                type="text"
                value={nameInput}
                maxLength={120}
                autoFocus
                placeholder={kind === 'RUNS' ? `Result of ${runDisplay!.sourceName}` : defaultExperimentName(entry)}
                onChange={event => setNameInput(event.target.value)}
                onKeyDown={event => { if (event.key === 'Escape') setRenaming(false); }}
              />
              <button type="submit" className={styles.renameSave}>Save</button>
              <button type="button" className={styles.renameCancel} onClick={() => setRenaming(false)}>Cancel</button>
            </form>
          ) : (
            <div className={styles.identityHead}>
              {entry.targetName && (
                <span className={styles.sourceTag}>
                  <Icon name="server" width={12} height={12} />
                  <span>{entry.targetName}</span>
                </span>
              )}
              <Link href={href} className={styles.titleLink}>{experimentTitle}</Link>
              <button
                type="button"
                className={styles.renameBtn}
                aria-label={`Rename ${experimentTitle}`}
                onClick={startRename}
              >
                Rename
              </button>
            </div>
          )}

          {kind === 'RUNS' ? (
            (() => {
              const titleRepeatsSource = experimentTitle.toLowerCase().includes(runDisplay!.sourceName.toLowerCase());
              const metricBits: string[] = [];
              if (entry.latencyMs != null && Number.isFinite(entry.latencyMs)) {
                metricBits.push(`${(entry.latencyPercentile ?? 'p95').toLowerCase()} ${entry.latencyMs.toLocaleString('en', { maximumFractionDigits: 1 })} ms`);
              }
              if (entry.throughputRps != null && Number.isFinite(entry.throughputRps)) {
                metricBits.push(`${entry.throughputRps.toLocaleString('en', { maximumFractionDigits: 1 })} req/s`);
              }
              const showCleanup = Boolean(entry.cleanupVerified);
              const showDraftLink = Boolean(draftIdForLink || !titleRepeatsSource);
              if (!showDraftLink && !showCleanup && metricBits.length === 0) return null;
              return (
                <span className={styles.subline}>
                  {metricBits.length > 0 && (
                    <span className={styles.metricSummary}>{metricBits.join(' · ')}</span>
                  )}
                  {showCleanup && (
                    <span>{metricBits.length > 0 ? '· ' : ''}Cleanup verified</span>
                  )}
                  {showDraftLink && (
                    <span>
                      {(metricBits.length > 0 || showCleanup) ? '· ' : ''}
                      {draftIdForLink ? (
                        <Link href={`/experiments/new/?draft=${encodeURIComponent(draftIdForLink)}`} className={styles.draftRefLink}>
                          {titleRepeatsSource ? 'Open draft' : `From ${runDisplay!.sourceName}`}
                        </Link>
                      ) : (
                        `From ${runDisplay!.sourceName}`
                      )}
                    </span>
                  )}
                </span>
              );
            })()
          ) : hasCustomDraftTitle ? (
            <span className={styles.subline}>{defaultTitle}</span>
          ) : null}
        </div>
      </div>

      <span className={styles.meta}>
        {kind === 'RUNS' && entry.verdict && entry.verdict !== 'UNEVALUATED' && (
          <StatusBadge tone={verdictTone(entry.verdict)}>
            SLO {humanize(entry.verdict)}
          </StatusBadge>
        )}
        <StatusBadge tone={statusTones[entry.status]}>{humanStatus(entry.status, kind)}</StatusBadge>
        <time dateTime={entry.listedAt} title={formatUtcDateTime(entry.listedAt)}>
          {formatRelativeTime(entry.listedAt)}
        </time>
      </span>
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
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('');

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
      <header className={styles.header}>
        <div className={styles.headerTitle}>
          <Icon name={kindIcon[kind]} width={15} height={15} />
          <h2>{title}</h2>
        </div>
        <Button variant="secondary" disabled={records.loading} onClick={records.retry} aria-label={`Refresh ${title.toLowerCase()}`}>
          <Icon name="refresh" width={14} height={14} />Refresh
        </Button>
      </header>
      {searchable && scopedItems.length > 0 && (
        <div className={styles.filterBar}>
          <label className={styles.searchBox}>
            <Icon name="search" width={15} height={15} />
            <span className={styles.srOnly}>Filter {title.toLowerCase()}</span>
            <input
              type="search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder={`Search ${title.toLowerCase()}…`}
            />
          </label>
          {statuses.length > 1 && (
            <label className={styles.statusSelect}>
              <span className={styles.srOnly}>Filter by status</span>
              <select value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
                <option value="">All statuses</option>
                {statuses.map(status => <option key={status} value={status}>{humanStatus(status, kind)}</option>)}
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
          {filtered.map(entry => <RecordRow key={entry.id} kind={kind} entry={entry} names={names} />)}
        </ul>
      )}
      {scopedItems.length > 0 && filtered.length === 0 && (
        <div className={styles.emptyBox}>
          <p>No {title.toLowerCase()} match your filter.</p>
          <Button variant="secondary" onClick={() => { setQuery(''); setStatusFilter(''); }}>Clear filter</Button>
        </div>
      )}
      {!scopedItems.length && !records.loading && !records.error && (
        <div className={styles.emptyBox}>
          <strong>{kind === 'RUNS' ? 'No runs yet' : 'No snapshots yet'}</strong>
          <Link className={controls.button} href="/experiments/new/">New experiment</Link>
        </div>
      )}
      {records.loading && !scopedItems.length && (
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
      {records.hasMore && !records.error && (
        <div className={styles.footer}>
          <Button variant="secondary" busy={records.loading} onClick={records.more}>Load more</Button>
        </div>
      )}
    </section>
  );
}

type DraftConfigItem = { kind: 'DRAFTS' | 'SNAPSHOTS'; entry: Entry };

export function ExperimentHub() {
  const { selectedProject, scopedSystems } = useSystemScope();
  const names = useExperimentNames();
  const [tab, setTab] = useState<'RESULTS' | 'DRAFTS'>('RESULTS');
  const [draftsTabOpened, setDraftsTabOpened] = useState(false);
  const runs = useExperimentRecords('RUNS', 20, true);
  const drafts = useExperimentRecords('DRAFTS', 20, true);
  const snapshots = useExperimentRecords('SNAPSHOTS', 20, draftsTabOpened || tab === 'DRAFTS');
  const resultsTabRef = useRef<HTMLButtonElement>(null);
  const draftsTabRef = useRef<HTMLButtonElement>(null);

  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [draftTypeFilter, setDraftTypeFilter] = useState<'ALL' | 'DRAFTS' | 'SNAPSHOTS'>('ALL');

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
    setTab(next);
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
            <span className={styles.segmentCount}>
              {runs.loading && scopedRuns.length === 0 ? '…' : `${scopedRuns.length}${!selectedProject && runs.hasMore ? '+' : ''}`}
            </span>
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
            {(draftsTabOpened || tab === 'DRAFTS') && (
              <span className={styles.segmentCount}>
                {draftsLoading && combinedDraftConfigs.length === 0 ? '…' : `${combinedDraftConfigs.length}${!selectedProject && draftsHasMore ? '+' : ''}`}
              </span>
            )}
          </button>
        </div>

        <div className={styles.toolbarFilters}>
          <label className={styles.searchBox}>
            <Icon name="search" width={15} height={15} />
            <span className={styles.srOnly}>Search experiments</span>
            <input
              type="search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder={tab === 'RESULTS' ? 'Search runs…' : 'Search drafts…'}
            />
          </label>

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
              <span className={styles.srOnly}>Filter draft stage</span>
              <select value={draftTypeFilter} onChange={event => setDraftTypeFilter(event.target.value as 'ALL' | 'DRAFTS' | 'SNAPSHOTS')}>
                <option value="ALL">All</option>
                <option value="DRAFTS">Drafts</option>
                <option value="SNAPSHOTS">Snapshots</option>
              </select>
            </label>
          )}

          {(query || statusFilter || draftTypeFilter !== 'ALL') && (
            <button type="button" className={styles.clearFilter} onClick={() => { setQuery(''); setStatusFilter(''); setDraftTypeFilter('ALL'); }}>
              Clear
            </button>
          )}

          <Button variant="secondary" disabled={tab === 'RESULTS' ? runs.loading : draftsLoading} onClick={refreshAll} aria-label="Refresh experiments">
            <Icon name="refresh" width={14} height={14} />Refresh
          </Button>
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
              <p>No run results match your filter.</p>
              <Button variant="secondary" onClick={() => { setQuery(''); setStatusFilter(''); }}>Clear filter</Button>
            </div>
          )}
          {!scopedRuns.length && !runs.loading && !runs.error && (
            <div className={styles.emptyBox}>
              <strong>No run results yet</strong>
              <p>Finalize a draft and start a run to view results here.</p>
              <div className={styles.emptyActions}>
                {combinedDraftConfigs.length > 0 ? (
                  <Button onClick={() => selectTab('DRAFTS')}>View drafts</Button>
                ) : (
                  <Link className={controls.button} href="/experiments/new/">New experiment</Link>
                )}
              </div>
            </div>
          )}
          {runs.loading && !scopedRuns.length && (
            <div className={styles.loadingRows} role="status" aria-label="Loading run results">
              <span className={styles.skeletonRow} />
              <span className={styles.skeletonRow} />
            </div>
          )}
          {runs.error && (
            <div className={styles.message}>
              <Notice title="Cannot load run results" tone="error">{runs.error}</Notice>
              <Button onClick={runs.retry}>Try again</Button>
            </div>
          )}
          {runs.hasMore && !runs.error && (
            <div className={styles.footer}>
              <Button variant="secondary" busy={runs.loading} onClick={runs.more}>Load more</Button>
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
              <p>No drafts match your filter.</p>
              <Button variant="secondary" onClick={() => { setQuery(''); setDraftTypeFilter('ALL'); }}>Clear filter</Button>
            </div>
          )}
          {!combinedDraftConfigs.length && !draftsLoading && !draftsError && (
            <div className={styles.emptyBox}>
              <strong>No drafts yet</strong>
              <Link className={controls.button} href="/experiments/new/">New experiment</Link>
            </div>
          )}
          {draftsLoading && !combinedDraftConfigs.length && (
            <div className={styles.loadingRows} role="status" aria-label="Loading drafts">
              <span className={styles.skeletonRow} />
              <span className={styles.skeletonRow} />
            </div>
          )}
          {draftsError && (
            <div className={styles.message}>
              <Notice title="Cannot load drafts" tone="error">{draftsError}</Notice>
              <Button onClick={refreshAll}>Try again</Button>
            </div>
          )}
          {draftsHasMore && !draftsError && (
            <div className={styles.footer}>
              <Button variant="secondary" busy={draftsLoading} onClick={() => { if (drafts.hasMore) drafts.more(); if (snapshots.hasMore) snapshots.more(); }}>
                Load more
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
