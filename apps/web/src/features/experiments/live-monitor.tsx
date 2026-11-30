'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api, mutate } from '../../lib/api';
import { Button, Notice } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import guide from '../../components/task-guide.module.css';
import { ExperimentNavigation } from './experiment-navigation';
import { TelemetryChart, type TelemetryPoint } from './telemetry-chart';
import { ExperimentRecords } from './experiment-records';
import { SavedRunResult, type ConfiguredSloContext } from './saved-run-result';
import styles from '../../components/console-ui.module.css';
import runStyles from './run-monitor.module.css';

type Run = {
  id: string;
  status: string;
  revision: number;
  targetId: string;
  snapshotId: string;
  attemptId: string;
  shardId: string;
  workerName: string;
  workerUid: string | null;
  workerState: string | null;
  verdict: string;
  deadlineAt: string;
  operations: { id: string; kind: string; status: string }[];
};
type Monitoring = { enabled: boolean; monitor: { runId: string; outcome: string; finished: boolean; cleanupVerified: boolean } };
type StartWorkflow = { runId: string; reason: string };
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
    collectedAt: string; windowFrom: string | null; windowUntil: string | null; source: string; coverage: string;
    identity: { runId: string; attemptId: string; shardId: string; jobUid: string } | null;
  };
};
type RunSnapshot = {
  id: string;
  inputs: {
    mode: string;
    loadUnit: string;
    measurementRate?: number;
    target: { name: string; environment: string; namespace: string; deployment: string; container: string; baseUrl: string };
    scenario: { script: { name: string; version: number } };
    settings: Record<string, number>;
    sloPolicy?: { latencyPercentile?: string; latencyThresholdMs?: number; maximumErrorRatio?: number };
  };
};

const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const terminal = (status: string) => ['COMPLETED', 'FAILED', 'CANCELLED'].includes(status);
const number = (value: number | null | undefined, unit = '') => value == null || !Number.isFinite(value) ? '—' : `${value.toLocaleString('en', { maximumFractionDigits: 2 })}${unit}`;
const fresh = (at: string | null, age: number) => at !== null && Number.isFinite(Date.parse(at)) && Date.now() - Date.parse(at) <= age && Date.parse(at) <= Date.now() + 5000;

function runTone(status?: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (!status) return 'neutral';
  if (status === 'COMPLETED') return 'success';
  if (['RUNNING', 'QUEUED', 'STARTING'].includes(status)) return 'info';
  if (status === 'STOPPING') return 'warning';
  if (['FAILED', 'RECOVERY_REQUIRED'].includes(status)) return 'danger';
  return 'neutral';
}

