'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { ApiError, api, mutate } from '../../lib/api';
import { formatLoadUnit, formatUtcDateTime, humanize, UUID_PATTERN } from '../../lib/format';
import { requestId } from '../../lib/request-id';
import { Button, Notice } from '../../components/form-controls';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import controls from '../../components/form-controls.module.css';
import type { Target } from '../targets/types';
import styles from './settings.module.css';
import type { LoadProfile } from './load-profile';
import type { SloPolicy } from './slo-policy';
import { LoadSummary, SloSummary, SummaryRows } from './experiment-summary';
import { resolveExperimentName, useExperimentNames } from './experiment-names';
import summary from './experiment-summary.module.css';

export type Draft = { id: string; targetId: string; displayName?: string | null; settings: Record<string, number>; revision: number; updatedAt?: string; scenarioId: string | null; scenarioVersion: number | null; executionBounds: Record<string, number | null> | null; loadProfile: LoadProfile | null; sloPolicy: SloPolicy | null };
type Inputs = {
  schemaVersion: string; draftId: string; draftRevision: number; displayName?: string | null; mode: string;
  target: Pick<Target, 'id' | 'name' | 'baseUrl' | 'environment' | 'namespace' | 'deployment' | 'container' | 'revision'>;
  scenario: { script: { scenarioId: string; name: string; version: number; sha256: string; source: string }; approvalId: string; approvedBy: string; approvedAt: string; policyVersion: string; parserVersion: string };
  settings: Record<string, number>; loadUnit: string; executor: string; measurementSeconds: number; sloOperator: string;
  executionBounds?: Record<string, number>; maximumAttemptSeconds?: number; reservedAttemptsPerLoad?: number; loadProfile?: LoadProfile; measurementRate?: number;
  sloPolicy?: SloPolicy;
};
type Preview = { inputs: Inputs; sha256: string };
type Snapshot = Preview & { id: string; displayName?: string | null; createdBy: string; createdAt: string; runtimeCheckRequired: boolean; executionAvailable: boolean };
type StartReadiness = {
  gate: 'READY' | 'MONITOR_DISABLED' | 'RUNTIME_ADMISSION_UNCONFIGURED' | 'WORKER_CONNECTION_NOT_READY' | 'RUNTIME_EVIDENCE_MISSING';
  message: string;
  existingRunId: string | null;
  workerTokenExpiresAt?: string | null;
  workerTokenExpiringSoon?: boolean;
  runtimeProfileSha256?: string | null;
  runtimeEvidenceValidUntil?: string | null;
  runtimeEvidenceFailureKind?: 'MISSING' | 'EXPIRED' | 'SIGNATURE_INVALID' | 'POLICY_MISMATCH' | 'UNCONFIGURED' | null;
};
type StartResponse = { id: string; snapshotId: string; requestKey: string };

function startRequestKey(snapshot: Snapshot) {
  const storageKey = `loadpilot:start:${snapshot.id}:${snapshot.sha256}`;
  const generated = requestId();
  try {
    const stored = localStorage.getItem(storageKey);
    if (stored && UUID_PATTERN.test(stored)) return stored;
    localStorage.setItem(storageKey, generated);
  } catch { /* This page can still retry with its in-memory key. */ }
  return generated;
}

