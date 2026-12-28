'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { Button, Notice } from '../../components/form-controls';
import formStyles from '../../components/form-controls.module.css';
import { Icon } from '../../components/icon';
import rowLink from '../../components/row-link.module.css';
import { Skeleton } from '../../components/skeleton';
import { useSystemScope } from '../../components/system-scope';
import { api } from '../../lib/api';
import { formatRelativeTime, humanize } from '../../lib/format';
import { useConnectionChecks, connectionStatus } from '../targets/connection-checks';
import type { ConnectionPolicy } from '../targets/connection-types';
import type { Entry } from '../experiments/experiment-records';
import { resolveExperimentName, resolveRunResultName, useExperimentNames } from '../experiments/experiment-names';
import { ClusterMetrics } from './cluster-metrics';
import styles from './overview.module.css';

type Alert = { id: string; label: string; tone: 'warning' | 'danger'; title: string; detail: string; href: string };
type Activity = { id: string; title: string; service: string; result: string; tone?: 'danger' | 'success'; at: string; href: string };

export function Overview() {
  const { systems, scopedSystems, selectedProject, projects, loading: scopeLoading, total, error: scopeError, refresh } = useSystemScope();
  const names = useExperimentNames();
  const { checks } = useConnectionChecks();
  const [runs, setRuns] = useState<Entry[]>();
  const [snapshots, setSnapshots] = useState<Entry[]>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [allAlerts, setAllAlerts] = useState(false);
  const [policy, setPolicy] = useState<ConnectionPolicy>();
  const [secure, setSecure] = useState(true);
  const namespace = selectedProject?.namespace;

  useEffect(() => {
    setSecure(window.isSecureContext);
    const controller = new AbortController();
    void api<ConnectionPolicy>('/api/integrations/config', { signal: controller.signal })
      .then(setPolicy)
      .catch(() => {});
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const scope = namespace ? `&project=${encodeURIComponent(namespace)}` : '';
    const load = (kind: 'RUNS' | 'SNAPSHOTS') =>
      api<{ items: Entry[] }>(`/api/experiments/library?kind=${kind}&limit=5&offset=0${scope}`, { signal });
    setRuns(undefined);
    setSnapshots(undefined);
    setFailed(false);
    void Promise.all([load('RUNS'), load('SNAPSHOTS')])
      .then(([runPage, snapshotPage]) => {
        if (signal.aborted) return;
        setRuns(runPage.items);
        setSnapshots(snapshotPage.items);
      })
      .catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [namespace, retry]);

  const alerts: Alert[] = [];
  if (!secure || policy?.secureTransport === false) {
    alerts.push({ id: 'transport', label: 'Not secure', tone: 'warning', title: 'Tokens cannot be saved', detail: 'Open Loadpilot over HTTPS.', href: '/settings/' });
  }
  if (policy && !policy.encryptionAvailable) {
    alerts.push({ id: 'encryption', label: 'Not set up', tone: 'danger', title: 'Tokens cannot be saved', detail: 'Ask your administrator to turn on credential encryption.', href: '/settings/' });
  }
  if (policy && policy.allowedOrigins.length === 0) {
    alerts.push({ id: 'allowed', label: 'Not set up', tone: 'warning', title: 'Loadpilot cannot reach any service', detail: 'Ask your administrator to allow your service addresses.', href: '/settings/' });
  }
  const scoped = new Set(scopedSystems.map(system => system.id));
  for (const [id, check] of Object.entries(checks)) {
    if (!check || check.pending || check.busy || (selectedProject && !scoped.has(id))) continue;
    const status = connectionStatus(check);
    if (status.tone !== 'danger' && status.tone !== 'warning') continue;
    alerts.push({
      id, label: status.label, tone: status.tone,
      title: systems.find(system => system.id === id)?.name ?? 'Service',
      detail: check.error ?? 'Check the cluster connection.',
      href: `/targets/detail/?id=${encodeURIComponent(id)}`,
    });
  }

  const activity: Activity[] = [
    ...(runs ?? []).map(run => {
      const verdict = run.verdict && !['UNEVALUATED', 'EVALUATING'].includes(run.verdict) ? run.verdict : null;
      const stopped = run.status === 'FAILED' || run.status === 'ABORTED';
      return {
        id: run.id,
        title: resolveRunResultName(run, names).title,
        service: run.targetName ?? '',
        result: stopped || !verdict ? humanize(run.status) : `SLO ${humanize(verdict).toLowerCase()}`,
        tone: stopped || verdict === 'FAIL' ? 'danger' as const : verdict === 'PASS' ? 'success' as const : undefined,
        at: run.listedAt,
        href: `/experiments/monitor/?run=${encodeURIComponent(run.id)}`,
      };
    }),
    ...(snapshots ?? []).map(snapshot => ({
      id: snapshot.id,
      title: resolveExperimentName(snapshot, names),
      service: snapshot.targetName ?? '',
      result: 'Ready to start',
      at: snapshot.listedAt,
      href: `/experiments/review/?snapshot=${encodeURIComponent(snapshot.id)}`,
    })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 5);

  // Connecting the cluster is the first step to adding services.
  const connected = (scopeLoading && projects.length === 0)
    || (selectedProject ? selectedProject.hasClusterConnection : projects.some(project => project.hasClusterConnection));
  const project = namespace ? `&project=${encodeURIComponent(namespace)}` : '';
  const setupHref = connected ? `/targets/detail/?new=1${project}` : `/projects/?wizard=1${project}`;
  const setupLabel = connected ? 'Add service' : 'Connect cluster';
  const noServices = !scopeLoading && total !== null && scopedSystems.length === 0;
  const primary = formStyles.button;
  const secondary = `${formStyles.button} ${formStyles.secondary}`;

  if (scopeError && !scopeLoading && systems.length === 0) {
    return (
      <div className={styles.dashboard}>
        <PageHeading title="Dashboard" />
        <Notice title="Cannot load the dashboard" tone="error">
          <p>{scopeError}</p>
          <Button variant="secondary" onClick={() => { refresh(); setRetry(value => value + 1); }}>Try again</Button>
        </Notice>
      </div>
    );
  }

  return (
    <div className={styles.dashboard}>
      <PageHeading title="Dashboard" actions={noServices ? undefined : (
        <nav className={styles.actions} aria-label="Quick actions">
          <Link className={connected ? secondary : primary} href={setupHref}>{setupLabel}</Link>
          <Link className={connected ? primary : secondary} href="/experiments/new/">New experiment</Link>
        </nav>
      )} />

      {alerts.length > 0 && (
        <section className={styles.panel} aria-labelledby="dashboard-alerts-title">
          <h2 id="dashboard-alerts-title">Needs attention</h2>
          <ul className={styles.list}>
            {(allAlerts ? alerts : alerts.slice(0, 5)).map(alert => (
              <li key={alert.id} className={`${styles.row} ${styles.alertRow} ${rowLink.row}`}>
                <Link className={`${styles.title} ${rowLink.link}`} href={alert.href}>{alert.title}</Link>
                <span className={styles.meta}>{alert.detail}</span>
                <StatusBadge tone={alert.tone}>{alert.label}</StatusBadge>
                <Icon name="chevron" width={16} height={16} className={rowLink.chevron} />
              </li>
            ))}
          </ul>
          {!allAlerts && alerts.length > 5 && (
            <div className={styles.more}><Button variant="secondary" onClick={() => setAllAlerts(true)}>Show more</Button></div>
          )}
        </section>
      )}

      {noServices ? (
        <section className={styles.empty}>
          <h2>{connected ? 'Add your first service' : 'Connect your cluster'}</h2>
          <p>{connected ? 'Choose the service you want to test.' : 'Loadpilot finds the services in it for you.'}</p>
          <nav className={styles.actions} aria-label="Quick actions"><Link className={primary} href={setupHref}>{setupLabel}</Link></nav>
        </section>
      ) : <ClusterMetrics />}

      {!(noServices && runs && activity.length === 0) && (
        <section className={styles.panel} aria-labelledby="dashboard-activity-title">
          <h2 id="dashboard-activity-title">Recent activity</h2>
          {failed ? <p className={styles.note} role="alert">Cannot load recent activity.</p>
            : !runs ? <Skeleton label="Loading recent activity" rows={5} height={48} />
              : activity.length === 0 ? <p className={styles.note}>No runs yet.</p> : (
                <ul className={styles.list}>
                  {activity.map(item => (
                    <li key={item.id} className={`${styles.row} ${rowLink.row}`}>
                      <Link className={`${styles.title} ${rowLink.link}`} href={item.href}>{item.title}</Link>
                      <span className={styles.meta}>{item.service}</span>
                      <span className={styles.result} data-tone={item.tone}>{item.result}</span>
                      <time className={styles.meta} dateTime={item.at} title={new Date(item.at).toLocaleString()}>{formatRelativeTime(item.at, 'Just now')}</time>
                      <Icon name="chevron" width={16} height={16} className={rowLink.chevron} />
                    </li>
                  ))}
                </ul>
              )}
        </section>
      )}
    </div>
  );
}
