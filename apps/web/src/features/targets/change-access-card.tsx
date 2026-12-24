'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { StatusBadge } from '../../components/console-ui';
import { Button, Notice, TextField } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import { api, mutate } from '../../lib/api';
import { formatUtcDateTime } from '../../lib/format';
import { CopyBlock, ManifestStep } from '../projects/access-help';
import { CHANGE_ACCOUNT, changeManifest } from '../projects/access-manifest';
import detail from './system-detail.module.css';
import styles from './targets.module.css';
import type { Target } from './types';

type ChangeAccess = {
  version: number; state: string; message: string; namespace: string; deployment: string;
  accountName?: string; tokenExpiresAt?: string;
};

/** The separate permission that lets the optimizer change this one Deployment. */
export function ChangeAccessCard({ target, canWrite }: {
  target: Pick<Target, 'id' | 'revision' | 'namespace' | 'deployment'>; canWrite: boolean;
}) {
  const path = `/api/integrations/targets/${target.id}/change-access`;
  const [access, setAccess] = useState<ChangeAccess>();
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState<'save' | 'check' | 'remove'>();
  const [error, setError] = useState('');
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    api<ChangeAccess>(path, { signal: controller.signal }).then(setAccess).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Cannot load the change permission.');
    });
    return () => controller.abort();
  }, [path]);

  async function send(action: 'save' | 'check' | 'remove') {
    setBusy(action);
    setError('');
    setChecked(false);
    try {
      const result = action === 'save'
        ? await mutate<ChangeAccess>(path, 'PUT', { version: access?.version ?? 0, targetRevision: target.revision, token: token.trim() })
        : await mutate<ChangeAccess>(action === 'check' ? `${path}/check` : path, action === 'check' ? 'POST' : 'DELETE', {});
      setAccess(result);
      setChecked(action === 'check');
      setEditing(false);
      setRemoving(false);
      setToken('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The change permission was not updated.');
    } finally {
      setBusy(undefined);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (token.trim() && !busy) void send('save');
  }

  const configured = Boolean(access && access.version > 0);
  const ready = access?.state === 'READY';
  return <section className={detail.settingsCard} aria-labelledby="change-access-title">
    <div className={detail.settingsCardHead}>
      <div className={detail.settingsTitleRow}>
        <Icon name="shield" width={16} height={16} />
        <h2 id="change-access-title">Permission to change this service</h2>
        {access && <StatusBadge tone={ready ? 'success' : configured ? 'warning' : 'info'}>
          {ready ? 'Allowed' : configured ? 'Needs attention' : 'Not allowed'}
        </StatusBadge>}
      </div>
      {access && !editing && <div className={detail.settingsCardActions}>
        {configured && <Button variant="secondary" busy={busy === 'check'} disabled={Boolean(busy)} onClick={() => void send('check')}>Check permission</Button>}
        {configured && !removing && <Button variant="secondary" disabled={Boolean(busy)} onClick={() => setRemoving(true)}>Remove</Button>}
        <Button variant="secondary" disabled={!canWrite || Boolean(busy)} onClick={() => setEditing(true)}>{configured ? 'Replace token' : 'Set up'}</Button>
      </div>}
    </div>
    <div className={detail.settingsCardBody}>
      {error && <Notice title="Change permission" tone="error">{error}</Notice>}
      {configured && !ready && <Notice title="The optimizer cannot use this permission" tone="warning">{access?.message}</Notice>}
      {checked && ready && <Notice title="Permission checked">{access?.message}</Notice>}
      {removing && <Notice title="Remove this permission?" tone="warning">
        <p>The optimizer will no longer be able to change this service. The account stays in your cluster.</p>
        <div className={styles.actions}>
          <Button busy={busy === 'remove'} onClick={() => void send('remove')}>Remove permission</Button>
          <Button variant="secondary" disabled={Boolean(busy)} onClick={() => setRemoving(false)}>Keep it</Button>
        </div>
      </Notice>}
      {editing ? <form className={styles.form} onSubmit={submit} aria-busy={busy === 'save'} autoComplete="off">
        <p>1. Create an account that can change only <code>{target.deployment}</code>.</p>
        <ManifestStep filename="loadpilot-change.yaml" yaml={changeManifest(target.namespace, target.deployment)} />
        <p>2. Create a token. It should outlast the whole search.</p>
        <CopyBlock label="command to create the change token" text={`kubectl -n ${target.namespace} create token ${CHANGE_ACCOUNT} --duration=24h`} />
        <TextField id="change-access-token" label="3. Paste the token" type="password" autoComplete="new-password" spellCheck={false}
          maxLength={8192} required disabled={Boolean(busy)} value={token} onChange={event => setToken(event.target.value)}
          hint="Stored encrypted. Loadpilot refuses it if it can do more than this." />
        <div className={styles.actions}>
          <Button type="submit" busy={busy === 'save'} disabled={!canWrite || !token.trim()}>Verify and save</Button>
          <Button variant="secondary" disabled={Boolean(busy)} onClick={() => { setEditing(false); setToken(''); setError(''); }}>Cancel</Button>
        </div>
      </form> : configured ? <dl className={detail.kvGrid}>
        <div className={detail.kvItem}><dt>Deployment</dt><dd className={detail.kvValueMono}>{access?.namespace}/{access?.deployment}</dd></div>
        <div className={detail.kvItem}><dt>Account</dt><dd className={detail.kvValueMono}>{access?.accountName}</dd></div>
        <div className={detail.kvItem}><dt>Token expires</dt><dd>{access?.tokenExpiresAt ? formatUtcDateTime(access.tokenExpiresAt) : 'Unknown'}</dd></div>
      </dl> : access && <p className={detail.setupCallout}>Optional. Only the optimizer needs it, to try different CPU and replica settings and then restore the originals.</p>}
    </div>
  </section>;
}
