'use client';

import Link from 'next/link';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import { useSystemScope } from '../../components/system-scope';
import controls from '../../components/form-controls.module.css';
import { api } from '../../lib/api';
import type { ConnectionPolicy } from '../targets/connection-types';
import {
  credentialTransportEligibility,
} from '../targets/transport-eligibility';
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

export function SettingsWorkspace() {
  const { scopedSystems: systems, selectedProject, loading } = useSystemScope();
  const compact = useSyncExternalStore(subscribeCompactLayout, getCompactLayout, () => false);
  const theme = useSyncExternalStore(subscribeTheme, getStoredTheme, () => 'dark' as const);
  const [storageAvailable, setStorageAvailable] = useState(true);
  const [policy, setPolicy] = useState<ConnectionPolicy | null>(null);
  const [secure, setSecure] = useState(true);

  useEffect(() => {
    setSecure(window.isSecureContext);
    let active = true;
    const controller = new AbortController();
    void api<ConnectionPolicy>('/api/integrations/config', { signal: controller.signal })
      .then(res => { if (active) setPolicy(res); })
      .catch(() => {});
    return () => { active = false; controller.abort(); };
  }, []);

  function toggleCompact(value: boolean) {
    if (!applyCompactLayout(value)) setStorageAvailable(false);
  }

  function changeTheme(value: 'dark' | 'light') {
    if (!applyTheme(value)) setStorageAvailable(false);
  }

  return (
    <div className={styles.layout}>
      <PageHeading title="Settings" />

      <div className={styles.grid}>
        <div className={styles.column}>
          <section className={styles.card} aria-labelledby="workspace-prefs-title">
            <div className={styles.cardHead}>
              <div className={styles.cardTitleRow}>
                <Icon name="sliders" width={16} height={16} />
                <h2 id="workspace-prefs-title">Workspace preferences</h2>
              </div>
            </div>

            <div className={styles.rowList}>
              <div className={styles.prefRow}>
                <div className={styles.prefCopy}>
                  <strong>Appearance</strong>
                </div>
                <div className={styles.segmented} role="group" aria-label="Appearance theme">
                  <button
                    type="button"
                    className={styles.segButton}
                    aria-pressed={theme === 'dark'}
                    onClick={() => changeTheme('dark')}
                  >
                    <Icon name="moon" width={14} height={14} />Dark
                  </button>
                  <button
                    type="button"
                    className={styles.segButton}
                    aria-pressed={theme === 'light'}
                    onClick={() => changeTheme('light')}
                  >
                    <Icon name="sun" width={14} height={14} />Light
                  </button>
                </div>
              </div>

              <div className={styles.prefRow}>
                <div className={styles.prefCopy}>
                  <strong>Layout density</strong>
                </div>
                <div className={styles.segmented} role="group" aria-label="Compact layout">
                  <button
                    type="button"
                    className={styles.segButton}
                    aria-pressed={!compact}
                    onClick={() => toggleCompact(false)}
                  >
                    Standard
                  </button>
                  <button
                    type="button"
                    className={styles.segButton}
                    aria-pressed={compact}
                    onClick={() => toggleCompact(true)}
                  >
                    Compact
                  </button>
                </div>
              </div>
            </div>

            {!storageAvailable && (
              <div className={styles.cardFoot}>
                Browser storage is unavailable. Changes apply for this visit only.
              </div>
            )}
          </section>

          <section className={styles.card} aria-labelledby="platform-readiness-title">
            {(() => {
              const transport = credentialTransportEligibility(secure, policy?.secureTransport);
              const platformReady = Boolean(policy && transport.canWriteCredentials && policy.encryptionAvailable && policy.allowedOrigins.length > 0);
              return (
                <>
                  <div className={styles.cardHead}>
                    <div className={styles.cardTitleRow}>
                      <Icon name="shield" width={16} height={16} />
                      <h2 id="platform-readiness-title">Platform readiness</h2>
                    </div>
                    {policy && (
                      <StatusBadge tone={platformReady ? 'success' : 'warning'}>
                        {platformReady ? 'Ready' : 'Attention'}
                      </StatusBadge>
                    )}
                  </div>

                  <div className={styles.rowList}>
                    <div className={styles.statusRow}>
                      <div className={styles.statusCopy}>
                        <strong>Browser connection</strong>
                        {!secure && <small>Open Loadpilot over HTTPS before entering credentials.</small>}
                      </div>
                      <StatusBadge tone={secure ? 'success' : 'danger'}>
                        {secure ? 'Secure' : 'Not secure'}
                      </StatusBadge>
                    </div>
                    <div className={styles.statusRow}>
                      <div className={styles.statusCopy}>
                        <strong>Credential updates</strong>
                        {policy && !transport.canWriteCredentials && (
                          <small>{transport.warningMessage}</small>
                        )}
                      </div>
                      <StatusBadge tone={!policy ? 'neutral' : transport.canWriteCredentials ? 'success' : 'warning'}>
                        {!policy ? 'Checking…' : transport.canWriteCredentials ? 'Allowed' : 'Blocked'}
                      </StatusBadge>
                    </div>
                    <div className={styles.statusRow}>
                      <div className={styles.statusCopy}>
                        <strong>Credential encryption</strong>
                        {policy && !policy.encryptionAvailable && <small>Ask your administrator to enable server encryption before saving tokens.</small>}
                      </div>
                      <StatusBadge tone={!policy ? 'neutral' : policy.encryptionAvailable ? 'success' : 'danger'}>
                        {!policy ? 'Checking…' : policy.encryptionAvailable ? 'Active' : 'Not configured'}
                      </StatusBadge>
                    </div>
                    <div className={styles.statusRow}>
                      <div className={styles.statusCopy}>
                        <strong>Allowed destinations</strong>
                        {policy && policy.allowedOrigins.length === 0 && <small>No API or cluster endpoints are permitted yet.</small>}
                      </div>
                      <StatusBadge tone={!policy ? 'neutral' : policy.allowedOrigins.length > 0 ? 'success' : 'warning'}>
                        {!policy ? 'Checking…' : policy.allowedOrigins.length > 0 ? `${policy.allowedOrigins.length} allowed` : 'None configured'}
                      </StatusBadge>
                    </div>
                  </div>
                </>
              );
            })()}

            {policy && policy.allowedOrigins.length > 0 && (
              <details className={styles.originDisclosure}>
                <summary>View allowlisted origins ({policy.allowedOrigins.length})</summary>
                <ul className={styles.originList}>
                  {policy.allowedOrigins.map(origin => <li key={origin}>{origin}</li>)}
                </ul>
              </details>
            )}
          </section>

          <RuntimeVerifiersPanel
            secure={secure}
            policy={policy}
            defaultProjectNamespace={selectedProject?.namespace ?? ''}
          />
        </div>

        <section className={styles.card} aria-labelledby="connection-settings-title">
          <div className={styles.cardHead}>
            <div className={styles.cardTitleRow}>
              <Icon name="server" width={16} height={16} />
              <h2 id="connection-settings-title">Service connections</h2>
              {selectedProject && <span className={styles.projectTag}>{selectedProject.name}</span>}
            </div>
            <Link className={controls.textLink} href={selectedProject ? `/targets/detail/?new=1&project=${encodeURIComponent(selectedProject.namespace)}` : '/targets/detail/?new=1'}>
              <Icon name="plus" width={14} height={14} />Add service
            </Link>
          </div>

          {loading && systems.length === 0 && (
            <div className={styles.emptyBody}>
              <p role="status">Loading services…</p>
            </div>
          )}

          {!loading && systems.length === 0 && (
            <div className={styles.emptyBody}>
              <p>No active services yet.</p>
              <Link className={controls.button} href="/targets/detail/?new=1">
                <Icon name="plus" width={15} height={15} />Add service
              </Link>
            </div>
          )}

          {systems.length > 0 && (
            <ul className={styles.systemList}>
              {systems.map(system => (
                <li key={system.id}>
                  <Link className={styles.systemRow} href={`/targets/detail/?id=${encodeURIComponent(system.id)}&screen=settings`}>
                    <div className={styles.systemLead}>
                      <span className={styles.systemInfo}>
                        <strong>{system.name}</strong>
                        <small>{system.namespace} / {system.deployment} · <code>{system.baseUrl}</code></small>
                      </span>
                    </div>
                    <span className={styles.systemMeta}>
                      {system.environment === 'PRODUCTION' && <StatusBadge tone="warning">Production lock</StatusBadge>}
                      <span className={styles.rowCue}>Settings <Icon name="arrow" width={13} height={13} /></span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
