'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Notice } from '../../components/form-controls';
import formStyles from '../../components/form-controls.module.css';
import { StatusBadge } from '../../components/console-ui';
import { api, mutate } from '../../lib/api';
import { formatUtcDateTime } from '../../lib/format';
import { cleanUserMessage } from '../../lib/user-errors';
import { ChangeAccessCard } from './change-access-card';
import { ConnectionForm } from './connection-form';
import { DynamicMetricsPanel } from './dynamic-metrics-panel';
import { ExecutionCredentialForm } from './execution-credential-form';
import { useConnectionChecks } from './connection-checks';
import { Icon } from '../../components/icon';
import { Skeleton } from '../../components/skeleton';
import { resourceSummary, validUsage } from './resources';
import { classifyTargetReadiness, classifyUnifiedConnectionStatus, type RecoveryAction } from './readiness-diagnostics';
import type { ConnectionPolicy, ConnectionView, InspectionRenewalResult } from './connection-types';
import type { Target } from './types';
import styles from './system-detail.module.css';

const number = (value: number | null | undefined, divisor = 1) => value == null ? 'Unavailable' : new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value / divisor);
const POD_LIMIT = 10;
const expiryText = (iso: string) => `${Date.parse(iso) <= Date.now() ? 'Expired' : 'Expires'} ${formatUtcDateTime(iso)}`;

type PanelProps = { target: Target; /** Called once the first check has finished. */ onReady: () => void } & ({ screen: 'overview'; inspectOnMount?: boolean } | { screen: 'settings'; onSaved: () => void });

