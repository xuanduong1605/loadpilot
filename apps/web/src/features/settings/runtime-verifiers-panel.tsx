'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { StatusBadge } from '../../components/console-ui';
import { Button, Notice, TextField } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import { api, ApiError, mutate } from '../../lib/api';
import { formatUtcDateTime } from '../../lib/format';
import type { ConnectionPolicy } from '../targets/connection-types';
import {
  credentialTransportEligibility,
  SECURE_TRANSPORT_REJECTION_MESSAGE,
} from '../targets/transport-eligibility';
import styles from './settings-workspace.module.css';
import { formatAge, validateEnrollment, verifierState, type EnrollmentField, type VerifierState } from './verifier-status';

interface RuntimeVerifierWorker {
  workerId: string;
  displayName: string;
  runnerNamespace: string;
  projectNamespace: string | null;
  targetIds: string[];
  issuerKeyId: string;
  publicKeySpkiB64: string;
  verifierSha256: string;
  enabled: boolean;
  version: number;
  lastSeenAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

interface EnrolledResult {
  worker: RuntimeVerifierWorker;
  bearerToken: string;
}

interface Props {
  secure: boolean;
  policy: ConnectionPolicy | null;
  defaultProjectNamespace?: string;
}

type ActionKind = 'remove' | 'rotate' | 'disable';

const STATE_BADGE: Record<VerifierState, { tone: 'success' | 'warning' | 'neutral'; label: string }> = {
  online: { tone: 'success', label: 'Online' },
  offline: { tone: 'warning', label: 'Offline' },
  never: { tone: 'warning', label: 'Not connected yet' },
  disabled: { tone: 'neutral', label: 'Disabled' },
};

const CONFIRM: Record<ActionKind, { title: (name: string) => string; body: string; action: string }> = {
  remove: {
    title: name => `Remove “${name}”?`,
    body: 'Active polling credentials and automatic runtime verification for this worker will stop immediately.',
    action: 'Confirm remove',
  },
  rotate: {
    title: name => `Rotate bearer token for “${name}”?`,
    body: 'The current bearer token stops working immediately when rotated. You will need to update the worker host with the newly issued token.',
    action: 'Confirm rotate token',
  },
  disable: {
    title: name => `Disable “${name}”?`,
    body: 'Automatic runtime verification by this worker stops until you enable it again.',
    action: 'Confirm disable',
  },
};

const REFRESH_INTERVAL_MS = 60_000;

export function RuntimeVerifiersPanel({ secure, policy, defaultProjectNamespace = '' }: Props) {
  const [workers, setWorkers] = useState<RuntimeVerifierWorker[]>([]);
  const [loading, setLoading] = useState(true);
  const [checkedAt, setCheckedAt] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [issuedToken, setIssuedToken] = useState<{ worker: RuntimeVerifierWorker; token: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmingDismiss, setConfirmingDismiss] = useState(false);
  const [pendingAction, setPendingAction] = useState<{ kind: ActionKind; worker: RuntimeVerifierWorker } | null>(null);

  const [workerId, setWorkerId] = useState('worker-one');
  const [displayName, setDisplayName] = useState('K3s Runtime Verifier');
  const [runnerNamespace, setRunnerNamespace] = useState('loadpilot-worker');
  // Follows the selected project until the operator types their own value.
  const [projectNamespaceEdit, setProjectNamespaceEdit] = useState<string | null>(null);
  const [issuerKeyId, setIssuerKeyId] = useState('worker-one-runtime-v1');
  const [publicKeySpkiB64, setPublicKeySpkiB64] = useState('');
  const [verifierSha256, setVerifierSha256] = useState('');
  const [checkedFields, setCheckedFields] = useState<ReadonlySet<EnrollmentField>>(new Set());

  const projectNamespace = projectNamespaceEdit ?? defaultProjectNamespace;
  const fieldErrors = validateEnrollment({
    workerId, displayName, runnerNamespace, projectNamespace, issuerKeyId, verifierSha256, publicKeySpkiB64,
  });
  const transport = credentialTransportEligibility(secure, policy?.secureTransport);
  const canWrite = policy !== null && transport.canWriteCredentials;

  const requestRef = useRef(0);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const tokenRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const focusAfterRef = useRef<'token' | 'title' | 'trigger' | null>(null);

  const refresh = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    try {
      const list = await api<RuntimeVerifierWorker[]>('/api/integrations/runtime-verifiers');
      if (request !== requestRef.current) return;
      setWorkers(list);
      setCheckedAt(Date.now());
      setLoadError('');
    } catch (reason) {
      if (request !== requestRef.current) return;
      setLoadError(reason instanceof Error ? reason.message : 'Could not load enrolled runtime verifiers.');
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, REFRESH_INTERVAL_MS);
    const requests = requestRef;
    return () => { window.clearInterval(timer); requests.current++; };
  }, [refresh]);

  useEffect(() => {
    if (pendingAction) confirmRef.current?.focus();
  }, [pendingAction]);

  // Buttons are disabled while busy, so focus moves only once the action has settled.
  useEffect(() => {
    if (busy || !focusAfterRef.current) return;
    const next = focusAfterRef.current;
    focusAfterRef.current = null;
    (next === 'token' ? tokenRef : next === 'title' ? titleRef : triggerRef).current?.focus();
  }, [busy, issuedToken, pendingAction, confirmingDismiss]);

  function showToken(result: EnrolledResult) {
    setIssuedToken({ worker: result.worker, token: result.bearerToken });
    setCopied(false);
    setConfirmingDismiss(false);
    focusAfterRef.current = 'token';
  }

  function dismissToken() {
    if (!copied && !confirmingDismiss) {
      setConfirmingDismiss(true);
      return;
    }
    focusAfterRef.current = 'title';
    setIssuedToken(null);
    setConfirmingDismiss(false);
  }

  function askToConfirm(kind: ActionKind, worker: RuntimeVerifierWorker, trigger: HTMLButtonElement) {
    triggerRef.current = trigger;
    setPendingAction({ kind, worker });
  }

  function cancelAction() {
    focusAfterRef.current = 'trigger';
    setPendingAction(null);
  }

  // Errors appear on submit, not on blur: an error inserted on blur moves the submit button mid-click.
  function fieldProps(field: EnrollmentField) {
    return {
      required: true,
      error: checkedFields.has(field) ? fieldErrors[field] : undefined,
    };
  }

  async function enroll(event: React.FormEvent) {
    event.preventDefault();
    if (!canWrite || busy) return;
    const invalid = Object.keys(fieldErrors) as EnrollmentField[];
    if (invalid.length > 0) {
      setCheckedFields(new Set(invalid));
      const inputs = (event.currentTarget as HTMLFormElement).querySelectorAll<HTMLInputElement>('input[name]');
      [...inputs].find(input => invalid.includes(input.name as EnrollmentField))?.focus();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await mutate<EnrolledResult>('/api/integrations/runtime-verifiers', 'POST', {
        workerId: workerId.trim(),
        displayName: displayName.trim(),
        runnerNamespace: runnerNamespace.trim(),
        projectNamespace: projectNamespace.trim(),
        targetIds: [],
        issuerKeyId: issuerKeyId.trim(),
        publicKeySpkiB64: publicKeySpkiB64.trim(),
        verifierSha256: verifierSha256.trim().toLowerCase(),
      });
      showToken(result);
      setPublicKeySpkiB64('');
      setCheckedFields(new Set());
      setShowForm(false);
      await refresh();
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === 'SECURE_TRANSPORT_REQUIRED') {
        setError(SECURE_TRANSPORT_REJECTION_MESSAGE);
      } else {
        setError(reason instanceof Error ? reason.message : 'Could not enroll runtime verifier.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function rotateToken(id: string) {
    if (!canWrite || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await mutate<EnrolledResult>(
        `/api/integrations/runtime-verifiers/${encodeURIComponent(id)}/rotate-token`,
        'POST',
      );
      showToken(result);
      setPendingAction(null);
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not rotate worker bearer token.');
    } finally {
      setBusy(false);
    }
  }

  async function toggleEnabled(worker: RuntimeVerifierWorker) {
    if (!canWrite || busy) return;
    setBusy(true);
    setError('');
    try {
      await mutate<RuntimeVerifierWorker>(
        `/api/integrations/runtime-verifiers/${encodeURIComponent(worker.workerId)}`,
        'PUT',
        {
          displayName: worker.displayName,
          runnerNamespace: worker.runnerNamespace,
          projectNamespace: worker.projectNamespace ?? '',
          targetIds: worker.targetIds,
          issuerKeyId: worker.issuerKeyId,
          publicKeySpkiB64: worker.publicKeySpkiB64,
          verifierSha256: worker.verifierSha256,
          enabled: !worker.enabled,
        },
      );
      if (worker.enabled) focusAfterRef.current = 'trigger';
      setPendingAction(null);
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not update runtime verifier.');
    } finally {
      setBusy(false);
    }
  }

  async function removeWorker(id: string) {
    if (!canWrite || busy) return;
    setBusy(true);
    setError('');
    try {
      await mutate(`/api/integrations/runtime-verifiers/${encodeURIComponent(id)}`, 'DELETE');
      if (issuedToken?.worker.workerId === id) setIssuedToken(null);
      focusAfterRef.current = 'title';
      setPendingAction(null);
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not remove runtime verifier.');
    } finally {
      setBusy(false);
    }
  }

  async function copyToken(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setConfirmingDismiss(false);
    } catch {
      setError('Clipboard copy unavailable; copy the token directly from the box.');
    }
  }

  function runPendingAction() {
    if (!pendingAction) return;
    const { kind, worker } = pendingAction;
    if (kind === 'remove') void removeWorker(worker.workerId);
    else if (kind === 'rotate') void rotateToken(worker.workerId);
    else void toggleEnabled(worker);
  }

  const online = workers.filter(worker => verifierState(worker, checkedAt) === 'online').length;
  const enabled = workers.filter(worker => worker.enabled).length;

  return (
    <section className={styles.card} aria-labelledby="runtime-verifiers-title">
      <div className={styles.cardHead}>
        <div className={styles.cardTitleRow}>
          <Icon name="shield" width={16} height={16} />
          <h2 id="runtime-verifiers-title" ref={titleRef} tabIndex={-1}>Automatic runtime verifiers</h2>
          {workers.length > 0 && (
            <StatusBadge tone={enabled === 0 ? 'neutral' : online === enabled ? 'success' : 'warning'}>
              {`${online} online · ${workers.length} enrolled`}
            </StatusBadge>
          )}
        </div>
        <Button
          variant="secondary"
          disabled={!canWrite}
          aria-expanded={showForm}
          onClick={() => setShowForm(open => !open)}
        >
          {showForm ? 'Cancel' : <><Icon name="plus" width={14} height={14} />Enroll worker</>}
        </Button>
      </div>

      <div className={styles.rowList}>
        {!transport.canWriteCredentials && (
          <div className={styles.verifierNoticeWrap}>
            <Notice title="Secure transport required for verifier enrollment" tone="warning">
              {transport.warningMessage}
            </Notice>
          </div>
        )}

        {loadError && (
          <div className={styles.verifierNoticeWrap}>
            <Notice title="Could not load verifiers" tone="error">
              <p>{loadError}{workers.length > 0 ? ' The list below may be out of date.' : ''}</p>
              <div className={styles.statusActions}>
                <Button variant="secondary" busy={loading} onClick={() => void refresh()}>Try again</Button>
              </div>
            </Notice>
          </div>
        )}

        {error && (
          <div className={styles.verifierNoticeWrap}>
            <Notice title="Verifier update failed" tone="error">{error}</Notice>
          </div>
        )}

        {issuedToken && (
          <div ref={tokenRef} tabIndex={-1} role="region" aria-label="New bearer token" className={styles.verifierNoticeWrap}>
            <Notice title={`New bearer token issued for ${issuedToken.worker.displayName}`} tone="info">
              <p>
                Copy and store this token on your worker host now. Previous tokens for this worker are no longer valid, and this value will not be shown again.
              </p>
              <div className={styles.tokenRow}>
                <code className={styles.tokenCode}>{issuedToken.token}</code>
                <Button onClick={() => void copyToken(issuedToken.token)}>
                  {copied ? 'Copied' : 'Copy token'}
                </Button>
                {!confirmingDismiss && <Button variant="secondary" onClick={dismissToken}>Dismiss</Button>}
              </div>
              {confirmingDismiss && (
                <div className={styles.statusActions} role="alert">
                  <strong>You have not copied this token. It cannot be shown again.</strong>
                  <Button variant="secondary" autoFocus onClick={() => { focusAfterRef.current = 'token'; setConfirmingDismiss(false); }}>Keep token</Button>
                  <Button variant="danger" onClick={dismissToken}>Dismiss without copying</Button>
                </div>
              )}
              <details>
                <summary>Example worker configuration JSON</summary>
                <pre>{JSON.stringify({
                  backendOrigin: typeof window !== 'undefined' ? window.location.origin : 'https://controller.example.com',
                  workerId: issuedToken.worker.workerId,
                  issuerKeyId: issuedToken.worker.issuerKeyId,
                  verifierSha256: issuedToken.worker.verifierSha256,
                  grants: [{ targetId: '<target-uuid>', connectionRevision: 1, baseUrl: '<reviewed-base-url>', destinationIp: '<pinned-ip>' }],
                }, null, 2)}</pre>
              </details>
            </Notice>
          </div>
        )}

        {showForm && (
          <form onSubmit={enroll} noValidate className={styles.verifierForm}>
            <fieldset className={styles.verifierGroup}>
              <legend>Worker identity &amp; scope</legend>
              <div className={styles.verifierGrid}>
                <TextField id="rv-worker-id" name="workerId" label="Worker ID" value={workerId} onChange={e => setWorkerId(e.target.value)} hint="Must match workerId in the worker configuration." {...fieldProps('workerId')} />
                <TextField id="rv-display-name" name="displayName" label="Display name" value={displayName} onChange={e => setDisplayName(e.target.value)} {...fieldProps('displayName')} />
                <TextField id="rv-runner-ns" name="runnerNamespace" label="Runner namespace" value={runnerNamespace} onChange={e => setRunnerNamespace(e.target.value)} {...fieldProps('runnerNamespace')} />
                <TextField id="rv-project-ns" name="projectNamespace" label="Authorized project namespace" value={projectNamespace} onChange={e => setProjectNamespaceEdit(e.target.value)} placeholder="demo" {...fieldProps('projectNamespace')} />
              </div>
            </fieldset>
            <fieldset className={styles.verifierGroup}>
              <legend>Signing key &amp; approved artifact</legend>
              <div className={styles.verifierGrid}>
                <TextField id="rv-key-id" name="issuerKeyId" label="Issuer key ID" value={issuerKeyId} onChange={e => setIssuerKeyId(e.target.value)} hint="Must match issuerKeyId in the worker configuration." {...fieldProps('issuerKeyId')} />
                <TextField id="rv-sha256" name="verifierSha256" label="Approved verifier JAR SHA-256" value={verifierSha256} onChange={e => setVerifierSha256(e.target.value)} hint="64 hex characters. Checksum of the verifier JAR on the worker host." {...fieldProps('verifierSha256')} />
              </div>
              <TextField id="rv-pubkey" name="publicKeySpkiB64" label="Ed25519 public key (Base64 X.509 SPKI)" value={publicKeySpkiB64} onChange={e => setPublicKeySpkiB64(e.target.value)} placeholder="MCowBQYDK2VwAyEA…" {...fieldProps('publicKeySpkiB64')} />
            </fieldset>
            <div className={styles.statusActions}>
              <Button type="submit" busy={busy} disabled={!canWrite}>
                Enroll and issue bearer token
              </Button>
            </div>
          </form>
        )}

        {loading && workers.length === 0 && <p className={styles.verifierEmpty} role="status">Loading enrolled verifiers…</p>}

        {!loading && !loadError && workers.length === 0 && !showForm && (
          <p className={styles.verifierEmpty}>No automatic runtime verifier workers enrolled yet. Manual verification remains available.</p>
        )}

        {workers.map(worker => {
          const confirming = pendingAction?.worker.workerId === worker.workerId ? pendingAction : null;
          const state = verifierState(worker, checkedAt);
          return (
            <div key={worker.workerId} className={styles.verifierItem}>
              <div className={styles.verifierRow}>
                <div className={styles.nameLine}>
                  <strong>{worker.displayName}</strong>
                  <StatusBadge tone={STATE_BADGE[state].tone}>{STATE_BADGE[state].label}</StatusBadge>
                </div>
                <div className={styles.statusActions}>
                  <Button
                    variant="secondary"
                    disabled={!canWrite || busy}
                    aria-label={`Rotate token for ${worker.displayName}`}
                    onClick={event => askToConfirm('rotate', worker, event.currentTarget)}
                  >
                    Rotate token
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={!canWrite || busy}
                    aria-label={`${worker.enabled ? 'Disable' : 'Enable'} ${worker.displayName}`}
                    onClick={event => (worker.enabled ? askToConfirm('disable', worker, event.currentTarget) : void toggleEnabled(worker))}
                  >
                    {worker.enabled ? 'Disable' : 'Enable'}
                  </Button>
                  <Button
                    variant="danger"
                    disabled={!canWrite || busy}
                    aria-label={`Remove ${worker.displayName}`}
                    onClick={event => askToConfirm('remove', worker, event.currentTarget)}
                  >
                    Remove
                  </Button>
                </div>
                <small className={styles.verifierMeta}>
                  Namespace: <code>{worker.runnerNamespace}</code> · Scope:{' '}
                  {worker.targetIds.length > 0
                    ? `${worker.targetIds.length} ${worker.targetIds.length === 1 ? 'service' : 'services'}`
                    : `project ${worker.projectNamespace ?? 'none'}`}
                  {worker.lastSeenAt ? ` · Last check-in ${formatAge(worker.lastSeenAt, checkedAt)} (${formatUtcDateTime(worker.lastSeenAt)})` : ' · No check-in yet'}
                </small>
              </div>

              {confirming && (
                <div
                  ref={confirmRef}
                  tabIndex={-1}
                  className={styles.confirmStrip}
                  role="region"
                  aria-label={`Confirm ${confirming.kind} for ${worker.displayName}`}
                  onKeyDown={event => { if (event.key === 'Escape' && !busy) cancelAction(); }}
                >
                  <Notice title={CONFIRM[confirming.kind].title(worker.displayName)} tone={confirming.kind === 'remove' ? 'error' : 'warning'}>
                    <p>{CONFIRM[confirming.kind].body}</p>
                    <div className={styles.statusActions}>
                      <Button variant="secondary" disabled={busy} onClick={cancelAction}>Cancel</Button>
                      <Button variant={confirming.kind === 'remove' ? 'danger' : 'primary'} busy={busy} onClick={runPendingAction}>
                        {CONFIRM[confirming.kind].action}
                      </Button>
                    </div>
                  </Notice>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
