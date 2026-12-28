'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, mutate } from '../../lib/api';
import { formatLoadUnit, formatUtcDateTime, humanize, UUID_PATTERN } from '../../lib/format';
import { cleanUserMessage } from '../../lib/user-errors';
import { Skeleton } from '../../components/skeleton';
import { Button, Notice } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import controls from '../../components/form-controls.module.css';
import { TelemetryChart, type TelemetryPoint } from './telemetry-chart';
import { ageSeconds, latencyLimitState, limitState, mergeSamples, newestSample, runProgress, SAMPLE_FRESH_MS, type HttpSample, type LimitState } from './live-view';
import { RunTimeline } from './run-timeline';
import { StopConfirm } from './stop-confirm';
import { ExperimentRecords } from './experiment-records';
import { SavedRunResult, type SavedResultSnapshot } from './saved-run-result';
import { resolveRunResultName, useExperimentNames } from './experiment-names';
import runStyles from './run-monitor.module.css';

type Run = {
  id: string;
  status: string;
  revision: number;
  targetId: string;
  snapshotId: string;
  displayName?: string | null;
  repeatOfRunId?: string | null;
  activationRelease?: string | null;
  attemptId: string;
  shardId: string;
  workerName: string;
  workerUid: string | null;
  workerState: string | null;
  verdict: string;
  deadlineAt: string;
  operations: { id: string; kind: string; status: string }[];
};
type Monitoring = {
  enabled: boolean;
  reconcilingAutomatically?: boolean;
  operatorActionRequired?: boolean;
  monitor: {
    runId: string;
    outcome: string;
    finished: boolean;
    cleanupVerified: boolean;
    nextAt?: string | null;
    lastObservationReason?: string | null;
    lastObservedAt?: string | null;
    lastVerifiedWorkerState?: string | null;
    lastVerifiedWorkerAt?: string | null;
    observationUnavailable?: boolean;
    latestObservationState?: string | null;
  };
};
type LiveHistory = { runId: string; firstRunningAt: string | null; samples: HttpSample[] };
type ResourceReading = { at: string; cpuMillicores: number; requestMillicores: number | null; memoryBytes: number | null; pods: number; source: string };
type StartWorkflow = { runId: string; reason: string; detail?: string | null };
type Metric = {
  runId: string;
  runRevision: number;
  status: string;
  verdict: string;
  pollAfterSeconds: number;
  requestedLoadUnit: string;
  requestedMeasurementRate: number | null;
  resources: {
    state: string; message: string; collectedAt: string; oldestSampleAt: string | null; newestSampleAt: string | null;
    cpuMillicores: number | null; memoryBytes: number | null; source: string; namespace: string; deployment: string; container: string;
    pods: { cpuRequestMillicores: number | null }[];
  };
  http: {
    state: string; message: string; requestsPerSecond: number | null; p95LatencyMs: number | null; errorRatio: number | null;
    requestCount?: number | null;
    collectedAt: string; windowFrom: string | null; windowUntil: string | null; source: string; coverage: string;
    identity: { runId: string; attemptId: string; shardId: string; jobUid: string } | null;
  };
};
type RunSnapshot = {
  id: string;
  displayName?: string | null;
  inputs: {
    draftId?: string;
    draftRevision?: number;
    displayName?: string | null;
    mode: string;
    loadUnit: string;
    measurementRate?: number;
    measurementSeconds?: number;
    target: { name: string; environment: string; namespace: string; deployment: string; container: string; baseUrl: string };
    scenario: { script: { name: string; version: number } };
    settings: Record<string, number>;
    sloPolicy?: { latencyPercentile?: string; latencyThresholdMs?: number; maximumErrorRatio?: number };
  };
};