export function ConnectionPanel(props: PanelProps) {
  const { target, screen, onReady } = props;
  const inspectOnMount = screen === 'overview' && props.inspectOnMount;
  const { checks: systemChecks, inspect } = useConnectionChecks();
  const check = systemChecks[target.id]?.revision === target.revision ? systemChecks[target.id] : undefined;
  const [connection, setConnection] = useState<ConnectionView>();
  const [policy, setPolicy] = useState<ConnectionPolicy>();
  const [editing, setEditing] = useState(false);
  const snapshot = check?.snapshot?.connectionRevision === connection?.revision ? check?.snapshot : undefined;
  const pending = check?.pending ?? false;
  const [error, setError] = useState('');
  const [auto, setAuto] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [catalogTick, setCatalogTick] = useState(0);
  const [allPods, setAllPods] = useState(false);
  const [metricsReady, setMetricsReady] = useState(false);
  const onMetricsReady = useCallback(() => setMetricsReady(true), []);

  // Inspection renewal / verification / override-removal actions
  const [renewingInspection, setRenewingInspection] = useState(false);
  const [verifyingInspection, setVerifyingInspection] = useState(false);
  const [removingOverride, setRemovingOverride] = useState(false);
  const [inspectionActionResult, setInspectionActionResult] = useState<InspectionRenewalResult>();

  const mounted = useRef(true);
  const initialInspection = useRef(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    setError('');
    try {
      const [saved, allowed] = await Promise.all([
        api<ConnectionView>(`/api/integrations/targets/${target.id}/connection`, { signal }),
        screen === 'settings' ? api<ConnectionPolicy>('/api/integrations/config', { signal }) : undefined,
      ]);
      if (mounted.current && !signal?.aborted) { setConnection(saved); setPolicy(allowed); }
    } catch (reason) { if (mounted.current && !signal?.aborted) setError(reason instanceof Error ? reason.message : 'Cannot load connection settings.'); }
  }, [target.id, screen]);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void load(controller.signal);
    const clock = screen === 'overview' ? window.setInterval(() => setNow(Date.now()), 5000) : undefined;
    return () => {
      mounted.current = false;
      controller.abort();
      if (clock !== undefined) window.clearInterval(clock);
    };
  }, [load, screen]);

  const refresh = useCallback((background = false) => {
    setCatalogTick(v => v + 1);
    return inspect(target, connection?.revision, background ? { background: true } : undefined);
  }, [inspect, target, connection?.revision]);

  useEffect(() => {
    if (screen === 'overview' && connection && !initialInspection.current) {
      initialInspection.current = true;
      if (inspectOnMount || (!pending && !snapshot && !check?.error)) void refresh(false);
    }
  }, [screen, inspectOnMount, connection, pending, snapshot, check?.error, refresh]);

  useEffect(() => {
    if (snapshot) {
      setNow(Date.now());
      if (snapshot.kubernetes.state !== 'READY') setAuto(false);
    }
  }, [snapshot]);

  useEffect(() => { if (check?.error) setAuto(false); }, [check?.error]);

  const checkFinished = Boolean(snapshot || check?.error || (check && !check.pending));
  const settled = Boolean(error) || (screen === 'settings'
    ? Boolean(connection && policy)
    : connection?.revision === 0 || Boolean(connection && checkFinished && metricsReady));
  useEffect(() => { if (settled) onReady(); }, [settled, onReady]);

  useEffect(() => {
    if (!auto || screen !== 'overview') return;
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refresh(true);
        void load();
      }
    }, 15_000);
    return () => window.clearInterval(interval);
  }, [auto, screen, refresh, load]);

  async function verifyInspectionNow() {
    if (verifyingInspection || renewingInspection) return;
    setVerifyingInspection(true);
    setInspectionActionResult(undefined);
    try {
      const outcome = await mutate<InspectionRenewalResult>(
        `/api/integrations/targets/${target.id}/connection/verify`, 'POST', {});
      if (!mounted.current) return;
      setInspectionActionResult(outcome);
      await load();
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
    } catch (reason) {
      if (mounted.current) {
        setInspectionActionResult({
          state: 'UNAVAILABLE',
          renewalStatus: 'ACTION_REQUIRED',
          message: reason instanceof Error ? reason.message : 'Cannot check the connection.',
          renewed: false,
          inherited: Boolean(connection?.inherited),
          autoRenewable: false,
        });
      }
    } finally {
      if (mounted.current) setVerifyingInspection(false);
    }
  }

  async function renewInspectionNow() {
    if (renewingInspection || verifyingInspection) return;
    setRenewingInspection(true);
    setInspectionActionResult(undefined);
    try {
      const outcome = await mutate<InspectionRenewalResult>(
        `/api/integrations/targets/${target.id}/connection/renew`, 'POST', {});
      if (!mounted.current) return;
      setInspectionActionResult(outcome);
      await load();
      if (outcome.renewed && screen === 'overview') {
        void refresh(false);
      }
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
    } catch (reason) {
      if (mounted.current) {
        setInspectionActionResult({
          state: 'UNAVAILABLE',
          renewalStatus: 'RECONNECTING',
          message: reason instanceof Error ? reason.message : 'Cannot renew the token.',
          renewed: false,
          inherited: Boolean(connection?.inherited),
          autoRenewable: Boolean(connection?.inspectionAutoRenewable),
        });
      }
    } finally {
      if (mounted.current) setRenewingInspection(false);
    }
  }

  async function removeServiceOverride() {
    if (removingOverride) return;
    setRemovingOverride(true);
    setInspectionActionResult(undefined);
    try {
      const updated = await mutate<ConnectionView>(
        `/api/integrations/targets/${target.id}/connection`, 'DELETE', undefined);
      if (mounted.current) {
        setConnection(updated);
        window.dispatchEvent(new Event('loadpilot:targets-changed'));
        if (screen === 'settings') props.onSaved();
      }
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : 'Cannot switch to the project connection.');
    } finally {
      if (mounted.current) setRemovingOverride(false);
    }
  }

  function renderRecoveryAction(action: RecoveryAction) {
    if (action.kind === 'verify-inspection') {
      return (
        <Button variant="secondary" busy={verifyingInspection} disabled={renewingInspection} onClick={() => void verifyInspectionNow()}>
          {action.label}
        </Button>
      );
    }
    if (action.kind === 'renew-inspection') {
      return (
        <Button variant="secondary" busy={renewingInspection} disabled={verifyingInspection} onClick={() => void renewInspectionNow()}>
          {action.label}
        </Button>
      );
    }
    if (action.kind === 'open-wizard') {
      return <Link className={`${formStyles.button} ${formStyles.secondary}`} href={`/projects/?wizard=1&project=${encodeURIComponent(target.namespace)}`}>{action.label}</Link>;
    }
    return <Link className={`${formStyles.button} ${formStyles.secondary}`} href={`/targets/detail/?id=${target.id}&screen=settings`}>{action.label}</Link>;
  }

  const stale = !!snapshot && now - Date.parse(snapshot.collectedAt) > 30_000;

  if (screen === 'settings') {
    if (editing && connection && policy) return <ConnectionForm target={target} connection={connection} policy={policy} onCancel={() => setEditing(false)} onSaved={props.onSaved} />;
    const configured = !!connection && connection.revision > 0;
    return <><section className={styles.settingsCard} aria-labelledby="connection-settings-title">
      <div className={styles.settingsCardHead}>
        <div className={styles.settingsTitleRow}>
          <h2 id="connection-settings-title">Cluster connection</h2>
        </div>
        {connection && policy && !error && (
          <div className={styles.settingsCardActions}>
            {configured && !connection.inspectionAutoRenewable && (
              <Button variant="secondary" busy={verifyingInspection} disabled={renewingInspection} onClick={() => void verifyInspectionNow()}>
                Turn on automatic renewal
              </Button>
            )}
            {configured && connection.inspectionAutoRenewable && (
              <Button variant="secondary" busy={renewingInspection} disabled={verifyingInspection} onClick={() => void renewInspectionNow()}>
                Renew token
              </Button>
            )}
            {configured && !connection.inherited && (
              <Button variant="secondary" busy={removingOverride} onClick={() => void removeServiceOverride()}>
                Use project connection
              </Button>
            )}
            <Button variant="secondary" onClick={() => setEditing(true)}>
              {configured ? (connection.inherited ? 'Use a separate connection' : 'Edit connection') : 'Set up connection'}
            </Button>
          </div>
        )}
      </div>
      <div className={styles.settingsCardBody}>
        {inspectionActionResult && (
          <Notice
            title={inspectionActionResult.renewed
              ? 'Cluster token renewed'
              : inspectionActionResult.autoRenewable
                ? 'Automatic renewal is on'
                : 'Automatic renewal is off'}
            tone={inspectionActionResult.renewed || inspectionActionResult.autoRenewable ? 'info' : 'warning'}
          >
            {cleanUserMessage(inspectionActionResult.message)}
            {inspectionActionResult.tokenExpiresAt && (
              <> Valid until {formatUtcDateTime(inspectionActionResult.tokenExpiresAt)}.</>
            )}
          </Notice>
        )}
        {error ? (
          <>
            <Notice title="Cannot load connection settings" tone="error">{error}</Notice>
            <div className={styles.settingsCardActions}><Button onClick={() => void load()}>Try again</Button></div>
          </>
        ) : !connection || !policy ? (
          <Skeleton label="Loading connection" rows={2} />
        ) : configured ? (
          <>
          <dl className={styles.kvGrid}>
            <div className={styles.kvItem}>
              <dt>Kubernetes URL</dt>
              <dd className={styles.kvValueMono}>{connection.kubernetesUrl || 'Not set'}</dd>
            </div>
            <div className={styles.kvItem}>
              <dt>Source</dt>
              <dd>{connection.inherited ? 'Project' : 'This service'}</dd>
            </div>
            {(!connection.hasKubernetesToken || connection.kubernetesTokenExpiresAt) && (
              <div className={styles.kvItem}>
                <dt>Cluster token</dt>
                <dd>{connection.hasKubernetesToken && connection.kubernetesTokenExpiresAt ? expiryText(connection.kubernetesTokenExpiresAt) : 'Not set'}</dd>
              </div>
            )}
            {connection.inspectionAutoRenewable && (
              <div className={styles.kvItem}>
                <dt>Automatic renewal</dt>
                <dd>On</dd>
              </div>
            )}
            {connection.prometheusUrl && (
              <div className={styles.kvItem}>
                <dt>Prometheus URL</dt>
                <dd className={styles.kvValueMono}>{connection.prometheusUrl}</dd>
              </div>
            )}
            {connection.hasPrometheusToken && connection.prometheusAuthMode !== 'SHARED_KUBERNETES' && (
              <div className={styles.kvItem}>
                <dt>Prometheus token</dt>
                <dd>{connection.prometheusTokenExpiresAt ? expiryText(connection.prometheusTokenExpiresAt) : 'Saved'}</dd>
              </div>
            )}
          </dl>
          {connection.kubernetesTokenExpiresAt && (Date.parse(connection.kubernetesTokenExpiresAt) <= now || connection.kubernetesTokenExpiringSoon) && (
            <Notice
              title={Date.parse(connection.kubernetesTokenExpiresAt) <= now
                ? 'Cluster token expired'
                : 'Cluster token expires soon'}
              tone={Date.parse(connection.kubernetesTokenExpiresAt) <= now ? 'error' : 'warning'}
            >
              {connection.inspectionAutoRenewable && Date.parse(connection.kubernetesTokenExpiresAt) > now
                ? 'It renews automatically.'
                : 'Add a new token to keep CPU and memory metrics.'}
            </Notice>
          )}
          {connection.prometheusTokenExpiresAt && connection.prometheusAuthMode !== 'SHARED_KUBERNETES'
            && (Date.parse(connection.prometheusTokenExpiresAt) <= now || connection.prometheusTokenExpiringSoon) && (
            <Notice
              title={Date.parse(connection.prometheusTokenExpiresAt) <= now
                ? 'Prometheus token expired'
                : 'Prometheus token expires soon'}
              tone={Date.parse(connection.prometheusTokenExpiresAt) <= now ? 'error' : 'warning'}
            >
              Add a new token to keep disk, network and application metrics.
            </Notice>
          )}
          </>
        ) : (
          <p className={styles.setupCallout}>
            <Link href={`/projects/?wizard=1&project=${encodeURIComponent(target.namespace)}`}>Connect the whole project</Link> or set up this service only.
          </p>
        )}
      </div>
    </section>
      {connection && policy && !error && <ExecutionCredentialForm target={target} connection={connection}
        secureTransport={policy.secureTransport} encryptionAvailable={policy.encryptionAvailable}
        autoRenewalEnabled={policy.workerTokenAutoRenewal}
        onSaved={setConnection} />}
      {connection && policy && !error && connection.revision > 0 && <ChangeAccessCard target={target}
        canWrite={Boolean(policy.secureTransport) && policy.encryptionAvailable} />}
    </>;
  }

  if (connection?.revision === 0) return <Notice title="This service is not connected">
    <div><Link className={formStyles.button} href={`/projects/?wizard=1&project=${encodeURIComponent(target.namespace)}`}>Connect cluster</Link></div>
  </Notice>;

  const summary = snapshot ? resourceSummary(snapshot) : null;
  const readiness = classifyTargetReadiness(connection, snapshot, now);
  const unified = classifyUnifiedConnectionStatus(connection, snapshot, {
    nowMs: now,
    checkBusy: check?.busy,
    renewingNow: renewingInspection,
  });

  // Aggregate CPU/Memory requests and limits across inspected Pods for immediate headroom context
  const podCount = snapshot?.pods.length ?? 0;
  const cpuLimitTotal = podCount > 0 && snapshot!.pods.every(p => p.cpuLimitMillicores != null)
    ? snapshot!.pods.reduce((acc, p) => acc + (p.cpuLimitMillicores ?? 0), 0)
    : null;
  const memLimitTotal = podCount > 0 && snapshot!.pods.every(p => p.memoryLimitBytes != null)
    ? snapshot!.pods.reduce((acc, p) => acc + (p.memoryLimitBytes ?? 0), 0)
    : null;
  const degradedReplicas = summary?.readyPods != null && summary?.totalPods != null && summary.readyPods < summary.totalPods;
  const degradedCapabilities = unified.capabilities.filter(c => c.tone === 'danger' || c.tone === 'warning').length;

  return <div className={styles.overview}>
    <div className={styles.unifiedBar} role="region" aria-label="Service connection and refresh controls">
      <div className={styles.unifiedMain}>
        <div className={styles.unifiedSummary}>
          <span title={snapshot ? `Checked ${formatUtcDateTime(snapshot.collectedAt)}` : undefined}>
            <StatusBadge tone={snapshot || !pending ? unified.tone : 'neutral'}>{snapshot || !pending ? unified.label : 'Checking'}</StatusBadge>
          </span>
          {stale && !auto && <StatusBadge tone="warning">Out of date</StatusBadge>}
        </div>
        {unified.status !== 'CONNECTED' && (snapshot || !pending) && <p className={styles.unifiedText}>{unified.summary}</p>}
      </div>
      <div className={styles.unifiedActions}>
        {unified.primaryAction && renderRecoveryAction(unified.primaryAction)}
        <label className={styles.auto}>
          <input
            type="checkbox"
            checked={auto}
            disabled={!connection?.revision}
            aria-label="Auto-refresh every 15 seconds"
            onChange={event => { setAuto(event.target.checked); if (event.target.checked) void refresh(false); }}
          />
          <span title="Every 15 seconds">Auto-refresh</span>
        </label>
        <Button variant="secondary" busy={pending} disabled={!connection?.revision} aria-label="Refresh service data" onClick={() => void refresh(false)}>
          Refresh
        </Button>
      </div>
    </div>

    {inspectionActionResult && (
      <Notice
        title={inspectionActionResult.renewed
          ? 'Cluster token renewed'
          : inspectionActionResult.autoRenewable
            ? 'Automatic renewal is on'
            : 'Automatic renewal is off'}
        tone={inspectionActionResult.renewed || inspectionActionResult.autoRenewable ? 'info' : 'warning'}
      >
        {cleanUserMessage(inspectionActionResult.message)}
      </Notice>
    )}

    {(error || check?.error) && <Notice title="Connection check failed" tone="error">{error || check?.error}</Notice>}
    {!connection && (error ? <div className={styles.inlineLoading}><Button variant="secondary" onClick={() => void load()}>Try again</Button></div> : <Skeleton label="Loading connection" rows={5} />)}
    {readiness.workerCredential.state === 'EXPIRING_SOON' && (
      <Notice
        title="Worker token expires soon"
        tone="warning"
      >
        <Link href={`/targets/detail/?id=${target.id}&screen=settings`}>Renew it in Settings</Link>
      </Notice>
    )}

    {!!connection?.revision && (
      <DynamicMetricsPanel
        targetId={target.id}
        targetRevision={target.revision}
        connectionRevision={connection.revision}
        refreshTrigger={catalogTick}
        onReady={onMetricsReady}
      />
    )}

    {snapshot && <section className={styles.resourcePanel} aria-labelledby="pods-title">
      <h2 id="pods-title" className={styles.panelTitle}>Pods{degradedReplicas && <> <StatusBadge tone="warning">{summary.readyPods} of {summary.totalPods} ready</StatusBadge></>}</h2>
      {snapshot.pods.length > 0 ? (
        <div className={styles.tableWrap} role="region" aria-label="Pods" tabIndex={0}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Pod</th>
                <th>CPU (mCPU)</th>
                <th>CPU limit</th>
                <th>Memory (MiB)</th>
                <th>Memory limit</th>
                <th>Restarts</th>
              </tr>
            </thead>
            <tbody>
              {snapshot.pods.slice(0, allPods ? undefined : POD_LIMIT).map(pod => {
                const measured = validUsage(pod.usage, snapshot.collectedAt);
                return (
                  <tr key={pod.name}>
                    <th>
                      <span className={styles.podNameMono}>{pod.name}</span>
                      {pod.ready !== true && <> <StatusBadge tone="warning">{pod.ready == null ? pod.phase ?? 'Unknown' : 'Not ready'}</StatusBadge></>}
                    </th>
                    <td>{number(measured ? pod.usage.cpuMillicores : null)}</td>
                    <td>{pod.cpuLimitMillicores == null ? 'None' : number(pod.cpuLimitMillicores)}</td>
                    <td>{number(measured ? pod.usage.memoryBytes : null, 1048576)}</td>
                    <td>{pod.memoryLimitBytes == null ? 'None' : number(pod.memoryLimitBytes, 1048576)}</td>
                    <td data-alert={pod.restarts && pod.restarts > 0 ? 'warning' : undefined}>{number(pod.restarts)}</td>
                  </tr>
                );
              })}
            </tbody>
            {summary && snapshot.pods.length > 1 && <tfoot>
              <tr>
                <th>All pods</th>
                <td>{number(summary.cpuMillicores)}</td>
                <td>{cpuLimitTotal == null ? 'None' : number(cpuLimitTotal)}</td>
                <td>{number(summary.memoryBytes, 1048576)}</td>
                <td>{memLimitTotal == null ? 'None' : number(memLimitTotal, 1048576)}</td>
                <td>{number(summary.restarts)}</td>
              </tr>
            </tfoot>}
          </table>
          {!allPods && snapshot.pods.length > POD_LIMIT && (
            <Button variant="secondary" onClick={() => setAllPods(true)}>Show more</Button>
          )}
        </div>
      ) : <p className={styles.emptyPods}>No pods are running.</p>}
    </section>}

    <details className={styles.disclosure}>
      <summary>
        Connection details{degradedCapabilities > 0 ? ` (${degradedCapabilities} with a problem)` : ''}
      </summary>
      <div className={styles.capabilityGrid} aria-label="Connection details">
        {unified.capabilities.map(cap => (
          <article key={cap.id} className={styles.capabilityCard}>
            <div className={styles.capabilityHead}>
              <strong>{cap.name}</strong>
              <StatusBadge tone={cap.tone}>{cap.label}</StatusBadge>
            </div>
            {(cap.tone === 'warning' || cap.tone === 'danger') && <p>{cleanUserMessage(cap.detail)}</p>}
            {cap.expiresAt && (
              <span className={styles.capabilityMeta}>
                {expiryText(cap.expiresAt)}
              </span>
            )}
            {cap.recoveryAction && cap.recoveryAction.label !== unified.primaryAction?.label && <div className={styles.capabilityAction}>{renderRecoveryAction(cap.recoveryAction)}</div>}
          </article>
        ))}
      </div>
    </details>
  </div>;
}
