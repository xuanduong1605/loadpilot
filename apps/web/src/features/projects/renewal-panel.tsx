'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Notice } from '../../components/form-controls';
import { mutate } from '../../lib/api';
import { cleanUserMessage } from '../../lib/user-errors';
import type { InspectionRenewalResult } from '../targets/connection-types';
import { ManifestStep } from './access-help';
import { parseAccount, renewalManifest } from './access-manifest';
import type { Project } from './project-store';
import styles from './cluster-onboarding-wizard.module.css';

/** Turns on token renewal for a connected project: one rule to apply, then one check. */
export function RenewalPanel({ project, onReplaceAccess, onClose }: {
  project: Project;
  onReplaceAccess: () => void;
  onClose: () => void;
}) {
  const [outcome, setOutcome] = useState<InspectionRenewalResult | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);

  const check = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      setOutcome(await mutate<InspectionRenewalResult>(
        `/api/projects/${encodeURIComponent(project.namespace)}/connection/verify`, 'POST', {}));
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
    } catch (reason) {
      setError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Could not check access.');
    } finally {
      setBusy(false);
    }
  }, [project.namespace]);

  useEffect(() => { void check(); }, [check]);
  useEffect(() => { titleRef.current?.focus(); }, []);

  async function checkAgain() {
    await check();
    statusRef.current?.focus();
  }

  const account = parseAccount(outcome?.accountName ?? project.inspectionAccountName);
  const missingRule = outcome?.state === 'RENEWAL_PERMISSION_DENIED' && account;
  return (
    <section className={styles.wizard} aria-labelledby="renewal-title">
      <div className={styles.header}>
        <div className={styles.headerTitle}>
          <h2 id="renewal-title" ref={titleRef} tabIndex={-1}>Automatic renewal · {project.name}</h2>
        </div>
        <Button variant="secondary" onClick={onClose}>{outcome?.autoRenewable ? 'Done' : 'Close'}</Button>
      </div>
      <div className={styles.body} aria-busy={busy}>
        <div ref={statusRef} tabIndex={-1} className={styles.focusTarget}>
          {busy && !outcome && !error ? (
            <p className={styles.plainText} role="status">Checking access for {project.namespace}…</p>
          ) : error ? (
            <Notice title="Access not checked" tone="error">{error}</Notice>
          ) : outcome?.autoRenewable ? (
            <Notice title="Automatic renewal is on">Loadpilot now renews its access to {project.namespace} before it expires.</Notice>
          ) : missingRule ? (
            <Notice title="One permission is missing" tone="warning">
              <p>Allow <code>{account.name}</code> to renew its own token. It cannot create tokens for any other account.</p>
            </Notice>
          ) : outcome && (
            <Notice title="This access needs replacing" tone="error">{cleanUserMessage(outcome.message)}</Notice>
          )}
        </div>
        {missingRule && <ManifestStep filename={`loadpilot-renew-${account.namespace}.yaml`} yaml={renewalManifest(account)} />}
        {!outcome?.autoRenewable && (outcome || error) && (
          <div className={styles.actions}>
            <Button variant={missingRule || error ? 'primary' : 'secondary'} busy={busy} onClick={() => void checkAgain()}>Check again</Button>
            {!missingRule && !error && <Button disabled={busy} onClick={onReplaceAccess}>Replace access</Button>}
          </div>
        )}
      </div>
    </section>
  );
}
