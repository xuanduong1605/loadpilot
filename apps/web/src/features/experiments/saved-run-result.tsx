'use client';

import { useEffect, useRef, useState } from 'react';
import { useAssistantDock } from '../../components/assistant-dock';
import { api, mutate } from '../../lib/api';
import { humanize, UUID_PATTERN } from '../../lib/format';
import { requestId } from '../../lib/request-id';
import { Button, Notice } from '../../components/form-controls';
import { StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import controls from '../../components/form-controls.module.css';
import type { Sent } from '../ai-assistant/assistant-data';
import { recordLabel, useRunComparisonRecords } from './experiment-records';
import { SloVerdictCard } from './slo-verdict-card';
import runStyles from './run-monitor.module.css';

type Window = { windowFrom: string; windowUntil: string; requestsPerSecond: number; p95LatencyMs: number; errorRatio: number; requestCount: number };
type Result = { runId: string; resultState: string; result: { evidence: {
  startedAt: string; finishedAt: string; summary: { httpRequests: number; k6HttpFailureRate: number; httpDurationMs: { p95: number } } | null;
} } | null; partialHttp: Window | null };

export type SavedResultSnapshot = {
  resultState: string;
  wholeRequests: number | null;
  wholeP95Ms: number | null;
  wholeErrorRatio: number | null;
  partialRequests: number | null;
  partialRps: number | null;
  partialP95Ms: number | null;
  partialErrorRatio: number | null;
};

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 2 });

function formatWindowRange(from: string, until: string) {
  const start = new Date(from);
  const end = new Date(until);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return `${from} – ${until}`;
  const seconds = Math.max(0, Math.round((end.getTime() - start.getTime()) / 1000));
  const timeFmt = (d: Date) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const dateFmt = (d: Date) => d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  if (start.toDateString() === end.toDateString()) {
    return `${dateFmt(start)}, ${timeFmt(start)} – ${timeFmt(end)} (${seconds} s)`;
  }
  return `${dateFmt(start)} ${timeFmt(start)} – ${dateFmt(end)} ${timeFmt(end)} (${seconds} s)`;
}

