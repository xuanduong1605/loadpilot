'use client';

import Link from 'next/link';
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../../lib/api';
import { useQueryState } from '../../lib/query-state';
import { formatLoadUnit, formatUtcDateTime, humanize, UUID_PATTERN } from '../../lib/format';
import { Button, Notice } from '../../components/form-controls';
import { PageHeading } from '../../components/console-ui';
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
  if (!list || list.length === 0) return 'No limit';
  return list
    .map(c => (c.metric === 'CPU_USAGE_MILLICORES'
      ? `CPU ≤ ${c.threshold.toLocaleString('en')} mCPU`
      : `Memory ≤ ${c.threshold.toLocaleString('en')} MiB`))
    .sort()
    .join(', ');
}

function formatThroughputSlo(snapshot: Snapshot): string {
  const slo = snapshot.inputs.sloPolicy;
  if (!slo?.throughputKind || slo.minimumThroughputRps == null) return 'No limit';
  return `${humanize(slo.throughputKind)} ≥ ${slo.minimumThroughputRps.toLocaleString('en')} req/s`;
}

function formatLoadStages(snapshot: Snapshot): string {
  const stages = snapshot.inputs.loadProfile?.stages;
  if (!stages || stages.length === 0) return '—';
  const unit = formatLoadUnit(snapshot.inputs.loadUnit);
  return stages.map(s => `${s.targetRate} ${unit} for ${s.durationSeconds} s`).join(', ');
}

