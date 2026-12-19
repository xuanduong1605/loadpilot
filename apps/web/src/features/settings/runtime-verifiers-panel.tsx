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
          <Notice title="Secure transport required for verifier enrollment" tone="info">
            {transport.warningMessage}
          </Notice>
        )}

        {error && <Notice title="Verifier update failed" tone="error">{error}</Notice>}

        {issuedToken && (
          <Notice title={`Worker bearer token issued for ${issuedToken.worker.workerId}`} tone="info">
            <p>
              Save this token once in <code>/etc/loadpilot-verifier/backend.token</code> (mode <code>0600</code>). It cannot be read again after leaving this page.
            </p>
            <p>
              <code>{issuedToken.token}</code>{' '}
              <Button variant="secondary" onClick={() => void copyToken(issuedToken.token)}>
                {copied ? 'Copied' : 'Copy token'}
              </Button>
            </p>
            <details>
              <summary>Example <code>/etc/loadpilot-verifier/config.json</code></summary>
              <pre>{JSON.stringify({
                backendOrigin: typeof window !== 'undefined' ? window.location.origin : 'https://controller.example.com',
                workerId: issuedToken.worker.workerId,
                issuerKeyId: issuedToken.worker.issuerKeyId,
                verifierSha256: issuedToken.worker.verifierSha256,
                grants: [{ targetId: '<target-uuid>', connectionRevision: 1, baseUrl: '<reviewed-base-url>', destinationIp: '<pinned-ip>' }],
              }, null, 2)}</pre>
            </details>
          </Notice>
        )}

        {showForm && (
          <form onSubmit={enroll} className={controls.stack}>
            <div className={controls.field}>
              <label htmlFor="rv-worker-id">Worker ID</label>
              <input id="rv-worker-id" value={workerId} onChange={e => setWorkerId(e.target.value)} required />
            </div>
            <div className={controls.field}>
              <label htmlFor="rv-display-name">Display name</label>
              <input id="rv-display-name" value={displayName} onChange={e => setDisplayName(e.target.value)} required />
            </div>
            <div className={controls.field}>
              <label htmlFor="rv-runner-ns">Runner namespace</label>
              <input id="rv-runner-ns" value={runnerNamespace} onChange={e => setRunnerNamespace(e.target.value)} required />
            </div>
            <div className={controls.field}>
              <label htmlFor="rv-project-ns">Authorized project namespace</label>
              <input id="rv-project-ns" value={projectNamespace} onChange={e => setProjectNamespace(e.target.value)} placeholder="demo" required />
            </div>
            <div className={controls.field}>
              <label htmlFor="rv-key-id">Issuer key ID</label>
              <input id="rv-key-id" value={issuerKeyId} onChange={e => setIssuerKeyId(e.target.value)} required />
            </div>
            <div className={controls.field}>
              <label htmlFor="rv-pubkey">Ed25519 public key (Base64 X.509 SPKI)</label>
              <input id="rv-pubkey" value={publicKeySpkiB64} onChange={e => setPublicKeySpkiB64(e.target.value)} placeholder="MCowBQYDK2VwAyEA…" required />
            </div>
            <div className={controls.field}>
              <label htmlFor="rv-sha256">Approved verifier JAR SHA-256</label>
              <input id="rv-sha256" value={verifierSha256} onChange={e => setVerifierSha256(e.target.value)} placeholder="64 lowercase hex characters" required />
            </div>
            <div className={controls.actions}>
              <Button type="submit" busy={busy} disabled={!transport.canWriteCredentials}>
                Enroll and issue bearer token
              </Button>
            </div>
          </form>
        )}

        {loading && workers.length === 0 && <p role="status">Loading enrolled verifiers…</p>}

        {!loading && workers.length === 0 && !showForm && (
          <p>No automatic runtime verifier workers enrolled yet. Manual signed probe upload remains available.</p>
        )}

        {workers.map(worker => (
          <div key={worker.workerId} className={styles.statusRow}>
            <div className={styles.statusCopy}>
              <strong>{worker.displayName} (<code>{worker.workerId}</code>)</strong>
              <small>
                Runner ns: <code>{worker.runnerNamespace}</code> · Scope:{' '}
                {worker.targetIds.length > 0
                  ? `${worker.targetIds.length} target(s)`
                  : `project ${worker.projectNamespace ?? 'none'}`}
                {' · '}Key: <code>{worker.issuerKeyId}</code> · Verifier:{' '}
                <code>{worker.verifierSha256.slice(0, 12)}</code>
                {worker.lastSeenAt ? ` · Last poll: ${formatUtcDateTime(worker.lastSeenAt)}` : ' · Never polled'}
              </small>
            </div>
            <div className={controls.actions}>
              <StatusBadge tone={worker.enabled ? 'success' : 'neutral'}>
                {worker.enabled ? 'Enabled' : 'Disabled'}
              </StatusBadge>
              <Button
                variant="secondary"
                disabled={!transport.canWriteCredentials || busy}
                onClick={() => void rotateToken(worker.workerId)}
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
                variant="secondary"
                disabled={!transport.canWriteCredentials || busy}
                onClick={() => void removeWorker(worker.workerId)}
              >
                Remove
              </Button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
