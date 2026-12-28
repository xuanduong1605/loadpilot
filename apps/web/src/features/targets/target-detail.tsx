'use client';

import { useSearchParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Notice } from '../../components/form-controls';
import formStyles from '../../components/form-controls.module.css';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import Link from 'next/link';
import { Skeleton } from '../../components/skeleton';
import { useSystemScope } from '../../components/system-scope';
import { api, mutate } from '../../lib/api';
import { UUID_PATTERN } from '../../lib/format';
import { FeatureNav } from '../../components/feature-nav';
import { TargetForm } from './target-form';
import { ServiceQuickAdd } from './service-quick-add';
import { ConnectionPanel } from './connection-panel';
import { useConnectionChecks } from './connection-checks';
import type { Target } from './types';
import styles from './targets.module.css';
import detail from './system-detail.module.css';

export function TargetDetail() {
  const query = useSearchParams();
  const router = useRouter();
  const { systems, selectedId, setSelectedId } = useSystemScope();
  const { invalidate } = useConnectionChecks();
  const id = query.get('id');
  const create = query.get('new') === '1';
  const requested = query.get('screen');
  const screen = requested === 'settings' || requested === 'connections' ? 'settings' : 'overview';
  const [target, setTarget] = useState<Target>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [pending, setPending] = useState(false);
  const request = useRef(0);
  const valid = !!id && UUID_PATTERN.test(id);
  // The page appears in one step, after the service and its connection have both loaded.
  const view = `${id}:${screen}`;
  const [readyView, setReadyView] = useState('');
  const onReady = useCallback(() => setReadyView(view), [view]);
  const load = useCallback(async (signal?: AbortSignal) => {
    const ticket = ++request.current;
    if (!valid || create) return;
    setLoading(true); setError('');
    try { const result = await api<Target>(`/api/targets/${id}`, { signal }); if (request.current === ticket) { setTarget(result); setEditing(false); } }
    catch (reason) { if (request.current === ticket && !signal?.aborted) { setTarget(undefined); setError(reason instanceof Error ? reason.message : 'Cannot load this service.'); } }
    finally { if (request.current === ticket) setLoading(false); }
  }, [id, valid, create]);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => { request.current++; controller.abort(); };
  }, [load]);
  useEffect(() => { setEditing(false); setConfirmArchive(false); }, [id, screen]);
  useEffect(() => {
    if (!create && valid && id && id !== selectedId && systems.some(item => item.id === id)) {
      setSelectedId(id);
    }
  }, [create, valid, id, selectedId, systems, setSelectedId]);
  async function archive() {
    if (!target || pending) return;
    setPending(true); setError('');
    try {
      setTarget(await mutate<Target>(`/api/targets/${target.id}/archive`, 'POST', { revision: target.revision }));
      invalidate(target.id);
      setConfirmArchive(false);
      window.dispatchEvent(new Event('loadpilot:targets-changed'));
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Cannot archive this service.'); }
    finally { setPending(false); }
  }
  function saved(value: Target, check = false) {
    invalidate(value.id); setTarget(value); setEditing(false);
    window.dispatchEvent(new Event('loadpilot:targets-changed'));
    if (create) router.replace(`/targets/detail/?id=${value.id}${check ? '&check=1' : ''}`);
  }
  const record = !create && target?.id === id ? target : undefined;
  const initialProject = query.get('project');
  return <>
    <PageHeading
      title={create ? 'Add service' : (record?.name ?? 'Service')}
      breadcrumbs={[
        { label: 'Services', href: '/targets/' },
      ]}
      actions={record && <>
        {record.environment === 'PRODUCTION' && <StatusBadge tone="warning">Production lock</StatusBadge>}
        {record.archivedAt
          ? <StatusBadge>Archived</StatusBadge>
          : <Link className={formStyles.button} href="/experiments/new/">New experiment</Link>}
      </>} />
    {error && <><Notice title="Cannot complete this action" tone="error">{error}</Notice><div className={styles.actions}><Button onClick={() => void load()}>Reload service</Button></div></>}
    {!create && !valid && <Notice title="Service not found"><Link className={formStyles.textLink} href="/targets/">View services</Link></Notice>}
    {create ? <ServiceQuickAdd initialProject={initialProject} onSaved={saved} onCancel={() => router.push('/targets/')} /> : valid && <>
      <FeatureNav label="Service" items={[
        { label: 'Metrics', href: '/targets/detail/?id=' + id, active: screen === 'overview' },
        { label: 'Settings', href: '/targets/detail/?id=' + id + '&screen=settings', active: screen === 'settings' },
      ]} />
      {!error && !(record && (record.archivedAt || readyView === view)) && <Skeleton label="Loading service" rows={6} height={72} />}
      {target && target.id === id && <div style={{ display: target.archivedAt || readyView === view ? 'contents' : 'none' }}>
      {screen === 'overview' && (
        target.archivedAt
          ? <p className={detail.archived}>Archived services cannot be tested. Past runs are kept.</p>
          : <ConnectionPanel key={`${target.id}:${target.revision}:overview`} target={target} screen="overview" onReady={onReady} inspectOnMount={query.get('check') === '1'} />
      )}
      {screen === 'settings' && <div className={detail.settingsStack}>
        <section className={detail.settingsCard} aria-labelledby="service-details-title">
          <div className={detail.settingsCardHead}>
            <div className={detail.settingsTitleRow}>
              <h2 id="service-details-title">Service</h2>
            </div>
            {!editing && !target.archivedAt && (
              <div className={detail.settingsCardActions}>
                <Button variant="secondary" onClick={() => setEditing(true)}>Edit service</Button>
              </div>
            )}
          </div>
          <div className={detail.settingsCardBody}>
            {editing ? (
              <TargetForm key={`${target.id}:${target.revision}`} target={target} onSaved={saved} onCancel={() => setEditing(false)} />
            ) : (
              <dl className={detail.kvGrid}>
                <div className={detail.kvItem}>
                  <dt>Service URL</dt>
                  <dd className={detail.kvValueMono}>{target.baseUrl}</dd>
                </div>
                <div className={detail.kvItem}>
                  <dt>Namespace</dt>
                  <dd className={detail.kvValueMono}>{target.namespace}</dd>
                </div>
                <div className={detail.kvItem}>
                  <dt>Deployment</dt>
                  <dd className={detail.kvValueMono}>{target.deployment}</dd>
                </div>
                <div className={detail.kvItem}>
                  <dt>Container</dt>
                  <dd className={detail.kvValueMono}>{target.container}</dd>
                </div>
              </dl>
            )}
          </div>
        </section>

        {!target.archivedAt && <ConnectionPanel key={`${target.id}:${target.revision}:settings`} target={target} screen="settings" onReady={onReady} onSaved={() => {
          invalidate(target.id); router.replace(`/targets/detail/?id=${target.id}&check=1`);
        }} />}

        {!target.archivedAt && (
          <section className={detail.archive} aria-label="Archive service">
            {confirmArchive ? <>
              <p>Archive <strong>{target.name}</strong>? It is hidden from lists. Its runs are kept.</p>
              <Button variant="secondary" disabled={pending} onClick={() => setConfirmArchive(false)}>Cancel</Button>
              <Button variant="danger" busy={pending} onClick={() => void archive()}>Archive {target.name}</Button>
            </> : (
              <Button variant="danger" onClick={() => setConfirmArchive(true)}>Archive service</Button>
            )}
          </section>
        )}
      </div>}
      </div>}
    </>}
  </>;
}
