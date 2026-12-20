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
import { ExecutionCredentialForm } from '../targets/execution-credential-form';
import type { ConnectionPolicy, ConnectionView } from '../targets/connection-types';
import type { Target } from '../targets/types';
import styles from './settings.module.css';
import type { LoadProfile } from './load-profile';
import type { SloPolicy } from './slo-policy';
import { LoadSummary, SloSummary, SummaryRows } from './experiment-summary';
import { resolveExperimentName, useExperimentNames } from './experiment-names';
import {
  formatElapsedSince,
  isVerificationActive,
  isVerifiedForSnapshotProfile,
  shouldAutoTriggerVerification,
  verificationFailureDiagnosis,
  verificationStatusPresentation,
  type SnapshotRuntimeVerificationStatus,
} from './runtime-verification';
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
type ScriptFinding = { code: string; message: string; line: number; column: number };
type StartReadiness = {
  gate: 'READY' | 'MONITOR_DISABLED' | 'RUNTIME_ADMISSION_UNCONFIGURED' | 'WORKER_CONNECTION_NOT_READY' | 'RUNTIME_EVIDENCE_MISSING' | 'INVALID_SCRIPT_POLICY' | 'INVALID_WORKER_BINDING';
  message: string;
  existingRunId: string | null;
  workerTokenExpiresAt?: string | null;
  workerTokenExpiringSoon?: boolean;
  runtimeProfileSha256?: string | null;
  runtimeEvidenceValidUntil?: string | null;
  runtimeRunBudgetDeadline?: string | null;
  runtimeEvidenceFailureKind?: 'MISSING' | 'EXPIRED' | 'VALIDITY_TOO_SHORT' | 'SIGNATURE_INVALID' | 'POLICY_MISMATCH' | 'ACTIVE_EGRESS_POLICY' | 'RUNTIME_STATE_CHANGED' | 'RUNTIME_UNAVAILABLE' | 'UNCONFIGURED' | 'TRUST_CONFIG_INVALID' | string | null;
  runtimeEvidenceVerifiedNodes?: number | null;
  scriptFindings?: ScriptFinding[] | null;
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

function WorkerRenewal({ target, onRenewed }: { target: Snapshot['inputs']['target']; onRenewed: () => void }) {
  const [details, setDetails] = useState<{ connection: ConnectionView; policy: ConnectionPolicy }>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([
      api<ConnectionView>(`/api/integrations/targets/${target.id}/connection`, { signal }),
      api<ConnectionPolicy>('/api/integrations/config', { signal }),
    ]).then(([connection, policy]) => {
      if (!signal.aborted) setDetails({ connection, policy });
    }).catch(() => { if (!signal.aborted) setError('Cannot read worker settings. Check the service connection.'); });
    return () => controller.abort();
  }, [target.id]);
  if (!details) return <p role="status">{error || 'Reading worker settings…'}</p>;
  const worker = details.connection.worker;
  if (!worker?.namespace || worker.inherited || worker.legacy) return <p>Manage this connection in service settings.</p>;
  return <ExecutionCredentialForm renewalOnly target={target} connection={details.connection}
    secureTransport={details.policy.secureTransport} encryptionAvailable={details.policy.encryptionAvailable}
    autoRenewalEnabled={details.policy.workerTokenAutoRenewal} renewBeforeSeconds={details.policy.workerTokenRenewBeforeSeconds}
    onSaved={onRenewed} />;
}

