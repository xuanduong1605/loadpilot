'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Notice } from '../../components/form-controls';
import { StatusBadge } from '../../components/console-ui';
import { api, mutate } from '../../lib/api';
import { formatUtcDateTime, humanize } from '../../lib/format';
import { cleanUserMessage } from '../../lib/user-errors';
import { ConnectionForm } from './connection-form';
import { DynamicMetricsPanel } from './dynamic-metrics-panel';
import { ExecutionCredentialForm } from './execution-credential-form';
import { useConnectionChecks } from './connection-checks';
import { Icon } from '../../components/icon';
import { ResourceChart } from './resource-chart';
import { appendObservation, resourceSummary, validUsage, type ResourcePoint } from './resources';
import { classifyTargetReadiness, classifyUnifiedConnectionStatus, type RecoveryAction } from './readiness-diagnostics';
import type { ConnectionPolicy, ConnectionView, InspectionRenewalResult } from './connection-types';
import type { Target } from './types';
import styles from './system-detail.module.css';

const number = (value: number | null | undefined, divisor = 1) => value == null ? 'Unavailable' : new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value / divisor);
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
  const [history, setHistory] = useState<ResourcePoint[]>([]);
  const [metric, setMetric] = useState<'cpuMillicores' | 'memoryBytes'>('cpuMillicores');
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
    if (!background) setCatalogTick(v => v + 1);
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
      setHistory(previous => appendObservation(previous, snapshot));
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
      return <Link className={styles.status} href="/projects/?wizard=1">{action.label}</Link>;
    }
    return <Link className={styles.status} href={`/targets/detail/?id=${target.id}&screen=settings`}>{action.label}</Link>;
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
            Connect this project once in <Link href="/projects/?wizard=1">Projects</Link> or set a service-specific cluster override here.
          </p>
        )}
      </div>
    </section>
      {connection && policy && !error && <ExecutionCredentialForm target={target} connection={connection}
        secureTransport={policy.secureTransport} encryptionAvailable={policy.encryptionAvailable}
        autoRenewalEnabled={policy.workerTokenAutoRenewal} renewBeforeSeconds={policy.workerTokenRenewBeforeSeconds}
        onSaved={setConnection} />}
    </>;
  }

  if (connection?.revision === 0) return <Notice title="Connect this service">Connect this project via the <Link href="/projects/?wizard=1">cluster setup wizard</Link> or add a service override in <Link href={`/targets/detail/?id=${target.id}&screen=settings`}>Settings</Link> to view workload metrics and diagnostics.</Notice>;

  const summary = snapshot ? resourceSummary(snapshot) : null;
  const checks = [
    ['API', snapshot?.api], ['Kubernetes', snapshot?.kubernetes], ['Metrics', snapshot?.metrics], ['Monitoring', snapshot?.prometheus],
  ] as const;
  const statuses = checks.map(([name, c]) => ({ name, check: c, value: c?.state ?? (name === 'Monitoring' && !connection?.prometheusUrl ? 'NOT_CONFIGURED' : 'NOT_CHECKED') }));
  const readiness = classifyTargetReadiness(connection, snapshot, now);
  const unified = classifyUnifiedConnectionStatus(connection, snapshot, {
    nowMs: now,
    checkBusy: check?.busy,
    renewingNow: renewingInspection,
  });
  const unavailable = <span aria-label="Unavailable" title="No valid observation">—</span>;

  return <div className={styles.overview}>
    <div className={styles.unifiedBar} role="region" aria-label="Unified connection status">
      <div className={styles.unifiedSummary}>
        <StatusBadge tone={unified.tone}>{unified.label}</StatusBadge>
        {connection?.inherited && <StatusBadge tone="info">Inherited from project</StatusBadge>}
        <p className={styles.unifiedText}>{unified.summary}</p>
      </div>
      <div className={styles.unifiedActions}>
        {unified.primaryAction && renderRecoveryAction(unified.primaryAction)}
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

    <div className={styles.controls}>
      <p className={styles.checked}>{snapshot ? <>Last checked <time dateTime={snapshot.collectedAt}>{new Date(snapshot.collectedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' })}</time>{stale ? ' · Stale snapshot' : ''}</> : 'Connection not checked yet'}</p>
      <div className={styles.controlActions}>
        <Button busy={pending} disabled={!connection?.revision} aria-label="Refresh service data" onClick={() => void refresh(false)}><Icon name="refresh" width={14} height={14} />Refresh</Button>
        <label className={styles.auto}><input type="checkbox" checked={auto} disabled={!connection?.revision} aria-label="Auto-refresh every 15 seconds" onChange={event => { setAuto(event.target.checked); if (event.target.checked) void refresh(false); }} /> Auto-refresh · 15s</label>
      </div>
    </div>

    {(error || check?.error) && <Notice title="Cannot complete the connection check" tone="error">{error || check?.error}{snapshot ? ' Previously collected values are not a new observation.' : ''}</Notice>}
    {!connection && <div><p role="status" className={styles.checked}>{error ? 'Connection settings are unavailable.' : 'Loading connection settings…'}</p>{error && <Button onClick={() => void load()}>Retry connection settings</Button>}</div>}
    {pending && <p role="status" className={styles.checked}>Inspecting endpoints from the platform…</p>}
    {stale && <Notice title="Snapshot is stale">These values are more than 30 seconds old. Refresh to get a current observation.</Notice>}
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

    <dl className={styles.metrics} data-stale={stale} aria-label="Current selected-container resources">
      <div className={styles.metric}><dt><Icon name="grid" width={14} height={14} />Ready Pods</dt><dd>{summary?.totalPods != null ? <>{summary.readyPods}<small>/ {summary.totalPods}</small></> : unavailable}</dd></div>
      <div className={styles.metric}><dt><Icon name="chart" width={14} height={14} />CPU usage</dt><dd>{summary?.cpuMillicores != null ? <>{number(summary.cpuMillicores)}<small>mCPU</small></> : unavailable}</dd></div>
      <div className={styles.metric}><dt><Icon name="memory" width={14} height={14} />Memory usage</dt><dd>{summary?.memoryBytes != null ? <>{number(summary.memoryBytes, 1048576)}<small>MiB</small></> : unavailable}</dd></div>
      <div className={styles.metric}><dt><Icon name="refresh" width={14} height={14} />Restarts</dt><dd>{summary?.restarts != null ? number(summary.restarts) : unavailable}</dd></div>
    </dl>

    <div className={styles.statusRow} aria-label="Connection status">
      {statuses.map(({ name, value }) => <span key={name} className={styles.status} data-tone={pending ? 'warning' : tone(value, name)}>{name === 'Monitoring' ? 'Prometheus' : name === 'Kubernetes' ? 'K8s API' : name}<strong>{pending ? 'Connecting' : label(value)}</strong></span>)}
    </div>

    <section className={styles.resourcePanel} aria-labelledby="resource-usage-title">
      <div className={styles.panelHeading}>
        <h2 id="resource-usage-title">Resource usage</h2>
        <div className={styles.metricSwitch} role="group" aria-label="Resource chart metric">
          <button type="button" aria-pressed={metric === 'cpuMillicores'} onClick={() => setMetric('cpuMillicores')}>CPU (mCPU)</button>
          <button type="button" aria-pressed={metric === 'memoryBytes'} onClick={() => setMetric('memoryBytes')}>Memory (MiB)</button>
        </div>
      </div>
      <ResourceChart history={history} metric={metric} />
      <div className={styles.podsHeading}><h3>Pods</h3></div>
      {!!snapshot?.pods.length && <div className={styles.tableWrap} role="region" aria-label="Owned Pod resources" tabIndex={0}><table className={styles.table}><caption className={styles.srOnly}>Selected-container resources</caption>
        <thead><tr><th>Pod / readiness</th><th>CPU usage (mCPU)</th><th>Memory usage (MiB)</th><th>Restarts</th><th>Allocation (request / limit)</th><th>Sample</th></tr></thead>
        <tbody>{snapshot.pods.map(pod => { const measured = validUsage(pod.usage, snapshot.collectedAt); return <tr key={pod.name}><th>{pod.name}<small className={styles.readiness} data-ready={pod.ready === true}>{pod.phase ?? 'Unknown'} · {pod.ready == null ? 'Readiness unavailable' : pod.ready ? 'Ready' : 'Not ready'}</small></th>
          <td>{number(measured ? pod.usage.cpuMillicores : null)}</td><td>{number(measured ? pod.usage.memoryBytes : null, 1048576)}</td><td>{number(pod.restarts)}</td>
          <td><small>CPU {number(pod.cpuRequestMillicores)} / {number(pod.cpuLimitMillicores)} mCPU</small><small>Memory {number(pod.memoryRequestBytes, 1048576)} / {number(pod.memoryLimitBytes, 1048576)} MiB</small></td>
          <td>{humanize(pod.usage.state)}<small>{pod.usage.timestamp ? new Date(pod.usage.timestamp).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : 'No sample time'}{pod.usage.window ? ` · ${pod.usage.window}` : ''}</small></td></tr>; })}</tbody></table></div>}
      {!snapshot?.pods.length && <p className={styles.emptyPods}>{snapshot ? 'No owned selected-container Pods are available in this inspection.' : 'Pod readiness and resources appear after a connection check.'}</p>}
    </section>

    {!!connection?.revision && (
      <DynamicMetricsPanel
        targetId={target.id}
        connectionRevision={connection.revision}
        refreshTrigger={catalogTick}
      />
    )}

    <details className={styles.disclosure}>
      <summary>Connection diagnostics</summary>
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
            {cap.recoveryAction && <div>{renderRecoveryAction(cap.recoveryAction)}</div>}
          </article>
        ))}
      </div>
      {!snapshot && <p className={styles.checked}>No inspection run yet.</p>}
      {!!connection?.revision && <p className={styles.chartScope}>Kubernetes endpoint: {connection.kubernetesUrl} · v{connection.version ?? 1}</p>}
      <div className={styles.diagnostics}>{checks.map(([name, c]) => c && <article key={name} data-tone={tone(c.state, name)}><h3>{name === 'API' ? 'Platform API probe' : name}: {label(c.state)}</h3><p>{cleanUserMessage(c.message)}</p><small>Source: {c.source} · <time dateTime={c.checkedAt}>{new Date(c.checkedAt).toLocaleString('en-GB', { timeZone: 'UTC' })}</time></small></article>)}</div>
      {snapshot?.telemetry?.detail && <p className={styles.chartScope}>{snapshot.telemetry.detail}</p>}
      {snapshot?.workload && <div className={styles.rollout}><span>Replicas: {number(snapshot.workload.readyReplicas)} ready / {number(snapshot.workload.desiredReplicas)} desired / {number(snapshot.workload.availableReplicas)} available</span><span>Updated replicas: {number(snapshot.workload.updatedReplicas)}</span><span>Generation: {number(snapshot.workload.observedGeneration)} observed / {number(snapshot.workload.generation)} desired</span></div>}
    </details>
  </div>;
}
