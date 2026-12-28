'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useAssistantDock } from '../../components/assistant-dock';
import { api, mutate } from '../../lib/api';
import { formatUtcDateTime, formatUtcWindowRange, UUID_PATTERN } from '../../lib/format';
import { requestId } from '../../lib/request-id';
import { Button, Notice } from '../../components/form-controls';
import { HelpTip } from '../../components/help-tip';
import { Skeleton } from '../../components/skeleton';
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
  partialFrom: string | null;
  partialUntil: string | null;
  partialRequests: number | null;
  partialRps: number | null;
  partialP95Ms: number | null;
  partialErrorRatio: number | null;
};

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 2 });

export function SavedRunResult({ runId, refreshKey, completed, hidden, warmupSeconds, measurementSeconds, onRetry, onSnapshot, children }: {
  runId: string;
  refreshKey: string;
  completed: boolean;
  warmupSeconds?: number | null;
  measurementSeconds?: number | null;
  /** Loads the saved sample for the live view without showing results yet. */
  hidden?: boolean;
  onRetry: () => void;
  onSnapshot?: (snapshot: SavedResultSnapshot | undefined) => void;
  /** Charts, shown after the verdict and before the details. */
  children?: ReactNode;
}) {
  const dock = useAssistantDock();
  const [result, setResult] = useState<Result>();
  const [verdict, setVerdict] = useState<VerdictView>();
  const [verdictError, setVerdictError] = useState('');
  const [error, setError] = useState('');
  const [analysisError, setAnalysisError] = useState<{ comparisonRunId?: string; message: string }>();
  const [analyzing, setAnalyzing] = useState<'single' | 'comparison'>();
  const [showCompare, setShowCompare] = useState(false);
  const pending = useRef<{ conversationId: string; requestId: string; comparisonRunId?: string }>(undefined);
  const sending = useRef(false);
  const mounted = useRef(false);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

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
        setVerdictError(verdictOutcome.reason instanceof Error ? verdictOutcome.reason.message : 'Cannot load the SLO verdict.');
      }
      if (resOutcome.status === 'fulfilled') {
        if (resOutcome.value.runId !== runId) {
          setError('Cannot load the result of this run.');
          onSnapshot?.(undefined);
          return;
        }
        setResult(resOutcome.value);
      } else {
        setError(resOutcome.reason instanceof Error ? resOutcome.reason.message : 'Cannot load the results.');
        onSnapshot?.(undefined);
      }
    });
    return () => { active = false; controller.abort(); };
  }, [runId, refreshKey, onSnapshot]);

  useEffect(() => {
    if (!result) return;
    const p = result.partialHttp;
    onSnapshot?.({
      resultState: result.resultState,
      partialFrom: p?.windowFrom ?? null,
      partialUntil: p?.windowUntil ?? null,
      partialRequests: p?.requestCount ?? null,
      partialRps: p?.requestsPerSecond ?? null,
      partialP95Ms: p?.p95LatencyMs ?? null,
      partialErrorRatio: p?.errorRatio ?? null,
    });
  }, [result, onSnapshot]);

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
        throw new Error('The analysis does not match this run. Try again.');
      }
      if (mounted.current) {
        dock.openChat({
          chatId: saved.summary.id,
          initialConversation: { summary: saved.summary, turns: [saved.turn] },
          opener: triggerEl,
        });
      }
    } catch (reason) {
      if (mounted.current) setAnalysisError({ comparisonRunId, message: reason instanceof Error ? reason.message : 'Cannot analyze this run.' });
    } finally {
      sending.current = false;
      if (mounted.current) setAnalyzing(undefined);
    }
  }

  if (hidden) return null;

  if (error) {
    return (
      <div className={runStyles.resultsStack}>
        <Notice title="Cannot load the results" tone="error">
          <p>{error}</p>
          <Button variant="secondary" onClick={onRetry}>Try again</Button>
        </Notice>
        {children}
      </div>
    );
  }

  if (!result) {
    return (
      <div className={runStyles.resultsStack}>
        <Skeleton label="Loading results" rows={1} height={260} />
        {children}
      </div>
    );
  }

  const whole = result.resultState === 'AVAILABLE' ? result.result?.evidence : undefined;
  const wholeSummary = whole?.summary ?? null;
  // The partial sample matters only when there is no summary of the whole run.
  const partial = wholeSummary ? null : result.partialHttp;
  const hasResults = (wholeSummary?.httpRequests ?? 0) > 0;
  const canAnalyze = hasResults || (result.partialHttp?.requestCount ?? 0) > 0;
  const wholeRps = wholeSummary?.durationMs ? wholeSummary.httpRequests / (wholeSummary.durationMs / 1000) : null;
  const latency = wholeSummary?.httpDurationMs;

  const facts = whole && wholeSummary && latency ? (
    <dl className={runStyles.kvGrid3}>
      <Fact name="Time">{formatUtcWindowRange(whole.startedAt, whole.finishedAt)}</Fact>
      <Fact name="Requests">{number.format(wholeSummary.httpRequests)}</Fact>
      <Fact name="Throughput">{wholeRps != null ? `${number.format(wholeRps)} req/s` : 'Not reported'}</Fact>
      {latency.p90 != null && <Fact name="p90 latency">{number.format(latency.p90)} ms</Fact>}
      <Fact name="p95 latency">{number.format(latency.p95)} ms</Fact>
      {latency.p99 != null && <Fact name="p99 latency">{number.format(latency.p99)} ms</Fact>}
      <Fact name="Error rate">{percent.format(wholeSummary.k6HttpFailureRate)}</Fact>
      <Fact name="Iterations">{wholeSummary.iterations != null ? number.format(wholeSummary.iterations) : 'Not reported'}</Fact>
      <Fact name="Dropped iterations" help="k6 leaves this out when no iterations were dropped.">
        {wholeSummary.droppedIterations != null ? number.format(wholeSummary.droppedIterations) : 'Not reported'}
      </Fact>
    </dl>
  ) : partial ? (
    <dl className={runStyles.kvGrid3}>
      <Fact name="Time">{formatUtcWindowRange(partial.windowFrom, partial.windowUntil)}</Fact>
      <Fact name="Requests">{number.format(partial.requestCount)}</Fact>
      <Fact name="Throughput">{number.format(partial.requestsPerSecond)} req/s</Fact>
      <Fact name="p95 latency">{number.format(partial.p95LatencyMs)} ms</Fact>
      <Fact name="Error rate">{percent.format(partial.errorRatio)}</Fact>
    </dl>
  ) : null;

  const wholeRun = facts && (
        <details className={runStyles.provenanceDrawer} open={!verdict?.evaluation || undefined}>
          <summary className={runStyles.provenanceSummary}>
            <span className={runStyles.provenanceSummaryLeft}>{wholeSummary ? 'Whole run, including warm-up' : 'Last sample before the run ended'}</span>
          </summary>
          <div className={runStyles.provenanceBody}>{facts}</div>
        </details>
      );

  const analysisActions = canAnalyze && result.verdict !== 'EVALUATING' && (
    <>
      <Button variant="secondary" busy={analyzing === 'single'} disabled={analyzing === 'comparison'} onClick={() => void analyze()}>
        {analyzing === 'single' ? 'Analyzing' : 'Analyze with AI'}
      </Button>
      {completed && hasResults && (
        <Button variant="secondary" disabled={Boolean(analyzing)} aria-expanded={showCompare} onClick={() => setShowCompare(open => !open)}>
          {showCompare ? 'Close comparison' : 'Compare with AI'}
        </Button>
      )}
      <HelpTip label="AI analysis">AI sees the results without names or addresses. It cannot change the SLO verdict.</HelpTip>
    </>
  );

  return (
    <div className={runStyles.resultsStack}>
      {result.failureReason && <Notice title="The run could not start" tone="error">{result.failureReason}</Notice>}
      <SloVerdictCard
        runId={runId}
        refreshKey={refreshKey}
        canEvaluate={completed && Boolean(wholeSummary)}
        warmupSeconds={warmupSeconds}
        measurementSeconds={measurementSeconds}
        initialView={verdict}
        initialError={verdictError}
        onVerdict={handleVerdict}
        actions={analysisActions}
      />

      {!verdict?.evaluation && wholeRun}
      {!facts && !result.failureReason && <p className={runStyles.cardNote}>No results were saved for this run.</p>}

      {analysisActions && (!verdict || analysisError || showCompare) && (
        <section className={runStyles.analysis} aria-label="AI analysis">
          {!verdict && <div className={runStyles.aiBarActions}>{analysisActions}</div>}
          {analysisError && !analysisError.comparisonRunId && (
            <Notice title="Cannot analyze this run" tone="error">{analysisError.message}</Notice>
          )}
          {showCompare && completed && hasResults && (
            <RunComparisonPicker key={runId} baseline={runId} busy={analyzing === 'comparison'}
              disabled={Boolean(analyzing)} error={analysisError?.comparisonRunId ? analysisError : undefined}
              analyze={id => void analyze(id)} />
          )}
        </section>
      )}

      {children}
      {verdict?.evaluation && wholeRun}
    </div>
  );
}

