'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, mutate } from '../../lib/api';
import { formatLoadUnit, formatUtcDateTime, humanize, UUID_PATTERN } from '../../lib/format';
import { Button, Notice } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import controls from '../../components/form-controls.module.css';
import { TelemetryChart, type TelemetryPoint } from './telemetry-chart';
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
  const [httpPoints, setHttpPoints] = useState<TelemetryPoint[]>([]);
  const [cpuPoints, setCpuPoints] = useState<TelemetryPoint[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  const [now, setNow] = useState(0);
  const currentId = useRef(runId); currentId.current = runId;

  useEffect(() => {
    setRun(undefined); setSnapshot(undefined); setMetrics(undefined); setMonitoring(undefined); setSavedSummary(undefined);
    setStartReason(undefined); setStartDetail(undefined); setHttpPoints([]); setCpuPoints([]); setError('');
    setConfirmStop(false); setStopError(''); setStopping(false);
  }, [runId]);

  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 5000); return () => window.clearInterval(timer); }, []);

  useEffect(() => {
    if (!run?.snapshotId) return;
    let active = true;
    const controller = new AbortController();
    void api<RunSnapshot>(`/api/experiments/snapshots/${encodeURIComponent(run.snapshotId)}`, { signal: controller.signal })
      .then(value => { if (active && value.id === run.snapshotId) setSnapshot(value); })
      .catch(() => {});
    return () => { active = false; controller.abort(); };
  }, [run?.snapshotId]);

  useEffect(() => {
    if (!runId || !UUID_PATTERN.test(runId)) return;
    let active = true; let timer: ReturnType<typeof setTimeout>; const controller = new AbortController();
    async function load() {
      if (document.visibilityState === 'hidden') { timer = setTimeout(load, 5000); return; }
      setLoading(true);
      let delay = 5000;
      try {
        const current = await api<Run>(`/api/experiments/runs/${runId}`, { signal: controller.signal });
        if (!active) return;
        if (current.id !== runId) throw new Error('The platform returned a different run.');
        setRun(current);
        const path = `/api/experiments/runs/${runId}`;
        const options = { signal: controller.signal };
        const [metricResult, monitorResult, workflowResult] = await Promise.allSettled([
          api<Metric>(`${path}/metrics`, options),
          api<Monitoring>(`${path}/monitor`, options),
          !current.workerUid ? api<StartWorkflow>(`${path}/start-workflow`, options) : undefined,
        ]);
        if (!active) return;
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
          delay = 5000;
          throw new Error('The run changed while loading. Metrics will refresh on the next check.');
        }
        setMetrics(observed); setError(''); setNow(Date.now());
        const http = observed.http;
        const httpValid = http.state === 'READY' && http.identity?.runId === current.id && http.identity.attemptId === current.attemptId && http.identity.shardId === current.shardId && http.identity.jobUid === current.workerUid && fresh(http.collectedAt, 30000);
        const resource = observed.resources;
        const cpuValid = resource.state === 'READY' && fresh(resource.collectedAt, 30000) && fresh(resource.oldestSampleAt, 120000);
        const requestedRps = ['requests/s', 'HTTP_REQUESTS_PER_SECOND'].includes(observed.requestedLoadUnit) ? observed.requestedMeasurementRate : null;
        const allocation = cpuValid && resource.pods.length > 0 && resource.pods.every(pod => pod.cpuRequestMillicores !== null && Number.isFinite(pod.cpuRequestMillicores) && pod.cpuRequestMillicores >= 0) ? resource.pods.reduce((sum, pod) => sum + pod.cpuRequestMillicores!, 0) : null;
        const nonnegative = (value: number | null) => value !== null && Number.isFinite(value) && value >= 0 ? value : null;
        const append = (previous: TelemetryPoint[], point: TelemetryPoint) => previous.length && Date.parse(previous[previous.length - 1].at) >= Date.parse(point.at) ? previous : [...previous.slice(-59), point];
        if (fresh(http.collectedAt, 30000)) setHttpPoints(previous => append(previous, { at: http.collectedAt, requested: httpValid ? nonnegative(requestedRps) : null, actual: httpValid ? nonnegative(http.requestsPerSecond) : null }));
        if (fresh(resource.collectedAt, 30000)) setCpuPoints(previous => append(previous, { at: resource.collectedAt, requested: allocation, actual: cpuValid ? nonnegative(resource.cpuMillicores) : null }));
        if (delay && current.verdict === 'EVALUATING') delay = 2000;
        else if (delay) delay = Math.max(5, Math.min(60, observed.pollAfterSeconds || 5)) * 1000;
      } catch (reason) {
        if (active && !controller.signal.aborted) {
          setError(reason instanceof Error ? reason.message : 'Cannot load run.');
          setMetrics(undefined);
        }
      } finally {
        if (active) { setLoading(false); if (delay) timer = setTimeout(load, delay); }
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
      setRun(value); setMetrics(undefined); setConfirmStop(false); setRetry(v => v + 1);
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

  const httpReady = !error && metrics?.http.state === 'READY' && fresh(metrics.http.collectedAt, 30000) && metrics.http.identity?.runId === run?.id && metrics.http.identity?.attemptId === run?.attemptId && metrics.http.identity?.shardId === run?.shardId && metrics.http.identity?.jobUid === run?.workerUid;
  const cpuReady = !error && metrics?.resources.state === 'READY' && fresh(metrics.resources.collectedAt, 30000) && fresh(metrics.resources.oldestSampleAt, 120000);
  const stale = metrics && (now || Date.now()) - Date.parse(metrics.http.collectedAt) > 30000;
  const requestedRps = metrics && ['requests/s', 'HTTP_REQUESTS_PER_SECOND'].includes(metrics.requestedLoadUnit);
  const isFinished = run ? terminal(run.status) : false;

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
  const liveOrPartialP95 = sloPercentile === 'P95'
    ? (savedSummary?.partialP95Ms ?? (httpReady ? metrics?.http.p95LatencyMs ?? null : null))
    : null;

  const headlineLatency = verdictMatchesPercentile
    ? savedSummary!.verdictLatencyMs!
    : wholeMatchingLatency ?? liveOrPartialP95;
  const latencyScope = verdictMatchesPercentile
    ? (savedSummary?.verdictWarmupExcluded ? 'Measurement window' : 'Evaluated whole run')
    : wholeMatchingLatency != null
      ? 'Whole run (incl. warm-up)'
      : liveOrPartialP95 != null
        ? 'Partial / live sample'
        : run?.status === 'CANCELLED' ? 'Unavailable — run cancelled'
        : isFinished ? (run?.verdict === 'EVALUATING' ? 'Evaluating' : 'Unavailable')
        : `Awaiting ${sloPercentile.toLowerCase()}`;

  const throughput = savedSummary?.verdictThroughputRps != null
    ? {
        rate: savedSummary.verdictThroughputRps,
        count: savedSummary.verdictRequests ?? null,
        scope: savedSummary.verdictWarmupExcluded ? 'Measurement window' : 'Evaluated whole run',
      }
    : httpReady && metrics?.http.requestsPerSecond != null
      ? {
          rate: metrics.http.requestsPerSecond,
          count: metrics.http.requestCount ?? null,
          scope: 'Live sample',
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

  const headlineError = savedSummary?.verdictErrorRatio
    ?? savedSummary?.wholeErrorRatio
    ?? savedSummary?.partialErrorRatio
    ?? (httpReady ? metrics?.http.errorRatio ?? null : null);
  const effectiveVerdict = savedSummary?.verdictOutcome && !['UNEVALUATED', 'EVALUATING'].includes(savedSummary.verdictOutcome)
    ? savedSummary.verdictOutcome
    : run?.verdict;
  const cpuMillicores = cpuReady ? metrics?.resources.cpuMillicores ?? null : null;
  const cpuRequestSum = cpuReady && metrics?.resources.pods.length && metrics.resources.pods.every(p => p.cpuRequestMillicores != null)
    ? metrics.resources.pods.reduce((s, p) => s + (p.cpuRequestMillicores ?? 0), 0)
    : null;
  const memoryMiB = cpuReady && metrics?.resources.memoryBytes != null ? metrics.resources.memoryBytes / 1048576 : null;

  const cleanupVerified = Boolean(monitoring?.monitor.finished && monitoring.monitor.cleanupVerified);
  const noWorkerCreated = Boolean(monitoring?.monitor.finished && monitoring.monitor.outcome === 'NO_WORKER');
  const cleanupPending = Boolean(!isFinished || (monitoring?.enabled && isFinished && !monitoring.monitor.finished));
  const cleanupLabel = cleanupVerified
    ? 'Cleanup verified'
    : noWorkerCreated
      ? 'No worker created'
      : !isFinished
        ? 'Cleanup pending'
        : cleanupPending
          ? 'Verifying cleanup…'
          : 'Cleanup unverified';
  const cleanupTone = cleanupVerified ? 'success' : !isFinished ? 'info' : cleanupPending ? 'warning' : 'neutral';

  const resourceScopeSuffix = metrics?.resources
    ? ` · Scope: ${metrics.resources.namespace}/${metrics.resources.deployment} (${metrics.resources.container}) · Source: ${metrics.resources.source || 'Unavailable'}${metrics.resources.oldestSampleAt ? ` · Sample: ${formatUtcDateTime(metrics.resources.oldestSampleAt)}` : ''}`
    : '';
  const resourceDiagnostic = isFinished
    ? `Live polling ended — target resource telemetry is not retained after completion (independent of HTTP SLO)${resourceScopeSuffix}`
    : metrics?.resources.state === 'SCOPE_CHANGED'
      ? `Target metadata changed since review (independent of HTTP SLO)${resourceScopeSuffix}`
      : metrics?.resources.state === 'FORBIDDEN'
        ? `Target metrics access forbidden — check Kubernetes RBAC for PodMetrics (independent of HTTP SLO)${resourceScopeSuffix}`
        : metrics?.resources.state === 'STALE'
          ? `Target metrics sample is stale (independent of HTTP SLO)${resourceScopeSuffix}`
          : metrics?.resources.state === 'INVALID'
            ? `Target metrics sample was invalid (independent of HTTP SLO)${resourceScopeSuffix}`
            : metrics?.resources.state === 'INCOMPLETE'
              ? `${metrics.resources.message || 'Check PodMetrics sample coverage and freshness.'}${resourceScopeSuffix}`
              : metrics?.resources.state === 'NOT_CONFIGURED' || metrics?.resources.state === 'UNCONFIGURED'
                ? `Target metrics source not configured (independent of HTTP SLO)${resourceScopeSuffix}`
                : metrics?.resources.state === 'UNAVAILABLE' || metrics?.resources.state === 'WAITING'
                  ? `${metrics.resources.message || 'Target metrics collection unavailable'} (independent of HTTP SLO)${resourceScopeSuffix}`
                  : `${metrics?.resources.message || 'Kubernetes metrics source unavailable. Check the metrics API.'}${resourceScopeSuffix}`;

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

  const title = runDisplay ? runDisplay.title : 'Run result';
  const subtitle = snapshot
    ? `${snapshot.inputs.target.name} · ${humanize(snapshot.inputs.target.environment)} · ${snapshot.inputs.target.namespace} / ${snapshot.inputs.target.deployment}`
    : `Run ${runId.slice(0, 8)}…`;

  const showLiveCharts = !isFinished || httpPoints.length > 0 || cpuPoints.length > 0;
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

  return (
    <>
      <PageHeading
        title={title}
        description={run?.activationRelease ? `${subtitle} · Activation release ${run.activationRelease.slice(0, 7)}` : subtitle}
        breadcrumbs={[
          { label: 'Experiments', href: '/experiments/' },
          { label: runDisplay ? runDisplay.title : `Run ${runId.slice(0, 8)}` },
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
                Use as starting point
              </Link>
            )}
            {run && (
              <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/review/?snapshot=${encodeURIComponent(run.snapshotId)}`}>
                <Icon name="fileText" width={14} height={14} />Saved inputs
              </Link>
            )}
            <Button variant="secondary" disabled={loading} onClick={() => setRetry(value => value + 1)}>
              <Icon name="refresh" width={14} height={14} />Reload
            </Button>
            {run && !isFinished && (
              <Button variant="danger" disabled={stopping} onClick={() => setConfirmStop(value => !value)}>
                <Icon name="stop" width={14} height={14} />Stop run
              </Button>
            )}
          </>
        }
      />

      <div className={runStyles.runShell}>
        {confirmStop && run && !isFinished && (
          <section className={runStyles.stopConfirm} aria-labelledby="stop-confirm-title">
            <div>
              <h2 id="stop-confirm-title">Stop this active run?</h2>
              <p>Terminates the worker and keeps collected evidence until cleanup is verified.</p>
            </div>
            <div className={runStyles.stopActions}>
              <Button variant="secondary" disabled={stopping} onClick={() => setConfirmStop(false)}>Cancel</Button>
              <Button variant="danger" busy={stopping} onClick={() => void stop()}>Confirm stop</Button>
            </div>
          </section>
        )}
        {stopError && <Notice title="Stop request not confirmed" tone="error">{stopError}</Notice>}
        {error && <Notice title="Cannot update run" tone="error">{error}</Notice>}

        {run && (
          <>
            {startReason === 'START_REJECTED' && (
              <Notice
                title={startDetail === 'ACTIVE_EGRESS_POLICY'
                  ? 'Worker start rejected: active probe or egress policy in worker namespace'
                  : startDetail === 'RUNTIME_STATE_CHANGED'
                    ? 'Worker start rejected: cluster runtime state changed after preflight'
                    : startDetail === 'VALIDITY_TOO_SHORT'
                      ? 'Worker start rejected: signed receipt validity shorter than run budget'
                      : startDetail === 'RECEIPT_EXPIRED'
                        ? 'Worker start rejected: signed runtime receipt expired'
                        : 'Worker start was rejected before creating a worker'}
                tone="error"
              >
                {startDetail === 'ACTIVE_EGRESS_POLICY'
                  ? 'Fail-closed runtime admission blocked this start before any worker Job was created because another egress NetworkPolicy (such as a concurrent runtime probe) was active in the worker namespace. Wait for active probes to finish and clean up, re-check readiness, then retry serially using Run again.'
                  : startDetail === 'RUNTIME_STATE_CHANGED'
                    ? 'Fail-closed runtime admission blocked this start before any worker Job was created because cluster runtime state changed after preflight. Confirm no probes are running (or publish fresh signed probes), then re-check readiness and retry using Run again.'
                    : startDetail === 'VALIDITY_TOO_SHORT' || startDetail === 'RECEIPT_EXPIRED'
                      ? 'Fail-closed runtime admission blocked this start before any worker Job was created because the signed runtime receipt did not cover this run budget. Publish fresh signed probes, then retry using Run again.'
                      : 'Fail-closed preflight or runtime admission blocked this start before any worker Job was created. Check execution readiness (or the run ID in the service journal), wait for any concurrent probe activity to finish, then retry using Run again.'}{' '}
                <Link href={`/experiments/review/?snapshot=${encodeURIComponent(run.snapshotId)}&repeat=1`}>
                  Check readiness &amp; retry run
                </Link>
              </Notice>
            )}
            {run.status === 'RECOVERY_REQUIRED' && (
              <Notice
                title={autoRetrying
                  ? startupGap ? 'Waiting for the first verified worker state' : (httpReady ? 'Control-plane check retrying (live worker traffic active)' : 'Control-plane observation retrying automatically')
                  : 'Worker recovery requires operator action'}
                tone={autoRetrying ? 'info' : 'error'}
              >
                {startupGap && autoRetrying
                  ? 'The control plane has not confirmed startup. This does not establish worker failure. Loadpilot will inspect the existing Job again without resubmitting it.'
                  : monitoring?.monitor.latestObservationState === 'PENDING' && lastVerifiedWorkerState === 'RUNNING'
                  ? 'The latest Job observation is Pending. The worker was previously running. Completion is still unconfirmed.'
                  : autoRetrying
                  ? (httpReady
                    ? `Live HTTP traffic is still arriving from this worker${metrics?.http.requestCount != null ? ` (${metrics.http.requestCount.toLocaleString('en')} requests in current sample)` : ''}; only the Kubernetes control-plane status check failed temporarily. Background reconciliation is retrying without starting a duplicate Job, so no operator action is needed unless this persists.`
                    : 'The Kubernetes control-plane observation failed temporarily. Background reconciliation is retrying automatically without starting a duplicate Job. No operator action is needed unless this persists.')
                  : 'Operator action required: automatic reconciliation is paused or stopped. Check the worker connection and cluster namespace before retrying.'}
                {httpReady && metrics && <> Latest HTTP sample from this Job at {formatUtcDateTime(metrics.http.windowUntil ?? metrics.http.collectedAt)} ({metrics.http.requestCount ?? 'unknown'} requests).</>}
                {' '}Last verified worker state: <strong>{lastVerifiedWorkerState ? humanize(lastVerifiedWorkerState) : 'Not yet verified'}</strong>
                {lastVerifiedWorkerAt && <> ({formatUtcDateTime(lastVerifiedWorkerAt)})</>}.
                {' '}Retry status:{' '}
                <strong>
                  {autoRetrying
                    ? (monitoring?.monitor.nextAt ? `Automatic retry scheduled (${formatUtcDateTime(monitoring.monitor.nextAt)})` : 'Automatic retry active')
                    : 'Manual check required'}
                </strong>.
                {monitoring?.monitor.lastObservationReason && (
                  <> Control-plane check note: {monitoring.monitor.lastObservationReason}</>
                )}
                {monitoring?.monitor.lastObservedAt && (
                  <> (checked {formatUtcDateTime(monitoring.monitor.lastObservedAt)})</>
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
            {!isFinished && stale && <Notice title="HTTP observations are stale">A current measurement is unavailable.</Notice>}

            <div className={runStyles.stateStrip} role="status" aria-label="Independent run states">
              <div className={runStyles.stateGroup}>
                <span className={runStyles.statePair}>
                  <strong>Execution</strong>
                  <StatusBadge tone={runTone(run.status, autoRetrying)}>{humanize(run.status)}</StatusBadge>
                </span>
                <span className={runStyles.statePair}>
                  <strong>SLO verdict</strong>
                  <StatusBadge tone={verdictTone(effectiveVerdict)}>{humanize(effectiveVerdict ?? 'UNEVALUATED')}</StatusBadge>
                </span>
                <span className={runStyles.statePair}>
                  <strong>Worker cleanup</strong>
                  <StatusBadge tone={cleanupTone}>{cleanupLabel}</StatusBadge>
                  <span className={runStyles.stateDetail}>Workload restoration: Not applicable (read-only run)</span>
                </span>
              </div>
              <div className={runStyles.contextChip}>
                <span>Scheduled {fmtNum(requestedRate)} {requestedUnitLabel}</span>
                {showWorkerInStrip && (
                  <>
                    <span className={runStyles.contextSep} aria-hidden="true">·</span>
                    <span className={runStyles.contextMono}>{run.workerName} ({workerStripLabel})</span>
                  </>
                )}
              </div>
            </div>

            <dl className={runStyles.kpiGrid} aria-label="Test results and target telemetry summary">
              <div className={runStyles.kpiCard}>
                <dt className={runStyles.kpiLabel}><Icon name="clock" width={14} height={14} />{sloPercentile.toLowerCase()} Latency</dt>
                <dd className={runStyles.kpiValue}>
                  {headlineLatency != null ? <>{fmtNum(headlineLatency)}<span className={runStyles.kpiUnit}>ms</span></> : '—'}
                </dd>
                <span className={runStyles.kpiSub}>
                  {sloThreshold != null ? `Target ${sloPercentile.toLowerCase()} ≤ ${fmtNum(sloThreshold)} ms` : 'Target unavailable'}
                  {' · '}
                  {latencyScope}
                </span>
              </div>
              <div className={runStyles.kpiCard}>
                <dt className={runStyles.kpiLabel}><Icon name="activity" width={14} height={14} />Achieved Throughput</dt>
                <dd className={runStyles.kpiValue}>
                  {headlineRps != null ? <>{fmtNum(headlineRps)}<span className={runStyles.kpiUnit}>req/s</span></> : '—'}
                </dd>
                <span className={runStyles.kpiSub}>
                  {throughput.count != null
                    ? `${throughput.count.toLocaleString('en')} requests${rpsScope ? ` · ${rpsScope}` : ''}`
                    : rpsScope
                      ? rpsScope
                      : run.status === 'CANCELLED'
                        ? 'Unavailable — run cancelled'
                        : requestedRate != null ? `Scheduled ${fmtNum(requestedRate)} ${requestedUnitLabel}` : isFinished ? 'Unavailable' : 'Awaiting samples'}
                </span>
              </div>
              <div className={runStyles.kpiCard}>
                <dt className={runStyles.kpiLabel}><Icon name="shield" width={14} height={14} />Error Rate</dt>
                <dd className={runStyles.kpiValue}>{fmtPct(headlineError)}</dd>
                <span className={runStyles.kpiSub}>
                  {sloMaxError != null ? `Max allowed ≤ ${fmtPct(sloMaxError)}` : 'Max unavailable'}
                </span>
              </div>
              <div className={runStyles.kpiCard}>
                <dt className={runStyles.kpiLabel}><Icon name="chart" width={14} height={14} />Target CPU</dt>
                <dd className={runStyles.kpiValue}>
                  {cpuMillicores != null ? <>{fmtNum(cpuMillicores)}<span className={runStyles.kpiUnit}>mCPU</span></> : '—'}
                </dd>
                <span className={runStyles.kpiSub}>
                  {cpuRequestSum != null ? `${fmtNum(cpuRequestSum)} mCPU requested` : cpuReady && metrics?.resources.container ? `Container: ${metrics.resources.container}` : resourceDiagnostic}
                </span>
              </div>
              <div className={runStyles.kpiCard}>
                <dt className={runStyles.kpiLabel}><Icon name="memory" width={14} height={14} />Target Memory</dt>
                <dd className={runStyles.kpiValue}>
                  {memoryMiB != null ? <>{fmtNum(memoryMiB)}<span className={runStyles.kpiUnit}>MiB</span></> : '—'}
                </dd>
                <span className={runStyles.kpiSub}>
                  {cpuReady && metrics?.resources.pods.length ? `${metrics.resources.pods.length} pods · ${metrics.resources.source}` : resourceDiagnostic}
                </span>
              </div>
            </dl>

            {showLiveCharts && (
              <section aria-label="Live telemetry">
                <div className={runStyles.sectionHeader}>
                  <h2>{isFinished ? 'Retained live telemetry' : 'Live telemetry'}</h2>
                  <StatusBadge tone={isFinished ? 'neutral' : 'info'}>
                    {isFinished ? 'Live polling ended' : 'Live · polling'}
                  </StatusBadge>
                </div>
                {isFinished && (
                  <p className={runStyles.cardNote}>
                    Live polling ended when the run finished. Authoritative counts, percentiles, and SLO verdicts are preserved in the saved results and verdict cards below.
                  </p>
                )}
                <div className={runStyles.chartsGrid}>
                  <section className={runStyles.card}>
                    <div className={runStyles.cardHead}>
                      <div className={runStyles.cardTitleRow}>
                        <Icon name="activity" width={15} height={15} />
                        <h3>HTTP throughput</h3>
                      </div>
                    </div>
                    <TelemetryChart
                      points={error || stale ? [] : httpPoints}
                      unit="HTTP requests/s"
                      requestedLabel={requestedRps ? 'Requested' : null}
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
                      points={error || !cpuReady ? [] : cpuPoints}
                      unit="millicores"
                      requestedLabel="CPU request"
                      actualLabel="Measured usage"
                      emptyMessage={resourceDiagnostic}
                    />
                  </section>
                </div>
              </section>
            )}

            {run.id === runId && (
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
            )}

            <details className={runStyles.provenanceDrawer} open={evidenceLink}>
              <summary className={runStyles.provenanceSummary}>
                <span className={runStyles.provenanceSummaryLeft}>
                  <Icon name="fileText" width={15} height={15} />
                  Provenance &amp; traceability IDs
                </span>
                <span className={runStyles.provenanceHint}>Run {run.id.slice(0, 8)} · Snapshot {run.snapshotId.slice(0, 8)}</span>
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
                    Open saved inputs <Icon name="arrow" width={14} height={14} />
                  </Link>
                </div>
              </div>
            </details>
          </>
        )}
      </div>
    </>
  );
}
