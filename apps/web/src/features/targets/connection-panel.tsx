'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Notice } from '../../components/form-controls';
import { StatusBadge } from '../../components/console-ui';
import { api } from '../../lib/api';
import { formatUtcDateTime, humanize } from '../../lib/format';
import { ConnectionForm } from './connection-form';
import { ExecutionCredentialForm } from './execution-credential-form';
import { useConnectionChecks } from './connection-checks';
import { Icon } from '../../components/icon';
import { ResourceChart } from './resource-chart';
import { appendObservation, resourceSummary, validUsage, type ResourcePoint } from './resources';
import { classifyTargetReadiness } from './readiness-diagnostics';
import type { ConnectionPolicy, ConnectionView } from './connection-types';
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
  const refresh = useCallback(() => inspect(target, connection?.revision), [inspect, target, connection?.revision]);
  useEffect(() => {
    if (screen === 'overview' && connection && !initialInspection.current) {
      initialInspection.current = true;
      if (inspectOnMount || (!pending && !snapshot && !check?.error)) void refresh();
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
    const interval = window.setInterval(() => { if (document.visibilityState === 'visible') void refresh(); }, 15_000);
    return () => window.clearInterval(interval);
  }, [auto, screen, refresh]);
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
              {configured ? (connection.inherited ? 'Inherited from project' : 'Configured') : 'Not configured'}
            </StatusBadge>
          )}
        </div>
        {connection && policy && !error && (
          <div className={styles.settingsCardActions}>
            <Button variant="secondary" onClick={() => setEditing(true)}>
              {configured ? (connection.inherited ? 'Override for service' : 'Edit connection') : 'Set up connection'}
            </Button>
          </div>
        )}
      </div>
      <div className={styles.settingsCardBody}>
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
                {connection.hasKubernetesToken ? 'Stored (encrypted)' : 'Not set'}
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
              <dt>Kubernetes CA</dt>
              <dd>{connection.kubernetesCa ? 'Custom PEM certificate' : 'System trust store'}</dd>
            </div>
            <div className={styles.kvItem}>
              <dt>Prometheus URL (optional)</dt>
              <dd className={connection.prometheusUrl ? styles.kvValueMono : styles.kvValueMuted}>
                {connection.prometheusUrl || 'Not configured (optional)'}
              </dd>
            </div>
            {connection.hasPrometheusToken && (
              <div className={styles.kvItem}>
                <dt>Prometheus token</dt>
                <dd>
                  Stored (encrypted)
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
                ? 'Read-only Kubernetes inspection token expired'
                : 'Read-only Kubernetes inspection token expires soon'}
              tone={Date.parse(connection.kubernetesTokenExpiresAt) <= now ? 'error' : 'info'}
            >
              Inspection tokens expire independently of k6 worker token auto-renewal. HTTP-only k6 jobs are not blocked, but live workload views and windowed resource SLOs require refreshing this read-only ServiceAccount token via Edit connection.
            </Notice>
          )}
          {connection.prometheusTokenExpiresAt && (Date.parse(connection.prometheusTokenExpiresAt) <= now || connection.prometheusTokenExpiringSoon) && (
            <Notice
              title={Date.parse(connection.prometheusTokenExpiresAt) <= now
                ? 'Prometheus inspection token expired'
                : 'Prometheus inspection token expires soon'}
              tone={Date.parse(connection.prometheusTokenExpiresAt) <= now ? 'error' : 'info'}
            >
              This Prometheus bearer token expires independently of both Kubernetes PodMetrics inspection and k6 worker credentials. Refresh it via Edit connection to restore Prometheus readiness and disk/network telemetry.
            </Notice>
          )}
          </>
        ) : (
          <p className={styles.setupCallout}>
            Connect this project or set a service-specific cluster connection.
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
  if (connection?.revision === 0) return <Notice title="Connect this service">Add a Kubernetes connection in <Link href={`/targets/detail/?id=${target.id}&screen=settings`}>Settings</Link> to see workload metrics and diagnostics.</Notice>;
  const summary = snapshot ? resourceSummary(snapshot) : null;
  const checks = [
    ['API', snapshot?.api], ['Kubernetes', snapshot?.kubernetes], ['Metrics', snapshot?.metrics], ['Monitoring', snapshot?.prometheus],
  ] as const;
  const statuses = checks.map(([name, check]) => ({ name, check, value: check?.state ?? (name === 'Monitoring' && !connection?.prometheusUrl ? 'NOT_CONFIGURED' : 'NOT_CHECKED') }));
  const readiness = classifyTargetReadiness(connection, snapshot, now);
  const unavailable = <span aria-label="Unavailable" title="No valid observation">—</span>;
  return <div className={styles.overview}>
    <div className={styles.controls}>
      <p className={styles.checked}>{snapshot ? <>Last checked <time dateTime={snapshot.collectedAt}>{new Date(snapshot.collectedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' })}</time>{stale ? ' · Stale snapshot' : ''}</> : 'Connection not checked yet'}</p>
      <div className={styles.controlActions}>
        <Button busy={pending} disabled={!connection?.revision} aria-label="Refresh service data" onClick={() => void refresh()}><Icon name="refresh" width={14} height={14} />Refresh</Button>
        <label className={styles.auto}><input type="checkbox" checked={auto} disabled={!connection?.revision} aria-label="Auto-refresh every 15 seconds" onChange={event => { setAuto(event.target.checked); if (event.target.checked) void refresh(); }} /> Auto-refresh · 15s</label>
      </div>
    </div>
    {(error || check?.error) && <Notice title="Cannot complete the connection check" tone="error">{error || check?.error}{snapshot ? ' Previously collected values are not a new observation.' : ''}</Notice>}
    {!connection && <div><p role="status" className={styles.checked}>{error ? 'Connection settings are unavailable.' : 'Loading connection settings…'}</p>{error && <Button onClick={() => void load()}>Retry connection settings</Button>}</div>}
    {pending && <p role="status" className={styles.checked}>Inspecting endpoints from the platform…</p>}
    {stale && <Notice title="Snapshot is stale">These values are more than 30 seconds old. Refresh to get a current observation.</Notice>}
    {readiness.backendDestinationPolicyDenied && (
      <Notice title="Platform API probe blocked by backend destination policy" tone="info">
        Direct HTTP probing from the LoadPilot host is denied by destination policy (<code>DESTINATION_DENIED</code>). This is expected for worker-only private targets reached solely from the k6 worker cluster; Kubernetes inspection, PodMetrics, and k6 execution remain independent.
      </Notice>
    )}
    {readiness.expiredInspectionScopes.length > 0 && (
      <Notice title="Read-only inspection credential expired" tone="error">
        Expired scope: {readiness.expiredInspectionScopes.join(' & ')}. Read-only inspection tokens expire independently of k6 worker token auto-renewal; HTTP-only k6 jobs are not blocked, while live metrics and windowed resource SLOs require refreshing the inspection token in{' '}
        <Link href={`/targets/detail/?id=${target.id}&screen=settings`}>Settings</Link>.
      </Notice>
    )}
    {(readiness.workerCredential.state === 'EXPIRED' || readiness.workerCredential.state === 'EXPIRING_SOON') && (
      <Notice
        title={readiness.workerCredential.state === 'EXPIRED' ? 'Worker execution credential expired' : 'Worker execution credential expires soon'}
        tone={readiness.workerCredential.state === 'EXPIRED' ? 'error' : 'info'}
      >
        The k6 worker execution token {readiness.workerCredential.state === 'EXPIRED' ? 'expired' : 'expires'}
        {readiness.workerCredential.expiresAt ? ` at ${formatUtcDateTime(readiness.workerCredential.expiresAt)}` : ''}. Renew it separately from read-only inspection in{' '}
        <Link href={`/targets/detail/?id=${target.id}&screen=settings`}>Settings</Link> (or verify automatic worker token renewal).
      </Notice>
    )}
    {readiness.otherProblems.length > 0 && (
      <Notice title="Some inspection endpoints need attention" tone={readiness.otherProblems.some(item => tone(item.state, item.name) === 'danger') ? 'error' : 'info'}>
        {readiness.otherProblems.map(item => `${item.name}: ${label(item.state)}`).join(' · ')}.{' '}
        {snapshot?.kubernetes.state !== 'READY'
          ? <Link href={`/targets/detail/?id=${target.id}&screen=settings`}>Review connection settings</Link>
          : 'Open connection diagnostics below for source details.'}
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
    <details className={styles.disclosure}>
      <summary>Connection diagnostics</summary>
      {!snapshot && <p className={styles.checked}>No inspection run yet.</p>}
      {!!connection?.revision && <p className={styles.chartScope}>Kubernetes endpoint: {connection.kubernetesUrl}</p>}
      <div className={styles.diagnostics}>{checks.map(([name, check]) => check && <article key={name} data-tone={tone(check.state, name)}><h3>{name === 'API' ? 'Platform API probe' : name}: {label(check.state)}</h3><p>{check.message}{name === 'API' && ['DESTINATION_DENIED', 'OFFLINE', 'TIMEOUT'].includes(check.state) ? ' (Note: this probes the target URL from the LoadPilot host; worker-only private targets are reached from the k6 worker cluster separately.)' : ''}</p><small>Source: {check.source} · <time dateTime={check.checkedAt}>{new Date(check.checkedAt).toLocaleString('en-GB', { timeZone: 'UTC' })}</time></small></article>)}</div>
      {snapshot?.telemetry?.detail && <p className={styles.chartScope}>{snapshot.telemetry.detail}</p>}
      {snapshot?.workload && <div className={styles.rollout}><span>Replicas: {number(snapshot.workload.readyReplicas)} ready / {number(snapshot.workload.desiredReplicas)} desired / {number(snapshot.workload.availableReplicas)} available</span><span>Updated replicas: {number(snapshot.workload.updatedReplicas)}</span><span>Generation: {number(snapshot.workload.observedGeneration)} observed / {number(snapshot.workload.generation)} desired</span></div>}
    </details>
  </div>;
}