function StartExperiment({ snapshot, initialRepeat }: { snapshot: Snapshot; initialRepeat?: boolean }) {
  const router = useRouter();
  const [repeatMode, setRepeatMode] = useState(Boolean(initialRepeat));
  const [readiness, setReadiness] = useState<StartReadiness>();
  const [checkError, setCheckError] = useState<ApiError | Error>();
  const [retry, setRetry] = useState(0);
  const [currentTarget, setCurrentTarget] = useState<Target>();
  type ResourceCheck = {
    state: string;
    checkedAt: string;
    sampleAt?: string | null;
    source?: string | null;
    namespace?: string | null;
    deployment?: string | null;
    container?: string | null;
    reason?: string | null;
  };
  const [resourceCheck, setResourceCheck] = useState<ResourceCheck>();
  const needsResources = Boolean(snapshot.inputs.sloPolicy?.resourceConditions?.length);
  useEffect(() => {
    if (!needsResources) return;
    const controller = new AbortController();
    setResourceCheck(undefined);
    void api<ResourceCheck>(`/api/experiments/runs/resource-readiness?snapshotId=${encodeURIComponent(snapshot.id)}`, { signal: controller.signal })
      .then(check => { if (!controller.signal.aborted) setResourceCheck(check); })
      .catch(() => { if (!controller.signal.aborted) setResourceCheck({ state: 'UNAVAILABLE', checkedAt: '' }); });
    return () => controller.abort();
  }, [snapshot.id, needsResources, retry]);
  useEffect(() => {
    if (!(checkError instanceof ApiError) || ![400, 409].includes(checkError.status)) return;
    const controller = new AbortController();
    const target = snapshot.inputs.target;
    void api<Target>(`/api/targets/${encodeURIComponent(target.id)}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted && value.id === target.id) setCurrentTarget(value); })
      .catch(() => { if (!controller.signal.aborted) setCurrentTarget(undefined); });
    return () => controller.abort();
  }, [checkError, snapshot.inputs.target]);
  const [acknowledged, setAcknowledged] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startPhase, setStartPhase] = useState<'checking' | 'queuing' | null>(null);
  const [error, setError] = useState('');
  const [scopeBusy, setScopeBusy] = useState(false);
  const [scopeFeedback, setScopeFeedback] = useState('');
  const [copiedScope, setCopiedScope] = useState(false);
  const [verification, setVerification] = useState<SnapshotRuntimeVerificationStatus | null>(null);
  const [verificationBusy, setVerificationBusy] = useState(false);
  const [verificationError, setVerificationError] = useState('');
  const [elapsedNow, setElapsedNow] = useState(() => Date.now());
  const autoTriggeredKey = useRef<string | null>(null);
  const refreshedForRequestId = useRef<string | null>(null);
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

  const verificationPath = `/api/experiments/snapshots/${encodeURIComponent(snapshot.id)}/runtime-verification`;
  const needsRuntimeVerification = readiness?.gate === 'RUNTIME_EVIDENCE_MISSING'
    && (repeatMode || !readiness.existingRunId);

  useEffect(() => {
    if (!needsRuntimeVerification) return;
    const controller = new AbortController();
    void api<SnapshotRuntimeVerificationStatus>(verificationPath, { signal: controller.signal })
      .then(status => {
        if (!controller.signal.aborted && status && typeof status.enrolled === 'boolean') {
          setVerification(status);
        }
      })
      .catch(() => { /* Unenrolled or unavailable; manual procedure remains available. */ });
    return () => controller.abort();
  }, [needsRuntimeVerification, verificationPath, retry]);

  async function triggerAutoVerification(auto = false, force = false) {
    if (verificationBusy) return;
    setVerificationBusy(true);
    setVerificationError('');
    try {
      const updated = await mutate<SnapshotRuntimeVerificationStatus>(verificationPath, 'POST', { auto, force });
      if (mounted.current && updated && typeof updated.enrolled === 'boolean') {
        setVerification(updated);
      }
    } catch (reason) {
      if (mounted.current) {
        setVerificationError(reason instanceof Error ? reason.message : 'Could not request automatic runtime verification.');
      }
    } finally {
      if (mounted.current) setVerificationBusy(false);
    }
  }

  useEffect(() => {
    if (!needsRuntimeVerification) return;
    if (shouldAutoTriggerVerification(
      readiness?.gate,
      readiness?.runtimeEvidenceFailureKind,
      verification,
      autoTriggeredKey.current,
    )) {
      autoTriggeredKey.current = `${verification!.snapshotId}:${verification!.profileSha256}`;
      void triggerAutoVerification(true, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsRuntimeVerification, readiness?.gate, readiness?.runtimeEvidenceFailureKind, verification]);

  const verificationActive = isVerificationActive(verification?.request);

  useEffect(() => {
    if (!needsRuntimeVerification || !verificationActive) return;
    const pollTimer = window.setInterval(() => {
      void api<SnapshotRuntimeVerificationStatus>(verificationPath)
        .then(status => {
          if (mounted.current && status && typeof status.enrolled === 'boolean') {
            setVerification(status);
          }
        })
        .catch(() => {});
    }, 3000);
    const clockTimer = window.setInterval(() => {
      if (mounted.current) setElapsedNow(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(pollTimer);
      window.clearInterval(clockTimer);
    };
  }, [needsRuntimeVerification, verificationActive, verificationPath]);

  useEffect(() => {
    const req = verification?.request;
    if (!needsRuntimeVerification || !req) return;
    if (
      isVerifiedForSnapshotProfile(req, snapshot.id, readiness?.runtimeProfileSha256)
      && refreshedForRequestId.current !== req.id
    ) {
      refreshedForRequestId.current = req.id;
      recheck();
    }
  }, [needsRuntimeVerification, verification?.request, snapshot.id, readiness?.runtimeProfileSha256]);

  function recheck() {
    setReadiness(undefined); setCheckError(undefined); setScopeFeedback(''); setRetry(value => value + 1);
  }

  const probeScopePath = `/api/experiments/snapshots/${encodeURIComponent(snapshot.id)}/runtime-probe-scope`;

  async function downloadScope(template = false) {
    if (scopeBusy) return;
    setScopeBusy(true);
    setScopeFeedback('');
    try {
      const review = await api<unknown>(probeScopePath);
      // Scope fields are supplied by the operator on the signing host. No private material belongs here.
      const payload = template ? {
        review, probeId: requestId(), nodes: [{ name: '', uid: '' }],
        canary: { origin: '', ip: '', readyPath: '', stallPath: '' },
        archiveDirectory: '', reportDirectory: '', issuerKeyId: '', trustedKeys: {},
        cniNamespace: '', cniDaemonset: '', validUntil: null, expectedCurrentSha256: null,
      } : review;
      if (!mounted.current) return;
      const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: 'application/json' });
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = href;
      anchor.download = `${template ? 'operator-template' : 'probe-scope'}-${snapshot.id.slice(0, 8)}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(href), 1000);
      setScopeFeedback(template ? 'Complete the operator template on the signing host before use.' : 'Downloaded probe scope JSON.');
    } catch (reason) {
      if (mounted.current) {
        setScopeFeedback(reason instanceof Error ? reason.message : 'Could not download probe scope JSON.');
      }
    } finally {
      if (mounted.current) setScopeBusy(false);
    }
  }

  async function copyScopeUrl() {
    try {
      const fullUrl = typeof window !== 'undefined' ? `${window.location.origin}${probeScopePath}` : probeScopePath;
      await navigator.clipboard.writeText(fullUrl);
      if (!mounted.current) return;
      setCopiedScope(true);
      window.setTimeout(() => { if (mounted.current) setCopiedScope(false); }, 2000);
    } catch {
      if (mounted.current) setScopeFeedback(`Copy unavailable; use ${probeScopePath}`);
    }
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
    if ((needsResources && !resourceCheck) || !acknowledged || readiness?.gate !== 'READY' || (!repeatMode && readiness.existingRunId) || pending.current) return;
    pending.current = true;
    let phase: 'checking' | 'queuing' = 'checking';
    setStarting(true); setStartPhase(phase); setError('');
    try {
      const params = new URLSearchParams({ snapshotId: snapshot.id });
      if (repeatMode) params.set('repeat', 'true');
      const fresh = await api<StartReadiness>(`/api/experiments/runs/start-readiness?${params}`);
      if (!mounted.current) return;
      setReadiness(fresh);
      if (fresh.gate !== 'READY' || (!repeatMode && fresh.existingRunId)) {
        setAcknowledged(false);
        return;
      }
      phase = 'queuing';
      setStartPhase(phase);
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
      setReadiness({ ...fresh, existingRunId: run.id });
      router.push(`/experiments/monitor/?run=${encodeURIComponent(run.id)}`);
    } catch (reason) {
      if (!mounted.current) return;
      if (reason instanceof ApiError && [400, 409].includes(reason.status) && phase === 'checking') {
        setCheckError(reason);
        setReadiness(undefined);
        setAcknowledged(false);
        return;
      }
      setError(reason instanceof Error ? reason.message : 'The platform could not confirm the start. Retry this start request.');
      if (reason instanceof ApiError && (reason.status === 409 || reason.code === 'EXECUTION_UNAVAILABLE')) recheck();
    } finally { pending.current = false; setStarting(false); setStartPhase(null); }
  }

  const needsReview = checkError instanceof ApiError && [400, 409].includes(checkError.status) && checkError.code !== 'MODE_MISMATCH';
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

        {needsResources && (
          <Notice
            title={resourceCheck?.state === 'FRESH'
              ? 'Windowed target resource SLO collection ready'
              : 'Target resource metrics need attention for resource SLO'}
            tone={resourceCheck && resourceCheck.state !== 'FRESH' ? 'error' : 'info'}
          >
            {resourceCheck ? (
              <>
                <p>
                  Live preflight point check: <strong>{humanize(resourceCheck.state)}</strong>
                  {' · '}Scope:{' '}
                  <code>
                    {resourceCheck.namespace ?? snapshot.inputs.target.namespace} / {resourceCheck.deployment ?? snapshot.inputs.target.deployment} ({resourceCheck.container ?? snapshot.inputs.target.container})
                  </code>
                  {' · '}Source: {resourceCheck.source || 'Kubernetes Metrics API (PodMetrics)'}
                  {resourceCheck.sampleAt
                    ? <> · Oldest sample: {formatUtcDateTime(resourceCheck.sampleAt)}</>
                    : ' · No sample timestamp'}
                  {resourceCheck.checkedAt && <> · Checked: {formatUtcDateTime(resourceCheck.checkedAt)}</>}.
                  {resourceCheck.reason && <> {resourceCheck.reason}</>}
                </p>
                <p>
                  {resourceCheck.state === 'FRESH'
                    ? 'During the active run, LoadPilot samples owned target Pods via target-cluster PodMetrics and saves the authoritative MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW after warm-up. A single point sample never substitutes for a window maximum; insufficient window samples, staleness, or Deployment UID drift will still yield Insufficient data.'
                    : 'Windowed CPU/memory SLO evaluation requires fresh target-cluster PodMetrics samples across the post-warm-up measurement window. Without valid window samples, required resource SLO conditions will yield Insufficient data.'}
                </p>
                <div className={summary.actions}>
                  <Button variant="secondary" disabled={starting} onClick={recheck}>Recheck resources</Button>
                </div>
              </>
            ) : 'Checking PodMetrics access and sample freshness…'}
          </Notice>
        )}

        {checkError && (
          <Notice title={needsReview ? 'Fresh input review required' : 'Cannot check execution readiness'} tone="error">
            {needsReview && (
              <p>
                Pinned v{snapshot.inputs.scenario.script.version} · target r{snapshot.inputs.target.revision} <code>{snapshot.inputs.target.baseUrl}</code>
                <br />Current destination: {currentTarget ? <>r{currentTarget.revision} <code>{currentTarget.baseUrl}</code></> : 'Unverified'}
              </p>
            )}
            {checkError.message}{needsReview && ' Check the saved endpoint against the current service route. If it changed, approve a script for the new destination, save the draft and finalize a new revision.'}
          </Notice>
        )}

        {needsReview && (
          <div className={summary.actions}>
            <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/new/?draft=${encodeURIComponent(snapshot.inputs.draftId)}&clone=1`}>
              Clone and review current inputs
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
              : readiness.gate === 'INVALID_SCRIPT_POLICY' ? 'Approved script violates experiment execution bounds'
              : readiness.gate === 'INVALID_WORKER_BINDING' ? 'Execution cluster grant or destination binding needs attention'
              : readiness.runtimeEvidenceFailureKind === 'TRUST_CONFIG_INVALID' ? 'Runtime evidence trust configuration is invalid'
              : readiness.gate === 'RUNTIME_EVIDENCE_MISSING'
                ? (readiness.runtimeEvidenceFailureKind === 'VERIFICATION_IN_PROGRESS' ? 'Automatic runtime verification in progress'
                  : readiness.runtimeEvidenceFailureKind === 'EXPIRED' ? 'Signed runtime evidence expired'
                  : readiness.runtimeEvidenceFailureKind === 'VALIDITY_TOO_SHORT' ? 'Signed runtime evidence has too little validity remaining'
                  : readiness.runtimeEvidenceFailureKind === 'ACTIVE_EGRESS_POLICY' ? 'Active probe or unexpected egress policy in worker namespace'
                  : readiness.runtimeEvidenceFailureKind === 'RUNTIME_STATE_CHANGED' ? 'Cluster runtime state changed since signing'
                  : readiness.runtimeEvidenceFailureKind === 'RUNTIME_UNAVAILABLE' ? 'Cannot verify current cluster runtime state'
                  : readiness.runtimeEvidenceFailureKind === 'SIGNATURE_INVALID' ? 'Signed runtime evidence signature invalid'
                  : readiness.runtimeEvidenceFailureKind === 'POLICY_MISMATCH' ? 'Signed runtime evidence policy mismatch'
                  : 'Signed runtime evidence missing')
              : 'Runtime admission is unavailable'}
              tone={readiness.gate === 'INVALID_SCRIPT_POLICY' || readiness.gate === 'INVALID_WORKER_BINDING' || readiness.runtimeEvidenceFailureKind === 'TRUST_CONFIG_INVALID' ? 'error' : 'info'}>
              {readiness.message}
              {readiness.scriptFindings && readiness.scriptFindings.length > 0 && (
                <ul>
                  {readiness.scriptFindings.map((finding, index) => (
                    <li key={`${finding.code}-${finding.line}-${index}`}>
                      <code>{finding.code}</code> (line {finding.line}, col {finding.column}): {finding.message}
                    </li>
                  ))}
                </ul>
              )}
              {readiness.runtimeProfileSha256 && (
                <> Profile hash: <code>{readiness.runtimeProfileSha256.slice(0, 16)}</code>.</>
              )}
              {readiness.runtimeEvidenceValidUntil && (
                <> Receipt valid until: {formatUtcDateTime(readiness.runtimeEvidenceValidUntil)}.</>
              )}
              {readiness.runtimeRunBudgetDeadline && (
                <> Run budget deadline: {formatUtcDateTime(readiness.runtimeRunBudgetDeadline)}.</>
              )}
              {readiness.workerTokenExpiresAt && !/\bexpir(?:ed|es)\b/i.test(readiness.message) && (
                <> Worker token expires: {formatUtcDateTime(readiness.workerTokenExpiresAt)}.</>
              )}
            </Notice>
            {readiness.gate === 'INVALID_SCRIPT_POLICY' && (
              <div className={summary.actions}>
                <Link className={controls.button} href={`/scenarios/editor/?id=${encodeURIComponent(snapshot.inputs.scenario.script.scenarioId)}`}>
                  Edit and approve new script version <Icon name="arrow" width={14} height={14} />
                </Link>
                <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/new/?draft=${encodeURIComponent(snapshot.inputs.draftId)}&clone=1`}>
                  Clone draft to adjust experiment bounds
                </Link>
              </div>
            )}
            {readiness.gate === 'RUNTIME_EVIDENCE_MISSING' && (
              <>
                {verification?.enrolled && (() => {
                  const req = verification.request ?? null;
                  const presentation = verificationStatusPresentation(req, false);
                  const startRef = req?.claimedAt ?? req?.createdAt ?? null;
                  return (
                    <Notice
                      title={`Automatic signed runtime verification · ${presentation.label}`}
                      tone={presentation.tone === 'danger' ? 'error' : 'info'}
                    >
                      <p>
                        Worker <strong>{verification.workerDisplayName ?? verification.workerId}</strong>{' '}
                        (<code>{verification.workerId}</code> · {verification.workerOnline ? 'polling' : 'awaiting next poll'})
                        {verification.profileSha256 && (
                          <> · Profile <code>{verification.profileSha256.slice(0, 16)}</code></>
                        )}
                        {req && isVerificationActive(req) && (
                          <> · Elapsed <strong>{formatElapsedSince(startRef, elapsedNow)}</strong></>
                        )}
                        {req?.leaseExpiresAt && req.status === 'VERIFYING' && (
                          <> · Lease until {formatUtcDateTime(req.leaseExpiresAt)}</>
                        )}
                      </p>
                      {req?.status === 'QUEUED' && (
                        <p>Waiting for the enrolled worker to claim the verification lease (polls every ~30 s when the worker namespace is idle).</p>
                      )}
                      {req?.status === 'VERIFYING' && (
                        <p>The enrolled worker is running all 10 signed runtime probes locally on K3s. Readiness will refresh automatically once the signed receipt is validated; load tests will not start automatically.</p>
                      )}
                      {(() => {
                        const diagnosis = verificationFailureDiagnosis(req, verification.workerOnline);
                        if (!diagnosis) return null;
                        return (
                          <>
                            <p>
                              {diagnosis.phaseLabel && <><strong>Phase:</strong> {diagnosis.phaseLabel} · </>}
                              {diagnosis.summary}
                              {diagnosis.code && <> (<code>{diagnosis.code}</code>)</>}
                            </p>
                            <p>{diagnosis.guidance}</p>
                          </>
                        );
                      })()}
                      {verificationError && <p role="alert">{verificationError}</p>}
                      <div className={summary.actions}>
                        <Button
                          variant="secondary"
                          busy={verificationBusy}
                          disabled={verificationActive}
                          onClick={() => void triggerAutoVerification(false, true)}
                        >
                          <Icon name="refresh" width={14} height={14} />
                          {verificationActive
                            ? (req?.status === 'VERIFYING' ? 'Verifying worker…' : 'Verification queued…')
                            : req && (req.status === 'FAILED' || req.status === 'INTERRUPTED' || req.status === 'EXPIRED')
                              ? 'Retry automatic verification'
                              : 'Verify worker automatically'}
                        </Button>
                      </div>
                    </Notice>
                  );
                })()}
                <p className={summary.inlineNote}>
                  <strong>Recovery summary:</strong>{' '}
                  {readiness.runtimeEvidenceFailureKind === 'VERIFICATION_IN_PROGRESS'
                    ? 'An enrolled worker is currently probing the worker namespace. Wait for the active verification lease to finish, then readiness will update automatically.'
                    : readiness.runtimeEvidenceFailureKind === 'ACTIVE_EGRESS_POLICY'
                    ? 'Wait for any concurrent runtime-probe-tool probes in the worker namespace to finish and delete their temporary NetworkPolicy, then click Check again. No re-signing is needed if cluster state has not otherwise changed.'
                    : readiness.runtimeEvidenceFailureKind === 'RUNTIME_STATE_CHANGED'
                      ? 'Confirm no probes are active in the worker namespace. If nodes, CNI, or namespace policies changed, export the current scope and publish fresh signed probes.'
                      : readiness.runtimeEvidenceFailureKind === 'RUNTIME_UNAVAILABLE'
                        ? 'The platform could not read current Kubernetes runtime state. Verify the worker connection and cluster API reachability, then click Check again.'
                        : readiness.runtimeEvidenceFailureKind === 'VALIDITY_TOO_SHORT'
                          ? 'The current signed receipt has not expired yet, but its remaining validity ends before this run’s budget deadline. Export the current scope and publish fresh signed probes with a later validity window.'
                          : readiness.runtimeEvidenceFailureKind === 'SIGNATURE_INVALID'
                            ? 'Confirm the platform EXECUTION_RUNTIME_EVIDENCE_KEYS_JSON (or configured public key file) matches the Ed25519 issuer public key, then re-sign and publish a fresh receipt.'
                            : readiness.runtimeEvidenceFailureKind === 'POLICY_MISMATCH'
                              ? 'The cluster state, node set, or runtime policy changed since signing. Export a fresh scope and publish updated signed probes.'
                              : readiness.runtimeEvidenceFailureKind === 'EXPIRED'
                                ? 'The previous signed receipt has passed its expiry time. Export the current scope and publish a fresh receipt.'
                                : 'Publish a signed runtime probe receipt for this execution profile before starting.'}
                </p>
                <div className={summary.actions}>
                  <Button variant="secondary" busy={scopeBusy} onClick={() => void downloadScope()}>
                    <Icon name="download" width={14} height={14} />{scopeBusy ? 'Downloading scope…' : 'Download probe scope JSON'}
                  </Button>
                  <Button variant="secondary" disabled={scopeBusy} onClick={() => void downloadScope(true)}>
                    Download operator template
                  </Button>
                  <Button variant="secondary" onClick={() => void copyScopeUrl()}>
                    {copiedScope ? 'Copied scope URL' : 'Copy scope URL'}
                  </Button>
                </div>
                {scopeFeedback && <p className={summary.inlineNote} role="status">{scopeFeedback}</p>}
                <details className={summary.disclosure} open={!verification?.enrolled}>
                  <summary>Manual operator procedure: sign, apply, publish, and clean up probes</summary>
                  <ol>
                    <li>
                      Download the operator template for{' '}
                      <code>{probeScopePath}</code> (profile{' '}
                      <code>{readiness.runtimeProfileSha256 ? readiness.runtimeProfileSha256.slice(0, 16) : 'current'}</code>).
                    </li>
                    <li>
                      The operator template includes a fresh probe ID and the exact <code>review</code> object.
                      On the signing host, keep both unchanged and fill in verified nodes and canary, archive and report directories,
                      trusted public keys, issuer ID, CNI identity, validity deadline and current receipt hash.
                      Keep the private connection file and signing key on that host.
                    </li>
                    <li>
                      Run <code>runtime-probe-tool begin</code> and <code>prepare</code> with the scope, private connection file and key. For each node and phase, review and apply the generated probe
                      manifests to the worker cluster and wait for each node probe Pod to complete.
                    </li>
                    <li>
                      Run <code>runtime-probe-tool capture</code> over a low-latency route to the cluster API (required for the
                      signed clock-skew check), verify per-node pass status, and delete/clean up the temporary probe manifests.
                    </li>
                    <li>
                      Run <code>runtime-probe-tool publish</code> with the same scope, connection and key. Verify the signed receipt (
                      <code>{readiness.runtimeProfileSha256 ? `${readiness.runtimeProfileSha256}.json` : '<profile>.json'}</code>
                      ) in <code>EXECUTION_RUNTIME_EVIDENCE_DIRECTORY</code> on the LoadPilot host (signed with a key trusted in{' '}
                      <code>EXECUTION_RUNTIME_EVIDENCE_KEYS_JSON</code> or the configured public key file), then click <strong>Check again</strong>.
                    </li>
                  </ol>
                </details>
              </>
            )}
            <div className={summary.actions}>
              <Link className={`${controls.button} ${controls.secondary}`} href={`/targets/detail/?id=${encodeURIComponent(snapshot.inputs.target.id)}&screen=settings`}>
                {readiness.gate === 'WORKER_CONNECTION_NOT_READY' ? 'Renew worker credential' : 'Manage worker credential'}{' '}
                <Icon name="arrow" width={14} height={14} />
              </Link>
            </div>
          </>
        )}

        {(readiness?.gate === 'WORKER_CONNECTION_NOT_READY' || readiness?.workerTokenExpiringSoon) && (
          <WorkerRenewal key={snapshot.id} target={snapshot.inputs.target} onRenewed={() => {
            setAcknowledged(false);
            recheck();
          }} />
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
                {readiness.runtimeRunBudgetDeadline && (
                  <> · Run budget deadline {formatUtcDateTime(readiness.runtimeRunBudgetDeadline)}</>
                )}
                {readiness.runtimeEvidenceVerifiedNodes != null && readiness.runtimeEvidenceVerifiedNodes > 0 && (
                  <> · Verified across {readiness.runtimeEvidenceVerifiedNodes} node{readiness.runtimeEvidenceVerifiedNodes === 1 ? '' : 's'}</>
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
              <Button busy={starting} disabled={!acknowledged || (needsResources && !resourceCheck)} onClick={() => void start()}>
                {starting ? (startPhase === 'checking' ? 'Checking readiness…' : 'Queuing start…') : error ? 'Retry start' : repeatMode ? 'Start repeat run' : 'Start experiment'}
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

type AdaptiveReadiness = {
  gate: StartReadiness['gate'];
  message: string;
  existingSessionId: string | null;
  initialProposedRate: number | null;
  minimumRate: number;
  maximumRate: number;
  precision: number;
  maximumRuns: number;
  totalBudgetSeconds: number;
  workerState?: string | null;
  workerTokenExpiresAt?: string | null;
  workerTokenExpiringSoon?: boolean;
  failureKind?: string | null;
  scriptFindings?: ScriptFinding[] | null;
};

function StartAdaptiveExperiment({ snapshot }: { snapshot: Snapshot }) {
  const router = useRouter();
  const [readiness, setReadiness] = useState<AdaptiveReadiness>();
  const [checkError, setCheckError] = useState<ApiError | Error>();
  const [retry, setRetry] = useState(0);
  const [acknowledged, setAcknowledged] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void api<AdaptiveReadiness>(`/api/experiments/adaptive/readiness?snapshotId=${encodeURIComponent(snapshot.id)}`, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setReadiness(value); })
      .catch(reason => { if (!controller.signal.aborted) setCheckError(reason); });
    return () => controller.abort();
  }, [snapshot.id, retry]);

  function recheck() {
    setReadiness(undefined); setCheckError(undefined); setError(''); setRetry(v => v + 1);
  }

  async function startAdaptive() {
    if (starting || !acknowledged || readiness?.gate !== 'READY') return;
    setStarting(true);
    setError('');
    try {
      const created = await mutate<{ summary: { id: string } }>('/api/experiments/adaptive', 'POST', {
        snapshotId: snapshot.id,
        startExecution: true,
      });
      router.push(`/experiments/monitor/?adaptive=${encodeURIComponent(created.summary.id)}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not start adaptive capacity session.');
    } finally {
      setStarting(false);
    }
  }

  const startReady = readiness?.gate === 'READY';
  const staleInput = checkError instanceof ApiError && checkError.status === 409;

  return (
    <section className={summary.section} aria-labelledby="start-adaptive-title">
      <div className={summary.sectionHead}>
        <div className={summary.sectionTitleRow}>
          <Icon name="activity" width={16} height={16} />
          <h2 id="start-adaptive-title">Adaptive capacity readiness</h2>
          <StatusBadge tone={!readiness && !checkError ? 'neutral' : startReady ? 'success' : checkError ? 'danger' : 'warning'}>
            {!readiness && !checkError ? 'Checking readiness' : startReady ? 'Ready to start adaptive search' : staleInput ? 'Fresh review required' : 'Action needed'}
          </StatusBadge>
        </div>
        {!startReady && (
          <Button variant="secondary" onClick={recheck}>
            <Icon name="refresh" width={14} height={14} />Check again
          </Button>
        )}
      </div>

      <div className={summary.sectionBody}>
        {!readiness && !checkError && <p role="status">Checking adaptive capacity bounds, script policy, and worker readiness…</p>}
        {checkError && (
          <Notice title={staleInput ? 'Fresh input review required' : 'Cannot check adaptive readiness'} tone="error">
            {checkError.message}
          </Notice>
        )}
        {readiness && (
          <SummaryRows rows={[
            ['Load range', `${readiness.minimumRate}–${readiness.maximumRate} iter/s (step ${readiness.precision} iter/s)`],
            ['Initial proposed trial', readiness.initialProposedRate != null ? `${readiness.initialProposedRate} iter/s` : '—'],
            ['Trial & time budget', `Up to ${readiness.maximumRuns} trials · ${readiness.totalBudgetSeconds} s total budget`],
          ]} />
        )}
        {readiness && !startReady && (
          <>
            <Notice title={readiness.gate === 'INVALID_SCRIPT_POLICY' ? 'Approved script violates experiment execution bounds'
              : readiness.gate === 'WORKER_CONNECTION_NOT_READY' ? 'Worker connection needs attention'
              : readiness.gate === 'MONITOR_DISABLED' ? 'Execution monitoring is disabled'
              : 'Adaptive execution blocked'} tone="error">
              {readiness.message}
              {readiness.scriptFindings && readiness.scriptFindings.length > 0 && (
                <ul>
                  {readiness.scriptFindings.map((f, i) => (
                    <li key={`${f.code}-${f.line}-${i}`}>
                      <code>{f.code}</code> (line {f.line}): {f.message}
                    </li>
                  ))}
                </ul>
              )}
            </Notice>
            {readiness.gate === 'INVALID_SCRIPT_POLICY' && (
              <div className={summary.actions}>
                <Link className={controls.button} href={`/scenarios/editor/?id=${encodeURIComponent(snapshot.inputs.scenario.script.scenarioId)}`}>
                  Edit and approve new script version <Icon name="arrow" width={14} height={14} />
                </Link>
              </div>
            )}
          </>
        )}
        {readiness?.existingSessionId && (
          <div className={summary.actions}>
            <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/monitor/?adaptive=${encodeURIComponent(readiness.existingSessionId)}`}>
              Open latest adaptive session <Icon name="arrow" width={14} height={14} />
            </Link>
          </div>
        )}
        {startReady && (
          <>
            <p className={summary.inlineNote}>{readiness.message}</p>
            <label className={summary.acknowledge}>
              <input type="checkbox" disabled={starting} checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />
              <span>Authorize bounded adaptive steady-load trials on this service within the finalized rate, attempt, and time budgets.</span>
            </label>
            {error && <Notice title="Could not start adaptive session" tone="error">{error}</Notice>}
            <div className={summary.actions}>
              <Button busy={starting} disabled={!acknowledged} onClick={() => void startAdaptive()}>
                Start adaptive session
              </Button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}

type OptimizationReadiness = {
  ready: boolean;
  gate: string;
  message: string;
  targetId: string;
  namespace: string;
  deployment: string;
  container: string;
  workloadUid: string | null;
  currentReplicas: number | null;
  currentCpuMillicores: number | null;
  currentMemoryRequest: string | null;
  currentMemoryLimit: string | null;
  requiredLoadRate: number | null;
  mutationGrantConfigured: boolean;
};

function OptimizationPreflightSection({ snapshot }: { snapshot: Snapshot }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [readiness, setReadiness] = useState<OptimizationReadiness>();
  const [error, setError] = useState('');
  const [minCpu, setMinCpu] = useState('250');
  const [maxCpu, setMaxCpu] = useState('1000');
  const [cpuStep, setCpuStep] = useState('250');
  const [minReplicas, setMinReplicas] = useState('1');
  const [maxReplicas, setMaxReplicas] = useState('3');
  const [maxCandidates, setMaxCandidates] = useState('5');
  const [authorized, setAuthorized] = useState(false);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void api<OptimizationReadiness>(`/api/experiments/optimizations/readiness?snapshotId=${encodeURIComponent(snapshot.id)}`, { signal: controller.signal })
      .then(res => { if (!controller.signal.aborted) { setReadiness(res); setError(''); } })
      .catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Cannot check optimization readiness.'); });
    return () => controller.abort();
  }, [open, snapshot.id]);

  async function startOptimization() {
    if (starting || !readiness?.ready || !readiness.workloadUid || !authorized) return;
    setStarting(true);
    setError('');
    try {
      const created = await mutate<{ summary: { id: string } }>('/api/experiments/optimizations', 'POST', {
        snapshotId: snapshot.id,
        authorizedDeploymentUid: readiness.workloadUid,
        authorizedContainer: readiness.container,
        mutationAuthorized: true,
        policy: {
          minCpuMillicores: Number(minCpu),
          maxCpuMillicores: Number(maxCpu),
          cpuStepMillicores: Number(cpuStep),
          minReplicas: Number(minReplicas),
          maxReplicas: Number(maxReplicas),
          replicaStep: 1,
          requiredLoadRate: readiness.requiredLoadRate ?? snapshot.inputs.measurementRate ?? 5,
          cpuPolicy: 'COUPLED_REQUEST_AND_LIMIT',
          sidecarAccounting: 'TARGET_CONTAINER_ONLY',
          fixedSidecarCpuMillicores: 0,
          objective: 'MIN_TOTAL_ALLOCATED_CPU_MILLICORES',
          tieBreakOrder: 'FEWER_REPLICAS_THEN_LOWER_P95_THEN_STABLE_ID',
          maximumCandidates: Number(maxCandidates),
          stagnationLimit: 3,
        },
      });
      router.push(`/experiments/monitor/?optimization=${encodeURIComponent(created.summary.id)}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not start optimization session.');
    } finally {
      setStarting(false);
    }
  }

  return (
    <section className={summary.section} aria-labelledby="optimization-preflight-title">
      <div className={summary.sectionHead}>
        <div className={summary.sectionTitleRow}>
          <Icon name="sliders" width={16} height={16} />
          <h2 id="optimization-preflight-title">CPU &amp; replica optimization</h2>
        </div>
        <Button variant="secondary" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {open ? 'Hide optimization' : 'Plan CPU/replica optimization'}
        </Button>
      </div>
      {open && (
        <div className={summary.sectionBody}>
          {!readiness && !error && <p role="status">Checking target workload identity and mutation authorization…</p>}
          {error && <Notice title="Optimization unavailable" tone="error">{error}</Notice>}
          {readiness && (
            <>
              <SummaryRows rows={[
                ['Target workload', `${readiness.namespace} / ${readiness.deployment} (${readiness.container})`],
                ['Deployment UID', readiness.workloadUid ?? 'Unavailable'],
                ['Current allocation', readiness.currentReplicas != null && readiness.currentCpuMillicores != null ? `${readiness.currentReplicas}× ${readiness.currentCpuMillicores} mCPU (memory fixed)` : 'Unavailable'],
                ['Common required load', readiness.requiredLoadRate != null ? `${readiness.requiredLoadRate} iter/s` : '—'],
                ['Target mutation grant', readiness.mutationGrantConfigured ? 'Configured (scoped)' : 'Not configured (read-only inspection only)'],
              ]} />
              {!readiness.ready && (
                <Notice title={readiness.gate === 'MUTATION_GRANT_REQUIRED' ? 'Target-cluster mutation grant required' : 'Optimization preflight blocked'}>
                  {readiness.message}
                </Notice>
              )}
              {readiness.ready && (
                <>
                  <div className={styles.grid}>
                    <label>Min CPU (mCPU)<input type="number" min={50} max={16000} value={minCpu} onChange={e => setMinCpu(e.target.value)} /></label>
                    <label>Max CPU (mCPU)<input type="number" min={50} max={16000} value={maxCpu} onChange={e => setMaxCpu(e.target.value)} /></label>
                    <label>CPU step (mCPU)<input type="number" min={50} max={4000} value={cpuStep} onChange={e => setCpuStep(e.target.value)} /></label>
                    <label>Min replicas<input type="number" min={1} max={50} value={minReplicas} onChange={e => setMinReplicas(e.target.value)} /></label>
                    <label>Max replicas<input type="number" min={1} max={50} value={maxReplicas} onChange={e => setMaxReplicas(e.target.value)} /></label>
                    <label>Max candidates<input type="number" min={1} max={30} value={maxCandidates} onChange={e => setMaxCandidates(e.target.value)} /></label>
                  </div>
                  <label className={summary.acknowledge}>
                    <input type="checkbox" disabled={starting} checked={authorized} onChange={e => setAuthorized(e.target.checked)} />
                    <span>
                      Authorize bounded CPU and replica mutations on Deployment UID <code>{readiness.workloadUid}</code> container <code>{readiness.container}</code> (memory fixed; automatic restoration on every exit).
                    </span>
                  </label>
                  <div className={summary.actions}>
                    <Button busy={starting} disabled={!authorized} onClick={() => void startOptimization()}>
                      Start CPU &amp; replica optimization
                    </Button>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      )}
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
          {snapshot.inputs.mode === 'ADAPTIVE_LOAD' ? (
            <StartAdaptiveExperiment key={`${snapshot.id}:${snapshot.sha256}:adaptive`} snapshot={snapshot} />
          ) : (
            <>
              <StartExperiment key={`${snapshot.id}:${snapshot.sha256}:${repeatRequested ? 'repeat' : 'single'}`} snapshot={snapshot} initialRepeat={repeatRequested} />
              {snapshot.inputs.sloPolicy && <OptimizationPreflightSection snapshot={snapshot} />}
            </>
          )}
          <InputDetails {...snapshot} />
        </>
      )}
    </section>
  </>;
}
