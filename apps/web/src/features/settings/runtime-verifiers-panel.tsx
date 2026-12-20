'use client';

import { useEffect, useState } from 'react';
import { StatusBadge } from '../../components/console-ui';
import { Button, Notice } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import controls from '../../components/form-controls.module.css';
import { api, ApiError, mutate } from '../../lib/api';
import { formatUtcDateTime } from '../../lib/format';
import type { ConnectionPolicy } from '../targets/connection-types';
import {
  credentialTransportEligibility,
  SECURE_TRANSPORT_REJECTION_MESSAGE,
} from '../targets/transport-eligibility';
import styles from './settings-workspace.module.css';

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

export function RuntimeVerifiersPanel({ secure, policy, defaultProjectNamespace = '' }: Props) {
  const [workers, setWorkers] = useState<RuntimeVerifierWorker[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [issuedToken, setIssuedToken] = useState<{ worker: RuntimeVerifierWorker; token: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [pendingAction, setPendingAction] = useState<{ kind: 'remove' | 'rotate'; worker: RuntimeVerifierWorker } | null>(null);

  const [workerId, setWorkerId] = useState('worker-one');
  const [displayName, setDisplayName] = useState('K3s Runtime Verifier');
  const [runnerNamespace, setRunnerNamespace] = useState('loadpilot-worker');
  const [projectNamespace, setProjectNamespace] = useState(defaultProjectNamespace);
  const [issuerKeyId, setIssuerKeyId] = useState('worker-one-runtime-v1');
  const [publicKeySpkiB64, setPublicKeySpkiB64] = useState('');
  const [verifierSha256, setVerifierSha256] = useState('');

  const transport = credentialTransportEligibility(secure, policy?.secureTransport);

  useEffect(() => {
    if (defaultProjectNamespace && !projectNamespace) {
      setProjectNamespace(defaultProjectNamespace);
    }
  }, [defaultProjectNamespace, projectNamespace]);

  async function refresh() {
    setLoading(true);
    setError('');
    try {
      const list = await api<RuntimeVerifierWorker[]>('/api/integrations/runtime-verifiers');
      setWorkers(list);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load enrolled runtime verifiers.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function enroll(event: React.FormEvent) {
    event.preventDefault();
    if (!transport.canWriteCredentials || busy) return;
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
      setIssuedToken({ worker: result.worker, token: result.bearerToken });
      setPublicKeySpkiB64('');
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
    if (!transport.canWriteCredentials || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await mutate<EnrolledResult>(
        `/api/integrations/runtime-verifiers/${encodeURIComponent(id)}/rotate-token`,
        'POST',
      );
      setIssuedToken({ worker: result.worker, token: result.bearerToken });
      setPendingAction(null);
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not rotate worker bearer token.');
    } finally {
      setBusy(false);
    }
  }

  async function toggleEnabled(worker: RuntimeVerifierWorker) {
    if (!transport.canWriteCredentials || busy) return;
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
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not update runtime verifier.');
    } finally {
      setBusy(false);
    }
  }

  async function removeWorker(id: string) {
    if (!transport.canWriteCredentials || busy) return;
    setBusy(true);
    setError('');
    try {
      await mutate(`/api/integrations/runtime-verifiers/${encodeURIComponent(id)}`, 'DELETE');
      if (issuedToken?.worker.workerId === id) setIssuedToken(null);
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
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Clipboard copy unavailable; copy the token directly from the box.');
    }
  }

  return (
    <section className={styles.card} aria-labelledby="runtime-verifiers-title">
      <div className={styles.cardHead}>
        <div className={styles.cardTitleRow}>
          <Icon name="shield" width={16} height={16} />
          <h2 id="runtime-verifiers-title">Automatic runtime verifiers</h2>
          <StatusBadge tone={workers.some(w => w.enabled) ? 'success' : 'neutral'}>
            {workers.filter(w => w.enabled).length} enrolled
          </StatusBadge>
        </div>
        <Button
          variant="secondary"
          disabled={!transport.canWriteCredentials}
          onClick={() => setShowForm(open => !open)}
        >
          <Icon name="plus" width={14} height={14} />{showForm ? 'Cancel' : 'Enroll worker'}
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

        {error && (
          <div className={styles.verifierNoticeWrap}>
            <Notice title="Verifier update failed" tone="error">{error}</Notice>
          </div>
        )}

        {issuedToken && (
          <div className={styles.verifierNoticeWrap}>
            <Notice title={`New bearer token issued for ${issuedToken.worker.displayName}`} tone="info">
              <p>
                Copy and store this token on your worker host now. Previous tokens for this worker are no longer valid, and this value will not be shown again.
              </p>
              <div className={styles.tokenRow}>
                <code className={styles.tokenCode}>{issuedToken.token}</code>
                <Button variant="secondary" onClick={() => void copyToken(issuedToken.token)}>
                  {copied ? 'Copied' : 'Copy token'}
                </Button>
                <Button variant="secondary" onClick={() => setIssuedToken(null)}>
                  Dismiss
                </Button>
              </div>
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
          <form onSubmit={enroll} className={styles.verifierForm}>
            <fieldset className={styles.verifierGroup}>
              <legend>Worker identity &amp; scope</legend>
              <div className={styles.verifierGrid}>
                <div className={controls.field}>
                  <label htmlFor="rv-worker-id">Worker ID</label>
                  <input id="rv-worker-id" className={controls.input} value={workerId} onChange={e => setWorkerId(e.target.value)} required />
                </div>
                <div className={controls.field}>
                  <label htmlFor="rv-display-name">Display name</label>
                  <input id="rv-display-name" className={controls.input} value={displayName} onChange={e => setDisplayName(e.target.value)} required />
                </div>
                <div className={controls.field}>
                  <label htmlFor="rv-runner-ns">Runner namespace</label>
                  <input id="rv-runner-ns" className={controls.input} value={runnerNamespace} onChange={e => setRunnerNamespace(e.target.value)} required />
                </div>
                <div className={controls.field}>
                  <label htmlFor="rv-project-ns">Authorized project namespace</label>
                  <input id="rv-project-ns" className={controls.input} value={projectNamespace} onChange={e => setProjectNamespace(e.target.value)} placeholder="demo" required />
                </div>
              </div>
            </fieldset>
            <fieldset className={styles.verifierGroup}>
              <legend>Signing key &amp; approved artifact</legend>
              <div className={styles.verifierGrid}>
                <div className={controls.field}>
                  <label htmlFor="rv-key-id">Issuer key ID</label>
                  <input id="rv-key-id" className={controls.input} value={issuerKeyId} onChange={e => setIssuerKeyId(e.target.value)} required />
                </div>
                <div className={controls.field}>
                  <label htmlFor="rv-sha256">Approved verifier JAR SHA-256</label>
                  <input id="rv-sha256" className={controls.input} value={verifierSha256} onChange={e => setVerifierSha256(e.target.value)} placeholder="64 lowercase hex characters" required />
                </div>
              </div>
              <div className={controls.field}>
                <label htmlFor="rv-pubkey">Ed25519 public key (Base64 X.509 SPKI)</label>
                <input id="rv-pubkey" className={controls.input} value={publicKeySpkiB64} onChange={e => setPublicKeySpkiB64(e.target.value)} placeholder="MCowBQYDK2VwAyEA…" required />
              </div>
            </fieldset>
            <div className={styles.statusActions}>
              <Button type="submit" busy={busy} disabled={!transport.canWriteCredentials}>
                Enroll and issue bearer token
              </Button>
            </div>
          </form>
        )}

        {loading && workers.length === 0 && <p className={styles.verifierEmpty} role="status">Loading enrolled verifiers…</p>}

        {!loading && workers.length === 0 && !showForm && (
          <p className={styles.verifierEmpty}>No automatic runtime verifier workers enrolled yet. Manual verification remains available.</p>
        )}

        {workers.map(worker => {
          const confirming = pendingAction?.worker.workerId === worker.workerId ? pendingAction : null;
          return (
            <div key={worker.workerId} className={styles.verifierItem}>
              <div className={styles.statusRow}>
                <div className={styles.statusCopy}>
                  <strong>{worker.displayName}</strong>
                  <small>
                    Namespace: <code>{worker.runnerNamespace}</code> · Scope:{' '}
                    {worker.targetIds.length > 0
                      ? `${worker.targetIds.length} ${worker.targetIds.length === 1 ? 'service' : 'services'}`
                      : `project ${worker.projectNamespace ?? 'none'}`}
                    {worker.lastSeenAt ? ` · Last check-in ${formatUtcDateTime(worker.lastSeenAt)}` : ' · Not connected yet'}
                  </small>
                </div>
                <div className={styles.statusActions}>
                  <StatusBadge tone={worker.enabled ? 'success' : 'neutral'}>
                    {worker.enabled ? 'Enabled' : 'Disabled'}
                  </StatusBadge>
                  <Button
                    variant="secondary"
                    disabled={!transport.canWriteCredentials || busy}
                    onClick={() => setPendingAction({ kind: 'rotate', worker })}
                  >
                    Rotate token
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={!transport.canWriteCredentials || busy}
                    onClick={() => void toggleEnabled(worker)}
                  >
                    {worker.enabled ? 'Disable' : 'Enable'}
                  </Button>
                  <Button
                    variant="danger"
                    disabled={!transport.canWriteCredentials || busy}
                    onClick={() => setPendingAction({ kind: 'remove', worker })}
                  >
                    Remove
                  </Button>
                </div>
              </div>

              {confirming && (
                <div className={styles.confirmStrip} role="region" aria-label={`Confirm ${confirming.kind} for ${worker.displayName}`}>
                  <Notice
                    title={confirming.kind === 'remove'
                      ? `Remove “${worker.displayName}”?`
                      : `Rotate bearer token for “${worker.displayName}”?`}
                    tone={confirming.kind === 'remove' ? 'error' : 'warning'}
                  >
                    <p>
                      {confirming.kind === 'remove'
                        ? 'Active polling credentials and automatic runtime verification for this worker will stop immediately.'
                        : 'The current bearer token stops working immediately when rotated. You will need to update the worker host with the newly issued token.'}
                    </p>
                    <div className={styles.statusActions}>
                      <Button variant="secondary" disabled={busy} onClick={() => setPendingAction(null)}>
                        Cancel
                      </Button>
                      <Button
                        variant={confirming.kind === 'remove' ? 'danger' : 'primary'}
                        busy={busy}
                        onClick={() => void (confirming.kind === 'remove' ? removeWorker(worker.workerId) : rotateToken(worker.workerId))}
                      >
                        {confirming.kind === 'remove' ? 'Confirm remove' : 'Confirm rotate token'}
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
