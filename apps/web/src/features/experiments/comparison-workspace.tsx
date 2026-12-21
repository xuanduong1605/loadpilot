'use client';

import Link from 'next/link';
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../../lib/api';
import { formatLoadUnit, formatUtcDateTime, humanize, UUID_PATTERN } from '../../lib/format';
import { Button, Notice } from '../../components/form-controls';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import { useSystemScope } from '../../components/system-scope';
import controls from '../../components/form-controls.module.css';
import { resolveExperimentName, useExperimentNames } from './experiment-names';
import { useExperimentRecords, type Entry } from './experiment-records';
import {
  changedScriptLines,
  compactUtcOptionTime,
  evaluateRows,
  snapshotExportFilename,
  type ComparisonRow,
  type EvaluatedRow,
  type Snapshot,
} from './snapshot-comparison';
import styles from './comparison.module.css';

type RowGroup = {
  id: string;
  title: string;
  rows: EvaluatedRow[];
};

function formatNumberWithUnit(value: number | null | undefined, unit: string): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${value.toLocaleString('en')} ${unit}`;
}

function formatErrorRate(snapshot: Snapshot): string {
  const ratio = snapshot.inputs.sloPolicy?.maximumErrorRatio ?? snapshot.inputs.settings.maximumErrorRatio;
  if (ratio == null || !Number.isFinite(ratio)) return '—';
  return `≤ ${Number((ratio * 100).toPrecision(12))}%`;
}

function formatErrorRateTitle(snapshot: Snapshot): string | undefined {
  const ratio = snapshot.inputs.sloPolicy?.maximumErrorRatio ?? snapshot.inputs.settings.maximumErrorRatio;
  return ratio != null && Number.isFinite(ratio) ? `Configured ratio: ${ratio}` : undefined;
}

function formatResourceSlos(snapshot: Snapshot): string {
  const list = snapshot.inputs.sloPolicy?.resourceConditions;
  if (!list || list.length === 0) return 'Not configured';
  return list
    .map(c => (c.metric === 'CPU_USAGE_MILLICORES'
      ? `CPU ≤ ${c.threshold.toLocaleString('en')} mCPU`
      : `Memory ≤ ${c.threshold.toLocaleString('en')} MiB`))
    .sort()
    .join(' · ');
}

function formatThroughputSlo(snapshot: Snapshot): string {
  const slo = snapshot.inputs.sloPolicy;
  if (!slo?.throughputKind || slo.minimumThroughputRps == null) return 'Not configured';
  return `${humanize(slo.throughputKind)} ≥ ${slo.minimumThroughputRps.toLocaleString('en')} req/s`;
}

function formatLoadStages(snapshot: Snapshot): string {
  const stages = snapshot.inputs.loadProfile?.stages;
  if (!stages || stages.length === 0) return '—';
  const unit = formatLoadUnit(snapshot.inputs.loadUnit);
  return stages.map(s => `${s.durationSeconds} s → ${s.targetRate} ${unit}`).join(', ');
}

function optionDisplay(entry: Entry, names: Record<string, string>): string {
  const title = resolveExperimentName(entry, names);
  const version = entry.scriptVersion != null ? ` · v${entry.scriptVersion}` : '';
  return `${title}${version} (${compactUtcOptionTime(entry.listedAt)})`;
}

function snapshotDisplay(snapshot: Snapshot, names: Record<string, string>): string {
  return resolveExperimentName({
    id: snapshot.id,
    displayName: snapshot.displayName ?? snapshot.inputs.displayName,
    targetName: snapshot.inputs.target.name,
    scriptName: snapshot.inputs.scenario.script.name,
    scriptVersion: snapshot.inputs.scenario.script.version,
  }, names);
}

export function ComparisonWorkspace() {
  const { selectedProject, scopedSystems } = useSystemScope();
  const names = useExperimentNames();
  const records = useExperimentRecords('SNAPSHOTS');

  const [ids, setIds] = useState<[string, string]>(['', '']);
  const [urlHydrated, setUrlHydrated] = useState(false);
  const [userTouched, setUserTouched] = useState(false);
  const [snapshots, setSnapshots] = useState<[Snapshot | null, Snapshot | null]>([null, null]);
  const [slotErrors, setSlotErrors] = useState<[string, string]>(['', '']);
  const [onlyDiffs, setOnlyDiffs] = useState(false);
  const [provenanceOpen, setProvenanceOpen] = useState(false);
  const [allProjects, setAllProjects] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [announcement, setAnnouncement] = useState('');
  const [tableOverflows, setTableOverflows] = useState(false);

  const cacheRef = useRef<Map<string, Snapshot>>(new Map());
  const tableWrapRef = useRef<HTMLDivElement>(null);

  // Hydrate deep-linked ?baseline=...&candidate=... once on mount
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const b = params.get('baseline') ?? '';
      const c = params.get('candidate') ?? '';
      const validB = UUID_PATTERN.test(b) ? b : '';
      const validC = UUID_PATTERN.test(c) ? c : '';
      if (validB || validC) {
        setIds([validB, validC]);
        setUserTouched(true);
      }
    } catch { /* ignore unavailable location */ }
    setUrlHydrated(true);
  }, []);

  const scopedNames = useMemo(() => new Set(scopedSystems.map(s => s.name)), [scopedSystems]);

  const hasInProjectRecords = useMemo(() => {
    if (!selectedProject || scopedNames.size === 0) return false;
    return records.items.some(entry => entry.targetName != null && scopedNames.has(entry.targetName));
  }, [records.items, selectedProject, scopedNames]);

  const hasOutOfProjectRecords = useMemo(() => {
    if (!selectedProject || scopedNames.size === 0) return false;
    return records.items.some(entry => entry.targetName == null || !scopedNames.has(entry.targetName));
  }, [records.items, selectedProject, scopedNames]);

  const emptyProjectFallback = Boolean(
    selectedProject && !allProjects && scopedNames.size > 0 && records.items.length > 0 && !hasInProjectRecords,
  );

  const availableRecords = useMemo(() => {
    if (!selectedProject || allProjects || scopedNames.size === 0 || !hasInProjectRecords) return records.items;
    return records.items.filter(entry => entry.targetName != null && scopedNames.has(entry.targetName));
  }, [records.items, selectedProject, scopedNames, allProjects, hasInProjectRecords]);

  // Auto-load the 2 most recent finalized snapshots when arriving with no explicit URL selection
  useEffect(() => {
    if (!urlHydrated || userTouched || records.loading) return;
    if (ids[0] || ids[1]) return;
    if (availableRecords.length >= 2) {
      setIds([availableRecords[0].id, availableRecords[1].id]);
    } else if (availableRecords.length === 1) {
      setIds([availableRecords[0].id, '']);
    }
  }, [urlHydrated, userTouched, records.loading, availableRecords, ids]);

  // Persist ?baseline=&candidate= in the URL for shareability & reload resilience
  useEffect(() => {
    if (!urlHydrated) return;
    try {
      const url = new URL(window.location.href);
      if (ids[0]) url.searchParams.set('baseline', ids[0]);
      else url.searchParams.delete('baseline');
      if (ids[1]) url.searchParams.set('candidate', ids[1]);
      else url.searchParams.delete('candidate');
      const next = `${url.pathname}${url.search}${url.hash}`;
      const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (next !== current) window.history.replaceState(null, '', next);
    } catch { /* ignore history restrictions */ }
  }, [ids, urlHydrated]);

  // Fetch uncached selected snapshots independently so one failure does not discard the other
  useEffect(() => {
    const [leftId, rightId] = ids;
    if (!leftId && !rightId) {
      setSnapshots([null, null]);
      setSlotErrors(['', '']);
      setBusy(false);
      return;
    }

    const cachedLeft = leftId ? cacheRef.current.get(leftId) ?? null : null;
    const cachedRight = rightId ? cacheRef.current.get(rightId) ?? null : null;

    if ((!leftId || cachedLeft) && (!rightId || cachedRight)) {
      setSnapshots([cachedLeft, cachedRight]);
      setSlotErrors(['', '']);
      setBusy(false);
      return;
    }

    let active = true;
    const controller = new AbortController();
    setSnapshots([cachedLeft, cachedRight]);
    setSlotErrors(['', '']);
    setBusy(true);

    async function loadOne(id: string): Promise<Snapshot | null> {
      if (!id) return null;
      const hit = cacheRef.current.get(id);
      if (hit) return hit;
      const value = await api<Snapshot>(`/api/experiments/snapshots/${encodeURIComponent(id)}`, { signal: controller.signal });
      if (value.id !== id || !/^[a-f0-9]{64}$/.test(value.sha256)) {
        throw new Error('Could not verify the selected snapshot.');
      }
      cacheRef.current.set(id, value);
      return value;
    }

    void Promise.allSettled([loadOne(leftId), loadOne(rightId)])
      .then(([leftRes, rightRes]) => {
        if (!active || controller.signal.aborted) return;
        setSnapshots([
          leftRes.status === 'fulfilled' ? leftRes.value : null,
          rightRes.status === 'fulfilled' ? rightRes.value : null,
        ]);
        setSlotErrors([
          leftRes.status === 'rejected'
            ? (leftRes.reason instanceof Error ? leftRes.reason.message : 'Cannot open baseline snapshot.')
            : '',
          rightRes.status === 'rejected'
            ? (rightRes.reason instanceof Error ? rightRes.reason.message : 'Cannot open candidate snapshot.')
            : '',
        ]);
      })
      .finally(() => {
        if (active) setBusy(false);
      });

    return () => { active = false; controller.abort(); };
  }, [ids, retryCount]);

  // Measure horizontal scroll overflow to avoid stray desktop tabIndex={0} stops
  useEffect(() => {
    const el = tableWrapRef.current;
    if (!el) return;
    const measure = () => setTableOverflows(el.scrollWidth > el.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [snapshots, onlyDiffs]);

  const groupedOptions = useMemo(() => {
    const groups = new Map<string, Entry[]>();
    for (const entry of availableRecords) {
      const key = entry.targetName || 'Unnamed service';
      const bucket = groups.get(key);
      if (bucket) bucket.push(entry);
      else groups.set(key, [entry]);
    }
    return Array.from(groups.entries());
  }, [availableRecords]);

  const availableIdSet = useMemo(() => new Set(availableRecords.map(e => e.id)), [availableRecords]);

  function swap() {
    if (!ids[0] || !ids[1]) return;
    setUserTouched(true);
    setIds(([left, right]) => [right, left]);
    setSnapshots(([left, right]) => [right, left]);
    setSlotErrors(([left, right]) => [right, left]);
    setAnnouncement('Swapped baseline and candidate snapshots.');
  }

  function clearSelection() {
    setUserTouched(true);
    setIds(['', '']);
    setOnlyDiffs(false);
    setAnnouncement('Cleared snapshot selection.');
  }

  function retryFailed() {
    if (slotErrors[0] && ids[0]) cacheRef.current.delete(ids[0]);
    if (slotErrors[1] && ids[1]) cacheRef.current.delete(ids[1]);
    setRetryCount(v => v + 1);
  }

  function download(index: 0 | 1) {
    const snapshot = snapshots[index];
    if (!snapshot) return;
    const filename = snapshotExportFilename(snapshot, index === 0 ? 'baseline' : 'candidate');
    const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot, null, 2) + '\n'], { type: 'application/json;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setAnnouncement(`Downloaded ${filename}`);
  }

  const sameSnapshot = Boolean(ids[0] && ids[0] === ids[1]);
  const bothLoaded = Boolean(snapshots[0] && snapshots[1]);
  const differentTargets = Boolean(snapshots[0] && snapshots[1] && snapshots[0].inputs.target.id !== snapshots[1].inputs.target.id);
  const singleSnapshot = snapshots[0] ?? snapshots[1];

  // Determine which target-identity fields are identical and belong in the 1-line shared context strip
  const targetMetaRows = useMemo<ComparisonRow[]>(() => [
    ['Service', item => item.inputs.target.name],
    ['Environment', item => humanize(item.inputs.target.environment)],
    ['Workload', item => `${item.inputs.target.namespace} / ${item.inputs.target.deployment} / ${item.inputs.target.container}`, { mono: true }],
    ['Endpoint', item => item.inputs.target.baseUrl, { mono: true }],
  ], []);

  const evaluatedTargetMeta = useMemo(() => evaluateRows(targetMetaRows, snapshots), [targetMetaRows, snapshots]);
  const sharedTargetMeta = evaluatedTargetMeta.filter(row => !row.changed);
  const differingTargetMeta = evaluatedTargetMeta.filter(row => row.changed);

  const primaryGroups = useMemo<RowGroup[]>(() => {
    const scriptRows: ComparisonRow[] = [
      ['Script', item => `${item.inputs.scenario.script.name} · v${item.inputs.scenario.script.version}`],
      ['Target revision', item => String(item.inputs.target.revision), { mono: true }],
    ];

    const loadRows: ComparisonRow[] = [
      ['Mode & shape', item => item.inputs.loadProfile
        ? `${item.inputs.loadProfile.mode === 'ADAPTIVE_LOAD' ? 'Adaptive' : 'Single run'} · ${humanize(item.inputs.loadProfile.shape)}`
        : (item.inputs.mode ? humanize(item.inputs.mode) : '—')],
      ['Load bounds', item => `${item.inputs.settings.minimumRate}–${item.inputs.settings.maximumRate} ${formatLoadUnit(item.inputs.loadUnit)}`, { mono: true }],
      ['Start rate', item => formatNumberWithUnit(item.inputs.loadProfile?.startRate, formatLoadUnit(item.inputs.loadUnit)), { mono: true }],
      ['Measurement rate', item => formatNumberWithUnit(item.inputs.measurementRate, formatLoadUnit(item.inputs.loadUnit)), { mono: true }],
      ['Load stages', formatLoadStages, { mono: true }],
      ['Duration / warm-up', item => `${item.inputs.settings.durationSeconds} s / ${item.inputs.settings.warmupSeconds} s`, { mono: true }],
      ['Measurement window', item => formatNumberWithUnit(item.inputs.measurementSeconds, 's'), { mono: true }],
    ];

    const sloRows: ComparisonRow[] = [
      ['Latency SLO', item => item.inputs.sloPolicy
        ? `${item.inputs.sloPolicy.latencyPercentile.toLowerCase()} ≤ ${item.inputs.sloPolicy.latencyThresholdMs} ms`
        : `p95 ≤ ${item.inputs.settings.p95LatencyMs} ms`, { mono: true }],
      ['Max error rate', formatErrorRate, { mono: true, title: formatErrorRateTitle }],
      ['Throughput SLO', formatThroughputSlo, { mono: true }],
      ['Resource SLOs', formatResourceSlos, { mono: true }],
    ];

    const evalScript = [...differingTargetMeta, ...evaluateRows(scriptRows, snapshots)];
    const evalLoad = evaluateRows(loadRows, snapshots).filter(r => r.changed || r.left !== '—' || r.right !== '—');
    const evalSlo = evaluateRows(sloRows, snapshots).filter(
      r => r.changed || (r.left !== 'Not configured' && r.left !== '—') || (r.right !== 'Not configured' && r.right !== '—') || r.label === 'Latency SLO' || r.label === 'Max error rate',
    );

    return [
      { id: 'target-script', title: 'Script & target', rows: evalScript },
      { id: 'load-profile', title: 'Load profile', rows: evalLoad },
      { id: 'slo-targets', title: 'SLO targets', rows: evalSlo },
    ].filter(group => group.rows.length > 0);
  }, [differingTargetMeta, snapshots]);

  const secondaryRows = useMemo<EvaluatedRow[]>(() => {
    const rows: ComparisonRow[] = [
      ['Executor', item => item.inputs.executor ?? '—', { mono: true }],
      ['Workers', item => item.inputs.executionBounds?.workerCount != null ? String(item.inputs.executionBounds.workerCount) : '—', { mono: true }],
      ['Generator VUs', item => item.inputs.executionBounds?.maximumVUs != null
        ? `${item.inputs.executionBounds.preAllocatedVUs ?? '—'} pre / ${item.inputs.executionBounds.maximumVUs} max` : '—', { mono: true }],
      ['Generator CPU', item => formatNumberWithUnit(item.inputs.executionBounds?.generatorCpuMillicores, 'mCPU'), { mono: true }],
      ['Generator memory', item => formatNumberWithUnit(item.inputs.executionBounds?.generatorMemoryMiB, 'MiB'), { mono: true }],
      ['Repetitions', item => item.inputs.settings.repetitions != null ? String(item.inputs.settings.repetitions) : '—', { mono: true }],
      ['Maximum runs', item => item.inputs.settings.maximumRuns != null ? String(item.inputs.settings.maximumRuns) : '—', { mono: true }],
      ['Total budget', item => formatNumberWithUnit(item.inputs.settings.totalBudgetSeconds, 's'), { mono: true }],
      ['Search precision', item => formatNumberWithUnit(item.inputs.executionBounds?.precisionIterationsPerSecond, formatLoadUnit(item.inputs.loadUnit)), { mono: true }],
      ['Request timeout', item => formatNumberWithUnit(item.inputs.executionBounds?.requestTimeoutMs, 'ms'), { mono: true }],
      ['Startup timeout', item => formatNumberWithUnit(item.inputs.executionBounds?.startupTimeoutSeconds, 's'), { mono: true }],
      ['Graceful stop', item => formatNumberWithUnit(item.inputs.executionBounds?.gracefulStopSeconds, 's'), { mono: true }],
      ['Maximum attempts', item => item.inputs.executionBounds?.maximumAttemptsPerRun != null ? String(item.inputs.executionBounds.maximumAttemptsPerRun) : '—', { mono: true }],
      ['Service ID', item => item.inputs.target.id, { mono: true }],
      ['Script ID', item => item.inputs.scenario.script.scenarioId, { mono: true }],
      ['Script SHA-256', item => item.inputs.scenario.script.sha256, { mono: true }],
    ];
    return evaluateRows(rows, snapshots).filter(r => r.changed || r.left !== '—' || r.right !== '—');
  }, [snapshots]);

  const primaryDiffCount = useMemo(
    () => primaryGroups.reduce((sum, g) => sum + g.rows.filter(r => r.changed).length, 0),
    [primaryGroups],
  );
  const secondaryDiffCount = useMemo(
    () => secondaryRows.filter(r => r.changed).length,
    [secondaryRows],
  );
  const totalDiffCount = sameSnapshot ? 0 : primaryDiffCount + secondaryDiffCount;

  // Auto-open Execution bounds & provenance when Differences only is enabled and secondary diffs exist
  useEffect(() => {
    if (onlyDiffs && secondaryDiffCount > 0) {
      setProvenanceOpen(true);
    }
  }, [onlyDiffs, secondaryDiffCount]);

  const visibleGroups = useMemo(() => {
    if (!onlyDiffs) return primaryGroups;
    return primaryGroups
      .map(g => ({ ...g, rows: g.rows.filter(r => r.changed) }))
      .filter(g => g.rows.length > 0);
  }, [primaryGroups, onlyDiffs]);

  const visibleSecondaryRows = useMemo(
    () => (onlyDiffs ? secondaryRows.filter(r => r.changed) : secondaryRows),
    [secondaryRows, onlyDiffs],
  );

  const scriptDiffLines = useMemo(() => {
    if (!bothLoaded || sameSnapshot) return null;
    const leftSrc = snapshots[0]?.inputs.scenario.script.source;
    const rightSrc = snapshots[1]?.inputs.scenario.script.source;
    if (leftSrc == null || rightSrc == null) return null;
    if (leftSrc === rightSrc && snapshots[0]!.inputs.scenario.script.sha256 === snapshots[1]!.inputs.scenario.script.sha256) {
      return null;
    }
    const diff = changedScriptLines(leftSrc, rightSrc);
    return diff === 'Same script content' ? null : diff.split('\n');
  }, [bothLoaded, sameSnapshot, snapshots]);

  function renderCell(value: string, mono: boolean): ReactNode {
    if (mono && value !== '—' && value !== 'Not configured') return <code>{value}</code>;
    return value;
  }

  function handleDiffToggle(checked: boolean) {
    setOnlyDiffs(checked);
    setAnnouncement(
      checked
        ? `Showing ${totalDiffCount} ${totalDiffCount === 1 ? 'difference' : 'differences'} only.`
        : 'Showing all comparison parameters.',
    );
  }

  const anySlotError = Boolean(slotErrors[0] || slotErrors[1]);

  return (
    <div className={styles.stack}>
      <PageHeading
        title="Compare & Export"
        description="Compare finalized experiment inputs and export reproducible JSON."
        actions={
          <Link className={`${controls.button} ${controls.secondary}`} href="/experiments/">
            Measured runs <Icon name="arrow" width={14} height={14} />
          </Link>
        }
      />

      <section className={styles.selectorBar} aria-label="Select snapshots to compare">
        <div className={styles.selectorForm}>
          {[0, 1].map(index => {
            const id = ids[index];
            const loaded = snapshots[index];
            const outsideScope = Boolean(id && !availableIdSet.has(id));
            return (
              <Fragment key={index}>
                <div className={styles.field}>
                  <label htmlFor={`comparison-input-${index}`}>
                    {index === 0 ? 'Baseline snapshot' : 'Candidate snapshot'}
                  </label>
                  <select
                    id={`comparison-input-${index}`}
                    value={id}
                    disabled={!availableRecords.length && !outsideScope}
                    onChange={event => {
                      const next = event.target.value;
                      setUserTouched(true);
                      setIds(previous => (index === 0 ? [next, previous[1]] : [previous[0], next]));
                    }}
                  >
                    <option value="">Choose finalized snapshot</option>
                    {outsideScope && (
                      <optgroup label="Selected outside current view">
                        <option value={id}>
                          {loaded
                            ? `${snapshotDisplay(loaded, names)} · v${loaded.inputs.scenario.script.version} (${compactUtcOptionTime(loaded.createdAt)})`
                            : `Selected snapshot (${id.slice(0, 8)})`}
                        </option>
                      </optgroup>
                    )}
                    {groupedOptions.map(([serviceName, entries]) => (
                      <optgroup key={serviceName} label={serviceName}>
                        {entries.map(entry => (
                          <option key={entry.id} value={entry.id}>{optionDisplay(entry, names)}</option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </div>
                {index === 0 && (
                  <div className={styles.swapSlot}>
                    <Button
                      variant="secondary"
                      disabled={!ids[0] || !ids[1] || busy}
                      onClick={swap}
                      aria-label="Swap baseline and candidate snapshots"
                    >
                      <Icon name="swap" width={14} height={14} />Swap
                    </Button>
                  </div>
                )}
              </Fragment>
            );
          })}
        </div>

        <div className={styles.selectorMeta}>
          <div className={styles.selectorMetaLeft}>
            {selectedProject && !allProjects && hasInProjectRecords && hasOutOfProjectRecords && (
              <StatusBadge tone="info">{selectedProject.name}</StatusBadge>
            )}
            {emptyProjectFallback && selectedProject && (
              <span>No snapshots in {selectedProject.name} yet — showing all projects.</span>
            )}
            {(busy || records.loading) && (
              <span role="status">{busy ? 'Loading selected inputs…' : 'Loading snapshots…'}</span>
            )}
            {!records.loading && !records.error && availableRecords.length > 0 && (
              <span>
                Showing {availableRecords.length} {availableRecords.length === 1 ? 'snapshot' : 'snapshots'}
              </span>
            )}
            {records.hasMore && !records.error && (
              <button
                type="button"
                className={styles.inlineActionBtn}
                disabled={records.loading}
                onClick={records.more}
              >
                {records.loading ? 'Loading…' : 'Load older'}
              </button>
            )}
          </div>

          <div className={styles.selectorMetaRight}>
            {hasOutOfProjectRecords && !emptyProjectFallback && (
              <label className={styles.scopeToggle}>
                <input
                  type="checkbox"
                  checked={allProjects}
                  onChange={event => setAllProjects(event.target.checked)}
                />
                <span>Show all projects</span>
              </label>
            )}
            {(ids[0] || ids[1]) && (
              <button type="button" className={styles.inlineActionBtn} onClick={clearSelection}>
                Clear
              </button>
            )}
          </div>
        </div>

        {records.error && (
          <div className={styles.selectorError}>
            <Notice title="Cannot load snapshots" tone="error">{records.error}</Notice>
            <Button variant="secondary" onClick={records.retry}>Try again</Button>
          </div>
        )}
      </section>

      {anySlotError && (
        <Notice title="Cannot open snapshot" tone="error">
          <p>{[slotErrors[0], slotErrors[1]].filter(Boolean).join(' ')}</p>
          <div>
            <Button variant="secondary" onClick={retryFailed}>Try again</Button>
          </div>
        </Notice>
      )}

      {sameSnapshot && (
        <Notice title="Same snapshot selected">
          Baseline and Candidate point to the same snapshot. Choose a second snapshot to compare differences.
        </Notice>
      )}

      {differentTargets && (
        <Notice title="Different services" tone="warning">
          These snapshots target different workloads. Compare parameters with that difference in mind.
        </Notice>
      )}

      {!snapshots.some(Boolean) && !busy && !records.loading && !records.error && (
        <div className={styles.emptyGuide}>
          <p>
            {records.items.length
              ? 'Select one snapshot to export JSON, or two to compare.'
              : 'No finalized snapshots yet.'}
          </p>
          {!records.items.length && (
            <Link className={controls.button} href="/experiments/new/">
              <Icon name="plus" width={15} height={15} />Configure experiment
            </Link>
          )}
        </div>
      )}

      {snapshots.some(Boolean) && (
        <section className={styles.panel} aria-labelledby="candidate-matrix-title">
          <div className={styles.panelHead}>
            <div className={styles.panelTitleRow}>
              <Icon name="compare" width={16} height={16} />
              <h2 id="candidate-matrix-title">Input comparison</h2>
              {bothLoaded && (
                sameSnapshot ? (
                  <StatusBadge tone="neutral">Same snapshot</StatusBadge>
                ) : (
                  <StatusBadge tone={totalDiffCount > 0 ? 'info' : 'success'}>
                    {totalDiffCount === 0
                      ? 'Identical inputs'
                      : `${totalDiffCount} ${totalDiffCount === 1 ? 'difference' : 'differences'}`}
                  </StatusBadge>
                )
              )}
            </div>
            <div className={styles.headActions}>
              {bothLoaded && !sameSnapshot && totalDiffCount > 0 && (
                <label className={styles.diffToggle}>
                  <input
                    type="checkbox"
                    checked={onlyDiffs}
                    onChange={event => handleDiffToggle(event.target.checked)}
                  />
                  <span>Differences only</span>
                </label>
              )}
              {snapshots[0] && (
                <button type="button" className={styles.exportBtn} onClick={() => download(0)}>
                  <Icon name="download" width={13} height={13} />Baseline JSON
                </button>
              )}
              {snapshots[1] && (
                <button type="button" className={styles.exportBtn} onClick={() => download(1)}>
                  <Icon name="download" width={13} height={13} />Candidate JSON
                </button>
              )}
            </div>
          </div>

          {singleSnapshot && sharedTargetMeta.length > 0 && (
            <dl className={styles.sharedStrip} aria-label="Shared target configuration">
              {sharedTargetMeta.map(item => (
                <div key={item.label} className={styles.sharedItem}>
                  <dt>{item.label}</dt>
                  <dd className={item.mono ? styles.monoText : undefined}>
                    {snapshots[0] ? item.left : item.right}
                  </dd>
                </div>
              ))}
            </dl>
          )}

          {onlyDiffs && visibleGroups.length === 0 ? (
            <div className={styles.noPrimaryDiffs}>
              No differences in Script, Load profile, or SLO targets.{' '}
              {secondaryDiffCount > 0 && (
                <>Showing {secondaryDiffCount} {secondaryDiffCount === 1 ? 'change' : 'changes'} in Execution bounds &amp; provenance below.</>
              )}
            </div>
          ) : (
            <div
              ref={tableWrapRef}
              className={styles.tableScroll}
              role="region"
              aria-label="Snapshot input comparison"
              tabIndex={tableOverflows ? 0 : undefined}
            >
              <table className={styles.table}>
                <colgroup>
                  <col className={styles.colParam} />
                  <col className={styles.colValue} />
                  <col className={styles.colValue} />
                </colgroup>
                <thead>
                  <tr>
                    <th scope="col">Parameter</th>
                    <th scope="col">
                      <span className={styles.colHeadTop}>
                        <span>Baseline</span>
                        {snapshots[0] && (
                          <Link
                            className={styles.colReviewLink}
                            href={`/experiments/review/?snapshot=${encodeURIComponent(snapshots[0].id)}`}
                          >
                            Review <Icon name="arrow" width={12} height={12} />
                          </Link>
                        )}
                      </span>
                      {snapshots[0] && (
                        <span className={styles.colHeadSub}>
                          {snapshotDisplay(snapshots[0], names)} · <time dateTime={snapshots[0].createdAt}>{formatUtcDateTime(snapshots[0].createdAt)}</time>
                        </span>
                      )}
                    </th>
                    <th scope="col">
                      <span className={styles.colHeadTop}>
                        <span>Candidate</span>
                        {snapshots[1] && (
                          <Link
                            className={styles.colReviewLink}
                            href={`/experiments/review/?snapshot=${encodeURIComponent(snapshots[1].id)}`}
                          >
                            Review <Icon name="arrow" width={12} height={12} />
                          </Link>
                        )}
                      </span>
                      {snapshots[1] && (
                        <span className={styles.colHeadSub}>
                          {snapshotDisplay(snapshots[1], names)} · <time dateTime={snapshots[1].createdAt}>{formatUtcDateTime(snapshots[1].createdAt)}</time>
                        </span>
                      )}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visibleGroups.map(group => (
                    <Fragment key={group.id}>
                      <tr className={styles.groupRow}>
                        <th scope="colgroup" colSpan={3}>{group.title}</th>
                      </tr>
                      {group.rows.map(({ label, left, right, leftTitle, rightTitle, changed, mono }) => (
                        <tr key={label} className={changed ? styles.changedRow : undefined}>
                          <th scope="row">
                            <span className={styles.paramCell}>
                              <span>{label}</span>
                              {changed && <span className={styles.diffTag}>Changed</span>}
                            </span>
                          </th>
                          <td data-label="Baseline" title={leftTitle}>{renderCell(left, mono)}</td>
                          <td data-label="Candidate" title={rightTitle}>{renderCell(right, mono)}</td>
                        </tr>
                      ))}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {scriptDiffLines && (
            <details className={styles.disclosure}>
              <summary className={styles.disclosureSummary}>
                <span className={styles.disclosureTitle}>Script source diff</span>
                <span className={styles.disclosureMeta}>
                  {scriptDiffLines.length} changed {scriptDiffLines.length === 1 ? 'line' : 'lines'}
                </span>
              </summary>
              <div className={styles.scriptDiffBody}>
                <pre className={styles.diffPre}>
                  {scriptDiffLines.map((line, idx) => (
                    <span
                      key={idx}
                      className={
                        line.startsWith('+ ')
                          ? styles.diffAdd
                          : line.startsWith('- ')
                            ? styles.diffRemove
                            : undefined
                      }
                    >
                      {line}
                      {'\n'}
                    </span>
                  ))}
                </pre>
              </div>
            </details>
          )}

          {visibleSecondaryRows.length > 0 && (
            <details
              className={styles.disclosure}
              open={provenanceOpen}
              onToggle={event => setProvenanceOpen(event.currentTarget.open)}
            >
              <summary className={styles.disclosureSummary}>
                <span className={styles.disclosureTitle}>Execution bounds &amp; provenance</span>
                <span className={styles.disclosureMeta}>
                  {visibleSecondaryRows.length} {visibleSecondaryRows.length === 1 ? 'field' : 'fields'}
                  {secondaryDiffCount > 0 ? ` · ${secondaryDiffCount} changed` : ''}
                </span>
              </summary>
              <div className={styles.disclosureTableWrap}>
                <table className={styles.table}>
                  <colgroup>
                    <col className={styles.colParam} />
                    <col className={styles.colValue} />
                    <col className={styles.colValue} />
                  </colgroup>
                  <thead className={styles.srOnly}>
                    <tr>
                      <th scope="col">Parameter</th>
                      <th scope="col">Baseline</th>
                      <th scope="col">Candidate</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleSecondaryRows.map(({ label, left, right, leftTitle, rightTitle, changed, mono }) => (
                      <tr key={label} className={changed ? styles.changedRow : undefined}>
                        <th scope="row">
                          <span className={styles.paramCell}>
                            <span>{label}</span>
                            {changed && <span className={styles.diffTag}>Changed</span>}
                          </span>
                        </th>
                        <td data-label="Baseline" title={leftTitle}>{renderCell(left, mono)}</td>
                        <td data-label="Candidate" title={rightTitle}>{renderCell(right, mono)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
        </section>
      )}

      <span className={styles.srOnly} role="status" aria-live="polite">{announcement}</span>
    </div>
  );
}