function StartExperiment({ snapshot, initialRepeat }: { snapshot: Snapshot; initialRepeat?: boolean }) {
  const router = useRouter();
  const [repeatMode, setRepeatMode] = useState(Boolean(initialRepeat));
  const [readiness, setReadiness] = useState<StartReadiness>();
  const [checkError, setCheckError] = useState<ApiError | Error>();
  const [retry, setRetry] = useState(0);
  const [acknowledged, setAcknowledged] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const requestKey = useRef<string>(undefined);
  const pending = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ snapshotId: snapshot.id });
    if (repeatMode) params.set('repeat', 'true');
    void api<StartReadiness>(`/api/experiments/runs/start-readiness?${params}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setReadiness(value); })
      .catch(reason => { if (!controller.signal.aborted) setCheckError(reason); });
    return () => controller.abort();
  }, [snapshot.id, repeatMode, retry]);

  function recheck() {
    setReadiness(undefined); setCheckError(undefined); setRetry(value => value + 1);
  }

  function enterRepeatMode() {
    requestKey.current = requestId();
    setRepeatMode(true);
    setAcknowledged(false);
    setError('');
    setReadiness(undefined);
    setCheckError(undefined);
  }

  async function start() {
    if (!acknowledged || readiness?.gate !== 'READY' || (!repeatMode && readiness.existingRunId) || pending.current) return;
    pending.current = true;
    setStarting(true); setError('');
    try {
      requestKey.current ??= repeatMode ? requestId() : startRequestKey(snapshot);
      const run = await mutate<StartResponse>('/api/experiments/runs', 'POST', {
        snapshotId: snapshot.id,
        snapshotHash: snapshot.sha256,
        requestKey: requestKey.current,
        acknowledged,
        repeat: repeatMode,
      });
      if (!mounted.current) return;
      if (!run.id || run.snapshotId !== snapshot.id || run.requestKey !== requestKey.current) {
        throw new Error('The platform could not confirm which run was queued. Retry this start request.');
      }
      setReadiness({ ...readiness, existingRunId: run.id });
      router.push(`/experiments/monitor/?run=${encodeURIComponent(run.id)}`);
    } catch (reason) {
      if (!mounted.current) return;
      setError(reason instanceof Error ? reason.message : 'The platform could not confirm the start. Retry this start request.');
      if (reason instanceof ApiError && (reason.status === 409 || reason.code === 'EXECUTION_UNAVAILABLE')) recheck();
    } finally { pending.current = false; setStarting(false); }
  }

  const needsReview = checkError instanceof ApiError && [400, 409].includes(checkError.status);
  const startReady = readiness?.gate === 'READY' && (repeatMode || !readiness.existingRunId);

  const badgeTone = !readiness && !checkError
    ? 'neutral'
    : !repeatMode && readiness?.existingRunId
      ? 'info'
      : startReady
        ? 'success'
        : checkError
          ? 'danger'
          : 'warning';
  const badgeLabel = !readiness && !checkError
    ? 'Checking readiness'
    : !repeatMode && readiness?.existingRunId
      ? 'Run recorded'
      : startReady
        ? (repeatMode ? 'Ready to run again' : 'Ready to start')
        : needsReview
          ? 'Fresh review required'
          : 'Action needed';

  return (
    <section className={summary.section} aria-labelledby="start-experiment-title">
      <div className={summary.sectionHead}>
        <div className={summary.sectionTitleRow}>
          <Icon name="activity" width={16} height={16} />
          <h2 id="start-experiment-title">Execution readiness</h2>
          <StatusBadge tone={badgeTone}>{badgeLabel}</StatusBadge>
        </div>
        {((checkError && !needsReview) || (readiness && !startReady && !readiness.existingRunId)) && (
          <Button variant="secondary" onClick={recheck}>
            <Icon name="refresh" width={14} height={14} />Check again
          </Button>
        )}
      </div>

      <div className={summary.sectionBody}>
        {!readiness && !checkError && <p role="status">Checking whether this snapshot can start…</p>}

        {checkError && (
          <Notice title={needsReview ? 'Fresh input review required' : 'Cannot check execution readiness'} tone="error">
            {checkError.message}{needsReview && ' Save the draft again, then review and finalize its new revision.'}
          </Notice>
        )}

        {needsReview && (
          <div className={summary.actions}>
            <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/new/?draft=${encodeURIComponent(snapshot.inputs.draftId)}`}>
              Review a new draft revision
            </Link>
          </div>
        )}

        {!repeatMode && readiness?.existingRunId && (
          <div className={summary.actions}>
            <Link className={controls.button} href={`/experiments/monitor/?run=${encodeURIComponent(readiness.existingRunId)}`}>
              Open run <Icon name="arrow" width={14} height={14} />
            </Link>
            <Button variant="secondary" onClick={enterRepeatMode}>
              <Icon name="refresh" width={14} height={14} />Run again
            </Button>
            <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/new/?draft=${encodeURIComponent(snapshot.inputs.draftId)}&clone=1`}>
              Use as starting point
            </Link>
          </div>
        )}

        {readiness && (repeatMode || !readiness.existingRunId) && !startReady && (
          <>
            <Notice title={readiness.gate === 'MONITOR_DISABLED' ? 'Execution monitoring is disabled'
              : readiness.gate === 'WORKER_CONNECTION_NOT_READY' ? 'Worker connection needs attention'
              : readiness.gate === 'RUNTIME_EVIDENCE_MISSING'
                ? (readiness.runtimeEvidenceFailureKind === 'EXPIRED' ? 'Signed runtime evidence expired'
                  : readiness.runtimeEvidenceFailureKind === 'SIGNATURE_INVALID' ? 'Signed runtime evidence signature invalid'
                  : readiness.runtimeEvidenceFailureKind === 'POLICY_MISMATCH' ? 'Signed runtime evidence policy mismatch'
                  : 'Signed runtime evidence missing')
              : 'Runtime admission is unavailable'}>
              {readiness.message}
              {readiness.runtimeProfileSha256 && (
                <> Profile hash: <code>{readiness.runtimeProfileSha256.slice(0, 16)}</code>.</>
              )}
              {readiness.runtimeEvidenceValidUntil && (
                <> Receipt valid until: {formatUtcDateTime(readiness.runtimeEvidenceValidUntil)}.</>
              )}
              {readiness.workerTokenExpiresAt && (
                <> Worker token expires: {formatUtcDateTime(readiness.workerTokenExpiresAt)}.</>
              )}
            </Notice>
            {readiness.gate === 'RUNTIME_EVIDENCE_MISSING' && (
              <p className={summary.inlineNote}>
                <strong>Recovery steps:</strong>{' '}
                {readiness.runtimeEvidenceFailureKind === 'SIGNATURE_INVALID'
                  ? 'Confirm the platform RUNTIME_TRUSTED_KEYS_JSON matches the Ed25519 issuer key, export the current scope from '
                  : readiness.runtimeEvidenceFailureKind === 'POLICY_MISMATCH'
                    ? 'The cluster or runtime policy changed since signing. Export a fresh scope from '
                    : readiness.runtimeEvidenceFailureKind === 'EXPIRED'
                      ? 'The previous signed receipt expired. Export the current scope from '
                      : 'Export the probe scope from '}
                <code>/api/experiments/snapshots/{snapshot.id}/runtime-probe-scope</code>, run{' '}
                <code>runtime-probe-tool begin → prepare → capture → publish</code> for profile{' '}
                <code>{readiness.runtimeProfileSha256 ? readiness.runtimeProfileSha256.slice(0, 16) : 'current'}</code>,
                then click <strong>Check again</strong>.
              </p>
            )}
            <div className={summary.actions}>
              <Link className={`${controls.button} ${controls.secondary}`} href={`/targets/detail/?id=${encodeURIComponent(snapshot.inputs.target.id)}&screen=settings`}>
                {readiness.gate === 'WORKER_CONNECTION_NOT_READY' ? 'Renew worker credential' : 'Manage worker credential'}{' '}
                <Icon name="arrow" width={14} height={14} />
              </Link>
            </div>
          </>
        )}

        {startReady && (
          <>
            {readiness?.workerTokenExpiringSoon && readiness.workerTokenExpiresAt && (
              <Notice title="Worker token expires soon">
                The saved worker token expires at {formatUtcDateTime(readiness.workerTokenExpiresAt)}.{' '}
                <Link href={`/targets/detail/?id=${encodeURIComponent(snapshot.inputs.target.id)}&screen=settings`}>
                  Renew in service worker settings
                </Link>{' '}
                before starting a longer run.
              </Notice>
            )}
            {(readiness?.workerTokenExpiresAt || readiness?.runtimeProfileSha256 || readiness?.runtimeEvidenceValidUntil) && (
              <p className={summary.inlineNote}>
                {readiness.workerTokenExpiresAt && (
                  <>
                    Worker credential verified · expires {formatUtcDateTime(readiness.workerTokenExpiresAt)} ·{' '}
                    <Link href={`/targets/detail/?id=${encodeURIComponent(snapshot.inputs.target.id)}&screen=settings`}>
                      Manage worker credential
                    </Link>
                  </>
                )}
                {readiness.runtimeProfileSha256 && (
                  <>{readiness.workerTokenExpiresAt ? ' · ' : ''}Profile <code>{readiness.runtimeProfileSha256.slice(0, 12)}</code></>
                )}
                {readiness.runtimeEvidenceValidUntil && (
                  <> · Signed receipt valid until {formatUtcDateTime(readiness.runtimeEvidenceValidUntil)}</>
                )}
              </p>
            )}
            {repeatMode && (
              <Notice title="Repeat run from immutable snapshot">
                This creates a new run using the exact finalized service, script, and effective settings without modifying earlier runs.
              </Notice>
            )}
            {error && <Notice title="Start request could not be confirmed" tone="error">{error}</Notice>}
            <label className={summary.acknowledge}>
              <input type="checkbox" checked={acknowledged} disabled={starting} onChange={event => setAcknowledged(event.target.checked)} />
              <span>I approve running this exact service, script, and effective settings.</span>
            </label>
            <div className={summary.actions}>
              <Button busy={starting} disabled={!acknowledged} onClick={() => void start()}>
                {starting ? 'Queuing start…' : error ? 'Retry start' : repeatMode ? 'Start repeat run' : 'Start experiment'}
              </Button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}

function InputDetails({ inputs, sha256 }: Preview) {
  const { target, scenario, settings, sloPolicy, executionBounds, loadProfile } = inputs;
  const { warmupSeconds, durationSeconds } = settings;
  const measurementSeconds = inputs.measurementSeconds ?? loadProfile?.measurementSeconds ?? settings.measurementSeconds;
  const ceiling = inputs.sloOperator === '<=' ? '≤' : inputs.sloOperator;
  const unit = formatLoadUnit(inputs.loadUnit);

  return (
    <div className={summary.stack}>
      <SloSummary
        percentile={sloPolicy?.latencyPercentile ?? 'P95'}
        latency={sloPolicy?.latencyThresholdMs ?? settings.p95LatencyMs}
        errorRatio={sloPolicy?.maximumErrorRatio ?? settings.maximumErrorRatio}
        ceiling={ceiling}
        throughputKind={sloPolicy?.throughputKind}
        throughput={sloPolicy?.minimumThroughputRps}
        throughputOperator={sloPolicy?.throughputOperator === 'GE' ? '≥' : sloPolicy?.throughputOperator ?? '≥'}
        throughputEmpty={sloPolicy ? 'Not configured' : 'Not recorded'}
        resources={sloPolicy?.resourceConditions}
        resourceEmpty={sloPolicy?.resourceConditions == null ? 'Not recorded' : 'Not configured'}
        httpDefinition={!!sloPolicy}
      />

      <LoadSummary profile={loadProfile} duration={durationSeconds} warmup={warmupSeconds} rows={[
        ['Test mode', inputs.mode === 'SINGLE_RUN' ? 'Single run' : 'Adaptive capacity'],
        ...(loadProfile ? [
          ['Load shape', humanize(loadProfile.shape)],
          ['Starting rate', loadProfile.startRate === null ? 'Selected per trial' : `${loadProfile.startRate} ${unit}`],
        ] as [string, string][] : []),
        ['Load bounds', `${settings.minimumRate}–${settings.maximumRate} ${unit}`],
        ...(inputs.measurementRate !== undefined ? [['Requested plateau', `${inputs.measurementRate} ${unit}`] as [string, string]] : []),
        ['Duration / warm-up', `${durationSeconds} s total / ${warmupSeconds} s warm-up`],
        ...(Number.isFinite(measurementSeconds) && Number.isFinite(warmupSeconds)
          ? [['Measurement window', `${warmupSeconds}–${warmupSeconds + measurementSeconds} s (${measurementSeconds} s)`] as [string, string]]
          : []),
      ]} />

      <section className={summary.section} aria-label="Service and script">
        <div className={summary.sectionHead}>
          <div className={summary.sectionTitleRow}>
            <Icon name="server" width={16} height={16} />
            <h3>Service &amp; script</h3>
          </div>
        </div>
        <div className={summary.sectionBody}>
          <SummaryRows rows={[
            ['Service', `${target.name} · ${humanize(target.environment)}`],
            ['API base URL', <code>{target.baseUrl}</code>],
            ['Workload', <code>{`${target.namespace} / ${target.deployment} / ${target.container}`}</code>],
            ['Approved script', scenario.script.name],
          ]} />
        </div>
      </section>

      <details className={summary.more}>
        <summary>Execution limits &amp; budgets</summary>
        <div className={summary.moreBody}>
          <SummaryRows rows={[
            ['Executor per load', inputs.executor],
            [`Repetitions / ${executionBounds ? 'attempt' : 'run'} budget`, `${settings.repetitions} per load / ${settings.maximumRuns} max`],
            ['Total time budget', `${settings.totalBudgetSeconds} s`],
            ...(executionBounds ? [
              ...(inputs.mode === 'ADAPTIVE_LOAD' ? [['Search precision', `${executionBounds.precisionIterationsPerSecond} ${unit}`] as [string, string]] : []),
              ['Generator VUs', `${executionBounds.preAllocatedVUs} preallocated / ${executionBounds.maximumVUs} max`],
              ['Workers', executionBounds.workerCount],
              ['Generator resources', `${executionBounds.generatorCpuMillicores} mCPU / ${executionBounds.generatorMemoryMiB} MiB`],
              ['Request timeout', `${executionBounds.requestTimeoutMs} ms`],
              ['Startup / graceful stop', `${executionBounds.startupTimeoutSeconds} s / ${executionBounds.gracefulStopSeconds} s`],
              ['Max attempts per run', executionBounds.maximumAttemptsPerRun],
              ['Max time per attempt', `${inputs.maximumAttemptSeconds} s`],
              ['Attempt allowance per load', `${inputs.reservedAttemptsPerLoad} (incl. retries)`],
            ] as [string, ReactNode][] : []),
          ]} />
        </div>
      </details>

      <details className={summary.more}>
        <summary>Exact saved script source &amp; hashes</summary>
        <div className={summary.moreBody}>
          <SummaryRows rows={[
            ['Approved by', `${scenario.approvedBy} · ${formatUtcDateTime(scenario.approvedAt)}`],
            ['Policy version', scenario.policyVersion],
            ['Script SHA-256', <code>{scenario.script.sha256}</code>],
            ['Input SHA-256', <code>{sha256}</code>],
          ]} />
          <pre className={styles.source}>{scenario.script.source}</pre>
        </div>
      </details>

      {(!loadProfile || !executionBounds || !sloPolicy) && (
        <Notice title="Legacy input snapshot">
          Some current profile, limit, or SLO choices were not recorded. Open the draft to review with current options.
        </Notice>
      )}
    </div>
  );
}

export function ExperimentReview({
  draft,
  dirty,
  onFinalized,
  onBusyChange,
  onPreviewChange,
}: {
  draft: Draft;
  dirty: boolean;
  onFinalized: (id: string) => void;
  onBusyChange: (busy: boolean) => void;
  onPreviewChange?: (open: boolean) => void;
}) {
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  useEffect(() => { setPreview(undefined); setAcknowledged(false); setError(''); }, [draft.id, draft.revision, dirty]);
  useEffect(() => { onPreviewChange?.(Boolean(preview)); }, [preview, onPreviewChange]);

  async function review() {
    setBusy(true); onBusyChange(true); setError(''); setPreview(undefined); setAcknowledged(false);
    try {
      const value = await api<Preview>(`/api/experiments/drafts/${draft.id}/review`);
      if (value.inputs.draftRevision !== draft.revision) throw new Error('This draft changed. Reload the saved draft before reviewing inputs.');
      setPreview(value);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Cannot review inputs.'); }
    finally { setBusy(false); onBusyChange(false); }
  }

  async function finalize() {
    if (!preview || !acknowledged || dirty) return;
    setBusy(true); onBusyChange(true); setError('');
    try {
      const value = await mutate<Snapshot>(`/api/experiments/drafts/${draft.id}/finalize`, 'POST', { revision: preview.inputs.draftRevision, reviewHash: preview.sha256, acknowledged });
      onFinalized(value.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Cannot finalize inputs.');
      setAcknowledged(false);
      if (reason instanceof ApiError && reason.status === 409) setPreview(undefined);
    } finally { setBusy(false); onBusyChange(false); }
  }

  return (
    <section className={summary.section} aria-labelledby="review-inputs-title">
      <div className={summary.sectionHead}>
        <div className={summary.sectionTitleRow}>
          <Icon name="lock" width={16} height={16} />
          <h2 id="review-inputs-title">Finalize input snapshot</h2>
        </div>
        <Button variant="secondary" busy={busy && !preview} disabled={busy || dirty || !draft.scenarioId} onClick={() => void review()}>
          Review saved inputs
        </Button>
      </div>
      <div className={summary.sectionBody}>
        {dirty && (
          <p className={summary.inlineNote} role="status">
            Save your draft edits above before reviewing or finalizing.
          </p>
        )}
        {error && <Notice title="Input review unavailable" tone="error">{error}</Notice>}
        {preview && (
          <>
            <InputDetails {...preview} />
            <label className={summary.acknowledge}>
              <input type="checkbox" disabled={busy || dirty} checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />
              <span>I reviewed this exact service, script, and effective settings.</span>
            </label>
            <div className={summary.actions}>
              <Button busy={busy} disabled={dirty || !acknowledged} onClick={() => void finalize()}>
                Finalize input snapshot
              </Button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}

export function SavedExperimentInputs({ id }: { id: string }) {
  const searchParams = useSearchParams();
  const repeatRequested = searchParams.get('repeat') === '1';
  const names = useExperimentNames();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setSnapshot(undefined); setError('');
    void api<Snapshot>(`/api/experiments/snapshots/${encodeURIComponent(id)}`, { signal: controller.signal })
      .then(value => { if (active) setSnapshot(value); })
      .catch(reason => { if (active && !controller.signal.aborted) setError(reason.message); });
    return () => { active = false; controller.abort(); };
  }, [id, retry]);

  const title = snapshot
    ? resolveExperimentName(
        {
          id: snapshot.id,
          displayName: snapshot.displayName ?? snapshot.inputs.displayName,
          draftId: snapshot.inputs.draftId,
          targetName: snapshot.inputs.target.name,
          scriptName: snapshot.inputs.scenario.script.name,
          scriptVersion: snapshot.inputs.scenario.script.version,
        },
        names,
      )
    : 'Saved inputs';

  return <>
    <PageHeading
      title={title}
      description={snapshot ? `${snapshot.inputs.target.name} · ${humanize(snapshot.inputs.target.environment)}` : undefined}
      breadcrumbs={[
        { label: 'Experiments', href: '/experiments/' },
        { label: 'Saved inputs', href: '/experiments/review/' },
        { label: snapshot ? title : 'Snapshot' },
      ]}
      actions={snapshot && (
        <>
          <StatusBadge tone="success">Finalized</StatusBadge>
          <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/new/?draft=${encodeURIComponent(snapshot.inputs.draftId)}&clone=1`}>
            Use as starting point
          </Link>
          <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/new/?draft=${encodeURIComponent(snapshot.inputs.draftId)}`}>
            Edit draft
          </Link>
        </>
      )}
    />
    <section className={summary.stack} aria-label="Finalized experiment snapshot">
      {!snapshot && !error && <p role="status">Loading input snapshot…</p>}
      {error && (
        <>
          <Notice title="Cannot load snapshot" tone="error">{error}</Notice>
          <div><Button onClick={() => setRetry(value => value + 1)}>Try again</Button></div>
        </>
      )}
      {snapshot?.id === id && (
        <>
          <StartExperiment key={`${snapshot.id}:${snapshot.sha256}:${repeatRequested ? 'repeat' : 'single'}`} snapshot={snapshot} initialRepeat={repeatRequested} />
          <InputDetails {...snapshot} />
        </>
      )}
    </section>
  </>;
}
