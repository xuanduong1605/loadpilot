'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { PageHeading } from '../../components/console-ui';
import { Button, Notice } from '../../components/form-controls';
import { useSystemScope } from '../../components/system-scope';
import { api } from '../../lib/api';
import type { ConnectionPolicy } from '../targets/connection-types';
import {
  credentialTransportEligibility,
} from '../targets/transport-eligibility';
import { Skeleton } from '../../components/skeleton';
import { RuntimeVerifiersPanel } from './runtime-verifiers-panel';
import {
  applyCompactLayout,
  applyTheme,
  getCompactLayout,
  getStoredTheme,
  subscribeCompactLayout,
  subscribeTheme,
} from '../../lib/theme';
import styles from './settings-workspace.module.css';
import { isAllowlisted } from './verifier-status';

export function SettingsWorkspace() {
  const { scopedSystems: systems, selectedProject, loading: systemsLoading } = useSystemScope();
  const compact = useSyncExternalStore(subscribeCompactLayout, getCompactLayout, () => false);
  const theme = useSyncExternalStore(subscribeTheme, getStoredTheme, () => 'dark' as const);
  const [storageAvailable, setStorageAvailable] = useState(true);
  const [policy, setPolicy] = useState<ConnectionPolicy | null>(null);
  const [policyFailed, setPolicyFailed] = useState(false);
  const [policyAttempt, setPolicyAttempt] = useState(0);
  const [secure, setSecure] = useState(true);
  // The page appears in one step, so a warning at the top never pushes the rest down.
  const [checkersReady, setCheckersReady] = useState(false);
  const [shown, setShown] = useState(false);
  const onCheckersReady = useCallback(() => setCheckersReady(true), []);
  const ready = checkersReady && !systemsLoading && Boolean(policy || policyFailed);
  useEffect(() => { if (ready) setShown(true); }, [ready]);

  useEffect(() => {
    setSecure(window.isSecureContext);
    let active = true;
    const controller = new AbortController();
    void api<ConnectionPolicy>('/api/integrations/config', { signal: controller.signal })
      .then(res => { if (active) setPolicy(res); })
      .catch(() => { if (active) setPolicyFailed(true); });
    return () => { active = false; controller.abort(); };
  }, [policyAttempt]);

  function retryPolicy() {
    setPolicyFailed(false);
    setPolicyAttempt(attempt => attempt + 1);
  }

  function toggleCompact(value: boolean) {
    if (!applyCompactLayout(value)) setStorageAvailable(false);
  }

  function changeTheme(value: 'dark' | 'light') {
    if (!applyTheme(value)) setStorageAvailable(false);
  }

  const unlisted = policy ? systems.filter(system => !isAllowlisted(system.baseUrl, policy.allowedOrigins)) : [];
  const transport = credentialTransportEligibility(secure, policy?.secureTransport);
  const needsAttention = policyFailed || !secure || Boolean(policy && (!transport.canWriteCredentials || !policy.encryptionAvailable || !policy.allowedOrigins.length || unlisted.length));

  return (
    <div className={styles.layout}>
      <PageHeading title="Settings" />
      {!shown && <Skeleton label="Loading settings" rows={3} height={110} />}
      <div style={{ display: shown ? 'contents' : 'none' }}>

      {needsAttention && (
        <div className={styles.alerts}>
          {policyFailed && (
            <Notice title="Cannot check the server settings" tone="warning">
              <Button variant="secondary" onClick={retryPolicy}>Try again</Button>
            </Notice>
          )}
          {(!secure || (policy && !transport.canWriteCredentials)) && (
            <Notice title={transport.warningTitle ?? 'Use a secure connection'} tone="warning">{transport.warningMessage}</Notice>
          )}
          {policy && !policy.encryptionAvailable && (
            <Notice title="Tokens cannot be saved" tone="warning">Ask your administrator to turn on credential encryption.</Notice>
          )}
          {policy && policy.allowedOrigins.length === 0 && (
            <Notice title="No addresses are approved" tone="warning">Ask your administrator to approve the addresses of your services.</Notice>
          )}
          {policy && policy.allowedOrigins.length > 0 && unlisted.length > 0 && (
            <Notice title={unlisted.length === 1 ? 'This service cannot be reached yet' : 'These services cannot be reached yet'} tone="warning">
              <p>Ask your administrator to approve {unlisted.length === 1 ? 'its address' : 'their addresses'}.</p>
              <ul>{unlisted.map(system => <li key={system.id}><Link href={`/targets/detail/?id=${encodeURIComponent(system.id)}&screen=settings`}>{system.name}</Link> <code>{system.baseUrl}</code></li>)}</ul>
            </Notice>
          )}
        </div>
      )}

      <section className={styles.card} aria-label="Display">
        <Choice label="Theme" value={theme} options={[['dark', 'Dark'], ['light', 'Light']]} onChange={value => changeTheme(value as 'dark' | 'light')} />
        <Choice label="Spacing" value={compact ? 'compact' : 'standard'} options={[['standard', 'Standard'], ['compact', 'Compact']]} onChange={value => toggleCompact(value === 'compact')} />
        {!storageAvailable && <p className={styles.cardFoot}>Your browser cannot save these choices. They last until you close this page.</p>}
      </section>

      <RuntimeVerifiersPanel
        secure={secure}
        policy={policy}
        onReady={onCheckersReady}
        defaultProjectNamespace={selectedProject?.namespace ?? ''}
      />

      {policy && policy.allowedOrigins.length > 0 && (
        <details className={styles.originDisclosure}>
          <summary>Approved addresses</summary>
          <ul className={styles.originList}>
            {policy.allowedOrigins.map(origin => <li key={origin}><code>{origin}</code></li>)}
          </ul>
        </details>
      )}
      </div>
    </div>
  );
}

function Choice({ label, value, options, onChange }: { label: string; value: string; options: [string, string][]; onChange: (value: string) => void }) {
  return (
    <div className={styles.prefRow}>
      <span>{label}</span>
      <div className={styles.segmented} role="group" aria-label={label}>
        {options.map(([key, name]) => (
          <button key={key} type="button" className={styles.segButton} aria-pressed={value === key} onClick={() => onChange(key)}>{name}</button>
        ))}
      </div>
    </div>
  );
}
