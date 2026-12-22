'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, mutate } from '../../lib/api';
import { formatLoadUnit, formatUtcDateTime, humanize, UUID_PATTERN } from '../../lib/format';
import { cleanUserMessage } from '../../lib/user-errors';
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

function runTone(status?: string, reconcilingAutomatically?: boolean): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (!status) return 'neutral';
  if (status === 'COMPLETED') return 'success';
  if (['RUNNING', 'QUEUED', 'SUBMITTING', 'STARTING'].includes(status)) return 'info';
  if (status === 'STOPPING') return 'warning';
  if (status === 'RECOVERY_REQUIRED') return reconcilingAutomatically ? 'warning' : 'danger';
  if (status === 'FAILED') return 'danger';
  return 'neutral';
}

function verdictTone(verdict?: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (!verdict) return 'neutral';
  const upper = verdict.toUpperCase();
  if (upper === 'PASS' || upper === 'PASSED') return 'success';
  if (upper === 'FAIL' || upper === 'FAILED') return 'danger';
  if (upper === 'EVALUATING') return 'info';
  if (upper.includes('INSUFFICIENT') || upper.includes('PENDING')) return 'warning';
  return 'neutral';
}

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
        if (current.id !== runId) throw new Error('The platform returned a different run.');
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
          setError(reason instanceof Error ? reason.message : 'Cannot load run.');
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
      if (value.id !== run.id) throw new Error('Could not verify the stop response for this run.');
      setRun(value); setConfirmStop(false); setRetry(v => v + 1);
    } catch (reason) {
      if (currentId.current === run.id) setStopError(reason instanceof Error ? reason.message : 'Could not send the stop request.');
    } finally {
      if (currentId.current === run.id) setStopping(false);
    }
  }

  if (!UUID_PATTERN.test(runId)) {
    return <>
      {runId && <Notice title="Cannot open this run" tone="error">Choose a run from the list below.</Notice>}
      <ExperimentRecords kind="RUNS" title="Recorded runs" searchable />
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

  const wholeMatchingLatency = sloPercentile === 'P90'
    ? savedSummary?.wholeP90Ms ?? null
    : sloPercentile === 'P99'
      ? savedSummary?.wholeP99Ms ?? null
      : savedSummary?.wholeP95Ms ?? null;
  const verdictMatchesPercentile = savedSummary?.verdictLatencyMs != null
    && (savedSummary.verdictLatencyPercentile ?? '').toUpperCase() === sloPercentile;
  const partialP95 = sloPercentile === 'P95' ? savedSummary?.partialP95Ms ?? null : null;

  const headlineLatency = !isFinished
    ? live?.p95LatencyMs ?? null
    : verdictMatchesPercentile
      ? savedSummary!.verdictLatencyMs!
      : wholeMatchingLatency ?? partialP95;
  const latencyScope = verdictMatchesPercentile
    ? (savedSummary?.verdictWarmupExcluded ? 'Measurement window' : 'Evaluated whole run')
    : wholeMatchingLatency != null
      ? 'Whole run (incl. warm-up)'
      : partialP95 != null
        ? 'Partial sample'
        : run?.status === 'CANCELLED' ? 'Unavailable — run cancelled'
        : run?.verdict === 'EVALUATING' ? 'Evaluating' : 'Unavailable';

  const throughput = !isFinished
    ? { rate: live?.requestsPerSecond ?? null, count: live?.requestCount ?? null, scope: null }
    : savedSummary?.verdictThroughputRps != null
    ? {
        rate: savedSummary.verdictThroughputRps,
        count: savedSummary.verdictRequests ?? null,
        scope: savedSummary.verdictWarmupExcluded ? 'Measurement window' : 'Evaluated whole run',
      }
      : savedSummary?.wholeRps != null
        ? {
            rate: savedSummary.wholeRps,
            count: savedSummary.wholeRequests ?? null,
            scope: 'Whole-run average',
          }
        : savedSummary?.partialRps != null
          ? {
              rate: savedSummary.partialRps,
              count: savedSummary.partialRequests ?? null,
              scope: 'Partial sample',
            }
          : { rate: null, count: null, scope: null };
  const headlineRps = throughput.rate;
  const rpsScope = throughput.scope;

  const headlineError = !isFinished
    ? live?.errorRatio ?? null
    : savedSummary?.verdictErrorRatio ?? savedSummary?.wholeErrorRatio ?? savedSummary?.partialErrorRatio ?? null;
  // Flags describe the current reading only. An old reading keeps its value and age but makes no claim about now.
  const latencyFlag = httpCurrent ? latencyLimitState(headlineLatency, sloPercentile, sloThreshold) : null;
  const errorFlag = httpCurrent ? limitState(headlineError, sloMaxError) : null;
  const effectiveVerdict = savedSummary?.verdictOutcome && !['UNEVALUATED', 'EVALUATING'].includes(savedSummary.verdictOutcome)
    ? savedSummary.verdictOutcome
    : run?.verdict;
  const cpuMillicores = isFinished ? savedSummary?.verdictCpuMillicores ?? null : reading?.cpuMillicores ?? null;
  const cpuRequestSum = isFinished ? null : reading?.requestMillicores ?? null;
  const memoryMiB = isFinished ? savedSummary?.verdictMemoryMiB ?? null : reading?.memoryBytes != null ? reading.memoryBytes / 1048576 : null;
  const showResourceKpis = !isFinished || cpuMillicores != null || memoryMiB != null;

  const cleanupVerified = Boolean(monitoring?.monitor.finished && monitoring.monitor.cleanupVerified);
  const noWorkerCreated = Boolean(monitoring?.monitor.finished && monitoring.monitor.outcome === 'NO_WORKER');
  const cleanupPending = Boolean(!isFinished || (monitoring?.enabled && isFinished && !monitoring.monitor.finished));
  const cleanupLabel = cleanupVerified
    ? 'Cleanup verified'
    : noWorkerCreated
      ? 'No worker created'
      : !isFinished
        ? run?.status === 'STOPPING' ? 'In progress' : 'After the run'
        : cleanupPending
          ? 'Verifying cleanup…'
          : 'Cleanup unverified';
  const cleanupTone = cleanupVerified ? 'success' : !isFinished ? run?.status === 'STOPPING' ? 'info' : 'neutral' : cleanupPending ? 'warning' : 'neutral';

  const resourceKpiHint = isFinished
    ? 'Live polling ended'
    : metrics?.resources.state === 'SCOPE_CHANGED'
      ? 'Service settings changed'
      : metrics?.resources.state === 'FORBIDDEN'
        ? 'Metrics access denied'
        : metrics?.resources.state === 'STALE'
          ? 'Metrics sample stale'
          : metrics?.resources.state === 'INVALID'
            ? 'Invalid sample'
            : metrics?.resources.state === 'NOT_CONFIGURED' || metrics?.resources.state === 'UNCONFIGURED'
              ? 'Not configured'
              : metrics?.resources.state === 'WAITING' ? 'Waiting for the worker' : 'Metrics unavailable';

  const resourceChartEmpty = isFinished
    ? 'Live polling ended when the run finished.'
    : metrics?.resources.state === 'SCOPE_CHANGED'
      ? 'Service settings changed since this run was reviewed.'
      : metrics?.resources.state === 'FORBIDDEN'
        ? 'Cluster metrics access was denied. Check read-only Kubernetes permissions in Settings.'
        : metrics?.resources.state === 'STALE'
          ? 'Cluster metrics are stale. Check the cluster metrics server.'
          : metrics?.resources.state === 'NOT_CONFIGURED' || metrics?.resources.state === 'UNCONFIGURED'
            ? 'Cluster metrics are not configured for this service.'
            : cleanUserMessage(metrics?.resources.message, 'Cluster metrics are currently unavailable.');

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
  const subtitle = snapshot
    ? `${snapshot.inputs.target.name} · ${humanize(snapshot.inputs.target.environment)} · ${snapshot.inputs.target.namespace} / ${snapshot.inputs.target.deployment}`
    : (!error ? 'Loading run details…' : undefined);

  const showLiveCharts = !isFinished || samples.length > 0 || cpuPoints.length > 0;
  const showWorkerInStrip = !isFinished || run?.status === 'FAILED';
  const autoRetrying = Boolean(monitoring?.reconcilingAutomatically && !monitoring?.operatorActionRequired);
  const lastVerifiedWorkerState = monitoring?.monitor.lastVerifiedWorkerState
    ?? (run?.workerState && run.workerState !== 'UNREACHABLE' ? run.workerState : null);
  const lastVerifiedWorkerAt = monitoring?.monitor.lastVerifiedWorkerAt ?? null;
  const controlPlaneCheckRetrying = Boolean(
    run?.status === 'RECOVERY_REQUIRED'
    || run?.workerState === 'UNREACHABLE'
    || monitoring?.monitor.observationUnavailable,
  );
  const startupGap = !lastVerifiedWorkerState && run?.status === 'RECOVERY_REQUIRED' && monitoring?.monitor.observationUnavailable;
  const workerStripLabel = startupGap ? 'Startup unconfirmed' : lastVerifiedWorkerState
    ? `${humanize(lastVerifiedWorkerState)}${controlPlaneCheckRetrying && !isFinished ? ' · control-plane check retrying' : ''}`
    : (run?.workerState === 'UNREACHABLE' ? 'Control-plane check unavailable' : run?.workerState ? humanize(run.workerState) : 'Not observed');

  const warmupSeconds = snapshot?.inputs.settings.warmupSeconds ?? 0;
  const progress = runProgress({ status: run?.status ?? '', startedAt: firstRunningAt, warmupSeconds, measurementSeconds: snapshot?.inputs.measurementSeconds, now: clockNow });
  const startedMs = firstRunningAt ? Date.parse(firstRunningAt) : null;
  const warmupUntil = startedMs !== null && warmupSeconds > 0 ? startedMs + warmupSeconds * 1000 : null;
  const httpPoints = (key: 'p95LatencyMs' | 'errorRatio' | 'requestsPerSecond'): TelemetryPoint[] => samples.map(sample => ({
    at: sample.windowUntil,
    actual: sample[key] === null ? null : key === 'errorRatio' ? sample[key]! * 100 : sample[key],
    requested: key === 'requestsPerSecond' && countsRequests ? requestedRate : null,
  }));
  const windowSeconds = live?.windowFrom ? Math.round((Date.parse(live.windowUntil) - Date.parse(live.windowFrom)) / 1000) : null;
  const percentileLabel = sloPercentile.toLowerCase();
  const latencyLimitLabel = sloThreshold == null ? 'No limit available'
    : isFinished || sloPercentile === 'P95' ? `Limit ${percentileLabel} ≤ ${fmtNum(sloThreshold)} ms`
      : `SLO uses ${percentileLabel} ≤ ${fmtNum(sloThreshold)} ms, checked after the run`;
  const liveBadge: { tone: 'neutral' | 'info' | 'warning'; label: string } = error
    ? { tone: 'warning', label: 'Reconnecting' }
    : !live ? { tone: 'neutral', label: 'Waiting for data' }
      : liveStale ? { tone: 'warning', label: 'Samples delayed' }
        : { tone: 'info', label: 'Live' };
  const overLimit = [latencyFlag === 'over' && 'latency', errorFlag === 'over' && 'error rate'].filter(Boolean).join(' and ');
  const shownFrom = live ? `Values below are from ${formatUtcDateTime(live.windowUntil)}.` : 'No live values have arrived yet.';

  const savedResult = run && (
    <SavedRunResult
      key={runId}
      runId={runId}
      refreshKey={`${run.revision}-${run.verdict}-${monitoring?.monitor.finished ? 'done' : 'open'}-${retry}`}
      completed={run.status === 'COMPLETED'}
      snapshotId={run.snapshotId}
      warmupSeconds={snapshot?.inputs.settings.warmupSeconds ?? null}
      measurementSeconds={snapshot?.inputs.measurementSeconds ?? null}
      cleanupVerified={cleanupVerified}
      onSnapshot={setSavedSummary}
    />
  );

  return (
    <>
      <PageHeading
        title={title}
        description={subtitle}
        breadcrumbs={[
          { label: 'Experiments', href: '/experiments/' },
          { label: title },
        ]}
        actions={
          <>
            {run && isFinished && (
              <Link className={controls.button} href={`/experiments/review/?snapshot=${encodeURIComponent(run.snapshotId)}&repeat=1`}>
                <Icon name="refresh" width={14} height={14} />Run again
              </Link>
            )}
            {run && isFinished && snapshot?.inputs.draftId && (
              <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/new/?draft=${encodeURIComponent(snapshot.inputs.draftId)}&clone=1`}>
                Clone draft
              </Link>
            )}
            {run && (
              <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/review/?snapshot=${encodeURIComponent(run.snapshotId)}`}>
                <Icon name="fileText" width={14} height={14} />Snapshot
              </Link>
            )}
            <Button variant="secondary" onClick={() => setRetry(value => value + 1)}>
              <Icon name="refresh" width={14} height={14} />Reload
            </Button>
            {run && !isFinished && (
              <Button
                variant="danger"
                disabled={stopping || run.status === 'STOPPING'}
                aria-expanded={confirmStop}
                aria-controls={confirmStop ? 'stop-run' : undefined}
                onClick={() => setConfirmStop(value => !value)}
              >
                <Icon name="stop" width={14} height={14} />{run.status === 'STOPPING' ? 'Stopping…' : 'Stop run'}
              </Button>
            )}
          </>
        }
      />

      <div className={runStyles.runShell}>
        {confirmStop && run && !isFinished && (
          <StopConfirm id="stop-run" title="Stop this active run?" busy={stopping} onCancel={() => setConfirmStop(false)} onConfirm={() => void stop()}>
            Terminates the worker and keeps collected evidence until cleanup is verified.
          </StopConfirm>
        )}
        {stopError && <Notice title="Stop request not confirmed" tone="error">{stopError}</Notice>}
        {error && (run
          ? <Notice title="Live updates interrupted" tone="warning">{error} Retrying automatically. {!isFinished && shownFrom}</Notice>
          : <Notice title="Cannot load run" tone="error">{error}</Notice>)}

        {!run && !error && (
          <p className={runStyles.cardNote} role="status" aria-busy="true">
            Loading run status and results…
          </p>
        )}
        {run && (
          <>
            {startReason === 'START_REJECTED' && (
              <Notice
                title={startDetail === 'ACTIVE_EGRESS_POLICY'
                  ? 'Run could not start while a worker check is active'
                  : startDetail === 'RUNTIME_STATE_CHANGED'
                    ? 'Run could not start because cluster state changed'
                    : startDetail === 'VALIDITY_TOO_SHORT' || startDetail === 'RECEIPT_EXPIRED'
                      ? 'Run could not start because worker verification expired'
                      : 'Run could not start'}
                tone="error"
              >
                <p>
                  {startDetail === 'ACTIVE_EGRESS_POLICY'
                    ? 'Another verification check was active on the worker cluster, so no load test was started. Wait for it to finish, then check readiness and try again.'
                    : startDetail === 'RUNTIME_STATE_CHANGED'
                      ? 'Cluster state changed before the run started, so no load test was launched. Check readiness and verify the worker before retrying.'
                      : startDetail === 'VALIDITY_TOO_SHORT' || startDetail === 'RECEIPT_EXPIRED'
                        ? 'Worker verification expired or did not cover this run’s duration, so no load test was launched. Re-verify the worker and try again.'
                        : 'Preflight checks blocked this run before starting a worker. Check readiness and try again.'}{' '}
                  <Link href={`/experiments/review/?snapshot=${encodeURIComponent(run.snapshotId)}&repeat=1`}>
                    Check readiness &amp; retry run
                  </Link>
                </p>
              </Notice>
            )}
            {run.status === 'RECOVERY_REQUIRED' && (
              <Notice
                title={autoRetrying
                  ? startupGap ? 'Confirming worker startup' : (httpCurrent ? 'Reconnecting to worker status (traffic active)' : 'Reconnecting to worker status')
                  : 'Worker connection needs attention'}
                tone={autoRetrying ? 'warning' : 'error'}
              >
                <p>
                  {startupGap && autoRetrying
                    ? 'Startup is not confirmed yet. Loadpilot is rechecking the worker automatically without starting a duplicate run.'
                    : monitoring?.monitor.latestObservationState === 'PENDING' && lastVerifiedWorkerState === 'RUNNING'
                    ? 'The worker was running and is currently reporting Pending. Completion is not confirmed yet.'
                    : autoRetrying
                    ? (httpCurrent
                      ? `Live HTTP traffic is still running${live?.requestCount != null ? ` (${live.requestCount.toLocaleString('en')} requests in current sample)` : ''}. Status checks are retrying automatically — no action needed unless this persists.`
                      : 'Temporarily unable to read worker status. Retrying automatically without starting a duplicate run.')
                    : 'Automatic status checks paused. Check the worker connection in service settings before retrying.'}
                </p>
                {(lastVerifiedWorkerState || monitoring?.monitor.lastObservationReason) && (
                  <p>
                    {lastVerifiedWorkerState && (
                      <>Last confirmed state: <strong>{humanize(lastVerifiedWorkerState)}</strong>{lastVerifiedWorkerAt ? ` (${formatUtcDateTime(lastVerifiedWorkerAt)})` : ''}. </>
                    )}
                    {monitoring?.monitor.lastObservationReason && cleanUserMessage(monitoring.monitor.lastObservationReason)}
                  </p>
                )}
              </Notice>
            )}
            {startReason === 'RECONCILIATION_REQUIRED' && run.status !== 'RECOVERY_REQUIRED' && (
              <Notice title="Worker recovery is pending" tone="info">
                The platform is checking whether resources were created. Keep this run open to follow recovery before trying again.
              </Notice>
            )}
            {monitoring?.enabled === false && !monitoring.monitor.finished && (
              <Notice title="Background execution monitoring is disabled">
                Ask the deployment operator to restore monitoring so the platform can observe the worker and verify cleanup.
              </Notice>
            )}
            {monitoring?.enabled && monitoring.monitor.outcome === 'UNAVAILABLE' && run.status !== 'RECOVERY_REQUIRED' && (
              <Notice title="Worker monitoring or cleanup is temporarily unavailable">
                The platform will retry automatically. Ask the deployment operator to check the worker connection if this persists.
                {monitoring.monitor.lastObservationReason && <> ({monitoring.monitor.lastObservationReason})</>}
              </Notice>
            )}
            {!isFinished && !error && liveStale && (
              <Notice title="No recent HTTP samples" tone="warning">{shownFrom} The run may still be sending traffic.</Notice>
            )}

            <div className={runStyles.stateStrip} role="status" aria-label="Independent run states">
              <div className={runStyles.stateGroup}>
                <span className={runStyles.statePair}>
                  <strong>Execution</strong>
                  <StatusBadge tone={runTone(run.status, autoRetrying)}>{run.status === 'RECOVERY_REQUIRED' && autoRetrying ? (startupGap ? 'Confirming start' : 'Reconnecting') : humanize(run.status)}</StatusBadge>
                </span>
                <span className={runStyles.statePair}>
                  <strong>SLO verdict</strong>
                  <StatusBadge tone={verdictTone(effectiveVerdict)}>{!isFinished && (effectiveVerdict ?? 'UNEVALUATED') === 'UNEVALUATED' ? 'After the run' : humanize(effectiveVerdict ?? 'UNEVALUATED')}</StatusBadge>
                </span>
                <span className={runStyles.statePair}>
                  <strong>Worker cleanup</strong>
                  <StatusBadge tone={cleanupTone}>{cleanupLabel}</StatusBadge>
                </span>
              </div>
              <div className={runStyles.contextChip}>
                <span>Scheduled <span className={runStyles.contextValue}>{fmtNum(requestedRate)} {requestedUnitLabel}</span></span>
                {showWorkerInStrip && (
                  <>
                    <span className={runStyles.contextSep} aria-hidden="true">·</span>
                    <span>Worker <span className={runStyles.contextValue}>{workerStripLabel}</span></span>
                  </>
                )}
              </div>
            </div>

            {!isFinished && <RunTimeline progress={progress} warmupSeconds={warmupSeconds} unconfirmed={Boolean(error) || run.status === 'RECOVERY_REQUIRED'} />}

            {!isFinished && (
              <div className={runStyles.sectionHeader}>
                <h2>Live readings</h2>
                <span className={runStyles.liveMeta}>
                  {liveAge !== null && <span>{windowSeconds ? `Each covers ${windowSeconds} s · ` : ''}updated {liveAge} s ago</span>}
                  <StatusBadge tone={liveBadge.tone}>{liveBadge.label}</StatusBadge>
                </span>
              </div>
            )}
            {!isFinished && (
              <p className={runStyles.srOnly} role="status">{overLimit && `Live ${overLimit} over the SLO limit.`}</p>
            )}

            <dl className={runStyles.kpiGrid} data-columns={showResourceKpis ? '5' : '3'} aria-label="Test results and target telemetry summary">
              <div className={runStyles.kpiCard} data-empty={headlineLatency == null ? 'true' : undefined} data-stale={liveStale || undefined} data-limit={latencyFlag ?? undefined}>
                <dt className={runStyles.kpiLabel}><Icon name="clock" width={14} height={14} />{isFinished ? percentileLabel : 'p95'} Latency<LimitFlag state={latencyFlag} /></dt>
                <dd className={runStyles.kpiValue}>
                  {headlineLatency != null ? <>{fmtNum(headlineLatency)}<span className={runStyles.kpiUnit}>ms</span></> : '—'}
                </dd>
                <dd className={runStyles.kpiSub}>
                  {latencyLimitLabel}
                  {isFinished && ` · ${latencyScope}`}
                </dd>
              </div>
              <div className={runStyles.kpiCard} data-empty={headlineRps == null ? 'true' : undefined} data-stale={liveStale || undefined}>
                <dt className={runStyles.kpiLabel}><Icon name="activity" width={14} height={14} />Achieved Throughput</dt>
                <dd className={runStyles.kpiValue}>
                  {headlineRps != null ? <>{fmtNum(headlineRps)}<span className={runStyles.kpiUnit}>req/s</span></> : '—'}
                </dd>
                <dd className={runStyles.kpiSub}>
                  {!isFinished
                    ? requestedRate == null ? 'Requested load unavailable' : countsRequests ? `Requested ${fmtNum(requestedRate)} ${requestedUnitLabel}` : `Load is set as ${fmtNum(requestedRate)} ${requestedUnitLabel}, not req/s`
                    : throughput.count != null
                    ? `${throughput.count.toLocaleString('en')} requests${rpsScope ? ` · ${rpsScope}` : ''}`
                    : rpsScope
                      ? rpsScope
                      : run.status === 'CANCELLED'
                        ? 'Unavailable — run cancelled'
                        : requestedRate != null ? `Scheduled ${fmtNum(requestedRate)} ${requestedUnitLabel}` : 'Unavailable'}
                </dd>
              </div>
              <div className={runStyles.kpiCard} data-empty={headlineError == null ? 'true' : undefined} data-stale={liveStale || undefined} data-limit={errorFlag ?? undefined}>
                <dt className={runStyles.kpiLabel}><Icon name="shield" width={14} height={14} />Error Rate<LimitFlag state={errorFlag} /></dt>
                <dd className={runStyles.kpiValue}>{fmtPct(headlineError)}</dd>
                <dd className={runStyles.kpiSub}>
                  {sloMaxError != null ? `Limit ≤ ${fmtPct(sloMaxError)}` : 'No limit available'}
                </dd>
              </div>
              {showResourceKpis && (
                <>
                  <div className={runStyles.kpiCard} data-empty={cpuMillicores == null ? 'true' : undefined} data-stale={readingStale || undefined}>
                    <dt className={runStyles.kpiLabel}><Icon name="chart" width={14} height={14} />{isFinished ? 'Peak Target CPU' : 'Target CPU'}</dt>
                    <dd className={runStyles.kpiValue}>
                      {cpuMillicores != null ? <>{fmtNum(cpuMillicores)}<span className={runStyles.kpiUnit}>mCPU</span></> : '—'}
                    </dd>
                    <dd className={runStyles.kpiSub}>
                      {isFinished && cpuMillicores != null
                        ? 'Measurement window peak'
                        : readingStale ? `Last reading ${readingAge} s ago`
                        : cpuMillicores != null && cpuRequestSum ? `${fmtPct(cpuMillicores / cpuRequestSum)} of ${fmtNum(cpuRequestSum)} mCPU requested`
                        : cpuMillicores != null ? 'CPU request not set' : resourceKpiHint}
                    </dd>
                  </div>
                  <div className={runStyles.kpiCard} data-empty={memoryMiB == null ? 'true' : undefined} data-stale={readingStale || undefined}>
                    <dt className={runStyles.kpiLabel}><Icon name="memory" width={14} height={14} />{isFinished ? 'Peak Target Memory' : 'Target Memory'}</dt>
                    <dd className={runStyles.kpiValue}>
                      {memoryMiB != null ? <>{fmtNum(memoryMiB)}<span className={runStyles.kpiUnit}>MiB</span></> : '—'}
                    </dd>
                    <dd className={runStyles.kpiSub}>
                      {isFinished && memoryMiB != null
                        ? 'Measurement window peak'
                        : readingStale ? `Last reading ${readingAge} s ago`
                        : memoryMiB != null && reading ? `${reading.pods} ${reading.pods === 1 ? 'pod' : 'pods'} · ${reading.source}` : resourceKpiHint}
                    </dd>
                  </div>
                </>
              )}
            </dl>

            {showLiveCharts && (
              <section aria-label="Live telemetry">
                {isFinished && (
                  <div className={runStyles.sectionHeader}>
                    <h2>Retained live telemetry</h2>
                    <StatusBadge tone="neutral">Live polling ended</StatusBadge>
                  </div>
                )}
                {isFinished && (
                  <p className={runStyles.cardNote}>
                    Live polling ended when the run finished. Authoritative counts, percentiles, and SLO verdicts are preserved in the saved results and verdict cards below.
                  </p>
                )}
                <div className={runStyles.chartsGrid} data-live={!isFinished || undefined}>
                  <section className={runStyles.card}>
                    <div className={runStyles.cardHead}>
                      <div className={runStyles.cardTitleRow}>
                        <Icon name="clock" width={15} height={15} />
                        <h3>p95 latency</h3>
                      </div>
                    </div>
                    <TelemetryChart
                      points={httpPoints('p95LatencyMs')}
                      unit="ms"
                      actualLabel="p95"
                      limit={sloThreshold != null && sloPercentile !== 'P90' ? { value: sloThreshold, label: `${sloPercentile === 'P95' ? 'Limit' : `${percentileLabel} limit`} ${fmtNum(sloThreshold)} ms` } : null}
                      warmupFrom={startedMs}
                      warmupUntil={warmupUntil}
                      emptyMessage={isFinished ? 'No live latency samples were retained.' : 'Awaiting live HTTP observations from the worker.'}
                    />
                  </section>
                  <section className={runStyles.card}>
                    <div className={runStyles.cardHead}>
                      <div className={runStyles.cardTitleRow}>
                        <Icon name="shield" width={15} height={15} />
                        <h3>Error rate</h3>
                      </div>
                    </div>
                    <TelemetryChart
                      points={httpPoints('errorRatio')}
                      unit="% of requests"
                      actualLabel="Errors"
                      limit={sloMaxError != null ? { value: sloMaxError * 100, label: `Limit ${fmtPct(sloMaxError)}` } : null}
                      warmupFrom={startedMs}
                      warmupUntil={warmupUntil}
                      emptyMessage={isFinished ? 'No live error samples were retained.' : 'Awaiting live HTTP observations from the worker.'}
                    />
                  </section>
                  <section className={runStyles.card}>
                    <div className={runStyles.cardHead}>
                      <div className={runStyles.cardTitleRow}>
                        <Icon name="activity" width={15} height={15} />
                        <h3>HTTP throughput</h3>
                      </div>
                    </div>
                    <TelemetryChart
                      points={httpPoints('requestsPerSecond')}
                      unit="req/s"
                      requestedLabel={countsRequests ? 'Requested' : null}
                      warmupFrom={startedMs}
                      warmupUntil={warmupUntil}
                      emptyMessage={isFinished
                        ? 'Live HTTP polling ended; inspect the saved whole-run summary, partial window, and SLO verdict below.'
                        : 'Awaiting live HTTP observations from the worker.'}
                    />
                  </section>
                  <section className={runStyles.card}>
                    <div className={runStyles.cardHead}>
                      <div className={runStyles.cardTitleRow}>
                        <Icon name="chart" width={15} height={15} />
                        <h3>Target CPU usage</h3>
                      </div>
                    </div>
                    <TelemetryChart
                      points={cpuPoints}
                      unit="millicores"
                      requestedLabel="CPU request"
                      actualLabel="Measured usage"
                      emptyMessage={resourceChartEmpty}
                    />
                  </section>
                </div>
              </section>
            )}

            {run.id === runId && (isFinished ? savedResult : (
              <details className={runStyles.provenanceDrawer}>
                <summary className={runStyles.provenanceSummary}>
                  <span className={runStyles.provenanceSummaryLeft}>
                    <Icon name="shield" width={15} height={15} />
                    Verdict &amp; saved results
                  </span>
                  <span className={runStyles.provenanceHint}>Available after the run</span>
                </summary>
                <div className={runStyles.provenanceBody}>{savedResult}</div>
              </details>
            ))}

            {(!isFinished || savedSummary !== undefined) && (
              <details className={runStyles.provenanceDrawer} open={evidenceLink}>
              <summary className={runStyles.provenanceSummary}>
                <span className={runStyles.provenanceSummaryLeft}>
                  <Icon name="fileText" width={15} height={15} />
                  Technical details &amp; IDs
                </span>
                <span className={runStyles.provenanceHint}>Expand for identifiers &amp; sources</span>
              </summary>
              <div className={runStyles.provenanceBody}>
                <dl className={runStyles.kvGrid}>
                  <div className={runStyles.kvItem}>
                    <dt>Run ID</dt>
                    <dd className={runStyles.kvMono}>{run.id}</dd>
                  </div>
                  <div className={runStyles.kvItem}>
                    <dt>Snapshot ID</dt>
                    <dd className={runStyles.kvMono}>{run.snapshotId}</dd>
                  </div>
                  <div className={runStyles.kvItem}>
                    <dt>Attempt / Shard</dt>
                    <dd className={runStyles.kvMono}>{run.attemptId} / {run.shardId}</dd>
                  </div>
                  <div className={runStyles.kvItem}>
                    <dt>Worker</dt>
                    <dd>{run.workerName} · {run.workerState ?? 'Not observed'}</dd>
                  </div>
                  {run.workerUid && (
                    <div className={runStyles.kvItem}>
                      <dt>Worker UID</dt>
                      <dd className={runStyles.kvMono}>{run.workerUid}</dd>
                    </div>
                  )}
                  <div className={runStyles.kvItem}>
                    <dt>HTTP source</dt>
                    <dd>{metrics?.http.source ?? 'Unavailable'}</dd>
                  </div>
                  <div className={runStyles.kvItem}>
                    <dt>CPU source</dt>
                    <dd>{metrics?.resources.source ?? 'Unavailable'}</dd>
                  </div>
                  <div className={runStyles.kvItem}>
                    <dt>Deadline</dt>
                    <dd>{formatUtcDateTime(run.deadlineAt)}</dd>
                  </div>
                </dl>
                <div className={runStyles.provenanceActions}>
                  <Link className={controls.textLink} href={`/experiments/review/?snapshot=${encodeURIComponent(run.snapshotId)}`}>
                    Open snapshot <Icon name="arrow" width={14} height={14} />
                  </Link>
                </div>
              </div>
            </details>
            )}
          </>
        )}
      </div>
    </>
  );
}
