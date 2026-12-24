'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { api, mutate } from '../../lib/api';
import { formatUtcDateTime, formatUtcWindowRange, humanize } from '../../lib/format';
import { Button, Notice } from '../../components/form-controls';
import controls from '../../components/form-controls.module.css';
import { StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import { formatConditionLabel, formatConditionSource, formatGeneratorHealth, formatVerdictSummary, type GeneratorHealth } from './slo-format';
import runStyles from './run-monitor.module.css';

export type VerdictCondition = {
  metric: string;
  label: string;
  actualValue: number | null;
  thresholdValue: number;
  operator: string;
  unit: string;
  status: 'PASS' | 'FAIL' | 'INSUFFICIENT_DATA';
  source: string;
  reason: string;
};

export type VerdictView = {
  runId: string;
  executionStatus: string;
  outcome: 'PASS' | 'FAIL' | 'INSUFFICIENT_DATA' | 'UNEVALUATED' | 'EVALUATING';
  algorithmVersion: string;
  evidence: {
    source: string;
    scope: string;
    windowStartAt?: string | null;
    windowEndAt?: string | null;
    warmupExcluded: boolean;
    requestedLoadRate: number | null;
    requestedLoadUnit: string | null;
    achievedLoadRate: number | null;
    totalRequests?: number | null;
    failedRequests?: number | null;
    coverageRatio: number | null;
    freshnessSeconds: number | null;
    generatorSaturated: boolean;
    iterations?: number | null;
    droppedIterations?: number | null;
    checksPassed?: number | null;
    checksFailed?: number | null;
    captureNote?: string | null;
    generatorHealth?: GeneratorHealth | null;
    endpoints?: { name: string; requests: number; failed: number; p50LatencyMs: number | null; p95LatencyMs: number | null; p99LatencyMs: number | null; maximumLatencyMs: number | null }[] | null;
  } | null;
  evaluation: {
    outcome: string;
    totalThroughputRps: number | null;
    successfulThroughputRps: number | null;
    errorRatio: number | null;
    selectedLatencyPercentile: string;
    selectedLatencyMs: number | null;
    validity: {
      valid: boolean;
      reasons: string[];
      sampleCount: number | null;
      coverageRatio: number | null;
      freshnessSeconds: number | null;
      generatorSaturated: boolean;
      achievedToRequestedRatio: number | null;
    };
    conditions: VerdictCondition[];
    summary: string;
  } | null;
  sha256: string | null;
  evaluatedAt: string | null;
  grafanaUrl: string | null;
};

const fmtNum = (value: number | null | undefined, digits = 2) =>
  value == null || !Number.isFinite(value) ? '—' : value.toLocaleString('en', { maximumFractionDigits: digits });

function outcomeTone(outcome?: string): 'neutral' | 'info' | 'success' | 'danger' | 'warning' {
  if (outcome === 'PASS') return 'success';
  if (outcome === 'FAIL') return 'danger';
  if (outcome === 'EVALUATING') return 'info';
  if (outcome === 'INSUFFICIENT_DATA') return 'warning';
  return 'neutral';
}

export function SloVerdictCard({
  runId,
  refreshKey,
  canEvaluate,
  snapshotId,
  warmupSeconds,
  measurementSeconds,
  cleanupVerified,
  initialView,
  initialError,
  onVerdict,
}: {
  runId: string;
  refreshKey: string;
  canEvaluate: boolean;
  snapshotId?: string;
  warmupSeconds?: number | null;
  measurementSeconds?: number | null;
  cleanupVerified?: boolean;
  initialView?: VerdictView;
  initialError?: string;
  onVerdict?: (verdict: VerdictView | undefined) => void;
}) {
  const [view, setView] = useState<VerdictView | undefined>(initialView);
  const [loadError, setLoadError] = useState(initialError ?? '');
  const [loadRetry, setLoadRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [evalError, setEvalError] = useState('');
  const [exporting, setExporting] = useState<'html' | 'json' | 'csv'>();
  const [exportError, setExportError] = useState('');
  type SnapshotReport = { id: string; runId: string; createdAt: string; executionStatus: string; sloVerdict: string; captureState: string };
  const [reports, setReports] = useState<SnapshotReport[]>([]);
  const [reportError, setReportError] = useState(false);
  const [reportRevision, setReportRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setReportError(false);
    void api<SnapshotReport[]>(`/api/reports?runId=${encodeURIComponent(runId)}`, { signal: controller.signal })
      .then(items => {
        if (!controller.signal.aborted) setReports(items.filter(item => item.runId === runId));
      })
      .catch(() => { if (!controller.signal.aborted) setReportError(true); });
    return () => controller.abort();
  }, [runId, refreshKey, reportRevision]);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function exportReport(format: 'html' | 'json' | 'csv') {
    if (exporting) return;
    setExporting(format);
    setExportError('');
    try {
      const created = await mutate<{ id: string }>(`/api/reports/runs/${runId}`, 'POST', {});
      const link = document.createElement('a');
      link.href = `/api/reports/${encodeURIComponent(created.id)}/export?format=${format}`;
      link.download = `loadpilot-report-${created.id}.${format}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      if (mounted.current) setReportRevision(value => value + 1);
    } catch (reason) {
      if (mounted.current) {
        setExportError(reason instanceof Error ? reason.message : 'Could not export immutable report.');
      }
    } finally {
      if (mounted.current) setExporting(undefined);
    }
  }

  useEffect(() => {
    if (loadRetry === 0 && (initialView !== undefined || initialError)) {
      setView(initialView);
      setLoadError(initialError ?? '');
      return;
    }
    let active = true;
    const controller = new AbortController();
    setLoadError('');
    void api<VerdictView>(`/api/experiments/runs/${runId}/verdict`, { signal: controller.signal })
      .then(data => {
        if (active && data.runId === runId) {
          setView(data);
          setLoadError('');
          onVerdict?.(data);
        }
      })
      .catch(reason => {
        if (active && !controller.signal.aborted) {
          setView(undefined);
          setLoadError(reason instanceof Error ? reason.message : 'Could not load the SLO verdict details.');
          onVerdict?.(undefined);
        }
      });
    return () => { active = false; controller.abort(); };
  }, [runId, refreshKey, loadRetry, initialView, initialError, onVerdict]);

  async function runEvaluate() {
    if (busy) return;
    setBusy(true);
    setEvalError('');
    try {
      const updated = await mutate<VerdictView>(`/api/experiments/runs/${runId}/verdict/evaluate`, 'POST', {});
      if (mounted.current) {
        setView(updated);
        onVerdict?.(updated);
      }
    } catch (reason) {
      if (mounted.current) {
        setEvalError(reason instanceof Error ? reason.message : 'Could not evaluate SLO verdict.');
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  if (loadError) {
    return (
      <section className={runStyles.card} aria-labelledby="slo-verdict-title">
        <div className={runStyles.cardHead}>
          <div className={runStyles.cardTitleRow}>
            <Icon name="shield" width={15} height={15} />
            <h2 id="slo-verdict-title">SLO verdict</h2>
          </div>
          <Button variant="secondary" onClick={() => setLoadRetry(n => n + 1)}>
            <Icon name="refresh" width={14} height={14} />Retry verdict
          </Button>
        </div>
        <div className={runStyles.cardBody}>
          <Notice title="Cannot load SLO verdict details" tone="error">
            {loadError} Whole-run evidence remains preserved above.
          </Notice>
        </div>
      </section>
    );
  }

  if (!view) {
    return (
      <section className={`${runStyles.card} ${runStyles.verdictPlaceholder}`} aria-labelledby="slo-verdict-title" aria-busy="true">
        <div className={runStyles.cardHead}>
          <div className={runStyles.cardTitleRow}>
            <Icon name="shield" width={15} height={15} />
            <h2 id="slo-verdict-title">SLO verdict</h2>
          </div>
          <StatusBadge tone="neutral">Loading</StatusBadge>
        </div>
        <div className={runStyles.cardBody}>
          <p role="status" className={runStyles.cardNote}>Loading SLO verdict details…</p>
        </div>
      </section>
    );
  }

  const evalData = view.evaluation;
  const ev = view.evidence;
  const generator = formatGeneratorHealth(ev?.generatorHealth);
  const runReports = reports.filter(item => item.runId === runId);

  return (
    <section className={runStyles.card} aria-labelledby="slo-verdict-title">
      <div className={runStyles.cardHead}>
        <div className={runStyles.cardTitleRow}>
          <Icon name="shield" width={15} height={15} />
          <h2 id="slo-verdict-title">SLO verdict</h2>
          <StatusBadge tone={outcomeTone(view.outcome)}>{humanize(view.outcome)}</StatusBadge>
        </div>
        <div className={runStyles.aiBarActions}>
          {view.grafanaUrl && (
            <a className={runStyles.contextLink} href={view.grafanaUrl} target="_blank" rel="noreferrer">
              Open Grafana
            </a>
          )}
          <div className={runStyles.exportGroup} role="group" aria-label="Export report">
            <span className={runStyles.exportLabel}>
              <Icon name="download" width={13} height={13} />Export
            </span>
            <button
              type="button"
              className={runStyles.exportBtn}
              disabled={Boolean(exporting)}
              aria-busy={exporting === 'html' || undefined}
              onClick={() => void exportReport('html')}
            >
              {view.outcome === 'EVALUATING' ? 'Interim HTML' : 'HTML'}
            </button>
            <button
              type="button"
              className={runStyles.exportBtn}
              disabled={Boolean(exporting)}
              aria-busy={exporting === 'json' || undefined}
              onClick={() => void exportReport('json')}
            >
              {view.outcome === 'EVALUATING' ? 'Interim JSON' : 'JSON'}
            </button>
            <button
              type="button"
              className={runStyles.exportBtn}
              disabled={Boolean(exporting)}
              aria-busy={exporting === 'csv' || undefined}
              onClick={() => void exportReport('csv')}
            >
              {view.outcome === 'EVALUATING' ? 'Interim CSV' : 'CSV'}
            </button>
          </div>
        </div>
      </div>

      <div className={runStyles.cardBody}>
        {evalError && <Notice title="SLO evaluation failed" tone="error">{evalError}</Notice>}
        {exportError && <Notice title="Report export failed" tone="error">{exportError}</Notice>}

        {view.outcome === 'EVALUATING' ? (
          <p className={runStyles.cardNote} role="status">The worker finished. Loadpilot is collecting the measurement window. Reports exported now are interim snapshots.</p>
        ) : !evalData && view.executionStatus === 'CANCELLED' ? (
          <p className={runStyles.cardNote}>Unavailable — run cancelled. No final SLO verdict is expected.</p>
        ) : !evalData ? (
          <div className={runStyles.aiBar}>
            <div className={runStyles.cardNote}>
              {view.executionStatus === 'COMPLETED' && (measurementSeconds ?? 0) > 0 && (warmupSeconds ?? 0) > 0 ? (
                <>
                  <p>
                    This run configured a <strong>{measurementSeconds} s</strong> post-warm-up measurement window (after{' '}
                    <strong>{warmupSeconds} s</strong> warm-up), but no post-warm-up worker log evidence was stored
                    {cleanupVerified ? ' before worker cleanup' : ''}.
                  </p>
                  <p>
                    {canEvaluate
                      ? 'Re-evaluating from the saved whole-run summary cannot exclude warm-up and will record Insufficient data. Run an exact repeat to capture a fresh post-warm-up measurement window.'
                      : 'No recoverable worker evidence remains for this historical run. Run an exact repeat to capture fresh measurement-window evidence.'}
                  </p>
                </>
              ) : (
                <p>
                  Execution status ({humanize(view.executionStatus)}) is separate from the SLO verdict.
                  {canEvaluate
                    ? (warmupSeconds === 0
                      ? ' Warm-up was 0 s, so deterministic evaluation can validate the saved whole-run summary against configured thresholds.'
                      : ' Run deterministic evaluation to validate saved evidence against configured thresholds.')
                    : ' Complete the run with saved evidence to evaluate.'}
                </p>
              )}
            </div>
            <div className={runStyles.aiBarActions}>
              {view.executionStatus === 'COMPLETED' && snapshotId && (warmupSeconds ?? 0) > 0 && (
                <Link className={controls.button} href={`/experiments/review/?snapshot=${encodeURIComponent(snapshotId)}&repeat=1`}>
                  <Icon name="refresh" width={14} height={14} />Run exact repeat
                </Link>
              )}
              {canEvaluate && (
                <Button variant="secondary" busy={busy} onClick={() => void runEvaluate()}>
                  {busy
                    ? 'Evaluating…'
                    : (warmupSeconds ?? 0) > 0 && (measurementSeconds ?? 0) > 0
                      ? 'Record Insufficient data'
                      : 'Evaluate SLO'}
                </Button>
              )}
            </div>
          </div>
        ) : (
          <div className={runStyles.verdictBody}>
            <div className={runStyles.verdictLead}>
              <p className={runStyles.verdictSummary}>{formatVerdictSummary(evalData.summary)}</p>
              {view.evaluatedAt && (
                <span className={runStyles.verdictTimestamp}>Evaluated {formatUtcDateTime(view.evaluatedAt)}</span>
              )}
            </div>

            {!evalData.validity.valid && evalData.validity.reasons.length > 0 && (
              <Notice title="Evidence validity gate not met" tone="info">
                {evalData.validity.reasons.join(' ')}
              </Notice>
            )}

            <dl className={runStyles.scopeStrip} aria-label="Evaluated measurement window">
              {ev?.windowStartAt && ev?.windowEndAt && (
                <div className={runStyles.scopeItem}>
                  <dt>Window</dt>
                  <dd className={runStyles.kvMono} title={`${ev.windowStartAt} → ${ev.windowEndAt}`}>
                    {formatUtcWindowRange(ev.windowStartAt, ev.windowEndAt)}
                    {ev.warmupExcluded ? ' · post-warm-up' : ' · incl. warm-up'}
                  </dd>
                </div>
              )}
              {ev?.totalRequests != null && (
                <div className={runStyles.scopeItem}>
                  <dt>Requests</dt>
                  <dd className={runStyles.kvMono}>
                    {fmtNum(ev.totalRequests, 0)}
                    {ev.failedRequests != null ? ` (${fmtNum(ev.failedRequests, 0)} failed)` : ''}
                  </dd>
                </div>
              )}
              <div className={runStyles.scopeItem}>
                <dt>Requested → achieved</dt>
                <dd className={runStyles.kvMono}>
                  {ev?.requestedLoadRate != null ? `${fmtNum(ev.requestedLoadRate)} ` : '— '}
                  → {ev?.achievedLoadRate != null ? `${fmtNum(ev.achievedLoadRate)} ${ev.requestedLoadUnit ?? ''}` : '—'}
                </dd>
              </div>
              <div className={runStyles.scopeItem}>
                <dt>Load generator</dt>
                <dd>{generator.label}</dd>
              </div>
            </dl>
            {generator.detail && ev?.generatorHealth && (ev.generatorHealth.state !== 'HEALTHY' || ev.generatorHealth.vuLimitReached) && (
              <p className={runStyles.cardNote}>Load generator: {generator.detail}</p>
            )}

            <div className={runStyles.tableWrap}>
              <table className={runStyles.verdictTable}>
                <thead>
                  <tr>
                    <th>Condition</th>
                    <th>Observed</th>
                    <th>Threshold</th>
                    <th>Source</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {evalData.conditions.map(c => {
                    const label = formatConditionLabel(c.label);
                    const source = formatConditionSource(c.source);
                    return (
                      <tr key={c.metric}>
                        <td>
                          <span className={runStyles.condLabel}>{label.label}</span>
                          {label.detail && <span className={runStyles.condSub}>{label.detail}</span>}
                        </td>
                        <td className={runStyles.metricCell}>
                          {c.unit === 'ratio' && c.actualValue != null
                            ? `${fmtNum(c.actualValue * 100)}%`
                            : c.actualValue != null ? `${fmtNum(c.actualValue)} ${c.unit}` : 'Unavailable'}
                        </td>
                        <td className={runStyles.thresholdCell}>
                          {c.operator} {c.unit === 'ratio' ? `${fmtNum(c.thresholdValue * 100)}%` : `${fmtNum(c.thresholdValue)} ${c.unit}`}
                        </td>
                        <td title={c.source}>
                          <span className={runStyles.sourcePrimary}>{source.primary}</span>
                          {source.detail && <span className={runStyles.condSub}>{source.detail}</span>}
                        </td>
                        <td><StatusBadge tone={outcomeTone(c.status)}>{humanize(c.status)}</StatusBadge></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {ev?.endpoints && ev.endpoints.length > 0 && (
              <div className={runStyles.tableWrap}>
                <table className={runStyles.verdictTable} aria-label="Results by request">
                  <thead>
                    <tr>
                      <th>Request</th>
                      <th>Requests</th>
                      <th>Failed</th>
                      <th>p50</th>
                      <th>p95</th>
                      <th>p99</th>
                      <th>Max</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ev.endpoints.map(endpoint => (
                      <tr key={endpoint.name}>
                        <td><span className={runStyles.condLabel}>{endpoint.name}</span></td>
                        <td className={runStyles.metricCell}>{fmtNum(endpoint.requests, 0)}</td>
                        <td className={runStyles.metricCell}>{fmtNum(endpoint.failed, 0)}</td>
                        {[endpoint.p50LatencyMs, endpoint.p95LatencyMs, endpoint.p99LatencyMs, endpoint.maximumLatencyMs].map((value, index) => (
                          <td key={index} className={runStyles.metricCell}>{value == null ? '—' : `${fmtNum(value)} ms`}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <details className={runStyles.cardDisclosure}>
              <summary className={runStyles.cardDisclosureSummary}>
                <span>Evaluation diagnostics</span>
                <span className={runStyles.disclosureMeta}>
                  {view.algorithmVersion}
                  {evalData.validity.coverageRatio != null ? ` · ${fmtNum(evalData.validity.coverageRatio * 100, 1)}% coverage` : ''}
                  {evalData.validity.freshnessSeconds != null ? ` · ${evalData.validity.freshnessSeconds} s lag` : ''}
                </span>
              </summary>
              <div className={runStyles.cardDisclosureBody}>
                {ev?.captureNote && <p className={runStyles.cardNote}>{ev.captureNote}</p>}
                <dl className={runStyles.kvGrid3}>
                  <div className={runStyles.kvItem}>
                    <dt>Total / successful throughput</dt>
                    <dd className={runStyles.kvMono}>{fmtNum(evalData.totalThroughputRps)} / {fmtNum(evalData.successfulThroughputRps)} req/s</dd>
                  </div>
                  <div className={runStyles.kvItem}>
                    <dt>Coverage &amp; freshness</dt>
                    <dd className={runStyles.kvMono}>
                      {evalData.validity.coverageRatio != null ? `${fmtNum(evalData.validity.coverageRatio * 100, 1)}%` : '—'}
                      {' · '}
                      {evalData.validity.freshnessSeconds != null ? `${evalData.validity.freshnessSeconds} s` : '—'}
                    </dd>
                  </div>
                  <div className={runStyles.kvItem}>
                    <dt>Algorithm &amp; warm-up</dt>
                    <dd>{view.algorithmVersion} · {ev?.warmupExcluded ? 'Warm-up excluded' : 'Includes warm-up'}</dd>
                  </div>
                  <div className={runStyles.kvItem}>
                    <dt>Iterations / dropped</dt>
                    <dd className={runStyles.kvMono}>
                      {ev?.iterations != null ? fmtNum(ev.iterations, 0) : 'Not reported'}
                      {' / '}
                      {ev?.droppedIterations != null ? fmtNum(ev.droppedIterations, 0) : 'Not reported'}
                    </dd>
                  </div>
                  <div className={runStyles.kvItem}>
                    <dt>Load generator</dt>
                    <dd>{generator.detail ?? generator.label}</dd>
                  </div>
                  {(ev?.checksPassed != null || ev?.checksFailed != null) && (
                    <div className={runStyles.kvItem}>
                      <dt>Fixture checks</dt>
                      <dd className={runStyles.kvMono}>
                        {fmtNum(ev.checksPassed ?? 0, 0)} passed / {fmtNum(ev.checksFailed ?? 0, 0)} failed
                      </dd>
                    </div>
                  )}
                </dl>
              </div>
            </details>
          </div>
        )}

        {reportError && (
          <div>
            <Button variant="secondary" onClick={() => setReportRevision(value => value + 1)}>Retry report history</Button>
          </div>
        )}
        {runReports.length > 0 && (
          <details className={runStyles.cardDisclosure} open={runReports.some(item => item.captureState === 'INTERIM')}>
            <summary className={runStyles.cardDisclosureSummary}>
              <span>Saved reports ({runReports.length})</span>
              <span className={runStyles.disclosureMeta}>Immutable export snapshots</span>
            </summary>
            <ul className={runStyles.reportList}>
              {runReports.map(item => (
                <li key={item.id} className={runStyles.reportRow}>
                  <span className={runStyles.reportMeta}>
                    <StatusBadge tone={item.captureState === 'FINAL' ? 'success' : 'warning'}>
                      {humanize(item.captureState)}
                    </StatusBadge>
                    <span className={runStyles.kvMono}>{formatUtcDateTime(item.createdAt)}</span>
                    <span>{humanize(item.executionStatus)} · {humanize(item.sloVerdict)}</span>
                  </span>
                  <span className={runStyles.reportLinks}>
                    <a className={runStyles.reportLink} href={`/api/reports/${encodeURIComponent(item.id)}/export?format=html`}>HTML</a>
                    <a className={runStyles.reportLink} href={`/api/reports/${encodeURIComponent(item.id)}/export?format=json`}>JSON</a>
                    <a className={runStyles.reportLink} href={`/api/reports/${encodeURIComponent(item.id)}/export?format=csv`}>CSV</a>
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </section>
  );
}