export function LiveMonitor() {
  const query = useSearchParams();
  const evidenceLink = query.get('panel') === 'evidence';
  const [selection, setSelection] = useState<{ runId: string; evidenceLink: boolean; panel: 'results' | 'live' | 'provenance' }>();
  const runId = query.get('run') ?? '';
  const [run, setRun] = useState<Run>();
  const [snapshot, setSnapshot] = useState<RunSnapshot>();
  const [metrics, setMetrics] = useState<Metric>();
  const [monitoring, setMonitoring] = useState<Monitoring>();
  const [startReason, setStartReason] = useState<string>();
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

  // Smart default: show Results first for completed/failed/cancelled runs or explicit ?panel=evidence links; show Live telemetry for active runs.
  const defaultPanel: 'results' | 'live' = evidenceLink || (run && terminal(run.status)) ? 'results' : 'live';
  const panel = selection?.runId === runId && selection.evidenceLink === evidenceLink ? selection.panel : defaultPanel;

  useEffect(() => {
    setRun(undefined); setSnapshot(undefined); setMetrics(undefined); setMonitoring(undefined);
    setStartReason(undefined); setHttpPoints([]); setCpuPoints([]); setError('');
    setConfirmStop(false); setStopError(''); setStopping(false);
  }, [runId]);

  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 5000); return () => window.clearInterval(timer); }, []);

  useEffect(() => {
    if (!run?.snapshotId) return;
    let active = true;
    const controller = new AbortController();
    void api<RunSnapshot>(`/api/experiments/snapshots/${encodeURIComponent(run.snapshotId)}`, { signal: controller.signal })
      .then(value => { if (active && value.id === run.snapshotId) setSnapshot(value); })
      .catch(() => { /* Optional context metadata; run evidence remains functional without it. */ });
    return () => { active = false; controller.abort(); };
  }, [run?.snapshotId]);

  useEffect(() => {
    if (!runId || !uuid.test(runId)) return;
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
        if (terminal(current.status) && monitor && (!monitor.enabled || monitor.monitor.finished)) delay = 0;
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
        if (delay) delay = Math.max(5, Math.min(60, observed.pollAfterSeconds || 5)) * 1000;
      } catch (reason) { if (active) { setError(reason instanceof Error ? reason.message : 'Cannot load run.'); setMetrics(undefined); } }
      finally { if (active) { setLoading(false); if (delay) timer = setTimeout(load, delay); } }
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

  if (!uuid.test(runId)) {
    return <>
      {runId && <Notice title="Cannot open this run" tone="error">Choose a run from the list below.</Notice>}
      <ExperimentRecords kind="RUNS" title="Choose a run to inspect" searchable />
    </>;
  }

  const httpReady = !error && metrics?.http.state === 'READY' && fresh(metrics.http.collectedAt, 30000) && metrics.http.identity?.runId === run?.id && metrics.http.identity?.attemptId === run?.attemptId && metrics.http.identity?.shardId === run?.shardId && metrics.http.identity?.jobUid === run?.workerUid;
  const cpuReady = !error && metrics?.resources.state === 'READY' && fresh(metrics.resources.collectedAt, 30000) && fresh(metrics.resources.oldestSampleAt, 120000);
  const stale = metrics && (now || Date.now()) - Date.parse(metrics.http.collectedAt) > 30000;
  const requestedRps = metrics && ['requests/s', 'HTTP_REQUESTS_PER_SECOND'].includes(metrics.requestedLoadUnit);
  const isFinished = run ? terminal(run.status) : false;

  const sloContext: ConfiguredSloContext | undefined = snapshot ? {
    latencyPercentile: snapshot.inputs.sloPolicy?.latencyPercentile ?? 'P95',
    latencyThresholdMs: snapshot.inputs.sloPolicy?.latencyThresholdMs ?? snapshot.inputs.settings.p95LatencyMs,
    maximumErrorRatio: snapshot.inputs.sloPolicy?.maximumErrorRatio ?? snapshot.inputs.settings.maximumErrorRatio,
    requestedLoadUnit: snapshot.inputs.loadUnit,
    requestedRate: snapshot.inputs.measurementRate ?? metrics?.requestedMeasurementRate ?? null,
  } : undefined;

  const title = snapshot ? snapshot.inputs.target.name : 'Run results';
  const subtitle = snapshot
    ? `${snapshot.inputs.scenario.script.name} · v${snapshot.inputs.scenario.script.version} · ${snapshot.inputs.target.environment.toLowerCase()} · ${snapshot.inputs.target.namespace}/${snapshot.inputs.target.deployment}`
    : `Run ${runId.slice(0, 8)}…`;

  return (
    <>
      <PageHeading
        title={title}
        description={subtitle}
        back={{ href: '/experiments/', label: 'Back to experiments' }}
        breadcrumbs={[
          { label: 'Experiments', href: '/experiments/' },
          { label: 'Results & monitor', href: '/experiments/monitor/' },
          { label: snapshot ? snapshot.inputs.target.name : `Run ${runId.slice(0, 8)}` },
        ]}
        actions={
          <>
            <span role="status">
              <StatusBadge tone={runTone(run?.status)}>
                {run ? run.status.toLowerCase().replaceAll('_', ' ') : 'Loading status…'}
              </StatusBadge>
            </span>
            {run && (
              <Link className={guide.secondary} href={`/experiments/review/?snapshot=${encodeURIComponent(run.snapshotId)}`}>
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
      <ExperimentNavigation screen="monitor" />

      <div className={runStyles.runShell}>
        {confirmStop && run && !isFinished && (
          <section className={runStyles.stopConfirm} aria-labelledby="stop-confirm-title">
            <div>
              <h2 id="stop-confirm-title">Stop this active run?</h2>
              <p>Stopping requests worker termination and retains any partial evidence collected so far. Keep monitoring until cleanup is confirmed.</p>
            </div>
            <div className={runStyles.stopActions}>
              <Button variant="danger" busy={stopping} onClick={() => void stop()}>Confirm stop</Button>
              <Button variant="secondary" disabled={stopping} onClick={() => setConfirmStop(false)}>Cancel</Button>
            </div>
          </section>
        )}
        {stopError && <Notice title="Stop request not confirmed" tone="error">{stopError}</Notice>}
        {error && <Notice title="Cannot update run" tone="error">{error}</Notice>}

        {run && (
          <>
            {startReason === 'START_REJECTED' && (
              <Notice title="Worker start was rejected" tone="error">
                Ask the deployment operator to check the run ID in the service journal for the failed preflight or admission step. After it is resolved, save and finalize a fresh draft revision to try again.
              </Notice>
            )}
            {startReason === 'RECONCILIATION_REQUIRED' && (
              <Notice title="Worker recovery is pending" tone="error">
                The platform is checking whether resources were created. Keep this run open to follow recovery before trying again.
              </Notice>
            )}
            {monitoring?.enabled === false && !monitoring.monitor.finished && (
              <Notice title="Background execution monitoring is disabled">
                Ask the deployment operator to restore monitoring so the platform can observe the worker and verify cleanup.
              </Notice>
            )}
            {monitoring?.enabled && monitoring.monitor.outcome === 'UNAVAILABLE' && (
              <Notice title="Worker monitoring or cleanup is unavailable">
                The platform will retry. Ask the deployment operator to check the worker connection if this persists.
              </Notice>
            )}

            <div className={runStyles.contextStrip}>
              <div className={runStyles.contextFacts}>
                <div className={runStyles.fact}>
                  <span className={runStyles.factLabel}>Requested load</span>
                  <span className={`${runStyles.factValue} ${runStyles.factMono}`}>
                    {number(metrics?.requestedMeasurementRate ?? snapshot?.inputs.measurementRate)} {metrics?.requestedLoadUnit ?? snapshot?.inputs.loadUnit ?? ''}
                  </span>
                </div>
                <div className={runStyles.fact}>
                  <span className={runStyles.factLabel}>Worker</span>
                  <span className={`${runStyles.factValue} ${runStyles.factMono}`}>
                    {run.workerName} · {run.workerState ?? 'Not observed'}
                  </span>
                </div>
                <div className={runStyles.fact}>
                  <span className={runStyles.factLabel}>SLO verdict</span>
                  <span className={runStyles.factValue}>{run.verdict}</span>
                </div>
                <div className={runStyles.fact}>
                  <span className={runStyles.factLabel}>Cleanup &amp; restoration</span>
                  <span className={runStyles.factValue}>
                    {monitoring?.monitor.finished && monitoring.monitor.cleanupVerified
                      ? 'Cleanup verified'
                      : monitoring?.enabled && isFinished && !monitoring.monitor.finished
                        ? 'Verifying cleanup…'
                        : 'Cleanup unverified'} · Restoration unverified
                  </span>
                </div>
              </div>
            </div>

            <div className={runStyles.sectionTabs}>
              <div className={runStyles.tabGroup} role="group" aria-label="Run views">
                <button type="button" className={runStyles.tabButton} aria-pressed={panel === 'results'}
                  onClick={() => setSelection({ runId, evidenceLink, panel: 'results' })}>
                  <Icon name="chart" width={15} height={15} />Test results
                </button>
                <button type="button" className={runStyles.tabButton} aria-pressed={panel === 'live'}
                  onClick={() => setSelection({ runId, evidenceLink, panel: 'live' })}>
                  <Icon name="activity" width={15} height={15} />Live telemetry
                </button>
                <button type="button" className={runStyles.tabButton} aria-pressed={panel === 'provenance'}
                  onClick={() => setSelection({ runId, evidenceLink, panel: 'provenance' })}>
                  <Icon name="fileText" width={15} height={15} />Provenance &amp; IDs
                </button>
              </div>
              <div className={runStyles.tabMeta}>
                {monitoring?.enabled && isFinished && !monitoring.monitor.finished && monitoring.monitor.outcome !== 'UNAVAILABLE' && (
                  <span role="status">Collecting final results and verifying cleanup…</span>
                )}
                {monitoring?.monitor.finished && monitoring.monitor.cleanupVerified && (
                  <span role="status">Worker resource cleanup verified</span>
                )}
              </div>
            </div>

            {panel === 'results' && run.id === runId && (
              <SavedRunResult
                key={runId}
                runId={runId}
                refreshKey={`${run.revision}-${monitoring?.monitor.outcome}-${retry}`}
                completed={run.status === 'COMPLETED'}
                verdict={run.verdict}
                cleanupVerified={Boolean(monitoring?.monitor.finished && monitoring.monitor.cleanupVerified)}
                sloContext={sloContext}
              />
            )}

            <div hidden={panel !== 'live'} className={runStyles.resultsStack}>
              {isFinished && (
                <Notice title="This run has ended">
                  Live telemetry charts show only recent in-flight observations while a run is active. Open Test results to inspect the saved summary and partial HTTP window.
                </Notice>
              )}
              {!isFinished && stale && <Notice title="HTTP observations are stale">A current measurement is unavailable.</Notice>}
              <dl className={styles.summary}>
                <div>
                  <dt>Requested load</dt>
                  <dd>{number(metrics?.requestedMeasurementRate)}</dd>
                  <small>{metrics?.requestedLoadUnit ?? 'Unit unavailable'}</small>
                </div>
                <div>
                  <dt>Achieved HTTP rate</dt>
                  <dd>{number(httpReady ? metrics?.http.requestsPerSecond : null)}</dd>
                  <small>HTTP requests/s</small>
                </div>
                <div>
                  <dt>p95 HTTP duration</dt>
                  <dd>{number(httpReady ? metrics?.http.p95LatencyMs : null)}</dd>
                  <small>ms</small>
                </div>
                <div>
                  <dt>CPU usage</dt>
                  <dd>{number(cpuReady ? metrics?.resources.cpuMillicores : null)}</dd>
                  <small>millicores · selected container</small>
                </div>
              </dl>
              <div className={styles.grid}>
                <section className={runStyles.card}>
                  <div className={runStyles.cardHead}><h2>HTTP throughput</h2></div>
                  <TelemetryChart points={error || stale ? [] : httpPoints} unit="HTTP requests/s" requestedLabel={requestedRps ? 'Requested' : null} />
                </section>
                <section className={runStyles.card}>
                  <div className={runStyles.cardHead}><h2>Target CPU usage</h2></div>
                  <TelemetryChart points={error || !cpuReady ? [] : cpuPoints} unit="millicores" requestedLabel="CPU request" actualLabel="Measured usage" />
                </section>
              </div>
            </div>

            {panel === 'provenance' && (
              <div className={runStyles.resultsGrid}>
                <section className={runStyles.card}>
                  <div className={runStyles.cardHead}>
                    <h2>Run provenance &amp; state</h2>
                    <Link className={guide.textLink} href={`/experiments/review/?snapshot=${encodeURIComponent(run.snapshotId)}`}>
                      Open saved inputs <Icon name="arrow" width={14} height={14} />
                    </Link>
                  </div>
                  <div className={runStyles.cardBody}>
                    <dl className={runStyles.metricRows}>
                      <div><dt>Execution status</dt><dd>{run.status}</dd></div>
                      <div><dt>SLO verdict</dt><dd>{run.verdict}</dd></div>
                      <div><dt>Restoration</dt><dd>Unverified</dd></div>
                      <div><dt>Worker</dt><dd>{run.workerName} · {run.workerState ?? 'Not observed'}</dd></div>
                      <div><dt>HTTP source</dt><dd>{metrics?.http.source ?? 'Unavailable'}</dd></div>
                      <div><dt>HTTP window (UTC)</dt><dd>{metrics?.http.windowFrom && metrics?.http.windowUntil ? `${metrics.http.windowFrom} → ${metrics.http.windowUntil}` : 'Unavailable'}</dd></div>
                      <div><dt>CPU source</dt><dd>{metrics?.resources.source ?? 'Unavailable'}</dd></div>
                    </dl>
                  </div>
                </section>

                <section className={runStyles.card}>
                  <div className={runStyles.cardHead}><h2>Traceability identifiers</h2></div>
                  <div className={runStyles.cardBody}>
                    <dl className={runStyles.metricRows}>
                      <div><dt>Run ID</dt><dd>{run.id}</dd></div>
                      <div><dt>Snapshot ID</dt><dd>{run.snapshotId}</dd></div>
                      <div><dt>Attempt ID</dt><dd>{run.attemptId}</dd></div>
                      <div><dt>Shard ID</dt><dd>{run.shardId}</dd></div>
                      {run.workerUid && <div><dt>Worker UID</dt><dd>{run.workerUid}</dd></div>}
                      <div><dt>Deadline (UTC)</dt><dd>{run.deadlineAt}</dd></div>
                    </dl>
                  </div>
                </section>
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}
