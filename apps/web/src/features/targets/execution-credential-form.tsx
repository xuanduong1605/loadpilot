'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { Button, Notice, TextField } from '../../components/form-controls';
import { ApiError, api, mutate } from '../../lib/api';
import { formatUtcDateTime } from '../../lib/format';
import { cleanUserMessage } from '../../lib/user-errors';
import type { ConnectionView, WorkerRenewalResult } from './connection-types';
import { credentialTransportEligibility, SECURE_TRANSPORT_REJECTION_MESSAGE } from './transport-eligibility';
import type { Target } from './types';
import detail from './system-detail.module.css';
import styles from './targets.module.css';

export function ExecutionCredentialForm({ target, connection, encryptionAvailable, onSaved, secureTransport, renewalOnly = false, autoRenewalEnabled }: {
  target: Pick<Target, 'id' | 'revision'>; renewalOnly?: boolean; secureTransport?: boolean; autoRenewalEnabled?: boolean; connection: ConnectionView; encryptionAvailable: boolean; onSaved: (view: ConnectionView) => void;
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
        setError(reason instanceof Error ? reason.message : 'Cannot save the worker connection.');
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

  return <section className={detail.settingsCard} aria-labelledby="execution-credential-title">
    <div className={detail.settingsCardHead}>
      <div className={detail.settingsTitleRow}>
        <h2 id="execution-credential-title">Worker connection</h2>
      </div>
      {!editing && (
        <div className={detail.settingsCardActions}>
          {worker && (
            <Button variant="secondary" busy={checking} disabled={renewing} onClick={() => void checkConnection()}>
              Check worker
            </Button>
          )}
          {worker && !worker.legacy && (
            <Button variant="secondary" busy={renewing} disabled={checking || !encryptionAvailable} onClick={() => void renewAutomatically()}>
              Renew token
            </Button>
          )}
          <Button id="edit-worker-token" variant="secondary" disabled={!secure || !encryptionAvailable || checking || renewing} onClick={edit}>
            {renewalOnly ? 'Replace worker token' : worker ? (worker.inherited ? 'Use a separate worker' : 'Edit worker') : 'Set up worker'}
          </Button>
        </div>
      )}
    </div>

    <div className={detail.settingsCardBody}>
      {worker?.legacy && (
        <Notice title="Replace the old worker token" tone="warning">
          Runs cannot start until you add a new one.
        </Notice>
      )}
      {saved && <Notice title={saved.renewed ? 'Worker token renewed' : 'Worker connection saved'}>
        {saved.renewed
          ? 'Experiments can keep using it.'
          : 'Check the worker before you start a run.'}
      </Notice>}
      {renewalResult && (
        <Notice
          title={renewalResult.renewed ? 'Worker token renewed' : 'Worker token was not renewed'}
          tone={renewalResult.renewed ? 'info' : 'error'}
        >
          {cleanUserMessage(renewalResult.message)}
          {renewalResult.tokenExpiresAt && (
            <> Valid until {formatUtcDateTime(renewalResult.tokenExpiresAt)}.</>
          )}
        </Notice>
      )}
      {worker?.tokenExpiresAt && !check && !renewalResult && (Date.parse(worker.tokenExpiresAt) <= Date.now() || worker.tokenExpiringSoon) && (
        <Notice
          title={Date.parse(worker.tokenExpiresAt) <= Date.now()
            ? 'Worker token expired'
            : 'Worker token expires soon'}
          tone={Date.parse(worker.tokenExpiresAt) <= Date.now() ? 'error' : 'warning'}
        >
          {formatUtcDateTime(worker.tokenExpiresAt)}
        </Notice>
      )}
      {check && (
        <Notice
          title={check.state === 'READY'
            ? (check.expiringSoon ? 'Worker connected (token expires soon)' : 'Worker connected')
            : ['OFFLINE', 'TIMEOUT', 'UNAVAILABLE', 'TLS_ERROR'].includes(check.state)
              ? 'Worker cluster unreachable'
              : check.state === 'AUTHENTICATION_FAILED'
                ? 'Worker token expired or unauthorized'
                : 'Worker connection needs attention'}
          tone={check.state === 'READY' ? (check.expiringSoon ? 'warning' : 'info') : 'error'}
        >
          {cleanUserMessage(check.message)}
          {check.tokenExpiresAt && (
            <> Valid until {formatUtcDateTime(check.tokenExpiresAt)}.</>
          )}
        </Notice>
      )}
      {secure === false && (
        <Notice title="Use a secure connection" tone="error">
          Open Loadpilot over HTTPS to change worker tokens.
        </Notice>
      )}
      {!encryptionAvailable && <Notice title="Tokens cannot be saved" tone="error">Ask your administrator to turn on credential encryption.</Notice>}

      {editing ? (
        <form className={styles.form} onSubmit={save} aria-busy={busy} autoComplete="off">
          {error && <Notice title="Worker token was not saved" tone="error">{error}</Notice>}
          <TextField id="worker-api-url" label="Kubernetes URL" type="url" maxLength={2048} required
            disabled={busy || renewalOnly} value={url} onChange={event => setUrl(event.target.value)} />
          <TextField id="worker-runner-namespace" label="Namespace" maxLength={63} required
            disabled={busy || renewalOnly} value={namespace} onChange={event => setNamespace(event.target.value)} />
          <div>
            <label htmlFor="worker-api-ca">CA certificate (PEM, only for a private CA)</label>
            <textarea id="worker-api-ca" rows={3} maxLength={16384} value={ca} disabled={busy || renewalOnly}
              onChange={event => setCa(event.target.value)} />
          </div>
          <TextField id="worker-execution-token" label="Worker token" type="password" autoComplete="new-password"
            spellCheck={false} maxLength={8192} required disabled={busy} value={token} onChange={event => setToken(event.target.value)}
            hint="Stored encrypted. It cannot be read back." />
          <label className={styles.confirm}><input type="checkbox" checked={acknowledged} disabled={busy} required
            onChange={event => setAcknowledged(event.target.checked)} /> This token can only start workers in this namespace</label>
          <div className={styles.actions}>
            <Button type="submit" busy={busy} disabled={!secure || !encryptionAvailable || !token.trim() || !url.trim() || !namespace.trim() || !acknowledged}>Verify and save</Button>
            <Button variant="secondary" disabled={busy} onClick={close}>Cancel</Button>
          </div>
        </form>
      ) : worker ? (
        <dl className={detail.kvGrid}>
          <div className={detail.kvItem}>
            <dt>Kubernetes URL</dt>
            <dd className={worker.url ? detail.kvValueMono : detail.kvValueMuted}>{worker.url || 'Not set'}</dd>
          </div>
          <div className={detail.kvItem}>
            <dt>Namespace</dt>
            <dd className={worker.namespace ? detail.kvValueMono : detail.kvValueMuted}>{worker.namespace || 'Not set'}</dd>
          </div>
          <div className={detail.kvItem}>
            <dt>Source</dt>
            <dd>{worker.inherited ? 'Project' : 'This service'}</dd>
          </div>
          {worker.tokenExpiresAt && (
            <div className={detail.kvItem}>
              <dt>Worker token</dt>
              <dd>{Date.parse(worker.tokenExpiresAt) <= Date.now() ? 'Expired' : 'Expires'} {formatUtcDateTime(worker.tokenExpiresAt)}</dd>
            </div>
          )}
          {autoRenewalEnabled !== undefined && (
            <div className={detail.kvItem}>
              <dt>Automatic renewal</dt>
              <dd>{autoRenewalEnabled ? 'On' : 'Off'}</dd>
            </div>
          )}
        </dl>
      ) : (
        <p className={detail.setupCallout}>
          Needed to start load tests.
        </p>
      )}
    </div>
  </section>;
}
