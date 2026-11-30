'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { api, mutate } from '../../lib/api';
import { requestId } from '../../lib/request-id';
import { Button, Notice } from '../../components/form-controls';
import { StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import controls from '../../components/form-controls.module.css';
import { uuid, type Sent } from '../ai-assistant/assistant-data';
import { recordLabel, useRunComparisonRecords } from './experiment-records';
import runStyles from './run-monitor.module.css';

type Window = { windowFrom: string; windowUntil: string; requestsPerSecond: number; p95LatencyMs: number; errorRatio: number; requestCount: number };
type Result = { runId: string; resultState: string; result: { evidence: {
  startedAt: string; finishedAt: string; summary: { httpRequests: number; k6HttpFailureRate: number; httpDurationMs: { p95: number } } | null;
} } | null; partialHttp: Window | null };

export type ConfiguredSloContext = {
  latencyPercentile?: string;
  latencyThresholdMs?: number;
  maximumErrorRatio?: number;
  requestedLoadUnit?: string;
  requestedRate?: number | null;
};

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 2 });
const shortDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

function formatUtcRange(from: string, until: string) {
  const start = Date.parse(from);
  const end = Date.parse(until);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return `${from} → ${until}`;
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  return `${shortDate.format(new Date(start))} → ${shortDate.format(new Date(end))} (${seconds} s)`;
}

function verdictTone(verdict?: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (!verdict) return 'neutral';
  const upper = verdict.toUpperCase();
  if (upper === 'PASS' || upper === 'PASSED') return 'success';
  if (upper === 'FAIL' || upper === 'FAILED') return 'danger';
  if (upper.includes('INSUFFICIENT') || upper.includes('PENDING')) return 'warning';
  return 'neutral';
}