export function SavedRunResult({ runId, refreshKey, completed, onSnapshot }: {
  runId: string;
  refreshKey: string;
  completed: boolean;
  onSnapshot?: (snapshot: SavedResultSnapshot | undefined) => void;
}) {
  const dock = useAssistantDock();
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
        if (!active) return;
        setResult(value);
        const w = value.resultState === 'AVAILABLE' ? value.result?.evidence?.summary : undefined;
        const p = value.partialHttp;
        onSnapshot?.({
          resultState: value.resultState,
          wholeRequests: w?.httpRequests ?? null,
          wholeP95Ms: w?.httpDurationMs.p95 ?? null,
          wholeErrorRatio: w?.k6HttpFailureRate ?? null,
          partialRequests: p?.requestCount ?? null,
          partialRps: p?.requestsPerSecond ?? null,
          partialP95Ms: p?.p95LatencyMs ?? null,
          partialErrorRatio: p?.errorRatio ?? null,
        });
      })
      .catch(reason => {
        if (active && !controller.signal.aborted) {
          setError(reason.message);
          onSnapshot?.(undefined);
        }
      });
    return () => { active = false; controller.abort(); };
  }, [runId, refreshKey, onSnapshot]);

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
      if (saved.summary.id !== request.conversationId || !UUID_PATTERN.test(saved.summary.id)
          || saved.turn.recordId !== runId || !saved.turn.reply.analysis
          || saved.turn.reply.analysis.comparison?.runId !== comparisonRunId) {
        throw new Error('Could not match the saved analysis to this request. Try again.');
      }
      if (mounted.current) dock.openChat({ chatId: saved.summary.id });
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

  return (
    <div className={runStyles.resultsStack}>
      <div className={partial ? runStyles.resultsGrid : runStyles.resultsSingle}>
        <section className={runStyles.card} aria-labelledby="saved-run-result-title">
          <div className={runStyles.cardHead}>
            <div className={runStyles.cardTitleRow}>
              <Icon name="checkCircle" width={15} height={15} />
              <h2 id="saved-run-result-title">Whole-run k6 summary</h2>
            </div>
            <StatusBadge tone={whole?.summary ? 'success' : 'neutral'}>{humanize(result.resultState)}</StatusBadge>
          </div>
          <div className={runStyles.cardBody}>
            {whole?.summary ? <>
              <dl className={partial ? runStyles.kvGrid : runStyles.kvGridWide}>
                <div className={partial ? `${runStyles.kvItem} ${runStyles.kvItemWide}` : runStyles.kvItem}>
                  <dt>Execution window</dt>
                  <dd title={`${whole.startedAt} → ${whole.finishedAt}`}>{formatWindowRange(whole.startedAt, whole.finishedAt)}</dd>
                </div>
                <div className={runStyles.kvItem}>
                  <dt>HTTP requests</dt>
                  <dd>{number.format(whole.summary.httpRequests)}</dd>
                </div>
                <div className={runStyles.kvItem}>
                  <dt>p95 duration</dt>
                  <dd>{number.format(whole.summary.httpDurationMs.p95)} ms</dd>
                </div>
                <div className={runStyles.kvItem}>
                  <dt>Failure rate</dt>
                  <dd>{percent.format(whole.summary.k6HttpFailureRate)}</dd>
                </div>
              </dl>
              <p className={runStyles.cardNote}>Includes warm-up; measurement window owns the SLO verdict.</p>
            </> : (
              <p className={runStyles.cardNote}>
                Whole-run evidence is currently <strong>{result.resultState.toLowerCase().replaceAll('_', ' ')}</strong>.
                {!completed && ' Complete or stop the run for final collection.'}
              </p>
            )}
          </div>
        </section>

        {partial && (
          <section className={runStyles.card} aria-labelledby="partial-window-title">
            <div className={runStyles.cardHead}>
              <div className={runStyles.cardTitleRow}>
                <Icon name="activity" width={15} height={15} />
                <h2 id="partial-window-title">Partial HTTP window</h2>
              </div>
              <StatusBadge tone="info">Recorded</StatusBadge>
            </div>
            <div className={runStyles.cardBody}>
              <dl className={runStyles.kvGrid}>
                <div className={`${runStyles.kvItem} ${runStyles.kvItemWide}`}>
                  <dt>Sample window</dt>
                  <dd title={`${partial.windowFrom} → ${partial.windowUntil}`}>{formatWindowRange(partial.windowFrom, partial.windowUntil)}</dd>
                </div>
                <div className={runStyles.kvItem}>
                  <dt>Achieved rate</dt>
                  <dd>{number.format(partial.requestsPerSecond)} req/s</dd>
                </div>
                <div className={runStyles.kvItem}>
                  <dt>Sampled requests</dt>
                  <dd>{number.format(partial.requestCount)}</dd>
                </div>
                <div className={runStyles.kvItem}>
                  <dt>p95 / Error rate</dt>
                  <dd>{number.format(partial.p95LatencyMs)} ms · {percent.format(partial.errorRatio)}</dd>
                </div>
              </dl>
              <p className={runStyles.cardNote}>In-flight sample; separate from whole-run summary.</p>
            </div>
          </section>
        )}
      </div>

      <SloVerdictCard runId={runId} refreshKey={refreshKey} canEvaluate={completed && Boolean(whole?.summary)} />

      {canAnalyze && (
        <section className={runStyles.card} aria-labelledby="ai-analysis-title">
          <div className={runStyles.aiBar}>
            <div className={runStyles.aiBarLead}>
              <Icon name="sparkles" width={15} height={15} />
              <h2 id="ai-analysis-title">AI evidence analysis</h2>
              <span id="run-analysis-disclosure" className={runStyles.cardNote}>Advisory only · cannot alter SLO verdicts</span>
            </div>
            <div className={runStyles.aiBarActions}>
              <Button busy={analyzing === 'single'} disabled={analyzing === 'comparison'}
                aria-describedby="run-analysis-disclosure" onClick={() => void analyze()}>
                {analyzing === 'single' ? 'Analyzing…' : analysisError && !analysisError.comparisonRunId ? 'Retry analysis' : 'Analyze with AI'}
              </Button>
              {completed && (whole?.summary?.httpRequests ?? 0) > 0 && (
                <Button variant="secondary" disabled={Boolean(analyzing)} onClick={() => setShowCompare(open => !open)}>
                  {showCompare ? 'Hide compare' : 'Compare run'}
                </Button>
              )}
            </div>
          </div>

          {(analysisError && !analysisError.comparisonRunId) || showCompare ? (
            <div className={runStyles.cardBody}>
              {analysisError && !analysisError.comparisonRunId && (
                <Notice title="Cannot open run analysis" tone="error">{analysisError.message}</Notice>
              )}
              {showCompare && completed && (whole?.summary?.httpRequests ?? 0) > 0 && (
                <RunComparisonPicker key={runId} baseline={runId} busy={analyzing === 'comparison'}
                  disabled={Boolean(analyzing)} error={analysisError?.comparisonRunId ? analysisError : undefined}
                  analyze={id => void analyze(id)} />
              )}
            </div>
          ) : null}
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
          {run.targetName ?? 'Unnamed service'} · {recordLabel(run)} · {new Date(run.listedAt).toLocaleString()}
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
    <p id="run-comparison-disclosure">Sends both whole-run HTTP summaries and the shared requested rate to AI.</p>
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
