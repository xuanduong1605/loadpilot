'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../../lib/api';
import { formatLoadUnit, formatUtcDateTime, humanize } from '../../lib/format';
import { Button, Notice } from '../../components/form-controls';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import { useSystemScope } from '../../components/system-scope';
import controls from '../../components/form-controls.module.css';
import { snapshotOption, useExperimentRecords } from './experiment-records';
import styles from './comparison.module.css';

import { evaluateRows, identityRows, policyRows, type Snapshot, type ComparisonRow } from './snapshot-comparison';

export function ComparisonWorkspace() {
  const { selectedProject, scopedSystems } = useSystemScope();
  const records = useExperimentRecords('SNAPSHOTS');
  const [ids, setIds] = useState<[string, string]>(['', '']);
  const [snapshots, setSnapshots] = useState<[Snapshot | null, Snapshot | null]>([null, null]);
  const [onlyDiffs, setOnlyDiffs] = useState(false);
  const [allProjects, setAllProjects] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const scopedNames = useMemo(() => new Set(scopedSystems.map(s => s.name)), [scopedSystems]);

  const availableRecords = useMemo(() => {
    if (!selectedProject || allProjects || scopedNames.size === 0) return records.items;
    const matched = records.items.filter(entry => entry.targetName != null && scopedNames.has(entry.targetName));
    return matched.length > 0 ? matched : records.items;
  }, [records.items, selectedProject, scopedNames, allProjects]);

  const scopedFiltered = Boolean(
    selectedProject && !allProjects && scopedNames.size > 0
    && records.items.some(entry => entry.targetName != null && scopedNames.has(entry.targetName))
    && availableRecords.length < records.items.length,
  );

  useEffect(() => {
    const [leftId, rightId] = ids;
    if (!leftId && !rightId) {
      setSnapshots([null, null]);
      setError('');
      setBusy(false);
      return;
    }
    let active = true;
    const controller = new AbortController();
    setSnapshots([null, null]);
    setBusy(true);
    setError('');
    void Promise.all([leftId, rightId].map(async id => {
      if (!id) return null;
      const value = await api<Snapshot>(`/api/experiments/snapshots/${encodeURIComponent(id)}`, { signal: controller.signal });
      if (value.id !== id || !/^[a-f0-9]{64}$/.test(value.sha256)) throw new Error('Could not verify the selected snapshot.');
      return value;
    }))
      .then(result => { if (active) setSnapshots([result[0], result[1]]); })
      .catch(reason => {
        if (active && !controller.signal.aborted) {
          setSnapshots([null, null]);
          setError(reason instanceof Error ? reason.message : 'Cannot open snapshot.');
        }
      })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; controller.abort(); };
  }, [ids]);

  function swap() {
    setIds(([left, right]) => [right, left]);
  }

  function download(index: number) {
    const snapshot = snapshots[index];
    if (!snapshot) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot, null, 2) + '\n'], { type: 'application/json;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `loadpilot-input-${snapshot.id}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const bothLoaded = Boolean(snapshots[0] && snapshots[1]);
  const differentTargets = snapshots[0] && snapshots[1] && snapshots[0].inputs.target.id !== snapshots[1].inputs.target.id;

  const rows: ComparisonRow[] = [
    ['Saved at', item => formatUtcDateTime(item.createdAt), { comparable: false }],
    ['Service', item => item.inputs.target.name],
    ['Workload', item => `${item.inputs.target.namespace} / ${item.inputs.target.deployment} / ${item.inputs.target.container}`, { mono: true }],
    ['Script', item => item.inputs.scenario.script.name],
    ...identityRows,
    ['Test mode & shape', item => item.inputs.loadProfile
      ? `${item.inputs.loadProfile.mode === 'ADAPTIVE_LOAD' ? 'Adaptive' : 'Single run'} · ${humanize(item.inputs.loadProfile.shape)}`
      : (item.inputs.mode ? humanize(item.inputs.mode) : '—')],
    ['Load bounds', item => `${item.inputs.settings.minimumRate}–${item.inputs.settings.maximumRate} ${formatLoadUnit(item.inputs.loadUnit)}`],
    ['Duration / warm-up', item => `${item.inputs.settings.durationSeconds} s / ${item.inputs.settings.warmupSeconds} s`],
    ['Measurement window', item => item.inputs.measurementSeconds != null ? `${item.inputs.measurementSeconds} s` : '—'],
    ['Latency SLO', item => item.inputs.sloPolicy
      ? `${item.inputs.sloPolicy.latencyPercentile.toLowerCase()} ≤ ${item.inputs.sloPolicy.latencyThresholdMs} ms`
      : `p95 ≤ ${item.inputs.settings.p95LatencyMs} ms`],
    ['Max error rate', item => {
      const ratio = item.inputs.sloPolicy?.maximumErrorRatio ?? item.inputs.settings.maximumErrorRatio;
      return ratio != null ? `${Number((ratio * 100).toPrecision(12))}% (${ratio})` : '—';
    }],
    ['Throughput SLO', item => item.inputs.sloPolicy?.throughputKind
      ? `${humanize(item.inputs.sloPolicy.throughputKind)} ≥ ${item.inputs.sloPolicy.minimumThroughputRps} req/s`
      : 'Not configured'],
    ...policyRows,
    ['Generator VUs', item => item.inputs.executionBounds?.maximumVUs != null
      ? `${item.inputs.executionBounds.preAllocatedVUs ?? '—'} pre / ${item.inputs.executionBounds.maximumVUs} max` : '—'],
    ['Generator CPU', item => item.inputs.executionBounds?.generatorCpuMillicores != null ? `${item.inputs.executionBounds.generatorCpuMillicores} mCPU` : '—'],
    ['Generator memory', item => item.inputs.executionBounds?.generatorMemoryMiB != null ? `${item.inputs.executionBounds.generatorMemoryMiB} MiB` : '—'],
  ];

  const evaluatedRows = evaluateRows(rows, snapshots);

  const TECHNICAL_LABELS = new Set(['Service ID', 'Script ID', 'Script SHA-256']);
  const primaryRows = evaluatedRows.filter(row => !TECHNICAL_LABELS.has(row.label));
  const technicalRows = evaluatedRows.filter(row => TECHNICAL_LABELS.has(row.label));

  const differences = primaryRows.filter(row => row.changed);
  const technicalDifferences = technicalRows.filter(row => row.changed).length;
  const diffCount = differences.length + technicalDifferences;
  const visibleRows = onlyDiffs && differences.length > 0 ? differences : primaryRows;

  function renderCell(value: string, mono: boolean): ReactNode {
    if (mono && value !== '—') return <code>{value}</code>;
    return value;
  }

  return (
    <div className={styles.stack}>
      <PageHeading title="Compare & Export" />

      <section className={styles.panel} aria-labelledby="compare-select-title">
        <div className={styles.panelHead}>
          <div className={styles.panelTitleRow}>
            <Icon name="compare" width={16} height={16} />
            <h2 id="compare-select-title">Select finalized inputs</h2>
            {selectedProject && scopedFiltered && (
              <StatusBadge tone="info">{selectedProject.name}</StatusBadge>
            )}
          </div>
          {selectedProject && records.items.length > availableRecords.length && (
            <label className={styles.scopeToggle}>
              <input type="checkbox" checked={allProjects} onChange={event => setAllProjects(event.target.checked)} />
              <span>Show all projects</span>
            </label>
          )}
        </div>

        <div className={styles.selectorForm}>
          {ids.map((id, index) => (
            <div className={styles.field} key={index}>
              <label htmlFor={`comparison-input-${index}`}>{index === 0 ? 'Baseline snapshot' : 'Candidate snapshot'}</label>
              <select
                id={`comparison-input-${index}`}
                value={id}
                disabled={!availableRecords.length}
                onChange={event => {
                  const next = event.target.value;
                  setIds(previous => (index === 0 ? [next, previous[1]] : [previous[0], next]));
                }}
              >
                <option value="">Choose saved inputs</option>
                {availableRecords.map(entry => (
                  <option key={entry.id} value={entry.id}>{snapshotOption(entry)}</option>
                ))}
              </select>
            </div>
          ))}
          {ids[0] && ids[1] && (
            <div className={styles.selectorActions}>
              <Button variant="secondary" disabled={busy} onClick={swap} aria-label="Swap baseline and candidate">
                Swap
              </Button>
            </div>
          )}
        </div>

        {(busy || records.loading || records.error || records.hasMore) && (
          <div className={styles.selectorMeta}>
            {(busy || records.loading) && <span role="status">{busy ? 'Loading selected inputs…' : 'Loading saved inputs…'}</span>}
            {records.error && (
              <>
                <Notice title="Cannot load saved inputs" tone="error">{records.error}</Notice>
                <Button variant="secondary" onClick={records.retry}>Try again</Button>
              </>
            )}
            {records.hasMore && !records.error && (
              <Button variant="secondary" busy={records.loading} onClick={records.more}>Load more saved inputs</Button>
            )}
          </div>
        )}
      </section>

      {error && <Notice title="Cannot open snapshot" tone="error">{error}</Notice>}
      {differentTargets && <Notice title="Different services">These snapshots target different workloads. Compare parameters with that difference in mind.</Notice>}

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
              <Icon name="fileText" width={16} height={16} />
              <h2 id="candidate-matrix-title">Saved configuration</h2>
              {bothLoaded && (
                <StatusBadge tone={diffCount > 0 ? 'warning' : 'success'}>
                  {diffCount === 0 ? 'Identical inputs' : `${diffCount} ${diffCount === 1 ? 'difference' : 'differences'}`}
                </StatusBadge>
              )}
            </div>
            <div className={styles.headActions}>
              {bothLoaded && diffCount > 0 && (
                <label className={styles.diffToggle}>
                  <input type="checkbox" checked={onlyDiffs} onChange={event => setOnlyDiffs(event.target.checked)} />
                  <span>Differences only</span>
                </label>
              )}
              {snapshots.map((snapshot, index) => snapshot && (
                <Button key={index} variant="secondary" onClick={() => download(index)}>
                  <Icon name="download" width={14} height={14} />{index === 0 ? 'Baseline' : 'Candidate'} JSON
                </Button>
              ))}
            </div>
          </div>

          <div className={styles.tableScroll} role="region" aria-label="Candidate comparison matrix" tabIndex={0}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th scope="col">Parameter</th>
                  <th scope="col">
                    Baseline
                    {snapshots[0] && (
                      <span className={styles.colHeadSub}>
                        {snapshots[0].inputs.target.name} · {snapshots[0].inputs.scenario.script.name}
                      </span>
                    )}
                  </th>
                  <th scope="col">
                    Candidate
                    {snapshots[1] && (
                      <span className={styles.colHeadSub}>
                        {snapshots[1].inputs.target.name} · {snapshots[1].inputs.scenario.script.name}
                      </span>
                    )}
                  </th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map(({ label, left, right, changed, mono }) => (
                  <tr key={label} className={changed ? styles.changedRow : undefined}>
                    <th scope="row">
                      <span className={styles.paramCell}>
                        <span>{label}</span>
                        {changed && <StatusBadge tone="warning">Changed</StatusBadge>}
                      </span>
                    </th>
                    <td>{renderCell(left, mono)}</td>
                    <td>{renderCell(right, mono)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {technicalRows.length > 0 && (
            <details className={styles.footnote}>
              <summary className={styles.technicalSummary}>
                Technical IDs &amp; hashes{technicalDifferences > 0 ? ` (${technicalDifferences} changed)` : ''}
              </summary>
              <div className={`${styles.tableScroll} ${styles.technicalTableWrap}`}>
                <table className={styles.table}>
                  <tbody>
                    {technicalRows.map(({ label, left, right, changed, mono }) => (
                      <tr key={label} className={changed ? styles.changedRow : undefined}>
                        <th scope="row">
                          <span className={styles.paramCell}>
                            <span>{label}</span>
                            {changed && <StatusBadge tone="warning">Changed</StatusBadge>}
                          </span>
                        </th>
                        <td>{renderCell(left, mono)}</td>
                        <td>{renderCell(right, mono)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}

          <div className={styles.footnote}>
            Input configuration only. Open a recorded run in Experiments to inspect measured telemetry and SLO verdicts.
          </div>
        </section>
      )}
    </div>
  );
}
