'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { Button, Notice } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import guide from '../../components/task-guide.module.css';
import { api } from '../../lib/api';
import type { TargetPage } from '../targets/types';
import styles from './settings-workspace.module.css';

export function SettingsWorkspace() {
  const [compact, setCompact] = useState(false);
  const [storageAvailable, setStorageAvailable] = useState(true);
  const [targets, setTargets] = useState<TargetPage>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    try {
      const value = localStorage.getItem('loadpilot:compact-layout') === 'true';
      setCompact(value);
      document.documentElement.dataset.compactLayout = String(value);
    } catch {
      setStorageAvailable(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void api<TargetPage>('/api/targets?offset=0&limit=12&includeArchived=false')
      .then(value => { if (active) setTargets(value); })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : 'Cannot load systems.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [retry]);

  function toggleCompact(value: boolean) {
    setCompact(value);
    document.documentElement.dataset.compactLayout = String(value);
    try {
      localStorage.setItem('loadpilot:compact-layout', String(value));
    } catch {
      setStorageAvailable(false);
    }
  }

  return (
    <div className={styles.layout}>
      <PageHeading
        title="Settings"
        description="Manage workspace display preferences and jump directly to each system’s Kubernetes, worker and monitoring connections."
        actions={<Link className={guide.secondary} href="/targets/">All systems <Icon name="arrow" width={14} height={14} /></Link>}
      />

      <div className={styles.grid}>
        <section className={styles.card} aria-labelledby="workspace-prefs-title">
          <div className={styles.cardHead}>
            <h2 id="workspace-prefs-title">Workspace preferences</h2>
          </div>
          <div className={styles.cardBody}>
            <label className={styles.toggleRow}>
              <input type="checkbox" checked={compact} onChange={event => toggleCompact(event.target.checked)} />
              <span>
                <strong>Compact layout</strong>
                <small>Use tighter vertical spacing around workspace content and navigation.</small>
              </span>
            </label>
            <p className={styles.hint}>
              {storageAvailable ? 'Display preferences apply immediately and persist in this browser.' : 'Browser storage is unavailable. Changes apply for this visit only.'}
            </p>
          </div>
        </section>

        <section className={styles.card} aria-labelledby="connection-settings-title">
          <div className={styles.cardHead}>
            <h2 id="connection-settings-title">System connections</h2>
            <Link className={guide.textLink} href="/targets/detail/?new=1">
              <Icon name="plus" width={14} height={14} />Register system
            </Link>
          </div>
          <div className={styles.cardBody}>
            <p className={styles.hint}>
              Open a system’s Settings view to configure its Kubernetes inspection endpoint, scoped worker execution credential, and optional Prometheus monitoring link.
            </p>
            {loading && <p role="status" className={styles.hint}>Loading registered systems…</p>}
            {error && (
              <div className={styles.errorBox}>
                <Notice title="Cannot load systems" tone="error">{error}</Notice>
                <div><Button variant="secondary" onClick={() => setRetry(v => v + 1)}>Try again</Button></div>
              </div>
            )}
            {!loading && !error && targets && targets.items.length === 0 && (
              <p className={styles.hint}>No active systems registered yet. Register a system to configure its connections.</p>
            )}
            {!loading && !error && targets && targets.items.length > 0 && (
              <ul className={styles.systemList}>
                {targets.items.map(system => (
                  <li key={system.id}>
                    <Link href={`/targets/detail/?id=${encodeURIComponent(system.id)}&screen=settings`} className={styles.systemRow}>
                      <span className={styles.systemInfo}>
                        <strong>{system.name}</strong>
                        <small>{system.namespace} / {system.deployment} / {system.container}</small>
                      </span>
                      <span className={styles.systemMeta}>
                        <StatusBadge tone="info">{system.environment.toLowerCase()}</StatusBadge>
                        <span className={styles.rowCue}>Configure <Icon name="arrow" width={13} height={13} /></span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