function Fact({ name, help, children }: { name: string; help?: string; children: ReactNode }) {
  return <div className={runStyles.kvItem}><dt>{name}{help && <HelpTip label={name}>{help}</HelpTip>}</dt><dd>{children}</dd></div>;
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
      <label htmlFor="analysis-comparison-run">Compare with</label>
      <div className={runStyles.compareRow}>
        <select id="analysis-comparison-run" className={controls.input} value={selected} disabled={disabled} onChange={event => setSelected(event.target.value)}>
          <option value="">Choose a run</option>
          {runs.items.map(run => <option key={run.id} value={run.id}>
            {run.displayName ?? recordLabel(run)}, {formatUtcDateTime(run.listedAt)}
          </option>)}
        </select>
        <Button variant="secondary" busy={busy} disabled={!selected || disabled} onClick={() => analyze(selected)}>
          {busy ? 'Comparing' : 'Compare runs'}
        </Button>
      </div>
    </>}
    {runs.loading && <p role="status">Finding runs to compare</p>}
    {runs.error && <Notice title="Cannot load runs" tone="error">
      <p>{runs.error}</p>
      <Button variant="secondary" onClick={runs.retry}>Try again</Button>
    </Notice>}
    {runs.hasMore && !runs.loading && !runs.error && (
      <div><Button variant="secondary" onClick={runs.more}>Show more</Button></div>
    )}
    {!runs.loading && !runs.error && !runs.items.length && (
      <>
        <p>No other run used the same service, script and load. <Link href="/comparisons/">Compare any two snapshots</Link></p>
        {mismatches && mismatches.length > 0 && (
          <ul className={runStyles.cardNote}>
            {mismatches.slice(0, 3).map(item => (
              <li key={item.id}>{item.scriptName ?? 'Run'}, {formatUtcDateTime(item.listedAt)}: {item.reasons.join(' ')}</li>
            ))}
          </ul>
        )}
      </>
    )}
    {currentError && <Notice title="Cannot compare these runs" tone="error">{currentError}</Notice>}
  </div>;
}