function optionDisplay(entry: Entry, names: Record<string, string>): string {
  return `${resolveExperimentName(entry, names)}, ${compactUtcOptionTime(entry.listedAt)}`;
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
  const [settingsShown, setSettingsShown] = useQueryState('settings', 'changed');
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
        throw new Error('Cannot load this snapshot.');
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
            ? (leftRes.reason instanceof Error ? leftRes.reason.message : 'Cannot load the baseline.')
            : '',
          rightRes.status === 'rejected'
            ? (rightRes.reason instanceof Error ? rightRes.reason.message : 'Cannot load the candidate.')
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
  }, [snapshots, settingsShown]);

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
    setAnnouncement('Baseline and candidate swapped.');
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
    ['Deployment', item => item.inputs.target.deployment, { mono: true }],
    ['Service URL', item => item.inputs.target.baseUrl, { mono: true }],
  ], []);

  const evaluatedTargetMeta = useMemo(() => evaluateRows(targetMetaRows, snapshots), [targetMetaRows, snapshots]);
  const sharedTargetMeta = evaluatedTargetMeta.filter(row => !row.changed);
  const differingTargetMeta = evaluatedTargetMeta.filter(row => row.changed);

  const primaryGroups = useMemo<RowGroup[]>(() => {
    const scriptRows: ComparisonRow[] = [
      ['Script', item => `${item.inputs.scenario.script.name}, version ${item.inputs.scenario.script.version}`],
      ['Service settings version', item => String(item.inputs.target.revision)],
    ];

    const loadRows: ComparisonRow[] = [
      ['Test mode', item => (item.inputs.loadProfile?.mode ?? item.inputs.mode) === 'ADAPTIVE_LOAD' ? 'Load search' : 'Single run'],
      ['Load shape', item => item.inputs.loadProfile ? humanize(item.inputs.loadProfile.shape) : '—'],
      ['Load range', item => `${item.inputs.settings.minimumRate} to ${item.inputs.settings.maximumRate} ${formatLoadUnit(item.inputs.loadUnit)}`],
      ['Starting rate', item => formatNumberWithUnit(item.inputs.loadProfile?.startRate, formatLoadUnit(item.inputs.loadUnit))],
      ['Measured rate', item => formatNumberWithUnit(item.inputs.measurementRate, formatLoadUnit(item.inputs.loadUnit))],
      ['Load stages', formatLoadStages],
      ['Duration', item => `${item.inputs.settings.durationSeconds} s`],
      ['Warm-up', item => `${item.inputs.settings.warmupSeconds} s`],
      ['Measured time', item => formatNumberWithUnit(item.inputs.measurementSeconds, 's')],
    ];

    const sloRows: ComparisonRow[] = [
      ['Latency', item => item.inputs.sloPolicy
        ? `${item.inputs.sloPolicy.latencyPercentile.toLowerCase()} ≤ ${item.inputs.sloPolicy.latencyThresholdMs} ms`
        : `p95 ≤ ${item.inputs.settings.p95LatencyMs} ms`],
      ['Max error rate', formatErrorRate, { title: formatErrorRateTitle }],
      ['Throughput', formatThroughputSlo],
      ['CPU and memory', formatResourceSlos],
    ];

    const evalScript = [...differingTargetMeta, ...evaluateRows(scriptRows, snapshots)];
    const evalLoad = evaluateRows(loadRows, snapshots).filter(r => r.changed || r.left !== '—' || r.right !== '—');
    const evalSlo = evaluateRows(sloRows, snapshots).filter(
      r => r.changed || (r.left !== 'No limit' && r.left !== '—') || (r.right !== 'No limit' && r.right !== '—') || r.label === 'Latency' || r.label === 'Max error rate',
    );

    return [
      { id: 'target-script', title: 'Service and script', rows: evalScript },
      { id: 'load-profile', title: 'Load', rows: evalLoad },
      { id: 'slo-targets', title: 'SLO', rows: evalSlo },
    ].filter(group => group.rows.length > 0);
  }, [differingTargetMeta, snapshots]);

  const secondaryRows = useMemo<EvaluatedRow[]>(() => {
    const rows: ComparisonRow[] = [
      ['Workers', item => item.inputs.executionBounds?.workerCount != null ? String(item.inputs.executionBounds.workerCount) : '—'],
      ['Starting virtual users', item => item.inputs.executionBounds?.preAllocatedVUs != null ? String(item.inputs.executionBounds.preAllocatedVUs) : '—'],
      ['Max virtual users', item => item.inputs.executionBounds?.maximumVUs != null ? String(item.inputs.executionBounds.maximumVUs) : '—'],
      ['Worker CPU limit', item => formatNumberWithUnit(item.inputs.executionBounds?.generatorCpuMillicores, 'mCPU')],
      ['Worker memory limit', item => formatNumberWithUnit(item.inputs.executionBounds?.generatorMemoryMiB, 'MiB')],
      ['Repetitions per load', item => item.inputs.settings.repetitions != null ? String(item.inputs.settings.repetitions) : '—'],
      ['Max runs', item => item.inputs.settings.maximumRuns != null ? String(item.inputs.settings.maximumRuns) : '—'],
      ['Total time budget', item => formatNumberWithUnit(item.inputs.settings.totalBudgetSeconds, 's')],
      ['Search precision', item => formatNumberWithUnit(item.inputs.executionBounds?.precisionIterationsPerSecond, formatLoadUnit(item.inputs.loadUnit))],
      ['Request timeout', item => formatNumberWithUnit(item.inputs.executionBounds?.requestTimeoutMs, 'ms')],
      ['Worker start timeout', item => formatNumberWithUnit(item.inputs.executionBounds?.startupTimeoutSeconds, 's')],
      ['Stop timeout', item => formatNumberWithUnit(item.inputs.executionBounds?.gracefulStopSeconds, 's')],
      ['Max attempts per run', item => item.inputs.executionBounds?.maximumAttemptsPerRun != null ? String(item.inputs.executionBounds.maximumAttemptsPerRun) : '—'],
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
  const onlyDiffs = bothLoaded && totalDiffCount > 0 && settingsShown !== 'all';

  // Open the last group only when nothing else differs.
  useEffect(() => {
    if (onlyDiffs && secondaryDiffCount > 0 && primaryDiffCount === 0) setProvenanceOpen(true);
  }, [onlyDiffs, primaryDiffCount, secondaryDiffCount]);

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
    if (mono && value !== '—' && value !== 'No limit') return <code>{value}</code>;
    return value;
  }

  function handleSettingsToggle(showAll: boolean) {
    setSettingsShown(showAll ? 'all' : 'changed');
    setAnnouncement(
      !showAll
        ? `Showing ${totalDiffCount} ${totalDiffCount === 1 ? 'difference' : 'differences'} only.`
        : 'Showing all settings.',
    );
  }

  const anySlotError = Boolean(slotErrors[0] || slotErrors[1]);

  return (
    <div className={styles.stack}>
      <PageHeading
        title="Compare"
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
                    {index === 0 ? 'Baseline' : 'Candidate'}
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
                    <option value="">Choose a snapshot</option>
                    {outsideScope && (
                      <optgroup label="Another project">
                        <option value={id}>
                          {loaded
                            ? `${snapshotDisplay(loaded, names)}, ${compactUtcOptionTime(loaded.createdAt)}`
                            : 'Loading snapshot'}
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
                      Swap
                    </Button>
                  </div>
                )}
              </Fragment>
            );
          })}
        </div>

        {(emptyProjectFallback || (records.hasMore && !records.error) || hasOutOfProjectRecords) && <div className={styles.selectorMeta}>
          <div className={styles.selectorMetaLeft}>
            {emptyProjectFallback && selectedProject && <span>{selectedProject.name} has no snapshots, so all projects are listed.</span>}
            {records.hasMore && !records.error && (
              <button
                type="button"
                className={styles.inlineActionBtn}
                disabled={records.loading}
                onClick={records.more}
              >
                {records.loading ? 'Loading' : 'Show older snapshots'}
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
          </div>
        </div>}

        {records.error && (
          <div className={styles.selectorError}>
            <Notice title="Cannot load snapshots" tone="error">{records.error}</Notice>
            <Button variant="secondary" onClick={records.retry}>Try again</Button>
          </div>
        )}
      </section>

      {anySlotError && (
        <Notice title="Cannot load a snapshot" tone="error">
          <p>{[slotErrors[0], slotErrors[1]].filter(Boolean).join(' ')}</p>
          <div>
            <Button variant="secondary" onClick={retryFailed}>Try again</Button>
          </div>
        </Notice>
      )}

      {sameSnapshot && (
        <Notice title="Both sides are the same snapshot">
          Choose another candidate.
        </Notice>
      )}

      {differentTargets && (
        <Notice title="Different services" tone="warning">
          The results may differ because the services differ.
        </Notice>
      )}

      {!snapshots.some(Boolean) && !busy && !records.loading && !records.error && (
        <div className={styles.emptyGuide}>
          <p>
            {records.items.length
              ? 'Choose two snapshots to compare.'
              : 'No snapshots yet. A snapshot is created when you finish an experiment.'}
          </p>
          {!records.items.length && (
            <Link className={controls.button} href="/experiments/new/">
              Create experiment
            </Link>
          )}
        </div>
      )}

      {snapshots.some(Boolean) && (
        <section className={styles.panel} aria-labelledby="candidate-matrix-title">
          <div className={styles.panelHead}>
            <div className={styles.panelTitleRow}>
              <h2 id="candidate-matrix-title" role="status">
                {!bothLoaded ? 'Settings' : totalDiffCount === 0 ? 'No differences' : `${totalDiffCount} ${totalDiffCount === 1 ? 'difference' : 'differences'}`}
              </h2>
            </div>
            <div className={styles.headActions}>
              {bothLoaded && !sameSnapshot && totalDiffCount > 0 && (
                <label className={styles.diffToggle}>
                  <input
                    type="checkbox"
                    checked={!onlyDiffs}
                    onChange={event => handleSettingsToggle(event.target.checked)}
                  />
                  <span>Show unchanged settings</span>
                </label>
              )}
              {snapshots[0] && (
                <button type="button" className={styles.exportBtn} onClick={() => download(0)}>
                  Export baseline
                </button>
              )}
              {snapshots[1] && (
                <button type="button" className={styles.exportBtn} onClick={() => download(1)}>
                  Export candidate
                </button>
              )}
            </div>
          </div>

          {(!onlyDiffs || !bothLoaded) && singleSnapshot && sharedTargetMeta.length > 0 && (
            <dl className={styles.sharedStrip} aria-label="Same on both sides">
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
              Only limits or IDs differ.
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
                    <th scope="col">Setting</th>
                    <th scope="col">
                      <span className={styles.colHeadTop}>
                        <span>Baseline</span>
                        {snapshots[0] && (
                          <Link
                            className={styles.colReviewLink}
                            href={`/experiments/review/?snapshot=${encodeURIComponent(snapshots[0].id)}`}
                          >
                            View snapshot
                          </Link>
                        )}
                      </span>
                    </th>
                    <th scope="col">
                      <span className={styles.colHeadTop}>
                        <span>Candidate</span>
                        {snapshots[1] && (
                          <Link
                            className={styles.colReviewLink}
                            href={`/experiments/review/?snapshot=${encodeURIComponent(snapshots[1].id)}`}
                          >
                            View snapshot
                          </Link>
                        )}
                      </span>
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
                        <tr key={label} className={changed && !onlyDiffs ? styles.changedRow : undefined}>
                          <th scope="row">
                            <span className={styles.paramCell}>
                              <span>{label}</span>
                              {changed && <span className={styles.srOnly}>Changed</span>}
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
                <span className={styles.disclosureTitle}>Script changes</span>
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
                <span className={styles.disclosureTitle}>Limits and IDs</span>
              </summary>
              <div>
                <table className={styles.table}>
                  <colgroup>
                    <col className={styles.colParam} />
                    <col className={styles.colValue} />
                    <col className={styles.colValue} />
                  </colgroup>
                  <thead className={styles.srOnly}>
                    <tr>
                      <th scope="col">Setting</th>
                      <th scope="col">Baseline</th>
                      <th scope="col">Candidate</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleSecondaryRows.map(({ label, left, right, leftTitle, rightTitle, changed, mono }) => (
                      <tr key={label} className={changed && !onlyDiffs ? styles.changedRow : undefined}>
                        <th scope="row">
                          <span className={styles.paramCell}>
                            <span>{label}</span>
                            {changed && <span className={styles.srOnly}>Changed</span>}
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
