'use client';

import dynamic from 'next/dynamic';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { ApiError, api, mutate } from '../../lib/api';
import { formatLoadUnit, formatUtcDateTime, humanize, UUID_PATTERN } from '../../lib/format';
import { requestId } from '../../lib/request-id';
import { cleanUserMessage } from '../../lib/user-errors';
import { Button, Notice, SelectField } from '../../components/form-controls';
import { PageHeading } from '../../components/console-ui';
import { HelpTip } from '../../components/help-tip';
import { Skeleton } from '../../components/skeleton';
import controls from '../../components/form-controls.module.css';
import type { ConnectionPolicy, ConnectionView } from '../targets/connection-types';
import type { Target } from '../targets/types';

const ExecutionCredentialForm = dynamic(
  () => import('../targets/execution-credential-form').then(mod => mod.ExecutionCredentialForm),
  { ssr: false },
);
import styles from './settings.module.css';
import type { LoadProfile } from './load-profile';
import type { SloPolicy } from './slo-policy';
import { LoadSummary, SloSummary, SummaryRows } from './experiment-summary';
import { SEARCH_METHODS, sweepTrialRange, type SearchMethod } from './adaptive-format';
import { resolveExperimentName, useExperimentNames } from './experiment-names';
import {
  formatElapsedSince,
  isVerificationActive,
  isVerifiedForSnapshotProfile,
  shouldAutoTriggerVerification,
  verificationFailureDiagnosis,
  type SnapshotRuntimeVerificationStatus,
} from './runtime-verification';
import { setupLabel } from './restoration';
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
    }).catch(() => { if (!signal.aborted) setError('Cannot load the worker settings.'); });
    return () => controller.abort();
  }, [target.id]);
  if (!details) return <p role="status">{error || 'Loading worker'}</p>;
  const worker = details.connection.worker;
  if (!worker?.namespace || worker.inherited || worker.legacy) return <p>Change this worker in the service settings.</p>;
  return <ExecutionCredentialForm renewalOnly target={target} connection={details.connection}
    secureTransport={details.policy.secureTransport} encryptionAvailable={details.policy.encryptionAvailable}
    autoRenewalEnabled={details.policy.workerTokenAutoRenewal}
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
        setVerificationError(reason instanceof Error ? reason.message : 'Cannot check the worker.');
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
      setScopeFeedback(template ? 'Template downloaded.' : 'Check file downloaded.');
    } catch (reason) {
      if (mounted.current) {
        setScopeFeedback(reason instanceof Error ? reason.message : 'Cannot download the file.');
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
      if (mounted.current) setScopeFeedback(`Cannot copy. The URL is ${probeScopePath}`);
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
        throw new Error('Loadpilot cannot confirm the run. Try to start again.');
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
      setError(reason instanceof Error ? reason.message : 'Loadpilot cannot confirm the run. Try to start again.');
      if (reason instanceof ApiError && (reason.status === 409 || reason.code === 'EXECUTION_UNAVAILABLE')) recheck();
    } finally { pending.current = false; setStarting(false); setStartPhase(null); }
  }

  const needsReview = checkError instanceof ApiError && [400, 409].includes(checkError.status) && checkError.code !== 'MODE_MISMATCH';
  const startReady = readiness?.gate === 'READY' && (repeatMode || !readiness.existingRunId);
  const autoVerifierControlsRetry = readiness?.gate === 'RUNTIME_EVIDENCE_MISSING'
    && (repeatMode || !readiness.existingRunId)
    && Boolean(verification?.enrolled);
  const headingRepeatsButton = startReady || (!readiness && !checkError);

  return (
    <section className={summary.section} aria-labelledby="start-experiment-title">
      <div className={headingRepeatsButton ? summary.srOnly : summary.sectionHead}>
        <div className={summary.sectionTitleRow}>
          <h2 id="start-experiment-title">{!repeatMode && readiness?.existingRunId ? 'This experiment has run' : repeatMode ? 'Run again' : 'Start experiment'}</h2>
        </div>
        {((checkError && !needsReview) || (readiness && !startReady && !readiness.existingRunId && !autoVerifierControlsRetry)) && (
          <Button variant="secondary" onClick={recheck}>
            Check again
          </Button>
        )}
      </div>

      <div className={summary.sectionBody}>
        {!readiness && !checkError && <p className={summary.inlineNote} role="status">Checking whether this can start</p>}

        {needsResources && (
          resourceCheck?.state !== 'FRESH' && (readiness || resourceCheck) && (
            <Notice
              title="CPU and memory metrics are missing"
              tone={resourceCheck ? 'warning' : 'info'}
            >
              {resourceCheck ? (
                <>
                  <p>
                    {cleanUserMessage(
                      resourceCheck.reason,
                      'Without them, the CPU and memory SLO will be Insufficient data.',
                    )}
                  </p>
                  <div className={summary.actions}>
                    <Button variant="secondary" disabled={starting} onClick={recheck}>Check metrics again</Button>
                  </div>
                </>
              ) : 'Checking metrics'}
            </Notice>
          )
        )}

        {checkError && (
          <Notice title={needsReview ? 'The service changed' : 'Cannot check this experiment'} tone="error">
            {needsReview && (
              <p>
                Saved URL: <code>{snapshot.inputs.target.baseUrl}</code>
                <br />Current URL: {currentTarget ? <code>{currentTarget.baseUrl}</code> : 'Unavailable'}
              </p>
            )}
            <p>
              {cleanUserMessage(checkError.message, 'Try again.')}
              {needsReview && ' Copy the experiment to use the new settings.'}
            </p>
          </Notice>
        )}

        {needsReview && (
          <div className={summary.actions}>
            <Link className={controls.button} href={`/experiments/new/?draft=${encodeURIComponent(snapshot.inputs.draftId)}&clone=1`}>
              Copy experiment
            </Link>
          </div>
        )}

        {!repeatMode && readiness?.existingRunId && (
          <div className={summary.actions}>
            <Link className={controls.button} href={`/experiments/monitor/?run=${encodeURIComponent(readiness.existingRunId)}`}>
              Open run
            </Link>
            <Button variant="secondary" onClick={enterRepeatMode}>
              Run again
            </Button>
            <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/new/?draft=${encodeURIComponent(snapshot.inputs.draftId)}&clone=1`}>
              Copy experiment
            </Link>
          </div>
        )}

        {readiness && (repeatMode || !readiness.existingRunId) && !startReady && (() => {
          const isRuntimeGate = readiness.gate === 'RUNTIME_EVIDENCE_MISSING';
          const hasAutoVerifier = isRuntimeGate && Boolean(verification?.enrolled);
          const req = verification?.request ?? null;
          const workerLabel = verification?.workerDisplayName || 'the worker';
          const diagnosis = hasAutoVerifier ? verificationFailureDiagnosis(req, Boolean(verification?.workerOnline)) : null;
          const startRef = req?.claimedAt ?? req?.createdAt ?? null;

          const gateTitle = readiness.gate === 'MONITOR_DISABLED'
            ? 'Runs are turned off'
            : readiness.gate === 'WORKER_CONNECTION_NOT_READY'
              ? 'Worker connection needs attention'
              : readiness.gate === 'INVALID_SCRIPT_POLICY'
                ? 'Script exceeds experiment limits'
                : readiness.gate === 'INVALID_WORKER_BINDING'
                  ? 'Worker needs attention'
                  : readiness.runtimeEvidenceFailureKind === 'TRUST_CONFIG_INVALID'
                    ? 'Worker check is not set up'
                    : isRuntimeGate
                      ? (readiness.runtimeEvidenceFailureKind === 'VERIFICATION_IN_PROGRESS' ? 'Checking the worker'
                        : readiness.runtimeEvidenceFailureKind === 'EXPIRED' ? 'The worker check expired'
                        : readiness.runtimeEvidenceFailureKind === 'VALIDITY_TOO_SHORT' ? 'The worker check expires too soon'
                        : readiness.runtimeEvidenceFailureKind === 'ACTIVE_EGRESS_POLICY' ? 'Another worker check is in progress'
                        : readiness.runtimeEvidenceFailureKind === 'RUNTIME_STATE_CHANGED' ? 'The cluster changed'
                        : readiness.runtimeEvidenceFailureKind === 'RUNTIME_UNAVAILABLE' ? 'Cannot reach the worker'
                        : readiness.runtimeEvidenceFailureKind === 'SIGNATURE_INVALID' ? 'The worker check is not trusted'
                        : readiness.runtimeEvidenceFailureKind === 'POLICY_MISMATCH' ? 'The cluster settings changed'
                        : 'Check the worker first')
                      : 'This cannot start yet';

          const manualExplanation = readiness.runtimeEvidenceFailureKind === 'VERIFICATION_IN_PROGRESS'
            ? 'Wait for the check to finish, then check again.'
            : readiness.runtimeEvidenceFailureKind === 'ACTIVE_EGRESS_POLICY'
              ? 'Wait for the other check to finish, then check again.'
              : readiness.runtimeEvidenceFailureKind === 'RUNTIME_STATE_CHANGED'
                ? 'Check the worker again.'
                : readiness.runtimeEvidenceFailureKind === 'RUNTIME_UNAVAILABLE'
                  ? 'Check the worker connection, then check again.'
                  : readiness.runtimeEvidenceFailureKind === 'VALIDITY_TOO_SHORT'
                    ? `The check expires${readiness.runtimeEvidenceValidUntil ? ` at ${formatUtcDateTime(readiness.runtimeEvidenceValidUntil)}` : ' soon'}, before this run can finish${readiness.runtimeRunBudgetDeadline ? ` (${formatUtcDateTime(readiness.runtimeRunBudgetDeadline)})` : ''}. Check the worker again.`
                    : readiness.runtimeEvidenceFailureKind === 'EXPIRED'
                      ? `It expired${readiness.runtimeEvidenceValidUntil ? ` on ${formatUtcDateTime(readiness.runtimeEvidenceValidUntil)}` : ''}. Check the worker again.`
                      : readiness.runtimeEvidenceFailureKind === 'SIGNATURE_INVALID'
                        ? 'Its signature does not match the trusted key. Correct the key, then check the worker again.'
                        : readiness.runtimeEvidenceFailureKind === 'POLICY_MISMATCH'
                          ? 'Check the worker again.'
                          : cleanUserMessage(readiness.message, 'Check the worker before you start.');

          const autoNoticeTitle = verificationActive
            ? 'Checking the worker'
            : diagnosis
              ? (req?.status === 'EXPIRED' ? 'The worker check timed out' : 'The worker check failed')
              : gateTitle;

          const autoNoticeTone: 'info' | 'warning' | 'error' = verificationActive
            ? 'info'
            : diagnosis
              ? 'error'
              : 'warning';

          const nonAutoTone: 'info' | 'warning' | 'error' = readiness.gate === 'INVALID_SCRIPT_POLICY'
            || readiness.gate === 'INVALID_WORKER_BINDING'
            || readiness.gate === 'WORKER_CONNECTION_NOT_READY'
            || readiness.runtimeEvidenceFailureKind === 'TRUST_CONFIG_INVALID'
            ? 'error'
            : 'warning';

          return (
            <>
              {hasAutoVerifier ? (
                <>
                  <Notice title={autoNoticeTitle} tone={autoNoticeTone}>
                    {verificationActive ? (
                      <p>
                        {req?.status === 'VERIFYING'
                          ? `${workerLabel} has been checking for ${formatElapsedSince(startRef, elapsedNow)}.`
                          : `Waiting for ${workerLabel} for ${formatElapsedSince(startRef, elapsedNow)}.`}
                      </p>
                    ) : diagnosis ? (
                      <>
                        {verification?.workerOnline === false && <p>{workerLabel} is offline.</p>}
                        <p>
                          {diagnosis.phaseLabel ? <><strong>{diagnosis.phaseLabel}:</strong> {cleanUserMessage(diagnosis.summary)}</> : cleanUserMessage(diagnosis.summary)}
                        </p>
                        <p>{diagnosis.guidance}</p>
                      </>
                    ) : (
                      <p>{manualExplanation}</p>
                    )}
                    {verificationError && <p role="alert">{cleanUserMessage(verificationError)}</p>}
                  </Notice>
                  <div className={summary.actions}>
                    <Button
                      variant={verificationActive ? 'secondary' : 'primary'}
                      busy={verificationBusy}
                      disabled={verificationActive}
                      onClick={() => void triggerAutoVerification(false, true)}
                    >

                      {verificationActive
                        ? 'Checking worker'
                        : diagnosis
                          ? 'Check worker again'
                          : 'Check worker'}
                    </Button>
                    <Link className={`${controls.button} ${controls.secondary}`} href={`/targets/detail/?id=${encodeURIComponent(snapshot.inputs.target.id)}&screen=settings`}>
                      Edit worker
                    </Link>
                  </div>
                </>
              ) : (
                <>
                  <Notice title={gateTitle} tone={nonAutoTone}>
                    <p>{isRuntimeGate ? manualExplanation : cleanUserMessage(readiness.message)}</p>
                    {readiness.scriptFindings && readiness.scriptFindings.length > 0 && (
                      <ul>
                        {readiness.scriptFindings.map((finding, index) => (
                          <li key={`${finding.code}-${finding.line}-${index}`}>
                            <strong>Line {finding.line}:</strong> {cleanUserMessage(finding.message)}
                          </li>
                        ))}
                      </ul>
                    )}
                    {readiness.workerTokenExpiresAt && !/\bexpir(?:ed|es)\b/i.test(readiness.message) && (
                      <p>Worker token expires {formatUtcDateTime(readiness.workerTokenExpiresAt)}.</p>
                    )}
                  </Notice>
                  <div className={summary.actions}>
                    {readiness.gate === 'INVALID_SCRIPT_POLICY' && (
                      <>
                        <Link className={controls.button} href={`/scenarios/editor/?id=${encodeURIComponent(snapshot.inputs.scenario.script.scenarioId)}`}>
                          Edit script
                        </Link>
                        <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/new/?draft=${encodeURIComponent(snapshot.inputs.draftId)}&clone=1`}>
                          Copy experiment to change limits
                        </Link>
                      </>
                    )}
                    {readiness.gate !== 'INVALID_SCRIPT_POLICY' && (
                      <Link className={`${controls.button} ${controls.secondary}`} href={`/targets/detail/?id=${encodeURIComponent(snapshot.inputs.target.id)}&screen=settings`}>
                        {readiness.gate === 'WORKER_CONNECTION_NOT_READY' ? 'Renew worker token' : 'Edit worker'}
                      </Link>
                    )}
                  </div>
                </>
              )}

              {isRuntimeGate && (
                <details className={summary.disclosure} open={!hasAutoVerifier}>
                  <summary>{'Check the worker by hand'}</summary>
                  <div className={`${summary.actions} ${summary.disclosureActions}`}>
                    <Button variant="secondary" busy={scopeBusy} onClick={() => void downloadScope()}>
                      {'Download check file'}
                    </Button>
                    <Button variant="secondary" disabled={scopeBusy} onClick={() => void downloadScope(true)}>
                      Download template
                    </Button>
                    <Button variant="secondary" onClick={() => void copyScopeUrl()}>
                      {copiedScope ? 'Copied' : 'Copy file URL'}
                    </Button>
                  </div>
                  {scopeFeedback && <p className={summary.inlineNote} role="status">{scopeFeedback}</p>}
                  <ol>
                    <li>Download the template to your signing host. Do not change its <code>review</code> part.</li>
                    <li>Fill in the nodes, test address, folders and signing key.</li>
                    <li>Run the probe tool.</li>
                    <li>Copy the signed receipt to the Loadpilot server, then choose <strong>Check again</strong>.</li>
                  </ol>
                </details>
              )}
            </>
          );
        })()}

        {(readiness?.gate === 'WORKER_CONNECTION_NOT_READY' || readiness?.workerTokenExpiringSoon) && (
          <WorkerRenewal key={snapshot.id} target={snapshot.inputs.target} onRenewed={() => {
            setAcknowledged(false);
            recheck();
          }} />
        )}

        {startReady && (
          <>
            {readiness?.workerTokenExpiringSoon && readiness.workerTokenExpiresAt && (
              <Notice title="Worker token expires soon" tone="warning">
                It expires {formatUtcDateTime(readiness.workerTokenExpiresAt)}.{' '}
                <Link href={`/targets/detail/?id=${encodeURIComponent(snapshot.inputs.target.id)}&screen=settings`}>
                  Renew worker token
                </Link>
              </Notice>
            )}
            {error && <Notice title="The run may not have started" tone="error">{error}</Notice>}
            <div className={summary.startRow}>
              <label className={summary.acknowledge}>
                <input type="checkbox" checked={acknowledged} disabled={starting} onChange={event => setAcknowledged(event.target.checked)} />
                <span>I approve this load test on {snapshot.inputs.target.name}</span>
              </label>
              <Button busy={starting} disabled={!acknowledged || (needsResources && !resourceCheck)} onClick={() => void start()}>
                {starting ? (startPhase === 'checking' ? 'Checking' : 'Starting') : error ? 'Try to start again' : repeatMode ? 'Run again' : 'Start experiment'}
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
        throughputEmpty={sloPolicy ? undefined : 'Not recorded'}
        resources={sloPolicy?.resourceConditions}
        resourceEmpty={sloPolicy?.resourceConditions == null ? 'Not recorded' : undefined}
      />

      <LoadSummary profile={loadProfile} duration={durationSeconds} warmup={warmupSeconds} rows={[
        ['Test mode', inputs.mode === 'SINGLE_RUN' ? 'Single run' : 'Load search'],
        ...(loadProfile ? [
          ['Load shape', humanize(loadProfile.shape)],
          ...(loadProfile.startRate === null ? [] : [[loadProfile.shape === 'STEADY' ? 'Rate' : 'Starting rate', `${loadProfile.startRate} ${unit}`]]),
        ] as [string, string][] : []),
        ...(inputs.mode === 'ADAPTIVE_LOAD' ? [['Load range', `${settings.minimumRate} to ${settings.maximumRate} ${unit}`] as [string, string]] : []),
        ...(inputs.measurementRate !== undefined && inputs.measurementRate !== loadProfile?.startRate ? [['Measured rate', `${inputs.measurementRate} ${unit}`] as [string, string]] : []),
        ['Duration', `${durationSeconds} s`],
        ...(Number.isFinite(measurementSeconds) && Number.isFinite(warmupSeconds)
          ? [['Measured', `${warmupSeconds} to ${warmupSeconds + measurementSeconds} s`] as [string, string]]
          : []),
      ]} />

      <section className={summary.section} aria-label="Service and script">
        <div className={summary.sectionHead}>
          <div className={summary.sectionTitleRow}>
            <h3>Service and script</h3>
          </div>
        </div>
        <div className={summary.sectionBody}>
          <SummaryRows rows={[
            ['Service', target.name],
            ['Service URL', <code>{target.baseUrl}</code>],
            ['Deployment', <code>{target.deployment}</code>],
            ['Script', `${scenario.script.name}, version ${scenario.script.version}`],
          ]} />
        </div>
      </section>

      <details className={summary.more}>
        <summary>Limits</summary>
        <div className={summary.moreBody}>
          <SummaryRows rows={[
            ['Repetitions per load', settings.repetitions],
            ['Max runs', settings.maximumRuns],
            ['Total time budget', `${settings.totalBudgetSeconds} s`],
            ...(executionBounds ? [
              ...(inputs.mode === 'ADAPTIVE_LOAD' ? [['Search precision', `${executionBounds.precisionIterationsPerSecond} ${unit}`] as [string, string]] : []),
              ['Starting virtual users', executionBounds.preAllocatedVUs],
              ['Max virtual users', executionBounds.maximumVUs],
              ['Worker CPU limit', `${executionBounds.generatorCpuMillicores} mCPU`],
              ['Worker memory limit', `${executionBounds.generatorMemoryMiB} MiB`],
              ['Request timeout', `${executionBounds.requestTimeoutMs} ms`],
              ['Worker start timeout', `${executionBounds.startupTimeoutSeconds} s`],
              ['Stop timeout', `${executionBounds.gracefulStopSeconds} s`],
              ['Max attempts per run', executionBounds.maximumAttemptsPerRun],
              ['Max time per attempt', `${inputs.maximumAttemptSeconds} s`],
              ['Max attempts per load', inputs.reservedAttemptsPerLoad],
            ] as [string, ReactNode][] : []),
          ]} />
        </div>
      </details>

      <details className={summary.more}>
        <summary>Script source</summary>
        <div className={summary.moreBody}>
          <SummaryRows rows={[
            ['Approved by', scenario.approvedBy],
            ['Approved', formatUtcDateTime(scenario.approvedAt)],
            ['Script SHA-256', <code>{scenario.script.sha256}</code>],
            ['Snapshot SHA-256', <code>{sha256}</code>],
          ]} />
          <pre className={styles.source}>{scenario.script.source}</pre>
        </div>
      </details>

      {(!loadProfile || !executionBounds || !sloPolicy) && (
        <Notice title="Some settings were not recorded" tone="warning">
          Copy the experiment to set them.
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

  useEffect(() => {
    setPreview(undefined);
    setError('');
    if (dirty || !draft.scenarioId) return;
    let active = true;
    const controller = new AbortController();
    setBusy(true);
    onBusyChange(true);
    void api<Preview>(`/api/experiments/drafts/${draft.id}/review`, { signal: controller.signal })
      .then(value => {
        if (!active) return;
        if (value.inputs.draftRevision !== draft.revision) {
          throw new Error('The draft changed. Reload the page.');
        }
        setPreview(value);
      })
      .catch(reason => {
        if (active && !controller.signal.aborted) {
          setError(reason instanceof Error ? reason.message : 'Cannot check the draft.');
        }
      })
      .finally(() => {
        if (active) {
          setBusy(false);
          onBusyChange(false);
        }
      });
    return () => { active = false; controller.abort(); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.id, draft.revision, draft.scenarioId, dirty]);

  useEffect(() => { onPreviewChange?.(Boolean(preview)); }, [preview, onPreviewChange]);

  async function refreshReview() {
    setBusy(true); onBusyChange(true); setError(''); setPreview(undefined);
    try {
      const value = await api<Preview>(`/api/experiments/drafts/${draft.id}/review`);
      if (value.inputs.draftRevision !== draft.revision) throw new Error('The draft changed. Reload the page.');
      setPreview(value);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Cannot check the draft.'); }
    finally { setBusy(false); onBusyChange(false); }
  }

  async function finalize() {
    if (!preview || dirty) return;
    setBusy(true); onBusyChange(true); setError('');
    try {
      const value = await mutate<Snapshot>(`/api/experiments/drafts/${draft.id}/finalize`, 'POST', {
        revision: preview.inputs.draftRevision,
        reviewHash: preview.sha256,
        acknowledged: true,
      });
      onFinalized(value.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Cannot create snapshot.');
      if (reason instanceof ApiError && reason.status === 409) setPreview(undefined);
    } finally { setBusy(false); onBusyChange(false); }
  }

  return (
    <section className={summary.section} aria-labelledby="review-inputs-title">
      <div className={summary.sectionHead}>
        <div className={summary.sectionTitleRow}>
          <h2 id="review-inputs-title">Create snapshot</h2>
          <HelpTip label="Create snapshot">A snapshot locks these settings, so runs can be compared. You start the test on the next page.</HelpTip>
        </div>
        {!dirty && draft.scenarioId && (
          <Button variant="secondary" busy={busy && !preview} disabled={busy} onClick={() => void refreshReview()}>
            Refresh
          </Button>
        )}
      </div>
      <div className={summary.sectionBody}>
        {dirty && (
          <p className={summary.inlineNote} role="status">
            Save the draft first.
          </p>
        )}
        {!dirty && !draft.scenarioId && (
          <p className={summary.inlineNote} role="status">
            Choose an approved script and save the draft first.
          </p>
        )}
        {busy && !preview && !dirty && draft.scenarioId && (
          <p className={summary.inlineNote} role="status">Checking the draft</p>
        )}
        {error && <Notice title="Cannot create a snapshot yet" tone="error">{error}</Notice>}
        {preview && (
          <>
            <InputDetails {...preview} />
            <div className={summary.actions}>
              <Button busy={busy} disabled={dirty} onClick={() => void finalize()}>
                Create snapshot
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
  const [method, setMethod] = useState<SearchMethod>('ADAPTIVE');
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
        method,
      });
      router.push(`/experiments/monitor/?adaptive=${encodeURIComponent(created.summary.id)}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Cannot start the load search.');
    } finally {
      setStarting(false);
    }
  }

  const startReady = readiness?.gate === 'READY';
  const staleInput = checkError instanceof ApiError && checkError.status === 409;
  const repetitions = snapshot.inputs.settings.repetitions;
  const sweepTrials = readiness ? sweepTrialRange(readiness.minimumRate, readiness.maximumRate, readiness.precision, repetitions) : null;

  return (
    <section className={summary.section} aria-labelledby="start-adaptive-title">
      <div className={summary.sectionHead}>
        <div className={summary.sectionTitleRow}>
          <h2 id="start-adaptive-title">Start load search</h2>
        </div>
        {(readiness || checkError) && !startReady && (
          <Button variant="secondary" onClick={recheck}>
            Check again
          </Button>
        )}
      </div>

      <div className={summary.sectionBody}>
        {!readiness && !checkError && <p role="status">Checking whether this can start</p>}
        {checkError && (
          <Notice title={staleInput ? 'The service changed' : 'Cannot check this experiment'} tone="error">
            {checkError.message}
          </Notice>
        )}
        {readiness && !startReady && (
          <>
            <Notice title={readiness.gate === 'INVALID_SCRIPT_POLICY' ? 'Script exceeds experiment limits'
              : readiness.gate === 'WORKER_CONNECTION_NOT_READY' ? 'Worker connection needs attention'
              : readiness.gate === 'MONITOR_DISABLED' ? 'Runs are turned off'
              : 'This cannot start yet'} tone="error">
              <p>{cleanUserMessage(readiness.message)}</p>
              {readiness.scriptFindings && readiness.scriptFindings.length > 0 && (
                <ul>
                  {readiness.scriptFindings.map((f, i) => (
                    <li key={`${f.code}-${f.line}-${i}`}>
                      <strong>Line {f.line}:</strong> {cleanUserMessage(f.message)}
                    </li>
                  ))}
                </ul>
              )}
            </Notice>
            {readiness.gate === 'INVALID_SCRIPT_POLICY' && (
              <div className={summary.actions}>
                <Link className={controls.button} href={`/scenarios/editor/?id=${encodeURIComponent(snapshot.inputs.scenario.script.scenarioId)}`}>
                  Edit script
                </Link>
              </div>
            )}
          </>
        )}
        {readiness?.existingSessionId && (
          <div className={summary.actions}>
            <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/monitor/?adaptive=${encodeURIComponent(readiness.existingSessionId)}`}>
              Open latest search
            </Link>
          </div>
        )}
        {startReady && (
          <>
            <SelectField id="search-method" label="Search method" value={method} disabled={starting} onChange={event => setMethod(event.target.value as SearchMethod)}>
              {Object.entries(SEARCH_METHODS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </SelectField>
            {method === 'FULL_SWEEP' && sweepTrials && sweepTrials.least > readiness.maximumRuns && (
              <Notice title="Not enough runs for a full sweep" tone="warning">
                It needs {sweepTrials.least} to {sweepTrials.most} runs and the limit is {readiness.maximumRuns}.
              </Notice>
            )}
            <label className={summary.acknowledge}>
              <input type="checkbox" disabled={starting} checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />
              <span>I approve up to {readiness.maximumRuns} load tests on {snapshot.inputs.target.name}, up to {readiness.maximumRate} iter/s</span>
            </label>
            {error && <Notice title="The search did not start" tone="error">{error}</Notice>}
            <div className={summary.actions}>
              <Button busy={starting} disabled={!acknowledged} onClick={() => void startAdaptive()}>
                {method === 'ADAPTIVE' ? 'Start search' : 'Start full sweep'}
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
  const [timeLimit, setTimeLimit] = useState('120');
  const [method, setMethod] = useState<'SEARCH' | 'FULL_GRID'>('SEARCH');
  const [authorized, setAuthorized] = useState(false);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void api<OptimizationReadiness>(`/api/experiments/optimizations/readiness?snapshotId=${encodeURIComponent(snapshot.id)}`, { signal: controller.signal })
      .then(res => { if (!controller.signal.aborted) { setReadiness(res); setError(''); } })
      .catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Cannot check this service.'); });
    return () => controller.abort();
  }, [open, snapshot.id]);

  const steps = (low: string, high: string, step: number) => Math.max(0, Math.floor((Number(high) - Number(low)) / step) + 1);
  const gridSetups = Number(cpuStep) > 0 ? steps(minCpu, maxCpu, Number(cpuStep)) * steps(minReplicas, maxReplicas, 1) : 0;
  const gridTooLarge = method === 'FULL_GRID' && gridSetups > 12;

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
        timeBudgetSeconds: Math.round(Number(timeLimit) * 60),
        method,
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
      setError(reason instanceof Error ? reason.message : 'Cannot start the search.');
    } finally {
      setStarting(false);
    }
  }

  return (
    <section className={summary.section} aria-labelledby="optimization-preflight-title">
      <div className={summary.sectionHead}>
        <div className={summary.sectionTitleRow}>
          <h2 id="optimization-preflight-title">Find the best CPU and replicas</h2>
        </div>
        <Button variant="secondary" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {open ? 'Close' : 'Set up search'}
        </Button>
      </div>
      {open && (
        <div className={summary.sectionBody}>
          {!readiness && !error && <p role="status">Checking whether this can start</p>}
          {error && <Notice title="Cannot search" tone="error">{error}</Notice>}
          {readiness && (
            <>
              <SummaryRows rows={[
                ['Deployment', <code key="deployment">{readiness.deployment}</code>],
                ['Current setup', readiness.currentReplicas != null && readiness.currentCpuMillicores != null ? setupLabel(readiness.currentReplicas, readiness.currentCpuMillicores) : 'Unavailable'],
                ['Required load', readiness.requiredLoadRate != null ? `${readiness.requiredLoadRate} iter/s` : 'Unavailable'],
              ]} />
              {!readiness.ready && (
                <Notice title={readiness.gate === 'MUTATION_GRANT_REQUIRED' ? 'Permission to change CPU and replicas is needed' : 'This cannot start yet'} tone="warning">
                  {cleanUserMessage(readiness.message)}
                </Notice>
              )}
              {readiness.ready && (
                <>
                  <SelectField id="opt-method" label="Method" value={method} disabled={starting} onChange={event => setMethod(event.target.value as 'SEARCH' | 'FULL_GRID')}>
                    <option value="SEARCH">Search (fewer tests)</option>
                    <option value="FULL_GRID">Full grid (every setup)</option>
                  </SelectField>
                  <div className={styles.boundFields3}>
                    <div className={controls.field}>
                      <label htmlFor="opt-min-cpu">Min CPU (mCPU)</label>
                      <input id="opt-min-cpu" className={controls.input} type="number" min={50} max={16000} value={minCpu} onChange={e => setMinCpu(e.target.value)} />
                    </div>
                    <div className={controls.field}>
                      <label htmlFor="opt-max-cpu">Max CPU (mCPU)</label>
                      <input id="opt-max-cpu" className={controls.input} type="number" min={50} max={16000} value={maxCpu} onChange={e => setMaxCpu(e.target.value)} />
                    </div>
                    <div className={controls.field}>
                      <label htmlFor="opt-cpu-step">CPU step (mCPU)</label>
                      <input id="opt-cpu-step" className={controls.input} type="number" min={50} max={4000} value={cpuStep} onChange={e => setCpuStep(e.target.value)} />
                    </div>
                    <div className={controls.field}>
                      <label htmlFor="opt-min-replicas">Min replicas</label>
                      <input id="opt-min-replicas" className={controls.input} type="number" min={1} max={50} value={minReplicas} onChange={e => setMinReplicas(e.target.value)} />
                    </div>
                    <div className={controls.field}>
                      <label htmlFor="opt-max-replicas">Max replicas</label>
                      <input id="opt-max-replicas" className={controls.input} type="number" min={1} max={50} value={maxReplicas} onChange={e => setMaxReplicas(e.target.value)} />
                    </div>
                    {method === 'SEARCH' && <div className={controls.field}>
                      <label htmlFor="opt-max-candidates">Max setups</label>
                      <input id="opt-max-candidates" className={controls.input} type="number" min={2} max={30} value={maxCandidates} onChange={e => setMaxCandidates(e.target.value)} />
                    </div>}
                    <div className={controls.field}>
                      <label htmlFor="opt-time-limit">Time limit (minutes)</label>
                      <input id="opt-time-limit" className={controls.input} type="number" min={1} max={1440} value={timeLimit} onChange={e => setTimeLimit(e.target.value)} />
                    </div>
                  </div>
                  {method === 'FULL_GRID' && <p role="status">{gridSetups} setups. {gridTooLarge && 'A full grid can test up to 12. Narrow the bounds or use a larger CPU step.'}</p>}
                  <label className={summary.acknowledge}>
                    <input type="checkbox" disabled={starting} checked={authorized} onChange={e => setAuthorized(e.target.checked)} />
                    <span>
                      I approve changing the CPU and replicas of <strong>{readiness.namespace}/{readiness.deployment}</strong> during this search
                    </span>
                  </label>
                  <p className={summary.inlineNote}>Memory does not change. The original settings are restored at the end, and no other test can use the service until then.</p>
                  <div className={summary.actions}>
                    <Button busy={starting} disabled={!authorized || gridTooLarge} onClick={() => void startOptimization()}>
                      {method === 'FULL_GRID' ? 'Start full grid' : 'Start search'}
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
    : 'Snapshot';

  return <>
    <PageHeading
      title={title}
      breadcrumbs={[
        { label: 'Experiments', href: '/experiments/' },
        { label: 'Snapshots', href: '/experiments/review/' },
      ]}
      actions={snapshot && (
        <>
          <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/new/?draft=${encodeURIComponent(snapshot.inputs.draftId)}&clone=1`}>
            Copy experiment
          </Link>
          <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/new/?draft=${encodeURIComponent(snapshot.inputs.draftId)}`}>
            Edit draft
          </Link>
        </>
      )}
    />
    <section className={summary.stack} aria-label="Snapshot">
      {!snapshot && !error && <Skeleton label="Loading snapshot" rows={3} height={150} />}
      {error && (
        <>
          <Notice title="Cannot load snapshot" tone="error">{error}</Notice>
          <div><Button variant="secondary" onClick={() => setRetry(value => value + 1)}>Try again</Button></div>
        </>
      )}
      {snapshot?.id === id && (
        <>
          {snapshot.inputs.mode === 'ADAPTIVE_LOAD' ? (
            <>
              <StartAdaptiveExperiment key={`${snapshot.id}:${snapshot.sha256}:adaptive`} snapshot={snapshot} />
              <InputDetails {...snapshot} />
            </>
          ) : (
            <>
              <StartExperiment key={`${snapshot.id}:${snapshot.sha256}:${repeatRequested ? 'repeat' : 'single'}`} snapshot={snapshot} initialRepeat={repeatRequested} />
              <InputDetails {...snapshot} />
              {snapshot.inputs.sloPolicy && <OptimizationPreflightSection snapshot={snapshot} />}
            </>
          )}
        </>
      )}
    </section>
  </>;
}
