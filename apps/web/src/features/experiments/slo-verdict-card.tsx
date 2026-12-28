'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, mutate } from '../../lib/api';
import { formatLoadUnit, formatUtcDateTime, formatUtcWindowRange, humanize } from '../../lib/format';
import { Button, Notice } from '../../components/form-controls';
import { StatusBadge } from '../../components/console-ui';
import { HelpTip } from '../../components/help-tip';
import { Skeleton } from '../../components/skeleton';
import { formatConditionLabel, formatConditionSource, formatGeneratorHealth, formatVerdictSummary, type GeneratorHealth } from './slo-format';
import runStyles from './run-monitor.module.css';
import { cleanUserMessage } from '../../lib/user-errors';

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

const VERDICT_TITLE: Record<VerdictView['outcome'], string> = {
  PASS: 'SLO pass',
  FAIL: 'SLO fail',
  INSUFFICIENT_DATA: 'Insufficient data',
  EVALUATING: 'Checking the SLO',
  UNEVALUATED: 'SLO not checked',
};

/** Few enough that the charts below still start on the first screen. */
const REQUEST_LIMIT = 5;

export function SloVerdictCard({
  actions,
  runId,
  refreshKey,
  canEvaluate,
  warmupSeconds,
  measurementSeconds,
  initialView,
  initialError,
  onVerdict,
}: {
  /** Buttons shown beside the verdict. */
  actions?: ReactNode;
  runId: string;
  refreshKey: string;
  canEvaluate: boolean;
  warmupSeconds?: number | null;
  measurementSeconds?: number | null;
  initialView?: VerdictView;
  initialError?: string;
  onVerdict?: (verdict: VerdictView | undefined) => void;
}) {
  const [view, setView] = useState<VerdictView | undefined>(initialView);
  const [loadError, setLoadError] = useState(initialError ?? '');
  const [loadRetry, setLoadRetry] = useState(0);
  const [allRequests, setAllRequests] = useState(false);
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
        setExportError(reason instanceof Error ? reason.message : 'Cannot export the report.');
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
          setLoadError(reason instanceof Error ? reason.message : 'Cannot load the SLO verdict.');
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
        setEvalError(reason instanceof Error ? reason.message : 'Cannot check the SLO.');
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  if (loadError) {
    return (
      <Notice title="Cannot load the SLO verdict" tone="error">
        <p>{loadError}</p>
        <Button variant="secondary" onClick={() => setLoadRetry(n => n + 1)}>Try again</Button>
      </Notice>
    );
  }

  if (!view) return <Skeleton label="Loading SLO verdict" rows={1} height={260} />;

  const evalData = view.evaluation;
  const ev = view.evidence;
  const generator = formatGeneratorHealth(ev?.generatorHealth);
  const runReports = reports.filter(item => item.runId === runId);

  const generatorProblem = ev?.generatorHealth && (ev.generatorHealth.state !== 'HEALTHY' || ev.generatorHealth.vuLimitReached);
  const lostWindow = view.executionStatus === 'COMPLETED' && (measurementSeconds ?? 0) > 0 && (warmupSeconds ?? 0) > 0;

  return (
    <section className={runStyles.card} aria-labelledby="slo-verdict-title">
      <div className={runStyles.cardHead}>
        <h2 id="slo-verdict-title" className={runStyles.verdictTitle} data-outcome={view.outcome}>{VERDICT_TITLE[view.outcome] ?? humanize(view.outcome)}</h2>
        <div className={runStyles.aiBarActions}>
          {actions}
          {view.grafanaUrl && (
            <a className={runStyles.contextLink} href={view.grafanaUrl} target="_blank" rel="noreferrer">Open Grafana</a>
          )}
          <div className={runStyles.exportGroup} role="group" aria-label="Export report">
            <span className={runStyles.exportLabel}>Export report</span>
            {(['html', 'json', 'csv'] as const).map(format => (
              <button key={format} type="button" className={runStyles.exportBtn} disabled={Boolean(exporting)} aria-busy={exporting === format || undefined} onClick={() => void exportReport(format)}>
                {format.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className={runStyles.cardBody}>
        {evalError && <Notice title="Cannot check the SLO" tone="error">{evalError}</Notice>}
        {exportError && <Notice title="Cannot export the report" tone="error">{exportError}</Notice>}

        {view.outcome === 'EVALUATING' ? (
          <p className={runStyles.cardNote} role="status">Collecting the last measurements. A report exported now is not final.</p>
        ) : !evalData && view.executionStatus === 'CANCELLED' ? (
          <p className={runStyles.cardNote}>The run was stopped, so the SLO was not checked.</p>
        ) : !evalData ? (
          <>
            <p className={runStyles.cardNote}>
              {lostWindow ? 'The measurements after warm-up were not saved. Run again to check the SLO.'
                : canEvaluate ? 'The results are saved and can be checked.' : 'There are no results to check.'}
            </p>
            {canEvaluate && (
              <div>
                <Button variant="secondary" busy={busy} onClick={() => void runEvaluate()}>{lostWindow ? 'Save as Insufficient data' : 'Check SLO'}</Button>
              </div>
            )}
          </>
        ) : (
          <div className={runStyles.verdictBody}>
            {view.outcome === 'INSUFFICIENT_DATA' && (
              <p className={runStyles.verdictSummary}>{evalData.validity.reasons.map(reason => cleanUserMessage(reason)).join(' ') || formatVerdictSummary(evalData.summary)}</p>
            )}

            {evalData.conditions.length > 0 && (
            <div className={runStyles.tableWrap}>
              <table className={runStyles.verdictTable} aria-label="SLO conditions">
                <thead>
                  <tr>
                    <th>Condition</th>
                    <th>Measured</th>
                    <th>Limit</th>
                    <th>Result</th>
                  </tr>
                </thead>
                <tbody>
                  {evalData.conditions.map(c => {
                    const label = formatConditionLabel(c.label);
                    const source = formatConditionSource(c.source);
                    return (
                      <tr key={c.metric}>
                        <td>
                          <span className={runStyles.condLabel}>
                            {label.label}
                            <HelpTip label={label.label}>{[label.detail, `From ${source.primary}${source.detail ? `: ${source.detail}` : ''}`].filter(Boolean).join('. ')}</HelpTip>
                          </span>
                        </td>
                        <td className={runStyles.metricCell}>
                          {c.unit === 'ratio' && c.actualValue != null
                            ? `${fmtNum(c.actualValue * 100)}%`
                            : c.actualValue != null ? `${fmtNum(c.actualValue)} ${c.unit}` : 'Unavailable'}
                        </td>
                        <td className={runStyles.metricCell}>
                          {c.operator} {c.unit === 'ratio' ? `${fmtNum(c.thresholdValue * 100)}%` : `${fmtNum(c.thresholdValue)} ${c.unit}`}
                        </td>
                        <td><span className={runStyles.verdictText} data-outcome={c.status}>{humanize(c.status)}</span></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            )}

            <dl className={runStyles.factLine} aria-label="Measured period">
              {ev?.windowStartAt && ev?.windowEndAt && (
                <div><dt>{ev.warmupExcluded ? 'Measured after warm-up' : 'Measured with warm-up'}</dt><dd>{formatUtcWindowRange(ev.windowStartAt, ev.windowEndAt)}</dd></div>
              )}
              {ev?.totalRequests != null && (
                <div><dt>Requests</dt><dd>{fmtNum(ev.totalRequests, 0)}{ev.failedRequests ? `, ${fmtNum(ev.failedRequests, 0)} failed` : ''}</dd></div>
              )}
              <div><dt>Achieved load</dt><dd>{ev?.achievedLoadRate != null ? `${fmtNum(ev.achievedLoadRate)} ${formatLoadUnit(ev.requestedLoadUnit)}` : 'Unavailable'}</dd></div>
            </dl>
            {generatorProblem && <Notice title={`Worker: ${generator.label.toLowerCase()}`} tone="warning">{generator.detail}</Notice>}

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
                    {(allRequests ? ev.endpoints : ev.endpoints.slice(0, REQUEST_LIMIT)).map(endpoint => (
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
            {!allRequests && (ev?.endpoints?.length ?? 0) > REQUEST_LIMIT && (
              <div><Button variant="secondary" onClick={() => setAllRequests(true)}>Show more</Button></div>
            )}

            <details className={runStyles.cardDisclosure}>
              <summary className={runStyles.cardDisclosureSummary}><span>Measurement details</span></summary>
              <div className={runStyles.cardDisclosureBody}>
                {ev?.captureNote && <p className={runStyles.cardNote}>{cleanUserMessage(ev.captureNote)}</p>}
                <dl className={runStyles.kvGrid3}>
                  <Item name="Throughput">{fmtNum(evalData.totalThroughputRps)} req/s</Item>
                  <Item name="Successful throughput">{fmtNum(evalData.successfulThroughputRps)} req/s</Item>
                  {evalData.validity.coverageRatio != null && <Item name="Period with data">{fmtNum(evalData.validity.coverageRatio * 100, 1)}%</Item>}
                  {evalData.validity.freshnessSeconds != null && <Item name="Age of last sample">{evalData.validity.freshnessSeconds} s</Item>}
                  {ev?.iterations != null && <Item name="Iterations">{fmtNum(ev.iterations, 0)}</Item>}
                  {ev?.droppedIterations != null && <Item name="Dropped iterations">{fmtNum(ev.droppedIterations, 0)}</Item>}
                  {!generatorProblem && <Item name="Worker">{generator.detail ?? generator.label}</Item>}
                  {(ev?.checksPassed != null || ev?.checksFailed != null) && (
                    <Item name="Script checks">{fmtNum(ev.checksPassed ?? 0, 0)} passed, {fmtNum(ev.checksFailed ?? 0, 0)} failed</Item>
                  )}
                  {view.evaluatedAt && <Item name="SLO checked">{formatUtcDateTime(view.evaluatedAt)}</Item>}
                  <Item name="Rules version">{view.algorithmVersion}</Item>
                </dl>
              </div>
            </details>
          </div>
        )}

        {reportError && (
          <div>
            <Button variant="secondary" onClick={() => setReportRevision(value => value + 1)}>Load saved reports again</Button>
          </div>
        )}
        {runReports.length > 0 && (
          <details className={runStyles.cardDisclosure}>
            <summary className={runStyles.cardDisclosureSummary}><span>Saved reports</span></summary>
            <ul className={runStyles.reportList}>
              {runReports.map(item => (
                <li key={item.id} className={runStyles.reportRow}>
                  <span className={runStyles.reportMeta}>
                    <span>{formatUtcDateTime(item.createdAt)}</span>
                    <span>{humanize(item.sloVerdict)}</span>
                    {item.captureState !== 'FINAL' && <StatusBadge tone="warning">Not final</StatusBadge>}
                  </span>
                  <span className={runStyles.reportLinks}>
                    {['html', 'json', 'csv'].map(format => (
                      <a key={format} className={runStyles.reportLink} href={`/api/reports/${encodeURIComponent(item.id)}/export?format=${format}`}>{format.toUpperCase()}</a>
                    ))}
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

function Item({ name, children }: { name: string; children: ReactNode }) {
  return <div className={runStyles.kvItem}><dt>{name}</dt><dd>{children}</dd></div>;
}
