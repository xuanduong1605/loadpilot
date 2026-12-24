'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAssistantDock } from '../../components/assistant-dock';
import { api, mutate } from '../../lib/api';
import { formatUtcDateTime, formatUtcWindowRange, humanize, UUID_PATTERN } from '../../lib/format';
import { requestId } from '../../lib/request-id';
import { Button, Notice } from '../../components/form-controls';
import { StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import controls from '../../components/form-controls.module.css';
import type { Sent } from '../ai-assistant/assistant-data';
import { recordLabel, useRunComparisonRecords } from './experiment-records';
import { SloVerdictCard, type VerdictView } from './slo-verdict-card';
import runStyles from './run-monitor.module.css';

type Window = { windowFrom: string; windowUntil: string; requestsPerSecond: number; p95LatencyMs: number; errorRatio: number; requestCount: number };
type DurationMs = { min?: number | null; max?: number | null; avg?: number | null; med?: number | null; p90?: number | null; p95: number; p99?: number | null };
type Summary = {
  durationMs?: number | null;
  httpRequests: number;
  k6HttpFailureRate: number;
  iterations?: number | null;
  droppedIterations?: number | null;
  httpDurationMs: DurationMs;
};
type Result = {
  status?: string;
  verdict?: string;
  runId: string;
  resultState: string;
  result: { evidence: { startedAt: string; finishedAt: string; summary: Summary | null } } | null;
  partialHttp: Window | null;
  failureReason?: string;
};
type AssistantCapabilities = {
  providerAvailable: boolean;
  providerName?: string;
  storedInPlatform?: boolean;
  analysisFields?: string[];
};
type IneligibleRun = {
  id: string;
  targetName: string | null;
  scriptName: string | null;
  scriptVersion: number | null;
  listedAt: string;
  reasons: string[];
};

export type SavedResultSnapshot = {
  resultState: string;
  wholeRequests: number | null;
  wholeDurationMs: number | null;
  wholeRps: number | null;
  wholeP90Ms: number | null;
  wholeP95Ms: number | null;
  wholeP99Ms: number | null;
  wholeErrorRatio: number | null;
  wholeIterations: number | null;
  wholeDroppedIterations: number | null;
  partialFrom: string | null;
  partialUntil: string | null;
  partialRequests: number | null;
  partialRps: number | null;
  partialP95Ms: number | null;
  partialErrorRatio: number | null;
  verdictOutcome?: VerdictView['outcome'];
  verdictLatencyPercentile?: string | null;
  verdictLatencyMs?: number | null;
  verdictThroughputRps?: number | null;
  verdictRequests?: number | null;
  verdictErrorRatio?: number | null;
  verdictWarmupExcluded?: boolean | null;
  verdictScope?: string | null;
  verdictCpuMillicores?: number | null;
  verdictMemoryMiB?: number | null;
};

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 2 });