const terminal = (status: string) => ['COMPLETED', 'FAILED', 'CANCELLED'].includes(status);
const fmtNum = (value: number | null | undefined, unit = '') => value == null || !Number.isFinite(value) ? '—' : `${value.toLocaleString('en', { maximumFractionDigits: 2 })}${unit}`;
const fmtPct = (value: number | null | undefined) => value == null || !Number.isFinite(value) ? '—' : `${(value * 100).toLocaleString('en', { maximumFractionDigits: 2 })}%`;
const fresh = (at: string | null, age: number) => at !== null && Number.isFinite(Date.parse(at)) && Date.now() - Date.parse(at) <= age && Date.parse(at) <= Date.now() + 5000;

function LimitFlag({ state }: { state: LimitState }) {
  if (!state) return null;
  return (
    <span className={runStyles.limitFlag} data-state={state}>
      <Icon name={state === 'over' ? 'alert' : 'check'} width={12} height={12} />
      {state === 'over' ? 'Over limit' : 'Within limit'}
    </span>
  );
}

export function LiveMonitor() {
  const query = useSearchParams();
  const names = useExperimentNames();
  const evidenceLink = query.get('panel') === 'evidence';
  const runId = query.get('run') ?? '';
  const [run, setRun] = useState<Run>();
  const [snapshot, setSnapshot] = useState<RunSnapshot>();
  const [metrics, setMetrics] = useState<Metric>();
  const [monitoring, setMonitoring] = useState<Monitoring>();
  const [savedSummary, setSavedSummary] = useState<SavedResultSnapshot>();
  const [startReason, setStartReason] = useState<string>();
  const [startDetail, setStartDetail] = useState<string | null>();
  const [samples, setSamples] = useState<HttpSample[]>([]);
  const [firstRunningAt, setFirstRunningAt] = useState<string | null>(null);
  const [reading, setReading] = useState<ResourceReading>();
  const [cpuPoints, setCpuPoints] = useState<TelemetryPoint[]>([]);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  const [now, setNow] = useState(0);
  const currentId = useRef(runId); currentId.current = runId;
  const loadedSnapshotId = useRef<string | null>(null);
  const needsHistory = useRef(true);

  useEffect(() => {
    loadedSnapshotId.current = null;
    needsHistory.current = true;
    setRun(undefined); setSnapshot(undefined); setMetrics(undefined); setMonitoring(undefined); setSavedSummary(undefined);
    setStartReason(undefined); setStartDetail(undefined); setSamples([]); setFirstRunningAt(null); setReading(undefined); setCpuPoints([]); setError('');
    setConfirmStop(false); setStopError(''); setStopping(false);
  }, [runId]);

  const isTerminalStatus = run ? terminal(run.status) : false;
  useEffect(() => {
    if (isTerminalStatus) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isTerminalStatus]);

  useEffect(() => {
    if (!runId || !UUID_PATTERN.test(runId)) return;
    let active = true; let timer: ReturnType<typeof setTimeout>; const controller = new AbortController();
    async function load() {
      if (document.visibilityState === 'hidden') { needsHistory.current = true; timer = setTimeout(load, 5000); return; }
      let delay = 5000;
      try {
        const current = await api<Run>(`/api/experiments/runs/${runId}`, { signal: controller.signal });
        if (!active) return;
        if (current.id !== runId) throw new Error('Cannot load this run.');
        const path = `/api/experiments/runs/${runId}`;
        const options = { signal: controller.signal };
        const needsSnapshot = Boolean(current.snapshotId && loadedSnapshotId.current !== current.snapshotId);
        const wantsHistory = !terminal(current.status) && needsHistory.current;
        const [metricResult, monitorResult, workflowResult, snapshotResult, historyResult] = await Promise.allSettled([
          api<Metric>(`${path}/metrics`, options),
          api<Monitoring>(`${path}/monitor`, options),
          !current.workerUid ? api<StartWorkflow>(`${path}/start-workflow`, options) : undefined,
          needsSnapshot ? api<RunSnapshot>(`/api/experiments/snapshots/${encodeURIComponent(current.snapshotId)}`, options) : undefined,
          wantsHistory ? api<LiveHistory>(`${path}/live-history`, options) : undefined,
        ]);
        if (!active) return;
        setRun(current);
        if (snapshotResult.status === 'fulfilled' && snapshotResult.value?.id === current.snapshotId) {
          loadedSnapshotId.current = current.snapshotId;
          setSnapshot(snapshotResult.value);
        }
        const history = historyResult.status === 'fulfilled' && historyResult.value?.runId === runId ? historyResult.value : undefined;
        if (history) {
          setSamples(previous => mergeSamples(history.samples, previous));
          setFirstRunningAt(history.firstRunningAt);
          // Until the worker is seen running there is nothing to keep, so ask again on the next check.
          needsHistory.current = history.firstRunningAt === null;
        }
        const monitor = monitorResult.status === 'fulfilled' && monitorResult.value?.monitor?.runId === runId ? monitorResult.value : undefined;
        setMonitoring(monitor);
        setStartReason(workflowResult.status === 'fulfilled' && workflowResult.value?.runId === runId ? workflowResult.value.reason : undefined);
        setStartDetail(workflowResult.status === 'fulfilled' && workflowResult.value?.runId === runId ? workflowResult.value.detail ?? null : undefined);
        if (terminal(current.status) && monitor && (!monitor.enabled || monitor.monitor.finished)) {
          // The run read can precede a final monitor receipt in this same poll.
          delay = current.verdict === 'EVALUATING' && monitor.enabled ? 2000 : 0;
        }
        if (metricResult.status === 'rejected') throw metricResult.reason;
        const observed = metricResult.value;
        if (observed.runId !== runId || observed.runRevision !== current.revision || observed.status !== current.status) {
          // The run moved on between these reads. Keep what is shown and read again shortly.
          delay = 2000;
          setError('');
          return;
        }
        setMetrics(observed); setError(''); setNow(Date.now());
        const http = observed.http;
        const httpValid = http.state === 'READY' && http.identity?.runId === current.id && http.identity.attemptId === current.attemptId && http.identity.shardId === current.shardId && http.identity.jobUid === current.workerUid && fresh(http.collectedAt, 30000);
        const resource = observed.resources;
        const cpuValid = resource.state === 'READY' && fresh(resource.collectedAt, 30000) && fresh(resource.oldestSampleAt, 120000);
        const allocation = cpuValid && resource.pods.length > 0 && resource.pods.every(pod => pod.cpuRequestMillicores !== null && Number.isFinite(pod.cpuRequestMillicores) && pod.cpuRequestMillicores >= 0) ? resource.pods.reduce((sum, pod) => sum + pod.cpuRequestMillicores!, 0) : null;
        const nonnegative = (value: number | null) => value !== null && Number.isFinite(value) && value >= 0 ? value : null;
        if (httpValid) {
          setSamples(previous => mergeSamples(previous, [{
            windowFrom: http.windowFrom, windowUntil: http.windowUntil ?? http.collectedAt, requestCount: http.requestCount ?? null,
            requestsPerSecond: nonnegative(http.requestsPerSecond), p95LatencyMs: nonnegative(http.p95LatencyMs), errorRatio: nonnegative(http.errorRatio),
          }]));
        }
        const cpu = cpuValid ? nonnegative(resource.cpuMillicores) : null;
        if (cpu !== null) {
          setReading({ at: resource.collectedAt, cpuMillicores: cpu, requestMillicores: allocation, memoryBytes: nonnegative(resource.memoryBytes), pods: resource.pods.length, source: resource.source });
        }
        const append = (previous: TelemetryPoint[], point: TelemetryPoint) => previous.length && Date.parse(previous[previous.length - 1].at) >= Date.parse(point.at) ? previous : [...previous.slice(-999), point];
        if (fresh(resource.collectedAt, 30000)) setCpuPoints(previous => append(previous, { at: resource.collectedAt, requested: allocation, actual: cpu }));
        if (delay && current.verdict === 'EVALUATING') delay = 2000;
        else if (delay) delay = Math.max(5, Math.min(60, observed.pollAfterSeconds || 5)) * 1000;
      } catch (reason) {
        if (active && !controller.signal.aborted) {
          setError(reason instanceof Error ? reason.message : 'Cannot load this run.');
          needsHistory.current = true;
          // Also after a run has ended, or the promised retry would never happen.
          delay = Math.max(delay, 5000);
        }
      } finally {
        if (active) { if (delay) timer = setTimeout(load, delay); }
      }
    }
    void load(); return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [runId, retry]);

  async function stop() {
    if (!run || !confirmStop || stopping) return;
    setStopping(true); setStopError('');
    try {
      const value = await mutate<Run>(`/api/experiments/runs/${run.id}/stop`, 'POST', {});
      if (currentId.current !== run.id) return;
      if (value.id !== run.id) throw new Error('Loadpilot cannot confirm the stop.');
      setRun(value); setConfirmStop(false); setRetry(v => v + 1);
    } catch (reason) {
      if (currentId.current === run.id) setStopError(reason instanceof Error ? reason.message : 'Cannot stop the run.');
    } finally {
      if (currentId.current === run.id) setStopping(false);
    }
  }

  if (!UUID_PATTERN.test(runId)) {
    return <>
      {runId && <Notice title="Cannot open this run" tone="error">Choose a run from the list below.</Notice>}
      <ExperimentRecords kind="RUNS" title="Runs" searchable />
    </>;
  }

  const isFinished = run ? terminal(run.status) : false;
  const clockNow = now || Date.now();
  const countsRequests = ['requests/s', 'HTTP_REQUESTS_PER_SECOND'].includes(metrics?.requestedLoadUnit ?? snapshot?.inputs.loadUnit ?? '');
  // The newest sample wins, so the partial sample saved with the result can never hide a later live one.
  const live = isFinished ? undefined : newestSample(samples.at(-1), savedSummary?.partialUntil ? {
    windowFrom: savedSummary.partialFrom, windowUntil: savedSummary.partialUntil, requestCount: savedSummary.partialRequests,
    requestsPerSecond: savedSummary.partialRps, p95LatencyMs: savedSummary.partialP95Ms, errorRatio: savedSummary.partialErrorRatio,
  } : undefined);
  const liveAge = ageSeconds(live?.windowUntil, clockNow);
  const liveStale = liveAge !== null && liveAge * 1000 > SAMPLE_FRESH_MS;
  const readingAge = ageSeconds(reading?.at, clockNow);
  const readingStale = !isFinished && readingAge !== null && readingAge * 1000 > SAMPLE_FRESH_MS;
  const httpCurrent = Boolean(live) && !liveStale && !error;

  const sloThreshold = snapshot?.inputs.sloPolicy?.latencyThresholdMs ?? snapshot?.inputs.settings.p95LatencyMs;
  const sloPercentile = (snapshot?.inputs.sloPolicy?.latencyPercentile ?? 'P95').toUpperCase();
  const sloMaxError = snapshot?.inputs.sloPolicy?.maximumErrorRatio ?? snapshot?.inputs.settings.maximumErrorRatio;
  const requestedRate = snapshot?.inputs.measurementRate ?? metrics?.requestedMeasurementRate ?? null;
  const requestedUnitLabel = formatLoadUnit(metrics?.requestedLoadUnit ?? snapshot?.inputs.loadUnit);

  const latencyFlag = httpCurrent ? latencyLimitState(live?.p95LatencyMs ?? null, sloPercentile, sloThreshold) : null;
  const errorFlag = httpCurrent ? limitState(live?.errorRatio ?? null, sloMaxError) : null;

  const cleanupVerified = Boolean(monitoring?.monitor.finished && monitoring.monitor.cleanupVerified);
  const noWorkerCreated = Boolean(monitoring?.monitor.finished && monitoring.monitor.outcome === 'NO_WORKER');
  const cleanupPending = Boolean(monitoring?.enabled && !monitoring.monitor.finished);

  const resourceState = metrics?.resources.state;
  const resourceEmpty = resourceState === 'SCOPE_CHANGED'
    ? 'The service settings changed after this experiment was created.'
    : resourceState === 'FORBIDDEN'
      ? 'The cluster connection is not allowed to read metrics.'
      : resourceState === 'STALE'
        ? 'The latest metrics are too old to use.'
        : resourceState === 'NOT_CONFIGURED' || resourceState === 'UNCONFIGURED'
          ? 'Metrics are not set up for this service.'
          : resourceState === 'WAITING' ? 'Waiting for the worker.' : cleanUserMessage(metrics?.resources.message, 'Metrics are not available.');

  const runDisplay = snapshot
    ? resolveRunResultName(
        {
          id: runId,
          displayName: run?.displayName ?? snapshot.displayName ?? snapshot.inputs.displayName,
          draftId: snapshot.inputs.draftId,
          targetName: snapshot.inputs.target.name,
          scriptName: snapshot.inputs.scenario.script.name,
          scriptVersion: snapshot.inputs.scenario.script.version,
        },
        names,
      )
    : run?.displayName
      ? { title: run.displayName, sourceName: run.displayName, isCustom: true }
      : null;

  // "Result of …" only makes sense once there is a result.
  const title = runDisplay
    ? isFinished || runDisplay.isCustom ? runDisplay.title : runDisplay.sourceName
    : isFinished ? 'Run result' : 'Run';

  const autoRetrying = Boolean(monitoring?.reconcilingAutomatically && !monitoring?.operatorActionRequired);
  const lastVerifiedWorkerState = monitoring?.monitor.lastVerifiedWorkerState
    ?? (run?.workerState && run.workerState !== 'UNREACHABLE' ? run.workerState : null);
  const lastVerifiedWorkerAt = monitoring?.monitor.lastVerifiedWorkerAt ?? null;
  const startupGap = !lastVerifiedWorkerState && run?.status === 'RECOVERY_REQUIRED' && monitoring?.monitor.observationUnavailable;
  const statusLabel = run?.status === 'RECOVERY_REQUIRED' && autoRetrying ? startupGap ? 'Confirming start' : 'Reconnecting' : humanize(run?.status ?? '');
  const statusTone = run?.status === 'FAILED' ? 'danger' : run?.status === 'RECOVERY_REQUIRED' ? autoRetrying ? 'warning' : 'danger' : 'neutral';

  const warmupSeconds = snapshot?.inputs.settings.warmupSeconds ?? 0;
  const progress = runProgress({ status: run?.status ?? '', startedAt: firstRunningAt, warmupSeconds, measurementSeconds: snapshot?.inputs.measurementSeconds, now: clockNow });
  const startedMs = firstRunningAt ? Date.parse(firstRunningAt) : null;
  const warmupUntil = startedMs !== null && warmupSeconds > 0 ? startedMs + warmupSeconds * 1000 : null;
  const httpPoints = (key: 'p95LatencyMs' | 'errorRatio' | 'requestsPerSecond'): TelemetryPoint[] => samples.map(sample => ({
    at: sample.windowUntil,
    actual: sample[key] === null ? null : key === 'errorRatio' ? sample[key]! * 100 : sample[key],
    requested: key === 'requestsPerSecond' && countsRequests ? requestedRate : null,
  }));
  const percentileLabel = sloPercentile.toLowerCase();
  const overLimit = [latencyFlag === 'over' && 'latency', errorFlag === 'over' && 'error rate'].filter(Boolean).join(' and ');
  const shownFrom = live ? `These values are from ${formatUtcDateTime(live.windowUntil)}.` : 'No values have arrived yet.';
  const noSamples = 'Waiting for the first requests.';
  const requestedLabel = requestedRate == null ? null : `${fmtNum(requestedRate)} ${requestedUnitLabel}`;
  const showCharts = !isFinished || samples.length > 0 || cpuPoints.length > 0;

  const charts = showCharts && (
    <section className={runStyles.chartsBlock} aria-label={isFinished ? 'During the run' : 'Live readings'}>
      {isFinished && <h2 className={runStyles.srOnly}>During the run</h2>}
      <div className={runStyles.chartsGrid}>
        <ReadingCard title="p95 latency" value={isFinished ? undefined : live?.p95LatencyMs ?? null} unit="ms" stale={liveStale} flag={latencyFlag}
          detail={sloThreshold == null || sloPercentile === 'P95' ? undefined : `The SLO uses ${percentileLabel}, checked after the run`}>
          <TelemetryChart
            showLatest={isFinished}
            points={httpPoints('p95LatencyMs')}
            unit="ms"
            actualLabel="p95"
            limit={sloThreshold != null && sloPercentile !== 'P90' ? { value: sloThreshold, label: `${sloPercentile === 'P95' ? 'Limit' : `${percentileLabel} limit`} ${fmtNum(sloThreshold)} ms` } : null}
            warmupFrom={startedMs}
            warmupUntil={warmupUntil}
            emptyMessage={noSamples}
          />
        </ReadingCard>
        <ReadingCard title="Throughput" value={isFinished ? undefined : live?.requestsPerSecond ?? null} unit="req/s" stale={liveStale}>
          <TelemetryChart
            showLatest={isFinished}
            points={httpPoints('requestsPerSecond')}
            unit="req/s"
            requestedLabel={countsRequests ? 'Requested' : null}
            warmupFrom={startedMs}
            warmupUntil={warmupUntil}
            emptyMessage={noSamples}
          />
        </ReadingCard>
        <ReadingCard title="Error rate" value={isFinished ? undefined : live?.errorRatio == null ? null : live.errorRatio * 100} unit="%" stale={liveStale} flag={errorFlag}>
          <TelemetryChart
            showLatest={isFinished}
            points={httpPoints('errorRatio')}
            unit="%"
            actualLabel="Errors"
            limit={sloMaxError != null ? { value: sloMaxError * 100, label: `Limit ${fmtPct(sloMaxError)}` } : null}
            warmupFrom={startedMs}
            warmupUntil={warmupUntil}
            emptyMessage={noSamples}
          />
        </ReadingCard>
        <ReadingCard title="CPU" value={isFinished ? undefined : reading?.cpuMillicores ?? null} unit="mCPU" stale={readingStale}
          detail={isFinished || !reading ? undefined : readingStale ? `Last reading ${readingAge} s ago`
            : reading.memoryBytes != null ? `Memory ${fmtNum(reading.memoryBytes / 1048576)} MiB` : undefined}>
          <TelemetryChart
            showLatest={isFinished}
            points={cpuPoints}
            unit="mCPU"
            requestedLabel="CPU request"
            actualLabel="CPU"
            emptyMessage={isFinished ? 'No CPU readings were collected.' : resourceEmpty}
          />
        </ReadingCard>
      </div>
    </section>
  );

  return (
    <>
      <PageHeading
        title={title}
        description={snapshot?.inputs.target.name ?? '\u00a0'}
        breadcrumbs={[{ label: 'Experiments', href: '/experiments/' }]}
        actions={run && (
          <>
            <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/review/?snapshot=${encodeURIComponent(run.snapshotId)}`}>
              View snapshot
            </Link>
            {isFinished ? (
              <Link className={controls.button} href={`/experiments/review/?snapshot=${encodeURIComponent(run.snapshotId)}&repeat=1`}>
                Run again
              </Link>
            ) : (
              <Button
                variant="danger"
                disabled={stopping || run.status === 'STOPPING'}
                aria-expanded={confirmStop}
                aria-controls={confirmStop ? 'stop-run' : undefined}
                onClick={() => setConfirmStop(value => !value)}
              >
                {run.status === 'STOPPING' ? 'Stopping' : 'Stop run'}
              </Button>
            )}
          </>
        )}
      />

      <div className={runStyles.runShell}>
        {confirmStop && run && !isFinished && (
          <StopConfirm id="stop-run" title="Stop this run?" busy={stopping} onCancel={() => setConfirmStop(false)} onConfirm={() => void stop()}>
            Results collected so far are kept.
          </StopConfirm>
        )}
        {stopError && <Notice title="The run may not have stopped" tone="error">{stopError}</Notice>}
        {error && (run
          ? <Notice title="Live updates interrupted" tone="warning">{error} Loadpilot is trying again. {!isFinished && shownFrom}</Notice>
          : <Notice title="Cannot load this run" tone="error">{error} Loadpilot is trying again.</Notice>)}

        {!run && !error && <Skeleton label="Loading run" rows={3} height={200} />}
        {run && (
          <>
            {startReason === 'START_REJECTED' && (
              <Notice title="The run did not start" tone="error">
                {startDetail === 'ACTIVE_EGRESS_POLICY'
                  ? 'Another worker check was active. Wait for it to finish, then run again.'
                  : startDetail === 'RUNTIME_STATE_CHANGED'
                    ? 'The cluster changed. Check the worker, then run again.'
                    : startDetail === 'VALIDITY_TOO_SHORT' || startDetail === 'RECEIPT_EXPIRED'
                      ? 'The worker check expired. Check the worker, then run again.'
                      : 'A check failed before the worker started. Run again to see what is missing.'}
              </Notice>
            )}
            {run.status === 'RECOVERY_REQUIRED' && (
              <Notice
                title={autoRetrying ? startupGap ? 'Confirming that the worker started' : 'Reconnecting to the worker' : 'Worker connection needs attention'}
                tone={autoRetrying ? 'warning' : 'error'}
              >
                <p>
                  {!autoRetrying
                    ? 'Automatic checks are paused. Check the worker connection in the service settings.'
                    : httpCurrent ? 'Requests are still running. Loadpilot is trying again.' : 'Loadpilot is trying again and will not start a second run.'}
                </p>
                {lastVerifiedWorkerState && (
                  <p>Last confirmed state: {humanize(lastVerifiedWorkerState)}{lastVerifiedWorkerAt ? `, ${formatUtcDateTime(lastVerifiedWorkerAt)}` : ''}</p>
                )}
                {monitoring?.monitor.lastObservationReason && <p>{cleanUserMessage(monitoring.monitor.lastObservationReason)}</p>}
              </Notice>
            )}
            {startReason === 'RECONCILIATION_REQUIRED' && run.status !== 'RECOVERY_REQUIRED' && (
              <Notice title="Checking whether the worker started">Wait for this check before you run again.</Notice>
            )}
            {monitoring?.enabled === false && !monitoring.monitor.finished && (
              <Notice title="Run monitoring is turned off" tone="warning">Ask your administrator to turn it on. Until then, worker cleanup cannot be confirmed.</Notice>
            )}
            {monitoring?.enabled && monitoring.monitor.outcome === 'UNAVAILABLE' && run.status !== 'RECOVERY_REQUIRED' && (
              <Notice title="Cannot reach the worker" tone="warning">
                Loadpilot is trying again. {cleanUserMessage(monitoring.monitor.lastObservationReason ?? undefined, 'If this continues, check the worker connection.')}
              </Notice>
            )}
            {!isFinished && !error && liveStale && (
              <Notice title="No recent samples" tone="warning">{shownFrom} The run may still be sending requests.</Notice>
            )}

            <dl className={runStyles.factLine}>
              <div><dt>Status</dt><dd><StatusBadge tone={statusTone}>{statusLabel}</StatusBadge></dd></div>
              {requestedLabel && <div><dt>Requested load</dt><dd>{requestedLabel}</dd></div>}
              {isFinished && !noWorkerCreated && (
                <div>
                  <dt>Worker</dt>
                  <dd>{cleanupVerified ? 'Removed' : cleanupPending ? 'Being removed' : <StatusBadge tone="warning">Removal not confirmed</StatusBadge>}</dd>
                </div>
              )}
            </dl>

            {!isFinished && <RunTimeline progress={progress} warmupSeconds={warmupSeconds} unconfirmed={Boolean(error) || run.status === 'RECOVERY_REQUIRED'} />}

            <SavedRunResult
              key={runId}
              hidden={!isFinished}
              runId={runId}
              refreshKey={`${run.revision}-${run.verdict}-${monitoring?.monitor.finished ? 'done' : 'open'}-${retry}`}
              completed={run.status === 'COMPLETED'}
              warmupSeconds={snapshot?.inputs.settings.warmupSeconds ?? null}
              measurementSeconds={snapshot?.inputs.measurementSeconds ?? null}
              onSnapshot={setSavedSummary}
              onRetry={() => setRetry(value => value + 1)}
            >
              {isFinished && charts}
            </SavedRunResult>

            {!isFinished && charts}

            {!isFinished && (
              <p className={runStyles.srOnly} role="status">{overLimit && `Live ${overLimit} over the SLO limit.`}</p>
            )}
            {(!isFinished || savedSummary !== undefined) && (
              <details className={runStyles.provenanceDrawer} open={evidenceLink}>
                <summary className={runStyles.provenanceSummary}><span className={runStyles.provenanceSummaryLeft}>Run details</span></summary>
                <div className={runStyles.provenanceBody}>
                  <dl className={runStyles.kvGrid}>
                    {[['Run ID', run.id], ['Snapshot ID', run.snapshotId], ['Attempt ID', run.attemptId], ['Shard ID', run.shardId], ['Worker', run.workerName], ...(run.workerUid ? [['Worker UID', run.workerUid]] : [])].map(([name, value]) => (
                      <div key={name} className={runStyles.kvItem}><dt>{name}</dt><dd className={runStyles.kvMono}>{value}</dd></div>
                    ))}
                    {metrics?.http.source && <div className={runStyles.kvItem}><dt>Request metrics from</dt><dd>{metrics.http.source}</dd></div>}
                    {metrics?.resources.source && <div className={runStyles.kvItem}><dt>CPU and memory from</dt><dd>{metrics.resources.source}</dd></div>}
                    {!isFinished && <div className={runStyles.kvItem}><dt>Stops by</dt><dd>{formatUtcDateTime(run.deadlineAt)}</dd></div>}
                  </dl>
                </div>
              </details>
            )}
          </>
        )}
      </div>
    </>
  );
}

/** One measurement: its current value above its history. `value` is left out once there is no live value to show. */
function ReadingCard({ title, value, unit, detail, stale, flag = null, children }: {
  title: string;
  value?: number | null;
  unit: string;
  detail?: string;
  stale?: boolean;
  flag?: LimitState;
  children: ReactNode;
}) {
  return (
    <article className={runStyles.reading}>
      <div className={runStyles.readingHead}>
        <h3>{title}</h3>
        <LimitFlag state={flag} />
      </div>
      {value !== undefined && (
        <p className={runStyles.readingValue} data-over={flag === 'over' || undefined} data-stale={stale || value === null || undefined}>
          {value === null ? 'No data' : <>{fmtNum(value)}<span>{unit}</span></>}
          {detail && <small>{detail}</small>}
        </p>
      )}
      {children}
    </article>
  );
}
