'use client';

import Link from 'next/link';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { Button, Notice } from '../../components/form-controls';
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
import { isAllowlisted } from './verifier-status';

export function SettingsWorkspace() {
  const { systems: loadedSystems, total, scopedSystems: systems, selectedProject, loading, error: servicesError, refresh: refreshServices } = useSystemScope();
  const compact = useSyncExternalStore(subscribeCompactLayout, getCompactLayout, () => false);
  const theme = useSyncExternalStore(subscribeTheme, getStoredTheme, () => 'dark' as const);
  const [storageAvailable, setStorageAvailable] = useState(true);
  const [policy, setPolicy] = useState<ConnectionPolicy | null>(null);
  const [policyFailed, setPolicyFailed] = useState(false);
  const [policyAttempt, setPolicyAttempt] = useState(0);
  const [secure, setSecure] = useState(true);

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

  const addServiceHref = selectedProject ? `/targets/detail/?new=1&project=${encodeURIComponent(selectedProject.namespace)}` : '/targets/detail/?new=1';
  const unlisted = policy ? systems.filter(system => !isAllowlisted(system.baseUrl, policy.allowedOrigins)) : [];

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
                <div className={styles.segmented} role="group" aria-label="Layout density">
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
              const pendingLabel = policyFailed ? 'Unavailable' : 'Checking…';
              const platformReady = Boolean(policy && transport.canWriteCredentials && policy.encryptionAvailable && policy.allowedOrigins.length > 0 && unlisted.length === 0);
              return (
                <>
                  <div className={styles.cardHead}>
                    <div className={styles.cardTitleRow}>
                      <Icon name="shield" width={16} height={16} />
                      <h2 id="platform-readiness-title">Platform readiness</h2>
                    </div>
                    <StatusBadge tone={!policy ? 'neutral' : platformReady ? 'success' : 'warning'}>
                      {!policy ? pendingLabel : platformReady ? 'Ready' : 'Attention'}
                    </StatusBadge>
                  </div>

                  {policyFailed && (
                    <div className={styles.verifierNoticeWrap}>
                      <Notice title="Could not load platform policy" tone="warning">
                        <p>Credential and destination checks are unavailable.</p>
                        <div className={styles.statusActions}>
                          <Button variant="secondary" onClick={retryPolicy}>Try again</Button>
                        </div>
                      </Notice>
                    </div>
                  )}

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
                        {!policy ? pendingLabel : transport.canWriteCredentials ? 'Allowed' : 'Blocked'}
                      </StatusBadge>
                    </div>
                    <div className={styles.statusRow}>
                      <div className={styles.statusCopy}>
                        <strong>Credential encryption</strong>
                        {policy && !policy.encryptionAvailable && <small>Ask your administrator to enable server encryption before saving tokens.</small>}
                      </div>
                      <StatusBadge tone={!policy ? 'neutral' : policy.encryptionAvailable ? 'success' : 'danger'}>
                        {!policy ? pendingLabel : policy.encryptionAvailable ? 'Active' : 'Not configured'}
                      </StatusBadge>
                    </div>
                    <div className={styles.statusRow}>
                      <div className={styles.statusCopy}>
                        <strong>Connection-check destinations</strong>
                        {policy && policy.allowedOrigins.length === 0 && <small>No API or cluster endpoints are permitted yet.</small>}
                        {policy && policy.allowedOrigins.length > 0 && unlisted.length > 0 && (
                          <small>
                            {unlisted.length === 1 ? '1 service address is' : `${unlisted.length} service addresses are`} not on the allowlist, so connection checks are refused. Ask your administrator to add {unlisted.length === 1 ? 'it' : 'them'}.
                          </small>
                        )}
                      </div>
                      <StatusBadge tone={!policy ? 'neutral' : policy.allowedOrigins.length > 0 && unlisted.length === 0 ? 'success' : 'warning'}>
                        {!policy ? pendingLabel : policy.allowedOrigins.length === 0 ? 'None configured' : unlisted.length > 0 ? `${unlisted.length} not listed` : `${policy.allowedOrigins.length} allowed`}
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
        </div>

        <div className={styles.column}>
          <section className={styles.card} aria-labelledby="connection-settings-title">
            <div className={styles.cardHead}>
              <div className={styles.cardTitleRow}>
                <Icon name="server" width={16} height={16} />
                <h2 id="connection-settings-title">Service connections</h2>
                {selectedProject && <span className={styles.projectTag}>{selectedProject.name}</span>}
              </div>
              <Link className={`${controls.button} ${controls.secondary}`} href={addServiceHref}>
                <Icon name="plus" width={14} height={14} />Add service
              </Link>
            </div>

            {loading && systems.length === 0 && (
              <div className={styles.emptyBody}>
                <p role="status">Loading services…</p>
              </div>
            )}

            {servicesError && (
              <div className={styles.verifierNoticeWrap}>
                <Notice title="Could not load services" tone="error">
                  <p>{servicesError}</p>
                  <div className={styles.statusActions}>
                    <Button variant="secondary" busy={loading} onClick={refreshServices}>Try again</Button>
                  </div>
                </Notice>
              </div>
            )}

            {!loading && !servicesError && systems.length === 0 && (
              <div className={styles.emptyBody}>
                <p>No active services yet.</p>
                <Link className={controls.button} href={addServiceHref}>
                  <Icon name="plus" width={15} height={15} />Add service
                </Link>
              </div>
            )}

            {systems.length > 0 && (
              <ul className={styles.systemList}>
                {systems.map(system => (
                  <li key={system.id}>
                    <Link className={styles.systemRow} href={`/targets/detail/?id=${encodeURIComponent(system.id)}&screen=settings`}>
                      <span className={styles.systemInfo}>
                        <span className={styles.nameLine}>
                          <strong>{system.name}</strong>
                          {system.environment === 'PRODUCTION' && <StatusBadge tone="warning">Production lock</StatusBadge>}
                          {unlisted.includes(system) && <StatusBadge tone="warning">Not on allowlist</StatusBadge>}
                        </span>
                        <small>{system.namespace} / {system.deployment} · <code>{system.baseUrl}</code></small>
                      </span>
                      <span className={styles.rowCue}>Settings <Icon name="arrow" width={13} height={13} /></span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}

            {total !== null && total > loadedSystems.length && (
              <div className={styles.cardFoot}>
                Only the first {loadedSystems.length} of {total} services are loaded. <Link href="/targets/">View all services</Link>
              </div>
            )}
          </section>

          <RuntimeVerifiersPanel
            secure={secure}
            policy={policy}
            defaultProjectNamespace={selectedProject?.namespace ?? ''}
          />
        </div>
      </div>
    </div>
  );
}