export function SavedRunResult({ runId, refreshKey, completed, verdict, cleanupVerified, sloContext }: {
  runId: string;
  refreshKey: string;
  completed: boolean;
  verdict?: string;
  cleanupVerified?: boolean;
  sloContext?: ConfiguredSloContext;
}) {
  const router = useRouter();
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState('');
  const [analysisError, setAnalysisError] = useState<{ comparisonRunId?: string; message: string }>();
  const [analyzing, setAnalyzing] = useState<'single' | 'comparison'>();
  const [showCompare, setShowCompare] = useState(false);
  const pending = useRef<{ conversationId: string; requestId: string; comparisonRunId?: string }>(undefined);
  const sending = useRef(false);
  const mounted = useRef(false);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setError('');
    void api<Result>(`/api/experiments/runs/${runId}/result`, { signal: controller.signal })
      .then(value => {
        if (value.runId !== runId) throw new Error('The saved result could not be matched to this run.');
        if (active) setResult(value);
      })
      .catch(reason => { if (active) setError(reason.message); });
    return () => { active = false; controller.abort(); };
  }, [runId, refreshKey]);

  async function analyze(comparisonRunId?: string) {
    if (sending.current) return;
    sending.current = true;
    setAnalyzing(comparisonRunId ? 'comparison' : 'single');
    setAnalysisError(undefined);
    try {
      const request = pending.current && pending.current.comparisonRunId === comparisonRunId ? pending.current
        : { conversationId: requestId(), requestId: requestId(), comparisonRunId };
      pending.current = request;
      const saved = await mutate<Sent>(`/api/assistant/conversations/${request.conversationId}/analysis`, 'POST', {
        runId, requestId: request.requestId, expectedTurns: 0, comparisonRunId,
      });
      if (saved.summary.id !== request.conversationId || !uuid.test(saved.summary.id)
          || saved.turn.recordId !== runId || !saved.turn.reply.analysis
          || saved.turn.reply.analysis.comparison?.runId !== comparisonRunId) {
        throw new Error('Could not match the saved analysis to this request. Try again.');
      }
      if (mounted.current) router.push(`/assistant/?chat=${saved.summary.id}`);
    } catch (reason) {
      if (mounted.current) setAnalysisError({ comparisonRunId, message: reason instanceof Error ? reason.message : 'Could not request analysis.' });
    } finally {
      sending.current = false;
      if (mounted.current) setAnalyzing(undefined);
    }
  }

  const whole = result?.resultState === 'AVAILABLE' ? result.result?.evidence : undefined;
  const partial = result?.partialHttp;
  const canAnalyze = (whole?.summary?.httpRequests ?? 0) > 0 || (partial?.requestCount ?? 0) > 0;

  // Choose primary display figures honestly: whole-run summary first, or partial window clearly labeled.
  const headlineRequests = whole?.summary ? whole.summary.httpRequests : partial?.requestCount;
  const headlineP95 = whole?.summary ? whole.summary.httpDurationMs.p95 : partial?.p95LatencyMs;
  const headlineError = whole?.summary ? whole.summary.k6HttpFailureRate : partial?.errorRatio;
  const headlineScope = whole?.summary ? 'Whole-run k6 summary (includes warm-up)' : partial ? 'Saved partial HTTP window' : 'Not available yet';

  if (error) {
    return (
      <section className={runStyles.card} aria-labelledby="saved-run-result-title">
        <div className={runStyles.cardHead}><h2 id="saved-run-result-title">Saved test results</h2></div>
        <div className={runStyles.cardBody}>
          <Notice title="Cannot load saved results" tone="error">{error} Use Reload to try again.</Notice>
        </div>
      </section>
    );
  }

  if (!result) {
    return (
      <section className={runStyles.card} aria-labelledby="saved-run-result-title">
        <div className={runStyles.cardHead}><h2 id="saved-run-result-title">Saved test results</h2></div>
        <div className={runStyles.cardBody}><p role="status">Loading saved test results…</p></div>
      </section>
    );
  }

  return (
    <div className={runStyles.resultsStack}>
      <dl className={runStyles.kpiGrid} aria-label="Test result summary">
        <div className={`${runStyles.kpiCard} ${runStyles.kpiHighlight}`}>
          <dt className={runStyles.kpiLabel}>p95 HTTP duration</dt>
          <dd className={runStyles.kpiValue}>
            {headlineP95 != null ? <>{number.format(headlineP95)}<span className={runStyles.kpiUnit}>ms</span></> : '—'}
          </dd>
          <span className={runStyles.kpiSub}>
            {sloContext?.latencyThresholdMs != null
              ? `Configured ${sloContext.latencyPercentile?.toLowerCase() ?? 'p95'} target: ≤ ${number.format(sloContext.latencyThresholdMs)} ms`
              : headlineScope}
          </span>
        </div>
        <div className={runStyles.kpiCard}>
          <dt className={runStyles.kpiLabel}>HTTP requests</dt>
          <dd className={runStyles.kpiValue}>
            {headlineRequests != null ? number.format(headlineRequests) : '—'}
          </dd>
          <span className={runStyles.kpiSub}>
            {partial ? `${number.format(partial.requestsPerSecond)} req/s in partial window` : headlineScope}
          </span>
        </div>
        <div className={runStyles.kpiCard}>
          <dt className={runStyles.kpiLabel}>{whole?.summary ? 'k6 HTTP failure rate' : 'HTTP error ratio'}</dt>
          <dd className={runStyles.kpiValue}>
            {headlineError != null ? percent.format(headlineError) : '—'}
          </dd>
          <span className={runStyles.kpiSub}>
            {sloContext?.maximumErrorRatio != null
              ? `Configured max: ≤ ${percent.format(sloContext.maximumErrorRatio)}`
              : headlineScope}
          </span>
        </div>
        <div className={runStyles.kpiCard}>
          <dt className={runStyles.kpiLabel}>SLO verdict</dt>
          <dd className={runStyles.kpiValue}>
            <StatusBadge tone={verdictTone(verdict)}>{verdict ? verdict.toLowerCase().replaceAll('_', ' ') : 'Unavailable'}</StatusBadge>
          </dd>
          <span className={runStyles.kpiSub}>
            {cleanupVerified ? 'Worker cleanup verified' : 'Cleanup not yet verified'} · Restoration unverified
          </span>
        </div>
      </dl>

      <div className={runStyles.resultsGrid}>
        <section className={runStyles.card} aria-labelledby="saved-run-result-title">
          <div className={runStyles.cardHead}>
            <h2 id="saved-run-result-title">Whole-run k6 summary</h2>
            <StatusBadge tone={whole?.summary ? 'success' : 'neutral'}>{result.resultState.toLowerCase().replaceAll('_', ' ')}</StatusBadge>
          </div>
          <div className={runStyles.cardBody}>
            {whole?.summary ? <>
              <p className={runStyles.cardNote}>
                Covers the full k6 execution including warm-up. Validated measurement-window evidence owns the SLO verdict.
              </p>
              <dl className={runStyles.metricRows}>
                <div><dt>Window</dt><dd>{formatUtcRange(whole.startedAt, whole.finishedAt)}</dd></div>
                <div><dt>UTC range</dt><dd>{whole.startedAt} → {whole.finishedAt}</dd></div>
                <div><dt>HTTP requests</dt><dd>{number.format(whole.summary.httpRequests)}</dd></div>
                <div><dt>p95 HTTP duration</dt><dd>{number.format(whole.summary.httpDurationMs.p95)} ms</dd></div>
                <div><dt>k6 HTTP failure rate</dt><dd>{percent.format(whole.summary.k6HttpFailureRate)}</dd></div>
              </dl>
            </> : (
              <p className={runStyles.cardNote}>
                Whole-run evidence is currently <strong>{result.resultState.toLowerCase().replaceAll('_', ' ')}</strong>.
                {!completed && ' Complete or stop the run for final whole-run evidence collection.'}
              </p>
            )}
          </div>
        </section>

        <section className={runStyles.card} aria-labelledby="partial-window-title">
          <div className={runStyles.cardHead}>
            <h2 id="partial-window-title">Saved partial HTTP window</h2>
            <StatusBadge tone={partial ? 'info' : 'neutral'}>{partial ? 'Recorded' : 'Unavailable'}</StatusBadge>
          </div>
          <div className={runStyles.cardBody}>
            {partial ? <>
              <p className={runStyles.cardNote}>
                Historical HTTP sample captured during execution. Distinct from the whole-run k6 summary.
              </p>
              <dl className={runStyles.metricRows}>
                <div><dt>Window</dt><dd>{formatUtcRange(partial.windowFrom, partial.windowUntil)}</dd></div>
                <div><dt>UTC range</dt><dd>{partial.windowFrom} → {partial.windowUntil}</dd></div>
                <div><dt>Achieved HTTP rate</dt><dd>{number.format(partial.requestsPerSecond)} requests/s</dd></div>
                <div><dt>HTTP requests</dt><dd>{number.format(partial.requestCount)}</dd></div>
                <div><dt>p95 HTTP duration</dt><dd>{number.format(partial.p95LatencyMs)} ms</dd></div>
                <div><dt>Error ratio</dt><dd>{percent.format(partial.errorRatio)}</dd></div>
              </dl>
            </> : (
              <p className={runStyles.cardNote}>
                No saved partial HTTP observation window is recorded for this run.
              </p>
            )}
          </div>
        </section>
      </div>

      {canAnalyze && (
        <section className={runStyles.card} aria-labelledby="gemini-analysis-title">
          <div className={runStyles.cardHead}>
            <h2 id="gemini-analysis-title">AI evidence analysis</h2>
            <span className={runStyles.cardNote}>Advisory only · cannot alter SLO verdicts</span>
          </div>
          <div className={runStyles.cardBody}>
            <div className={runStyles.aiGrid}>
              <div className={runStyles.aiBox}>
                <h3><Icon name="sparkles" width={16} height={16} />Explain this run</h3>
                <p id="run-analysis-disclosure">
                  Gemini receives saved HTTP metrics and observation lengths. The generated report is saved in Assistant history.
                </p>
                <div>
                  <Button busy={analyzing === 'single'} disabled={analyzing === 'comparison'}
                    aria-describedby="run-analysis-disclosure" onClick={() => void analyze()}>
                    {analyzing === 'single' ? 'Analyzing saved results…' : analysisError && !analysisError.comparisonRunId ? 'Retry analysis' : 'Analyze with Gemini'}
                  </Button>
                </div>
                {analysisError && !analysisError.comparisonRunId && (
                  <Notice title="Cannot open run analysis" tone="error">{analysisError.message}</Notice>
                )}
              </div>

              {completed && (whole?.summary?.httpRequests ?? 0) > 0 && (
                <div className={runStyles.aiBox}>
                  <h3><Icon name="compare" width={16} height={16} />Compare with another run</h3>
                  {!showCompare ? <>
                    <p>Compare this run’s whole-run HTTP summary against another completed run sharing the same inputs.</p>
                    <div>
                      <Button variant="secondary" disabled={Boolean(analyzing)} onClick={() => setShowCompare(true)}>
                        Choose comparison run
                      </Button>
                    </div>
                  </> : (
                    <RunComparisonPicker key={runId} baseline={runId} busy={analyzing === 'comparison'}
                      disabled={Boolean(analyzing)} error={analysisError?.comparisonRunId ? analysisError : undefined}
                      analyze={id => void analyze(id)} />
                  )}
                </div>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

function RunComparisonPicker({ baseline, busy, disabled, error, analyze }: {
  baseline: string; busy: boolean; disabled: boolean; error?: { comparisonRunId?: string; message: string }; analyze: (id: string) => void;
}) {
  const runs = useRunComparisonRecords(baseline);
  const [selected, setSelected] = useState('');
  const currentError = selected && error?.comparisonRunId === selected ? error.message : '';
  return <div className={controls.field}>
    {runs.items.length > 0 && <>
      <label htmlFor="analysis-comparison-run">Comparison run</label>
      <select id="analysis-comparison-run" className={controls.input} value={selected} disabled={disabled}
        aria-describedby="run-comparison-disclosure" onChange={event => setSelected(event.target.value)}>
        <option value="">Choose a compatible run</option>
        {runs.items.map(run => <option key={run.id} value={run.id}>
          {run.targetName ?? 'Unnamed system'} · {recordLabel(run)} · {new Date(run.listedAt).toLocaleString()}
        </option>)}
      </select>
    </>}
    {runs.loading && <p role="status">Checking compatible runs…</p>}
    {runs.error && <>
      <Notice title="Cannot load runs" tone="error">{runs.error}</Notice>
      <div><Button variant="secondary" onClick={runs.retry}>Retry runs</Button></div>
    </>}
    {runs.hasMore && !runs.loading && !runs.error && (
      <div><Button variant="secondary" onClick={runs.more}>Load older runs</Button></div>
    )}
    {!runs.loading && !runs.error && !runs.items.length && (
      <p>{runs.hasMore
        ? 'No compatible runs on this page. Load older runs to keep looking.'
        : 'No completed runs share these inputs and have a usable whole-run summary.'}</p>
    )}
    <p id="run-comparison-disclosure">Gemini receives both whole-run HTTP summaries and the shared requested rate. This comparison uses historical evidence.</p>
    {runs.items.length > 0 && (
      <div>
        <Button variant="secondary" busy={busy} disabled={!selected || disabled} aria-describedby="run-comparison-disclosure"
          onClick={() => analyze(selected)}>
          {busy ? 'Comparing saved results…' : currentError ? 'Retry comparison' : 'Compare with Gemini'}
        </Button>
      </div>
    )}
    {currentError && <Notice title="Cannot compare these runs" tone="error">{currentError}</Notice>}
  </div>;
}
