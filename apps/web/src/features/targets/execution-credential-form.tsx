'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { StatusBadge } from '../../components/console-ui';
import { Button, Notice, TextField } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import { ApiError, api, mutate } from '../../lib/api';
import { formatUtcDateTime } from '../../lib/format';
import type { ConnectionView, WorkerRenewalResult } from './connection-types';
import { credentialTransportEligibility, SECURE_TRANSPORT_REJECTION_MESSAGE } from './transport-eligibility';
import type { Target } from './types';
import detail from './system-detail.module.css';
import styles from './targets.module.css';

export function ExecutionCredentialForm({ target, connection, encryptionAvailable, onSaved, secureTransport, renewalOnly = false, autoRenewalEnabled, renewBeforeSeconds }: {
  target: Pick<Target, 'id' | 'revision'>; renewalOnly?: boolean; secureTransport?: boolean; autoRenewalEnabled?: boolean; renewBeforeSeconds?: number; connection: ConnectionView; encryptionAvailable: boolean; onSaved: (view: ConnectionView) => void;
}) {
  const [secure, setSecure] = useState<boolean>();
  const worker = connection.worker;
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState('');
  const [ca, setCa] = useState('');
  const [namespace, setNamespace] = useState('');
  const [token, setToken] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<{ revision: number; renewed: boolean }>();
  const [check, setCheck] = useState<{ state: string; message: string; tokenExpiresAt?: string | null; expiringSoon?: boolean }>();
  const [checking, setChecking] = useState(false);
  const [renewing, setRenewing] = useState(false);
  const [renewalResult, setRenewalResult] = useState<WorkerRenewalResult>();

  useEffect(() => setSecure(credentialTransportEligibility(window.isSecureContext, secureTransport).canWriteCredentials), [secureTransport]);
  useEffect(() => {
    if (editing) document.getElementById(renewalOnly ? 'worker-execution-token' : 'worker-api-url')?.focus();
    else if (saved) document.getElementById('edit-worker-token')?.focus();
  }, [editing, saved, renewalOnly]);

  function edit() {
    setUrl(worker?.url ?? '');
    setCa(worker?.ca ?? '');
    setNamespace(worker?.namespace ?? '');
    setSaved(undefined);
    setEditing(true);
  }

  function close() {
    setEditing(false);
    setToken('');
    setAcknowledged(false);
    setError('');
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!secure || !encryptionAvailable || !acknowledged || !token.trim() || !url.trim() || !namespace.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await mutate<ConnectionView>(`/api/integrations/targets/${target.id}/execution-credential`, 'PUT', {
        version: worker && !worker.inherited ? worker.version : 0, targetRevision: target.revision, url: url.trim(), ca: ca.trim(),
        namespace: namespace.trim(), token: token.trim(), scopeAcknowledged: acknowledged,
      });
      onSaved(result);
      close();
      setCheck(undefined);
      if (result.worker) setSaved({ revision: result.worker.revision, renewed: result.worker.revision === worker?.revision });
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === 'SECURE_TRANSPORT_REQUIRED') {
        setToken('');
        setAcknowledged(false);
        setError(SECURE_TRANSPORT_REJECTION_MESSAGE);
      } else {
        setError(reason instanceof Error ? reason.message : 'Cannot save the execution credential.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function checkConnection() {
    setChecking(true);
    setCheck(undefined);
    setRenewalResult(undefined);
    try {
      setCheck(await mutate<{ state: string; message: string; tokenExpiresAt?: string | null; expiringSoon?: boolean }>(
        `/api/integrations/targets/${target.id}/execution-credential/check`, 'POST', {}));
    } catch (reason) {
      setCheck({ state: 'UNAVAILABLE', message: reason instanceof Error ? reason.message : 'Cannot complete the worker connection check.' });
    } finally {
      setChecking(false);
    }
  }

  async function renewAutomatically() {
    if (renewing || checking || !encryptionAvailable) return;
    setRenewing(true);
    setRenewalResult(undefined);
    setCheck(undefined);
    setSaved(undefined);
    try {
      const result = await mutate<WorkerRenewalResult>(
        `/api/integrations/targets/${target.id}/execution-credential/renew`, 'POST', {});
      setRenewalResult(result);
      if (result.renewed) {
        try {
          onSaved(await api<ConnectionView>(`/api/integrations/targets/${target.id}/connection`));
        } catch {
          // Keep the renewal result visible even if the follow-up view refresh fails.
        }
      }
    } catch (reason) {
      setRenewalResult({
        state: 'UNAVAILABLE',
        message: reason instanceof Error ? reason.message : 'Cannot renew the worker token automatically.',
        renewed: false,
        inherited: Boolean(worker?.inherited),
      });
    } finally {
      setRenewing(false);
    }
  }

  const badgeTone = !worker || worker.legacy ? 'warning' : worker.inherited ? 'info' : 'success';
  const badgeLabel = !worker ? 'Not configured' : worker.legacy ? 'Renewal required' : worker.inherited ? 'Inherited from project' : 'Configured';

  return <section className={detail.settingsCard} aria-labelledby="execution-credential-title">
    <div className={detail.settingsCardHead}>
      <div className={detail.settingsTitleRow}>
        <Icon name="shield" width={16} height={16} />
        <h2 id="execution-credential-title">Worker execution credential</h2>
        <StatusBadge tone={badgeTone}>{badgeLabel}</StatusBadge>
      </div>
      {!editing && (
        <div className={detail.settingsCardActions}>
          {worker && (
            <Button variant="secondary" busy={checking} disabled={renewing} onClick={() => void checkConnection()}>
              Check worker connection
            </Button>
          )}
          {worker && !worker.legacy && (
            <Button variant="secondary" busy={renewing} disabled={checking || !encryptionAvailable} onClick={() => void renewAutomatically()}>
              Renew token now
            </Button>
          )}
          <Button id="edit-worker-token" variant="secondary" disabled={!secure || !encryptionAvailable || checking || renewing} onClick={edit}>
            {renewalOnly ? 'Renew token for this worker' : worker ? (worker.inherited ? 'Override for service' : 'Edit worker connection') : 'Set up worker connection'}
          </Button>
        </div>
      )}
    </div>

    <div className={detail.settingsCardBody}>
      {worker?.legacy && (
        <Notice title="Worker token renewal required" tone="info">
          This worker uses a migrated connection. Set a scoped worker token to enable renewal during recovery.
        </Notice>
      )}
      {saved && <Notice title={saved.renewed ? 'Worker token renewed' : 'Worker connection saved'}>
        {saved.renewed ? `The verified account and worker revision ${saved.revision} remain in use.`
          : `Bind the execution grant to worker revision ${saved.revision}, then renew signed runtime evidence.`}
      </Notice>}
      {renewalResult && (
        <Notice
          title={renewalResult.renewed ? 'Worker token renewed via Kubernetes TokenRequest' : 'Automatic token renewal did not complete'}
          tone={renewalResult.renewed ? 'info' : 'error'}
        >
          {renewalResult.message}
          {renewalResult.tokenExpiresAt && (
            <> New token expiry: {formatUtcDateTime(renewalResult.tokenExpiresAt)}.</>
          )}
        </Notice>
      )}
      {worker?.tokenExpiresAt && !check && !renewalResult && (Date.parse(worker.tokenExpiresAt) <= Date.now() || worker.tokenExpiringSoon) && (
        <Notice
          title={Date.parse(worker.tokenExpiresAt) <= Date.now()
            ? 'Worker execution token expired'
            : 'Worker execution token expires soon'}
          tone={Date.parse(worker.tokenExpiresAt) <= Date.now() ? 'error' : 'info'}
        >
          Saved worker token {Date.parse(worker.tokenExpiresAt) <= Date.now() ? 'expired' : 'expires'} at {formatUtcDateTime(worker.tokenExpiresAt)}. Worker execution credentials renew independently of read-only target inspection; use Renew token now or replace the token via Edit worker connection.
        </Notice>
      )}
      {check && (
        <Notice
          title={check.state === 'READY'
            ? (check.expiringSoon ? 'Worker connection verified (token expires soon)' : 'Worker connection verified')
            : ['OFFLINE', 'TIMEOUT', 'UNAVAILABLE', 'TLS_ERROR'].includes(check.state)
              ? 'Worker cluster unreachable'
              : check.state === 'AUTHENTICATION_FAILED'
                ? 'Worker credential expired or unauthorized'
                : 'Worker connection needs attention'}
          tone={check.state === 'READY' ? 'info' : 'error'}
        >
          {check.message}
          {check.tokenExpiresAt && (
            <> Token expiry: {formatUtcDateTime(check.tokenExpiresAt)}.</>
          )}
        </Notice>
      )}
      {secure === false && (
        <Notice title="Use a secure connection" tone="error">
          An HTTP reverse proxy cannot accept worker tokens. Open this page on the configured HTTPS site, or renew through a direct operator SSH loopback tunnel (<code>http://127.0.0.1:8080</code> → <code>PUT /api/integrations/targets/{target.id}/execution-credential</code>) while preserving the approved runner namespace and target scope.
        </Notice>
      )}
      {!encryptionAvailable && <Notice title="Credential storage unavailable" tone="error">Ask the platform operator to configure connection encryption.</Notice>}

      {editing ? (
        <form className={styles.form} onSubmit={save} aria-busy={busy} autoComplete="off">
          {error && <Notice title="Worker token was not saved" tone="error">{error}</Notice>}
          <TextField id="worker-api-url" label="Worker Kubernetes API URL" type="url" maxLength={2048} required
            disabled={busy || renewalOnly} value={url} onChange={event => setUrl(event.target.value)} />
          <TextField id="worker-runner-namespace" label="Runner namespace" maxLength={63} required
            disabled={busy || renewalOnly} value={namespace} onChange={event => setNamespace(event.target.value)} />
          <div>
            <label htmlFor="worker-api-ca">Worker CA certificate</label>
            <textarea id="worker-api-ca" rows={3} maxLength={16384} value={ca} disabled={busy || renewalOnly}
              onChange={event => setCa(event.target.value)} aria-describedby="worker-api-ca-hint" />
            <p id="worker-api-ca-hint" className={styles.hint}>Paste the PEM certificate when the worker cluster uses a private CA.</p>
          </div>
          <TextField id="worker-execution-token" label="Worker ServiceAccount token" type="password" autoComplete="new-password"
            spellCheck={false} maxLength={8192} required disabled={busy} value={token} onChange={event => setToken(event.target.value)}
            hint="The token is stored encrypted and cannot be read back." />
          <label className={styles.confirm}><input type="checkbox" checked={acknowledged} disabled={busy} required
            onChange={event => setAcknowledged(event.target.checked)} /> This token is scoped to the approved runner namespace and required worker permissions.</label>
          <div className={styles.actions}>
            <Button type="submit" busy={busy} disabled={!secure || !encryptionAvailable || !token.trim() || !url.trim() || !namespace.trim() || !acknowledged}>Verify and save</Button>
            <Button variant="secondary" disabled={busy} onClick={close}>Cancel</Button>
          </div>
        </form>
      ) : worker ? (
        <dl className={detail.kvGrid}>
          <div className={detail.kvItem}>
            <dt>Worker API URL</dt>
            <dd className={worker.url ? detail.kvValueMono : detail.kvValueMuted}>{worker.url || 'Not set'}</dd>
          </div>
          <div className={detail.kvItem}>
            <dt>Runner namespace</dt>
            <dd className={worker.namespace ? detail.kvValueMono : detail.kvValueMuted}>{worker.namespace || 'Not set'}</dd>
          </div>
          <div className={detail.kvItem}>
            <dt>Worker CA</dt>
            <dd>{worker.ca ? 'Custom PEM certificate' : 'System trust store'}</dd>
          </div>
          <div className={detail.kvItem}>
            <dt>ServiceAccount token</dt>
            <dd>
              {worker.legacy ? 'Legacy (renewal required)' : 'Stored (encrypted)'}
              {worker.tokenExpiresAt && (
                <>
                  {' · '}
                  {Date.parse(worker.tokenExpiresAt) <= Date.now()
                    ? `Expired ${formatUtcDateTime(worker.tokenExpiresAt)}`
                    : `Expires ${formatUtcDateTime(worker.tokenExpiresAt)}`}
                </>
              )}
            </dd>
          </div>
          {autoRenewalEnabled !== undefined && (
            <div className={detail.kvItem}>
              <dt>Automatic renewal</dt>
              <dd>{autoRenewalEnabled
                ? `Enabled (renews ${Math.max(1, Math.round((renewBeforeSeconds ?? 1800) / 60))}m before expiry)`
                : 'Disabled (manual or on-demand)'}</dd>
            </div>
          )}
        </dl>
      ) : (
        <p className={detail.setupCallout}>
          Optional — only needed to run k6 Jobs.
        </p>
      )}
    </div>
  </section>;
}
