'use client';

import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { Button, Notice } from '../../components/form-controls';
import { ApiError, mutate } from '../../lib/api';
import type { Target } from './types';
import type { ConnectionPolicy, ConnectionView, PrometheusAuthMode } from './connection-types';
import styles from './targets.module.css';
import { ConnectionFields } from './connection-fields';
import { CONNECTION_FILE_LIMIT, importConnectionBundleFiles } from './connection-file';
import { credentialTransportEligibility, SECURE_TRANSPORT_REJECTION_MESSAGE } from './transport-eligibility';

export function ConnectionForm({ target, connection, policy, onSaved, onCancel }: {
  target: Target; connection: ConnectionView; policy: ConnectionPolicy; onSaved: () => void; onCancel: () => void;
}) {
  const [browserSecure, setBrowserSecure] = useState(false);
  const [values, setValues] = useState({ kubernetesUrl: connection.kubernetesUrl, kubernetesCa: connection.kubernetesCa,
    kubernetesToken: '', prometheusUrl: connection.prometheusUrl, prometheusCa: connection.prometheusCa, prometheusToken: '' });
  const [prometheusAuthMode, setPrometheusAuthMode] = useState<PrometheusAuthMode>(connection.prometheusAuthMode ?? 'INDEPENDENT');
  const [verifyAndEnroll, setVerifyAndEnroll] = useState(Boolean(connection.inspectionAutoRenewable));
  const [expectedServiceAccount, setExpectedServiceAccount] = useState<string | null>(null);
  const [expectedServiceAccountUid, setExpectedServiceAccountUid] = useState<string | null>(null);
  const [bundleTokenExpiresAt, setBundleTokenExpiresAt] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => setBrowserSecure(window.isSecureContext), []);
  const transport = credentialTransportEligibility(browserSecure, policy.secureTransport);
  const secure = transport.canWriteCredentials;
  async function importFile(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.target.files ?? []); event.target.value = '';
    if (!selected.length || !secure || !policy.encryptionAvailable || pending) return;
    setPending(true); setError('');
    try {
      const oversized = selected.find(file => file.size > CONNECTION_FILE_LIMIT);
      if (oversized) throw new Error('Connection files must be 32 KiB or smaller.');
      const files = await Promise.all(selected.map(async file => ({ name: file.name, text: await file.text() })));
      const imported = importConnectionBundleFiles(files);
      if (imported.kind === 'worker-inspection-v1') {
        if (imported.namespace !== target.namespace) {
          throw new Error(`This bootstrap bundle targets namespace "${imported.namespace}", but this service is in "${target.namespace}".`);
        }
        setValues(imported.connection);
        setPrometheusAuthMode(imported.prometheusAuthMode);
        setVerifyAndEnroll(true);
        setExpectedServiceAccount(imported.serviceAccount);
        setExpectedServiceAccountUid(imported.serviceAccountUid);
        setBundleTokenExpiresAt(imported.tokenExpiresAt);
      } else {
        if (imported.kind === 'access-v1') {
          if (imported.namespace !== target.namespace) {
            throw new Error(`This file is for namespace "${imported.namespace}", but this service is in "${target.namespace}".`);
          }
        } else if (imported.system.namespace !== target.namespace || imported.system.deployment !== target.deployment || imported.system.container !== target.container)
          throw new Error('This connection file selects a different workload. Choose the file for this service.');
        setValues(imported.connection);
        setPrometheusAuthMode(imported.prometheusAuthMode);
        setExpectedServiceAccount(null);
        setExpectedServiceAccountUid(null);
        setBundleTokenExpiresAt(null);
      }
      setAcknowledged(false);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Cannot import this connection file.'); }
    finally { setPending(false); }
  }
  async function save(event: FormEvent) {
    event.preventDefault(); if (pending || !secure || !policy.encryptionAvailable) return;
    setPending(true); setError('');
    try {
      await mutate(`/api/integrations/targets/${target.id}/connection`, 'PUT', {
        ...values,
        prometheusToken: prometheusAuthMode === 'SHARED_KUBERNETES' ? '' : values.prometheusToken,
        prometheusAuthMode: values.prometheusUrl.trim() ? prometheusAuthMode : 'INDEPENDENT',
        verifyAndEnroll,
        ...(expectedServiceAccount ? { expectedServiceAccount } : {}),
        ...(expectedServiceAccountUid ? { expectedServiceAccountUid } : {}),
        ...(bundleTokenExpiresAt ? { tokenExpiresAt: bundleTokenExpiresAt } : {}),
        revision: connection.inherited ? 0 : connection.revision,
        targetRevision: target.revision,
        readOnlyAcknowledged: acknowledged,
      });
      setValues(previous => ({ ...previous, kubernetesToken: '', prometheusToken: '' }));
      setExpectedServiceAccount(null);
      setExpectedServiceAccountUid(null);
      setBundleTokenExpiresAt(null);
      onSaved();
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === 'SECURE_TRANSPORT_REQUIRED') {
        setValues(previous => ({ ...previous, kubernetesToken: '', prometheusToken: '' }));
        setAcknowledged(false);
        setError(SECURE_TRANSPORT_REJECTION_MESSAGE);
      } else {
        setError(reason instanceof Error ? reason.message : 'Cannot save this connection.');
      }
    }
    finally { setPending(false); }
  }
  const hasDirectToken = connection.hasKubernetesToken && !connection.inherited;
  const hasDirectPromToken = connection.hasPrometheusToken && !connection.inherited;
  return <form className={`${styles.form} ${styles.panel}`} onSubmit={save} aria-busy={pending} autoComplete="off">
    <h2>{connection.inherited ? 'Override service connection' : connection.revision ? 'Edit connection' : 'Connect this service'}</h2>
    {!secure && <Notice title={transport.warningTitle} tone="error">{transport.warningMessage}</Notice>}
    {!policy.encryptionAvailable && <Notice title="Connection setup is unavailable" tone="error">Ask the platform operator to configure the connection encryption key.</Notice>}
    {error && <Notice title="Connection was not saved" tone="error">{error}</Notice>}
    <div className={styles.importBox}><label htmlFor="renew-connection-file">Import connection bundle (optional)</label>
      <input id="renew-connection-file" type="file" multiple disabled={pending || !secure || !policy.encryptionAvailable} onChange={event => void importFile(event)} />
    </div>
    <ConnectionFields
      values={values}
      setValues={next => {
        setExpectedServiceAccount(null);
        setExpectedServiceAccountUid(null);
        setBundleTokenExpiresAt(null);
        setValues(next);
      }}
      disabled={pending || !secure || !policy.encryptionAvailable}
      hasToken={hasDirectToken}
      hasPrometheusToken={hasDirectPromToken}
      prometheusAuthMode={prometheusAuthMode}
      onPrometheusAuthModeChange={setPrometheusAuthMode}
    />
    <label className={styles.confirm}><input type="checkbox" checked={verifyAndEnroll} disabled={pending || !secure || !policy.encryptionAvailable} onChange={event => setVerifyAndEnroll(event.target.checked)} />
      Verify ServiceAccount identity and enable automatic token renewal on save.</label>
    <label className={styles.confirm}><input type="checkbox" checked={acknowledged} required disabled={pending || !secure || !policy.encryptionAvailable} onChange={event => setAcknowledged(event.target.checked)} />
      Credentials are scoped for read-only inspection of this service (not cluster admin).</label>
    <details className={styles.hint}><summary>Allowed destinations</summary><p>{policy.allowedOrigins.length ? policy.allowedOrigins.join(', ') : 'No destinations configured.'}</p></details>
    <div className={styles.actions}><Button type="submit" busy={pending} disabled={!secure || !policy.encryptionAvailable || !acknowledged}>Save connection</Button><Button variant="secondary" disabled={pending} onClick={onCancel}>Cancel</Button></div>
  </form>;
}