export function SavedRunResult({ runId, refreshKey, completed, snapshotId, warmupSeconds, measurementSeconds, cleanupVerified, onSnapshot }: {
  runId: string;
  refreshKey: string;
  completed: boolean;
  snapshotId?: string;
  warmupSeconds?: number | null;
  measurementSeconds?: number | null;
  cleanupVerified?: boolean;
  onSnapshot?: (snapshot: SavedResultSnapshot | undefined) => void;
}) {
  const dock = useAssistantDock();
  const [result, setResult] = useState<Result>();
  const [verdict, setVerdict] = useState<VerdictView>();
  const [verdictError, setVerdictError] = useState('');
  const [capabilities, setCapabilities] = useState<AssistantCapabilities>();
  const [error, setError] = useState('');
  const [analysisError, setAnalysisError] = useState<{ comparisonRunId?: string; message: string }>();
  const [analyzing, setAnalyzing] = useState<'single' | 'comparison'>();
  const [showCompare, setShowCompare] = useState(false);
  const [showDroppedNote, setShowDroppedNote] = useState(false);
  const pending = useRef<{ conversationId: string; requestId: string; comparisonRunId?: string }>(undefined);
  const sending = useRef(false);
  const mounted = useRef(false);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void api<AssistantCapabilities>('/api/assistant/capabilities', { signal: controller.signal })
      .then(value => { if (active) setCapabilities(value); })
      .catch(() => {});
    return () => { active = false; controller.abort(); };
  }, []);

  const handleVerdict = useCallback((next: VerdictView | undefined) => {
    setVerdict(next);
  }, []);

  useEffect(() => {
    setResult(undefined);
    setVerdict(undefined);
    setVerdictError('');
  }, [runId]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setError('');
    setVerdictError('');
    void Promise.allSettled([
      api<Result>(`/api/experiments/runs/${runId}/result`, { signal: controller.signal }),
      api<VerdictView>(`/api/experiments/runs/${runId}/verdict`, { signal: controller.signal }),
    ]).then(([resOutcome, verdictOutcome]) => {
      if (!active || controller.signal.aborted) return;
      if (verdictOutcome.status === 'fulfilled' && verdictOutcome.value.runId === runId) {
        setVerdict(verdictOutcome.value);
        setVerdictError('');
      } else if (verdictOutcome.status === 'rejected') {
        setVerdict(undefined);
        setVerdictError(verdictOutcome.reason instanceof Error ? verdictOutcome.reason.message : 'Could not load the SLO verdict details.');
      }
      if (resOutcome.status === 'fulfilled') {
        if (resOutcome.value.runId !== runId) {
          setError('The saved result could not be matched to this run.');
          onSnapshot?.(undefined);
          return;
        }
        setResult(resOutcome.value);
      } else {
        setError(resOutcome.reason instanceof Error ? resOutcome.reason.message : 'Cannot load saved results.');
        onSnapshot?.(undefined);
      }
    });
    return () => { active = false; controller.abort(); };
  }, [runId, refreshKey, onSnapshot]);

  useEffect(() => {
    if (!result) return;
    const w = result.resultState === 'AVAILABLE' ? result.result?.evidence?.summary : undefined;
    const p = result.partialHttp;
    const wholeDurationMs = w?.durationMs != null && w.durationMs > 0 ? w.durationMs : null;
    const wholeRps = w && wholeDurationMs != null ? w.httpRequests / (wholeDurationMs / 1000) : null;
    onSnapshot?.({
      resultState: result.resultState,
      wholeRequests: w?.httpRequests ?? null,
      wholeDurationMs,
      wholeRps,
      wholeP90Ms: w?.httpDurationMs.p90 ?? null,
      wholeP95Ms: w?.httpDurationMs.p95 ?? null,
      wholeP99Ms: w?.httpDurationMs.p99 ?? null,
      wholeErrorRatio: w?.k6HttpFailureRate ?? null,
      wholeIterations: w?.iterations ?? null,
      wholeDroppedIterations: w?.droppedIterations ?? null,
      partialFrom: p?.windowFrom ?? null,
      partialUntil: p?.windowUntil ?? null,
      partialRequests: p?.requestCount ?? null,
      partialRps: p?.requestsPerSecond ?? null,
      partialP95Ms: p?.p95LatencyMs ?? null,
      partialErrorRatio: p?.errorRatio ?? null,
      verdictOutcome: verdict?.outcome,
      verdictLatencyPercentile: verdict?.evaluation?.selectedLatencyPercentile ?? null,
      verdictLatencyMs: verdict?.evaluation?.selectedLatencyMs ?? null,
      verdictThroughputRps: verdict?.evaluation?.totalThroughputRps ?? null,
      verdictRequests: verdict?.evidence?.totalRequests ?? null,
      verdictErrorRatio: verdict?.evaluation?.errorRatio ?? null,
      verdictWarmupExcluded: verdict?.evidence?.warmupExcluded ?? null,
      verdictScope: verdict?.evidence?.scope ?? null,
      verdictCpuMillicores: verdict?.evaluation?.conditions.find(c => c.metric === 'CPU_USAGE_MILLICORES')?.actualValue ?? null,
      verdictMemoryMiB: verdict?.evaluation?.conditions.find(c => c.metric === 'MEMORY_WORKING_SET_MIB')?.actualValue ?? null,
    });
  }, [result, verdict, onSnapshot]);

  async function analyze(comparisonRunId?: string) {
    if (sending.current) return;
    const triggerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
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
      if (saved.summary.id !== request.conversationId || !UUID_PATTERN.test(saved.summary.id)
          || saved.turn.recordId !== runId || !saved.turn.reply.analysis
          || saved.turn.reply.analysis.comparison?.runId !== comparisonRunId) {
        throw new Error('Could not match the saved analysis to this request. Try again.');
      }
      if (mounted.current) {
        dock.openChat({
          chatId: saved.summary.id,
          initialConversation: { summary: saved.summary, turns: [saved.turn] },
          opener: triggerEl,
        });
      }
    } catch (reason) {
      if (mounted.current) setAnalysisError({ comparisonRunId, message: reason instanceof Error ? reason.message : 'Could not request analysis.' });
    } finally {
      sending.current = false;
      if (mounted.current) setAnalyzing(undefined);
    }
  }

  if (error) {
    return (
      <section className={runStyles.card} aria-labelledby="saved-run-result-title">
        <div className={runStyles.cardHead}>
          <div className={runStyles.cardTitleRow}>
            <Icon name="fileText" width={15} height={15} />
            <h2 id="saved-run-result-title">Saved test results</h2>
          </div>
        </div>
        <div className={runStyles.cardBody}>
          <Notice title="Cannot load saved results" tone="error">{error} Use Reload to try again.</Notice>
        </div>
      </section>
    );
  }

  if (!result) {
    return (
      <section className={runStyles.card} aria-labelledby="saved-run-result-title">
        <div className={runStyles.cardHead}>
          <div className={runStyles.cardTitleRow}>
            <Icon name="fileText" width={15} height={15} />
            <h2 id="saved-run-result-title">Saved test results</h2>
          </div>
        </div>
        <div className={runStyles.cardBody}><p role="status" className={runStyles.cardNote}>Loading saved test results…</p></div>
      </section>
    );
  }

  const whole = result.resultState === 'AVAILABLE' ? result.result?.evidence : undefined;
  const partial = result.partialHttp;
  const canAnalyze = (whole?.summary?.httpRequests ?? 0) > 0 || (partial?.requestCount ?? 0) > 0;
  const wholeSummary = whole?.summary ?? null;
  const wholeRps = wholeSummary && wholeSummary.durationMs && wholeSummary.durationMs > 0
    ? wholeSummary.httpRequests / (wholeSummary.durationMs / 1000)
    : null;
  const analysisFields = capabilities?.analysisFields?.length
    ? capabilities.analysisFields.join(', ')
    : 'configured SLO thresholds, measurement window, HTTP counts, latency percentiles, error rate, and throughput';

  const hasFinalVerdict = Boolean(verdict?.evaluation);
  const tailPreview = wholeSummary
    ? [
        wholeSummary.httpDurationMs.p90 != null ? `p90 ${number.format(wholeSummary.httpDurationMs.p90)} ms` : null,
        `p95 ${number.format(wholeSummary.httpDurationMs.p95)} ms`,
        wholeSummary.httpDurationMs.p99 != null ? `p99 ${number.format(wholeSummary.httpDurationMs.p99)} ms` : null,
        `${number.format(wholeSummary.httpRequests)} reqs`,
      ].filter(Boolean).join(' · ')
    : humanize(result.resultState);

  const rawSummaryCards = (
    <div className={partial ? runStyles.resultsGrid : runStyles.resultsSingle}>
      <section className={hasFinalVerdict ? runStyles.subPanel : runStyles.card} aria-labelledby="saved-run-result-title">
        <div className={hasFinalVerdict ? runStyles.subPanelHead : runStyles.cardHead}>
          <div className={runStyles.cardTitleRow}>
            <Icon name="checkCircle" width={15} height={15} />
            <h2 id="saved-run-result-title">Whole-run k6 summary</h2>
          </div>
          <StatusBadge tone={wholeSummary ? 'success' : 'neutral'}>{humanize(result.resultState)}</StatusBadge>
        </div>
        <div className={hasFinalVerdict ? runStyles.subPanelBody : runStyles.cardBody}>
          {whole && wholeSummary ? <>
            <dl className={partial ? runStyles.kvGrid : runStyles.kvGrid3}>
              <div className={partial ? `${runStyles.kvItem} ${runStyles.kvItemWide}` : runStyles.kvItem}>
                <dt>Execution window</dt>
                <dd className={runStyles.kvMono} title={`${whole.startedAt} → ${whole.finishedAt}`}>{formatUtcWindowRange(whole.startedAt, whole.finishedAt)}</dd>
              </div>
              <div className={runStyles.kvItem}>
                <dt>HTTP requests</dt>
                <dd className={runStyles.kvMono}>{number.format(wholeSummary.httpRequests)}</dd>
              </div>
              <div className={runStyles.kvItem}>
                <dt>Whole-run rate</dt>
                <dd className={runStyles.kvMono}>{wholeRps != null ? `${number.format(wholeRps)} req/s` : 'Not reported'}</dd>
              </div>
              <div className={runStyles.kvItem}>
                <dt>p90 / p95 / p99</dt>
                <dd className={runStyles.kvMono}>
                  {wholeSummary.httpDurationMs.p90 != null ? number.format(wholeSummary.httpDurationMs.p90) : '—'}
                  {' / '}
                  {number.format(wholeSummary.httpDurationMs.p95)}
                  {' / '}
                  {wholeSummary.httpDurationMs.p99 != null ? number.format(wholeSummary.httpDurationMs.p99) : '—'} ms
                </dd>
              </div>
              <div className={runStyles.kvItem}>
                <dt>Failure rate</dt>
                <dd className={runStyles.kvMono}>{percent.format(wholeSummary.k6HttpFailureRate)}</dd>
              </div>
              <div className={runStyles.kvItem}>
                <dt>Iterations / dropped</dt>
                <dd className={runStyles.kvMono}>
                  {wholeSummary.iterations != null ? number.format(wholeSummary.iterations) : 'Not reported'}
                  {' / '}
                  {wholeSummary.droppedIterations != null
                    ? number.format(wholeSummary.droppedIterations)
                    : (
                      <>
                        <span>Not reported</span>{' '}
                        <button
                          type="button"
                          className={runStyles.inlineHelpButton}
                          aria-expanded={showDroppedNote}
                          aria-controls="whole-run-dropped-help"
                          onClick={() => setShowDroppedNote(open => !open)}
                        >
                          {showDroppedNote ? 'Hide note' : 'Why?'}
                        </button>
                        {showDroppedNote && (
                          <p id="whole-run-dropped-help" className={runStyles.inlineHelpNote}>
                            k6 omits this count when no iterations were dropped or when the summary did not emit it. Check the SLO verdict above for the post-warm-up dropped count.
                          </p>
                        )}
                      </>
                    )}
                </dd>
              </div>
            </dl>
            <p className={runStyles.cardNote}>Includes warm-up; the measurement window owns the SLO verdict.</p>
          </> : (
            <p className={runStyles.cardNote}>
              Whole-run evidence is currently <strong>{result.resultState.toLowerCase().replaceAll('_', ' ')}</strong>.
              {result.status === 'CANCELLED' ? ' Run cancelled.' : result.status === 'FAILED' ? ' Run ended.' : !completed && ' Complete or stop the run for final collection.'}
            </p>
          )}
        </div>
      </section>

      {partial && (
        <section className={hasFinalVerdict ? runStyles.subPanel : runStyles.card} aria-labelledby="partial-window-title">
          <div className={hasFinalVerdict ? runStyles.subPanelHead : runStyles.cardHead}>
            <div className={runStyles.cardTitleRow}>
              <Icon name="activity" width={15} height={15} />
              <h2 id="partial-window-title">Partial HTTP window</h2>
            </div>
            <StatusBadge tone="info">Recorded</StatusBadge>
          </div>
          <div className={hasFinalVerdict ? runStyles.subPanelBody : runStyles.cardBody}>
            <dl className={runStyles.kvGrid}>
              <div className={`${runStyles.kvItem} ${runStyles.kvItemWide}`}>
                <dt>Sample window</dt>
                <dd className={runStyles.kvMono} title={`${partial.windowFrom} → ${partial.windowUntil}`}>{formatUtcWindowRange(partial.windowFrom, partial.windowUntil)}</dd>
              </div>
              <div className={runStyles.kvItem}>
                <dt>Achieved rate</dt>
                <dd className={runStyles.kvMono}>{number.format(partial.requestsPerSecond)} req/s</dd>
              </div>
              <div className={runStyles.kvItem}>
                <dt>Sampled requests</dt>
                <dd className={runStyles.kvMono}>{number.format(partial.requestCount)}</dd>
              </div>
              <div className={runStyles.kvItem}>
                <dt>p95 / Error rate</dt>
                <dd className={runStyles.kvMono}>{number.format(partial.p95LatencyMs)} ms · {percent.format(partial.errorRatio)}</dd>
              </div>
            </dl>
            <p className={runStyles.cardNote}>In-flight sample; separate from whole-run summary.</p>
          </div>
        </section>
      )}
    </div>
  );

  return (
    <div className={runStyles.resultsStack}>
      {result.failureReason && <Notice title="The run could not start" tone="error">{result.failureReason}</Notice>}
      <SloVerdictCard
        runId={runId}
        refreshKey={refreshKey}
        canEvaluate={completed && Boolean(wholeSummary)}
        snapshotId={snapshotId}
        warmupSeconds={warmupSeconds}
        measurementSeconds={measurementSeconds}
        cleanupVerified={cleanupVerified}
        initialView={verdict}
        initialError={verdictError}
        onVerdict={handleVerdict}
      />

      {hasFinalVerdict ? (
        <details className={runStyles.provenanceDrawer}>
          <summary className={runStyles.provenanceSummary}>
            <span className={runStyles.provenanceSummaryLeft}>
              <Icon name="checkCircle" width={15} height={15} />
              Whole-run k6 summary{partial ? ' & partial window' : ''}
            </span>
            <span className={runStyles.provenancePreview}>{tailPreview}</span>
          </summary>
          <div className={runStyles.provenanceBody}>
            {rawSummaryCards}
          </div>
        </details>
      ) : rawSummaryCards}

      {canAnalyze && result.verdict !== 'EVALUATING' && (
        <section className={runStyles.card} aria-labelledby="ai-analysis-title">
          <div className={runStyles.aiBar}>
            <div className={runStyles.aiBarText}>
              <div className={runStyles.aiBarLead}>
                <Icon name="sparkles" width={15} height={15} />
                <h2 id="ai-analysis-title">AI evidence analysis</h2>
              </div>
              <p id="run-analysis-disclosure" className={runStyles.cardNote} title={`Redacted fields sent: ${analysisFields}`}>
                Advisory only · uses redacted metrics and cannot alter SLO verdicts.
              </p>
            </div>
            <div className={runStyles.aiBarActions}>
              <Button busy={analyzing === 'single'} disabled={analyzing === 'comparison'}
                aria-describedby="run-analysis-disclosure" onClick={() => void analyze()}>
                {analyzing === 'single' ? 'Analyzing…' : analysisError && !analysisError.comparisonRunId ? 'Retry analysis' : 'Analyze with AI'}
              </Button>
              {completed && (wholeSummary?.httpRequests ?? 0) > 0 && (
                <Button variant="secondary" disabled={Boolean(analyzing)} onClick={() => setShowCompare(open => !open)}>
                  {showCompare ? 'Hide compare' : 'Compare run'}
                </Button>
              )}
            </div>
          </div>

          {((analysisError && !analysisError.comparisonRunId) || (showCompare && completed && (wholeSummary?.httpRequests ?? 0) > 0)) && (
            <div className={`${runStyles.cardBody} ${runStyles.aiBodyDivider}`}>
              {analysisError && !analysisError.comparisonRunId && (
                <Notice title="Cannot open run analysis" tone="error">{analysisError.message}</Notice>
              )}
              {showCompare && completed && (wholeSummary?.httpRequests ?? 0) > 0 && (
                <RunComparisonPicker key={runId} baseline={runId} busy={analyzing === 'comparison'}
                  disabled={Boolean(analyzing)} error={analysisError?.comparisonRunId ? analysisError : undefined}
                  analyze={id => void analyze(id)} />
              )}
            </div>
          )}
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
  const [mismatches, setMismatches] = useState<IneligibleRun[]>();
  const currentError = selected && error?.comparisonRunId === selected ? error.message : '';

  useEffect(() => {
    if (runs.loading || runs.error || runs.items.length > 0) return;
    let active = true;
    const controller = new AbortController();
    void api<IneligibleRun[]>(`/api/assistant/runs/${encodeURIComponent(baseline)}/comparison-mismatches`, { signal: controller.signal })
      .then(items => { if (active) setMismatches(items); })
      .catch(() => { if (active) setMismatches([]); });
    return () => { active = false; controller.abort(); };
  }, [baseline, runs.loading, runs.error, runs.items.length]);

  return <div className={controls.field}>
    {runs.items.length > 0 && <>
      <label htmlFor="analysis-comparison-run">Comparison run</label>
      <select id="analysis-comparison-run" className={controls.input} value={selected} disabled={disabled}
        aria-describedby="run-comparison-disclosure" onChange={event => setSelected(event.target.value)}>
        <option value="">Choose a compatible run</option>
        {runs.items.map(run => <option key={run.id} value={run.id}>
          {run.targetName ?? 'Unnamed service'} · {run.displayName ?? recordLabel(run)} · {formatUtcDateTime(run.listedAt)}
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
      <>
        <p>{runs.hasMore
          ? 'No compatible runs on this page. Load older runs to keep looking.'
          : 'No completed runs share these exact inputs (same service, script version, load profile, and requested rate) with a usable whole-run summary.'}</p>
        {mismatches && mismatches.length > 0 && (
          <ul className={runStyles.cardNote}>
            {mismatches.slice(0, 3).map(item => (
              <li key={item.id}>
                <strong>{item.scriptName ?? 'Run'}</strong> ({formatUtcDateTime(item.listedAt)}): {item.reasons.join(' ')}
              </li>
            ))}
          </ul>
        )}
        <p className={runStyles.cardNote}>
          Want to inspect runs side by side anyway? <Link href="/comparisons/">Open manual comparisons</Link>.
        </p>
      </>
    )}
    <p id="run-comparison-disclosure">Sends redacted summary metrics and shared requested load to our AI assistant and saves the comparison in history.</p>
    {runs.items.length > 0 && (
      <div>
        <Button variant="secondary" busy={busy} disabled={!selected || disabled} aria-describedby="run-comparison-disclosure"
          onClick={() => analyze(selected)}>
          {busy ? 'Comparing saved results…' : currentError ? 'Retry comparison' : 'Compare with AI'}
        </Button>
      </div>
    )}
    {currentError && <Notice title="Cannot compare these runs" tone="error">{currentError}</Notice>}
  </div>;
}
