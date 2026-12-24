'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Notice } from '../../components/form-controls';
import formStyles from '../../components/form-controls.module.css';
import { StatusBadge } from '../../components/console-ui';
import { api, mutate } from '../../lib/api';
import { formatUtcDateTime, humanize } from '../../lib/format';
import { cleanUserMessage } from '../../lib/user-errors';
import { ChangeAccessCard } from './change-access-card';
import { ConnectionForm } from './connection-form';
import { DynamicMetricsPanel } from './dynamic-metrics-panel';
import { ExecutionCredentialForm } from './execution-credential-form';
import { useConnectionChecks } from './connection-checks';
import { Icon } from '../../components/icon';
import { resourceSummary, validUsage } from './resources';
import { classifyTargetReadiness, classifyUnifiedConnectionStatus, type RecoveryAction } from './readiness-diagnostics';
import type { ConnectionPolicy, ConnectionView, InspectionRenewalResult } from './connection-types';
import type { Target } from './types';
import styles from './system-detail.module.css';

const number = (value: number | null | undefined, divisor = 1) => value == null ? 'Unavailable' : new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value / divisor);
const formatUtcTimeOnly = (iso: string) => {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return `${new Date(ms).toLocaleTimeString([], {
    timeZone: 'UTC',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })} UTC`;
};
const formatPercentOf = (used: number | null | undefined, limit: number | null | undefined) => {
  if (used == null || limit == null || limit <= 0) return null;
  const pct = (used / limit) * 100;
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: pct >= 10 ? 0 : 1 }).format(pct)}%`;
};
const label = (value: string) => ({ READY: 'Ready', NOT_CONFIGURED: 'Not configured', NOT_CHECKED: 'Not checked',
  TOKEN_EXPIRED: 'Token expired', UNAUTHORIZED: 'Authentication failed', FORBIDDEN: 'Permission denied', TLS_ERROR: 'TLS error',
  DESTINATION_DENIED: 'Host policy denied', CONNECTION_UNAVAILABLE: 'Unavailable', CONTAINER_NOT_FOUND: 'Container missing',
  INVALID_RESPONSE: 'Invalid response', REDIRECT_BLOCKED: 'Redirect blocked', RESPONSE_TOO_LARGE: 'Response too large' }[value] ?? humanize(value));
const tone = (value: string, name?: string) => {
  if (value === 'READY') return 'success';
  if (name === 'API' && value === 'DESTINATION_DENIED') return 'warning';
  return ['NOT_CONFIGURED', 'NOT_CHECKED'].includes(value) ? 'warning' : 'danger';
};

type PanelProps = { target: Target } & ({ screen: 'overview'; inspectOnMount?: boolean } | { screen: 'settings'; onSaved: () => void });

export function ConnectionPanel(props: PanelProps) {
  const { target, screen } = props;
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
          message: reason instanceof Error ? reason.message : 'Could not verify inspection access.',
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
          message: reason instanceof Error ? reason.message : 'Could not renew inspection token.',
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
      if (mounted.current) setError(reason instanceof Error ? reason.message : 'Could not revert to project connection.');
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
          <Icon name="activity" width={16} height={16} />
          <h2 id="connection-settings-title">Read-only inspection</h2>
          {connection && (
            <StatusBadge tone={configured ? (connection.inherited ? 'info' : 'success') : 'warning'}>
              {configured ? (connection.inherited ? 'Inherited from project' : 'Service override') : 'Not configured'}
            </StatusBadge>
          )}
          {configured && (
            <StatusBadge tone={connection.inspectionAutoRenewable ? 'success' : 'warning'}>
              {connection.inspectionAutoRenewable ? 'Auto-renewing' : 'Manual token'}
            </StatusBadge>
          )}
        </div>
        {connection && policy && !error && (
          <div className={styles.settingsCardActions}>
            {configured && !connection.inspectionAutoRenewable && (
              <Button variant="secondary" busy={verifyingInspection} disabled={renewingInspection} onClick={() => void verifyInspectionNow()}>
                Verify &amp; enable auto-renewal
              </Button>
            )}
            {configured && connection.inspectionAutoRenewable && (
              <Button variant="secondary" busy={renewingInspection} disabled={verifyingInspection} onClick={() => void renewInspectionNow()}>
                Renew token now
              </Button>
            )}
            {configured && !connection.inherited && (
              <Button variant="secondary" busy={removingOverride} onClick={() => void removeServiceOverride()}>
                Use project connection
              </Button>
            )}
            <Button variant="secondary" onClick={() => setEditing(true)}>
              {configured ? (connection.inherited ? 'Override for service' : 'Edit connection') : 'Set up connection'}
            </Button>
          </div>
        )}
      </div>
      <div className={styles.settingsCardBody}>
        {inspectionActionResult && (
          <Notice
            title={inspectionActionResult.renewed
              ? 'Inspection token renewed'
              : inspectionActionResult.autoRenewable
                ? 'Automatic inspection renewal enabled'
                : 'Inspection credential check'}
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
            <div className={styles.settingsCardActions}><Button onClick={() => void load()}>Retry</Button></div>
          </>
        ) : !connection || !policy ? (
          <p role="status" className={styles.checked}>Loading connection settings…</p>
        ) : configured ? (
          <>
          <dl className={styles.kvGrid}>
            <div className={styles.kvItem}>
              <dt>Pinned execution destination</dt>
              <dd className={styles.kvValueMono}>{target.baseUrl}</dd>
            </div>
            <div className={styles.kvItem}>
              <dt>Target inspection API (Kubernetes)</dt>
              <dd className={styles.kvValueMono}>{connection.kubernetesUrl || 'Not set'}</dd>
            </div>
            <div className={styles.kvItem}>
              <dt>Read-only inspection token</dt>
              <dd>
                {connection.hasKubernetesToken ? `Stored (encrypted · v${connection.version ?? 1})` : 'Not set'}
                {connection.kubernetesTokenExpiresAt && (
                  <>
                    {' · '}
                    {Date.parse(connection.kubernetesTokenExpiresAt) <= Date.now()
                      ? `Expired ${formatUtcDateTime(connection.kubernetesTokenExpiresAt)}`
                      : `Expires ${formatUtcDateTime(connection.kubernetesTokenExpiresAt)}`}
                  </>
                )}
              </dd>
            </div>
            <div className={styles.kvItem}>
              <dt>Automatic inspection renewal</dt>
              <dd>
                {connection.inspectionAutoRenewable
                  ? `Enabled (renews ${Math.max(1, Math.round((policy.inspectionTokenRenewBeforeSeconds ?? 1800) / 60))}m before expiry)`
                  : 'Not enrolled — click Verify & enable auto-renewal'}
                {connection.inspectionAccountName && (
                  <> · <span className={styles.kvValueMono}>{connection.inspectionAccountName}</span></>
                )}
              </dd>
            </div>
            <div className={styles.kvItem}>
              <dt>Kubernetes CA</dt>
              <dd>{connection.kubernetesCa ? 'Custom PEM certificate' : 'System trust store'}</dd>
            </div>
            <div className={styles.kvItem}>
              <dt>Prometheus URL (optional)</dt>
              <dd className={connection.prometheusUrl ? styles.kvValueMono : styles.kvValueMuted}>
                {connection.prometheusUrl || 'Not configured (optional)'}
                {connection.prometheusUrl && (
                  <> · {connection.prometheusAuthMode === 'SHARED_KUBERNETES' ? 'Shared Kubernetes proxy' : 'Independent'}</>
                )}
              </dd>
            </div>
            {connection.hasPrometheusToken && (
              <div className={styles.kvItem}>
                <dt>Prometheus token</dt>
                <dd>
                  {connection.prometheusAuthMode === 'SHARED_KUBERNETES'
                    ? 'Shared with Kubernetes inspection token (auto-renews)'
                    : `Stored (encrypted · v${connection.prometheusVersion ?? 1})`}
                  {connection.prometheusTokenExpiresAt && (
                    <>
                      {' · '}
                      {Date.parse(connection.prometheusTokenExpiresAt) <= Date.now()
                        ? `Expired ${formatUtcDateTime(connection.prometheusTokenExpiresAt)}`
                        : `Expires ${formatUtcDateTime(connection.prometheusTokenExpiresAt)}`}
                    </>
                  )}
                </dd>
              </div>
            )}
          </dl>
          {connection.kubernetesTokenExpiresAt && (Date.parse(connection.kubernetesTokenExpiresAt) <= now || connection.kubernetesTokenExpiringSoon) && (
            <Notice
              title={Date.parse(connection.kubernetesTokenExpiresAt) <= now
                ? 'Cluster inspection token expired'
                : 'Cluster inspection token expires soon'}
              tone={Date.parse(connection.kubernetesTokenExpiresAt) <= now ? 'error' : 'warning'}
            >
              {connection.inspectionAutoRenewable && Date.parse(connection.kubernetesTokenExpiresAt) > now
                ? 'Automatic renewal is scheduled before expiry. You can also click Renew token now.'
                : 'Refresh the read-only token via Edit connection to restore live workload metrics and resource SLO checks. HTTP-only load tests are not affected.'}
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
              Refresh the independent Prometheus token via Edit connection to restore disk, network, and application metrics. Kubernetes metrics remain unaffected.
            </Notice>
          )}
          </>
        ) : (
          <p className={styles.setupCallout}>
            Connect this project once in <Link href={`/projects/?wizard=1&project=${encodeURIComponent(target.namespace)}`}>Projects</Link> or set a service-specific cluster override here.
          </p>
        )}
      </div>
    </section>
      {connection && policy && !error && <ExecutionCredentialForm target={target} connection={connection}
        secureTransport={policy.secureTransport} encryptionAvailable={policy.encryptionAvailable}
        autoRenewalEnabled={policy.workerTokenAutoRenewal} renewBeforeSeconds={policy.workerTokenRenewBeforeSeconds}
        onSaved={setConnection} />}
      {connection && policy && !error && connection.revision > 0 && <ChangeAccessCard target={target}
        canWrite={Boolean(policy.secureTransport) && policy.encryptionAvailable} />}
    </>;
  }

  if (connection?.revision === 0) return <Notice title="Connect this service">Connect this project via the <Link href={`/projects/?wizard=1&project=${encodeURIComponent(target.namespace)}`}>cluster setup wizard</Link> or add a service override in <Link href={`/targets/detail/?id=${target.id}&screen=settings`}>Settings</Link> to view workload metrics and diagnostics.</Notice>;

  const summary = snapshot ? resourceSummary(snapshot) : null;
  const checks = [
    ['API', snapshot?.api], ['Kubernetes', snapshot?.kubernetes], ['Metrics', snapshot?.metrics], ['Monitoring', snapshot?.prometheus],
  ] as const;
  const readiness = classifyTargetReadiness(connection, snapshot, now);
  const unified = classifyUnifiedConnectionStatus(connection, snapshot, {
    nowMs: now,
    checkBusy: check?.busy,
    renewingNow: renewingInspection,
  });
  const unavailable = <span aria-label="Unavailable" title="No valid observation">—</span>;

  // Aggregate CPU/Memory requests and limits across inspected Pods for immediate headroom context
  const podCount = snapshot?.pods.length ?? 0;
  const cpuLimitTotal = podCount > 0 && snapshot!.pods.every(p => p.cpuLimitMillicores != null)
    ? snapshot!.pods.reduce((acc, p) => acc + (p.cpuLimitMillicores ?? 0), 0)
    : null;
  const cpuReqTotal = podCount > 0 && snapshot!.pods.every(p => p.cpuRequestMillicores != null)
    ? snapshot!.pods.reduce((acc, p) => acc + (p.cpuRequestMillicores ?? 0), 0)
    : null;
  const memLimitTotal = podCount > 0 && snapshot!.pods.every(p => p.memoryLimitBytes != null)
    ? snapshot!.pods.reduce((acc, p) => acc + (p.memoryLimitBytes ?? 0), 0)
    : null;
  const memReqTotal = podCount > 0 && snapshot!.pods.every(p => p.memoryRequestBytes != null)
    ? snapshot!.pods.reduce((acc, p) => acc + (p.memoryRequestBytes ?? 0), 0)
    : null;
  const cpuPctOfLimit = formatPercentOf(summary?.cpuMillicores, cpuLimitTotal);
  const memPctOfLimit = formatPercentOf(summary?.memoryBytes, memLimitTotal);
  const degradedReplicas = summary?.readyPods != null && summary?.totalPods != null && summary.readyPods < summary.totalPods;
  const elevatedRestarts = summary?.restarts != null && summary.restarts > 0;
  const degradedCapabilities = unified.capabilities.filter(c => c.tone === 'danger' || c.tone === 'warning').length;

  return <div className={styles.overview}>
    <div className={styles.unifiedBar} role="region" aria-label="Service connection and refresh controls">
      <div className={styles.unifiedMain}>
        <div className={styles.unifiedSummary}>
          <StatusBadge tone={unified.tone}>{unified.label}</StatusBadge>
          {connection?.inherited && <span className={styles.metaText}>Inherited from project</span>}
          <span className={styles.metaText}>
            {snapshot ? (
              <>Checked <time dateTime={snapshot.collectedAt}>{formatUtcTimeOnly(snapshot.collectedAt)}</time>{stale ? ' · Stale' : ''}</>
            ) : (pending ? 'Inspecting endpoints…' : 'Not checked yet')}
          </span>
        </div>
        {unified.status !== 'CONNECTED' && <p className={styles.unifiedText}>{unified.summary}</p>}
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
          <span>Auto · 15s</span>
        </label>
        <Button variant="secondary" busy={pending} disabled={!connection?.revision} aria-label="Refresh service data" onClick={() => void refresh(false)}>
          <Icon name="refresh" width={14} height={14} />Refresh
        </Button>
      </div>
    </div>

    {inspectionActionResult && (
      <Notice
        title={inspectionActionResult.renewed
          ? 'Inspection token renewed'
          : inspectionActionResult.autoRenewable
            ? 'Automatic renewal enabled'
            : 'Inspection status update'}
        tone={inspectionActionResult.renewed || inspectionActionResult.autoRenewable ? 'info' : 'warning'}
      >
        {cleanUserMessage(inspectionActionResult.message)}
      </Notice>
    )}

    {(error || check?.error) && <Notice title="Cannot complete the connection check" tone="error">{error || check?.error}{snapshot ? ' Previously collected values are not a new observation.' : ''}</Notice>}
    {!connection && <div className={styles.inlineLoading}><p role="status" className={styles.checked}>{error ? 'Connection settings are unavailable.' : 'Loading connection settings…'}</p>{error && <Button onClick={() => void load()}>Retry connection settings</Button>}</div>}
    {stale && <Notice title="Snapshot is stale" tone="warning">These values are more than 30 seconds old. Refresh to collect a current observation.</Notice>}
    {readiness.backendDestinationPolicyDenied && (
      <Notice title="Direct API check skipped" tone="info">
        This private service is reached from the worker cluster rather than directly from the Loadpilot host. Cluster metrics and load tests continue normally.
      </Notice>
    )}
    {readiness.expiredInspectionScopes.length > 0 && (
      <Notice title="Cluster inspection token expired" tone="error">
        {readiness.expiredInspectionScopes.join(' and ')} inspection access expired. Refresh it in{' '}
        <Link href={`/targets/detail/?id=${target.id}&screen=settings`}>Settings</Link> to restore live metrics. HTTP-only load tests are not affected.
      </Notice>
    )}
    {(readiness.workerCredential.state === 'EXPIRED' || readiness.workerCredential.state === 'EXPIRING_SOON') && (
      <Notice
        title={readiness.workerCredential.state === 'EXPIRED' ? 'Worker token expired' : 'Worker token expires soon'}
        tone={readiness.workerCredential.state === 'EXPIRED' ? 'error' : 'warning'}
      >
        The worker execution token {readiness.workerCredential.state === 'EXPIRED' ? 'expired' : 'expires'}
        {readiness.workerCredential.expiresAt ? ` at ${formatUtcDateTime(readiness.workerCredential.expiresAt)}` : ''}. Renew it in{' '}
        <Link href={`/targets/detail/?id=${target.id}&screen=settings`}>Settings</Link>.
      </Notice>
    )}

    <dl className={styles.metrics} data-stale={stale} aria-label="Current selected-container summary">
      <div className={styles.metric} data-alert={degradedReplicas ? 'warning' : undefined}>
        <dt>Ready Pods</dt>
        <dd>{summary?.totalPods != null ? <>{summary.readyPods}<small>/ {summary.totalPods}</small></> : unavailable}</dd>
        <span className={styles.metricSub}>
          {snapshot?.workload?.desiredReplicas != null
            ? `${snapshot.workload.desiredReplicas} desired ${snapshot.workload.desiredReplicas === 1 ? 'replica' : 'replicas'}`
            : 'Deployment readiness'}
        </span>
      </div>
      <div className={styles.metric}>
        <dt>CPU usage</dt>
        <dd>{summary?.cpuMillicores != null ? <>{number(summary.cpuMillicores)}<small>mCPU</small></> : unavailable}</dd>
        <span className={styles.metricSub}>
          {cpuLimitTotal != null
            ? `${cpuPctOfLimit ? `${cpuPctOfLimit} of ` : ''}${number(cpuLimitTotal)} mCPU limit`
            : cpuReqTotal != null
              ? `${number(cpuReqTotal)} mCPU requested · no limit`
              : 'Selected container sum'}
        </span>
      </div>
      <div className={styles.metric}>
        <dt>Memory usage</dt>
        <dd>{summary?.memoryBytes != null ? <>{number(summary.memoryBytes, 1048576)}<small>MiB</small></> : unavailable}</dd>
        <span className={styles.metricSub}>
          {memLimitTotal != null
            ? `${memPctOfLimit ? `${memPctOfLimit} of ` : ''}${number(memLimitTotal, 1048576)} MiB limit`
            : memReqTotal != null
              ? `${number(memReqTotal, 1048576)} MiB requested · no limit`
              : 'Selected container sum'}
        </span>
      </div>
      <div className={styles.metric} data-alert={elevatedRestarts ? 'warning' : undefined}>
        <dt>Container restarts</dt>
        <dd>{summary?.restarts != null ? number(summary.restarts) : unavailable}</dd>
        <span className={styles.metricSub}>
          {summary?.restarts == null
            ? 'Owned Pods total'
            : summary.restarts === 0
              ? 'No container restarts'
              : 'Elevated — inspect pod status'}
        </span>
      </div>
    </dl>

    {!!connection?.revision && (
      <DynamicMetricsPanel
        targetId={target.id}
        targetRevision={target.revision}
        connectionRevision={connection.revision}
        refreshTrigger={catalogTick}
      />
    )}

    <section className={styles.resourcePanel} aria-labelledby="owned-pods-title">
      <div className={styles.panelHeading}>
        <div>
          <h2 id="owned-pods-title">Owned Pods</h2>
          <p className={styles.chartScope}>
            Container <code>{target.container}</code> in <code>{target.namespace}/{target.deployment}</code>
          </p>
        </div>
        {snapshot && (
          <span className={styles.metaText}>
            {snapshot.pods.length} {snapshot.pods.length === 1 ? 'Pod' : 'Pods'} inspected
          </span>
        )}
      </div>
      {!!snapshot?.pods.length && (
        <div className={styles.tableWrap} role="region" aria-label="Owned Pod resources" tabIndex={0}>
          <table className={styles.table}>
            <caption className={styles.srOnly}>Selected-container resources per owned Pod</caption>
            <thead>
              <tr>
                <th>Pod / readiness</th>
                <th>CPU (mCPU)</th>
                <th>Memory (MiB)</th>
                <th>Restarts</th>
                <th>Allocation (req / lim)</th>
                <th>Sample (UTC)</th>
              </tr>
            </thead>
            <tbody>
              {snapshot.pods.map(pod => {
                const measured = validUsage(pod.usage, snapshot.collectedAt);
                return (
                  <tr key={pod.name}>
                    <th>
                      <span className={styles.podNameMono}>{pod.name}</span>
                      <small className={styles.readiness} data-ready={pod.ready === true}>
                        {pod.phase ?? 'Unknown'} · {pod.ready == null ? 'Readiness unavailable' : pod.ready ? 'Ready' : 'Not ready'}
                      </small>
                    </th>
                    <td className={styles.monoCell}>{number(measured ? pod.usage.cpuMillicores : null)}</td>
                    <td className={styles.monoCell}>{number(measured ? pod.usage.memoryBytes : null, 1048576)}</td>
                    <td className={styles.monoCell} data-alert={pod.restarts && pod.restarts > 0 ? 'warning' : undefined}>
                      {number(pod.restarts)}
                    </td>
                    <td>
                      <small>CPU {number(pod.cpuRequestMillicores)} / {number(pod.cpuLimitMillicores)} mCPU</small>
                      <small>Mem {number(pod.memoryRequestBytes, 1048576)} / {number(pod.memoryLimitBytes, 1048576)} MiB</small>
                    </td>
                    <td>
                      {humanize(pod.usage.state)}
                      <small>
                        {pod.usage.timestamp ? formatUtcTimeOnly(pod.usage.timestamp) : 'No sample time'}
                        {pod.usage.window ? ` · ${pod.usage.window}` : ''}
                      </small>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {!snapshot?.pods.length && (
        <p className={styles.emptyPods}>
          {snapshot ? 'No owned selected-container Pods are available in this inspection.' : 'Pod readiness and resources appear after a connection check.'}
        </p>
      )}
    </section>

    <details className={styles.disclosure}>
      <summary>
        Connection &amp; collector diagnostics
        {degradedCapabilities > 0
          ? ` (${degradedCapabilities} ${degradedCapabilities === 1 ? 'needs' : 'need'} attention)`
          : ''}
      </summary>
      <div className={styles.capabilityGrid} aria-label="Capability diagnostics">
        {unified.capabilities.map(cap => (
          <article key={cap.id} className={styles.capabilityCard}>
            <div className={styles.capabilityHead}>
              <strong>{cap.name}</strong>
              <StatusBadge tone={cap.tone}>{cap.label}</StatusBadge>
            </div>
            <p>{cleanUserMessage(cap.detail)}</p>
            {cap.expiresAt && (
              <span className={styles.capabilityMeta}>
                {Date.parse(cap.expiresAt) <= now ? `Expired ${formatUtcDateTime(cap.expiresAt)}` : `Expires ${formatUtcDateTime(cap.expiresAt)}`}
              </span>
            )}
            {cap.recoveryAction && <div className={styles.capabilityAction}>{renderRecoveryAction(cap.recoveryAction)}</div>}
          </article>
        ))}
      </div>
      {!!connection?.revision && (
        <div className={styles.probeMeta}>
          <span>Kubernetes API: <code>{connection.kubernetesUrl}</code> (v{connection.version ?? 1})</span>
          {checks.map(([name, c]) => c && (
            <span key={name} data-tone={tone(c.state, name)}>
              {name === 'Monitoring' ? 'Prometheus' : name === 'Kubernetes' ? 'K8s API' : name}: <strong>{label(c.state)}</strong>
              {' · '}<time dateTime={c.checkedAt}>{formatUtcTimeOnly(c.checkedAt)}</time>
            </span>
          ))}
        </div>
      )}
      {snapshot?.telemetry?.detail && <p className={styles.chartScope}>{snapshot.telemetry.detail}</p>}
      {snapshot?.workload && (
        <div className={styles.rollout}>
          <span>Replicas: {number(snapshot.workload.readyReplicas)} ready / {number(snapshot.workload.desiredReplicas)} desired / {number(snapshot.workload.availableReplicas)} available</span>
          <span>Updated: {number(snapshot.workload.updatedReplicas)}</span>
          <span>Generation: {number(snapshot.workload.observedGeneration)} / {number(snapshot.workload.generation)}</span>
        </div>
      )}
    </details>
  </div>;
}
