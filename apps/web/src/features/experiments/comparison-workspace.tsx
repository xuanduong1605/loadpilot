'use client';

import { useState, type FormEvent } from 'react';
import { api } from '../../lib/api';
import { Button, Notice } from '../../components/form-controls';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import styles from '../../components/console-ui.module.css';
import { ExperimentNavigation } from './experiment-navigation';
import { snapshotOption, useExperimentRecords } from './experiment-records';

type Snapshot = {
  id: string;
  sha256: string;
  createdAt: string;
  inputs: {
    mode?: string;
    target: { id: string; name: string; namespace: string; deployment: string; container: string };
    scenario: { script: { name: string; version: number; sha256: string } };
    loadUnit: string;
    measurementSeconds?: number;
    settings: Record<string, number>;
    executionBounds?: Record<string, number | null>;
    loadProfile?: { mode: string; shape: string; startRate: number | null; measurementSeconds: number };
    sloPolicy?: { latencyPercentile: string; latencyThresholdMs: number; maximumErrorRatio: number; throughputKind?: string | null; minimumThroughputRps?: number | null };
  };
};

export function ComparisonWorkspace() {
  const records = useExperimentRecords('SNAPSHOTS');
  const [ids, setIds] = useState(['', '']);
  const [snapshots, setSnapshots] = useState<(Snapshot | null)[]>([null, null]);
  const [onlyDiffs, setOnlyDiffs] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function load(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(''); setSnapshots([null, null]);
    try {
      const result = await Promise.all(ids.map(async id => {
        if (!id) return null;
        const value = await api<Snapshot>(`/api/experiments/snapshots/${encodeURIComponent(id)}`);
        if (value.id !== id || !/^[a-f0-9]{64}$/.test(value.sha256)) throw new Error('Could not verify the selected snapshot.');
        return value;
      }));
      setSnapshots(result);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Cannot open snapshot.');
    } finally {
      setBusy(false);
    }
  }

  function download(index: number) {
    const snapshot = snapshots[index]; if (!snapshot) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot, null, 2) + '\n'], { type: 'application/json;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = `loadpilot-input-${snapshot.id}.json`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const bothLoaded = Boolean(snapshots[0] && snapshots[1]);
  const differentTargets = snapshots[0] && snapshots[1] && snapshots[0].inputs.target.id !== snapshots[1].inputs.target.id;

  const rows: [string, (snapshot: Snapshot) => string, boolean?][] = [
    ['Saved at', item => new Date(item.createdAt).toLocaleString(), false],
    ['Target system', item => item.inputs.target.name],
    ['Namespace / deployment', item => `${item.inputs.target.namespace} / ${item.inputs.target.deployment}`],
    ['Container', item => item.inputs.target.container],
    ['Script', item => `${item.inputs.scenario.script.name} · v${item.inputs.scenario.script.version}`],
    ['Test mode / shape', item => item.inputs.loadProfile
      ? `${item.inputs.loadProfile.mode === 'ADAPTIVE_LOAD' ? 'Adaptive' : 'Single run'} · ${item.inputs.loadProfile.shape.toLowerCase()}`
      : (item.inputs.mode ?? '—')],
    ['Load bounds', item => `${item.inputs.settings.minimumRate}–${item.inputs.settings.maximumRate} ${item.inputs.loadUnit}`],
    ['Duration / warm-up', item => `${item.inputs.settings.durationSeconds} s / ${item.inputs.settings.warmupSeconds} s`],
    ['Measurement window', item => item.inputs.measurementSeconds != null ? `${item.inputs.measurementSeconds} s` : '—'],
    ['Latency SLO', item => item.inputs.sloPolicy
      ? `${item.inputs.sloPolicy.latencyPercentile.toLowerCase()} ≤ ${item.inputs.sloPolicy.latencyThresholdMs} ms`
      : `p95 ≤ ${item.inputs.settings.p95LatencyMs} ms`],
    ['Max error ratio', item => {
      const ratio = item.inputs.sloPolicy?.maximumErrorRatio ?? item.inputs.settings.maximumErrorRatio;
      return ratio != null ? `${Number((ratio * 100).toPrecision(12))}% (${ratio})` : '—';
    }],
    ['Throughput SLO', item => item.inputs.sloPolicy?.throughputKind
      ? `${item.inputs.sloPolicy.throughputKind.toLowerCase()} ≥ ${item.inputs.sloPolicy.minimumThroughputRps} req/s`
      : 'Not configured'],
    ['Generator VUs', item => item.inputs.executionBounds?.maximumVUs != null
      ? `${item.inputs.executionBounds.preAllocatedVUs ?? '—'} pre / ${item.inputs.executionBounds.maximumVUs} max` : '—'],
    ['Generator CPU (mCPU)', item => String(item.inputs.executionBounds?.generatorCpuMillicores ?? '—')],
    ['Generator memory (MiB)', item => String(item.inputs.executionBounds?.generatorMemoryMiB ?? '—')],
  ];

  const evaluatedRows = rows.map(([label, read, comparable = true]) => {
    const left = snapshots[0] ? read(snapshots[0]) : '—';
    const right = snapshots[1] ? read(snapshots[1]) : '—';
    const changed = comparable && bothLoaded && left !== right;
    return { label, left, right, changed };
  });

  const visibleRows = onlyDiffs && bothLoaded ? evaluatedRows.filter(row => row.changed) : evaluatedRows;
  const diffCount = evaluatedRows.filter(row => row.changed).length;

  return <>
    <PageHeading
      title="Compare & export"
      description="Inspect side-by-side differences between finalized experiment input snapshots and download reproducible JSON."
    />
    <ExperimentNavigation screen="compare" />
    <section className={styles.panel}>
      <div className={styles.panelHead}><h2>Select saved inputs</h2></div>
      <form className={styles.filters} onSubmit={load}>
        {ids.map((id, index) => (
          <div className={styles.snapshotField} key={index}>
            <label htmlFor={`comparison-input-${index}`}>{index === 0 ? 'Baseline' : 'Candidate'}</label>
            <select id={`comparison-input-${index}`} value={id} disabled={busy || !records.items.length}
              onChange={event => {
                setIds(previous => previous.map((value, position) => position === index ? event.target.value : value));
                setSnapshots([null, null]); setError('');
              }}>
              <option value="">Choose saved inputs</option>
              {records.items.map(entry => <option key={entry.id} value={entry.id}>{snapshotOption(entry)}</option>)}
            </select>
          </div>
        ))}
        <Button type="submit" busy={busy} disabled={!ids.some(Boolean)}>Open selected inputs</Button>
      </form>
      {records.loading && <div className={styles.body} role="status">Loading saved inputs…</div>}
      {records.error && <div className={styles.body}><Notice title="Cannot load saved inputs" tone="error">{records.error}</Notice><Button variant="secondary" onClick={records.retry}>Try again</Button></div>}
      {!records.items.length && !records.loading && !records.error && <div className={styles.body}>Finalize an experiment’s inputs to select them here.</div>}
      {records.hasMore && !records.error && <div className={styles.body}><Button variant="secondary" busy={records.loading} onClick={records.more}>Load more saved inputs</Button></div>}
    </section>

    {error && <Notice title="Cannot open snapshot" tone="error">{error}</Notice>}
    {differentTargets && <Notice title="Different systems">These inputs describe different workloads.</Notice>}

    {snapshots.some(Boolean) && (
      <section className={styles.panel} aria-labelledby="candidate-matrix-title">
        <div className={styles.panelHead}>
          <div className={styles.actions}>
            <h2 id="candidate-matrix-title">Saved configuration</h2>
            {bothLoaded && <StatusBadge tone={diffCount > 0 ? 'warning' : 'success'}>{diffCount === 0 ? 'Identical inputs' : `${diffCount} differences`}</StatusBadge>}
          </div>
          <div className={styles.actions}>
            {bothLoaded && diffCount > 0 && (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-metadata)', color: 'var(--muted)', cursor: 'pointer' }}>
                <input type="checkbox" checked={onlyDiffs} onChange={event => setOnlyDiffs(event.target.checked)} />
                Differences only
              </label>
            )}
            {snapshots.map((snapshot, index) => snapshot && (
              <Button key={index} variant="secondary" onClick={() => download(index)}>
                <Icon name="download" width={14} height={14} />{index === 0 ? 'Baseline' : 'Candidate'} JSON
              </Button>
            ))}
          </div>
        </div>
        <div className={styles.scroll} role="region" aria-label="Candidate comparison matrix" tabIndex={0}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">Parameter</th>
                <th scope="col">Baseline</th>
                <th scope="col">Candidate</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map(({ label, left, right, changed }) => (
                <tr key={label} style={changed ? { background: 'var(--surface-hover)' } : undefined}>
                  <th scope="row">
                    {label}{' '}
                    {changed && <StatusBadge tone="warning">Changed</StatusBadge>}
                  </th>
                  <td>{left}</td>
                  <td>{right}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className={styles.footnote}>Configuration only. Open a run in Results &amp; monitor to inspect measurements.</div>
      </section>
    )}
  </>;
}
