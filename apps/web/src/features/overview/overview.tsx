'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useAssistantDock } from '../../components/assistant-dock';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import { useSystemScope } from '../../components/system-scope';
import { api } from '../../lib/api';
import { formatRelativeTime, humanize } from '../../lib/format';
import { useConnectionChecks, connectionStatus } from '../targets/connection-checks';
import type { ConnectionPolicy } from '../targets/connection-types';
import type { Entry } from '../experiments/experiment-records';
import { resolveExperimentName, resolveRunResultName, useExperimentNames } from '../experiments/experiment-names';
import { ClusterMetrics } from './cluster-metrics';
import styles from './overview.module.css';

type ScenarioSummaryPage = { total: number };
type LibraryPage = { items: Entry[]; hasMore: boolean; total?: number };

type ActivityItem = {
  id: string;
  category: string;
  tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
  timestamp?: string;
  sortTime: number;
  sourceKind: 'system' | 'platform';
  source: string;
  showSourceTag: boolean;
  title: string;
  detail: string;
  href?: string;
  linkLabel?: string;
  onRefresh?: () => void;
};

export function Overview() {
  const { systems: allTargets, scopedSystems: targets, selectedProject, projects, loading: scopeLoading, total: systemTotal } = useSystemScope();
  const dock = useAssistantDock();
  const names = useExperimentNames();
  const { checks, inspect } = useConnectionChecks();
  const [refreshing, setRefreshing] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [scriptTotal, setScriptTotal] = useState<number | null>(null);
  const [runs, setRuns] = useState<LibraryPage | null>(null);
  const [snapshots, setSnapshots] = useState<LibraryPage | null>(null);
  const [policy, setPolicy] = useState<ConnectionPolicy | null>(null);
  const [secure, setSecure] = useState<boolean>(true);
  const projectNamespace = selectedProject?.namespace;

  useEffect(() => {
    setSecure(window.isSecureContext);
    let active = true;
    const controller = new AbortController();

    void api<ScenarioSummaryPage>('/api/scenarios?limit=1', { signal: controller.signal })
      .then(res => { if (active) setScriptTotal(res.total); })
      .catch(() => {});

    void api<ConnectionPolicy>('/api/integrations/config', { signal: controller.signal })
      .then(res => { if (active) setPolicy(res); })
      .catch(() => {});

    return () => { active = false; controller.abort(); };
  }, [reloadTick]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const scopeParam = projectNamespace ? `&project=${encodeURIComponent(projectNamespace)}` : '';

    void api<LibraryPage>(`/api/experiments/library?kind=RUNS&limit=5&offset=0${scopeParam}`, { signal: controller.signal })
      .then(res => {
        if (active) setRuns({ items: res.items, hasMore: res.hasMore, total: res.total });
      })
      .catch(() => {});

    void api<LibraryPage>(`/api/experiments/library?kind=SNAPSHOTS&limit=5&offset=0${scopeParam}`, { signal: controller.signal })
      .then(res => {
        if (active) setSnapshots({ items: res.items, hasMore: res.hasMore, total: res.total });
      })
      .catch(() => {});

    return () => { active = false; controller.abort(); };
  }, [projectNamespace, reloadTick]);

  async function refreshDashboard() {
    if (refreshing) return;
    setRefreshing(true);
    setReloadTick(v => v + 1);
    try {
      await Promise.allSettled(targets.filter(t => !t.archivedAt).slice(0, 6).map(t => inspect(t)));
    } finally {
      setRefreshing(false);
    }
  }

  const targetById = new Map(allTargets.map(t => [t.id, t]));
  const scopedIds = new Set(targets.map(t => t.id));
  const alerts: ActivityItem[] = [];

  if (!secure) {
    alerts.push({
      id: 'alert-insecure',
      category: 'Alert',
      tone: 'danger',
      sortTime: Number.MAX_SAFE_INTEGER,
      sourceKind: 'platform',
      source: 'Platform',
      showSourceTag: true,
      title: 'Insecure browser context',
      detail: 'Open Loadpilot over HTTPS or direct loopback before entering credentials.',
      href: '/settings/',
      linkLabel: 'Open settings',
    });
  } else if (policy && policy.secureTransport === false) {
    alerts.push({
      id: 'alert-proxied-http',
      category: 'Alert',
      tone: 'warning',
      sortTime: Number.MAX_SAFE_INTEGER,
      sourceKind: 'platform',
      source: 'Platform',
      showSourceTag: true,
      title: 'Credential writes blocked over HTTP proxy',
      detail: 'Open Loadpilot on the configured HTTPS site or direct loopback API tunnel (127.0.0.1:8080) to save or rotate tokens.',
      href: '/settings/',
      linkLabel: 'Open settings',
    });
  }

  if (policy && !policy.encryptionAvailable) {
    alerts.push({
      id: 'alert-encryption',
      category: 'Alert',
      tone: 'danger',
      sortTime: Number.MAX_SAFE_INTEGER - 1,
      sourceKind: 'platform',
      source: 'Platform',
      showSourceTag: true,
      title: 'Credential encryption is not configured',
      detail: 'Ask your platform administrator to enable credential encryption before saving cluster tokens.',
      href: '/settings/',
      linkLabel: 'View status',
    });
  }

  if (policy && policy.allowedOrigins.length === 0) {
    alerts.push({
      id: 'alert-allowlist',
      category: 'Alert',
      tone: 'warning',
      sortTime: Number.MAX_SAFE_INTEGER - 2,
      sourceKind: 'platform',
      source: 'Platform',
      showSourceTag: true,
      title: 'No outbound destinations are allowed',
      detail: 'Ask your platform administrator to allowlist your service and cluster endpoints.',
      href: '/targets/detail/?new=1',
      linkLabel: 'Add service',
    });
  }

  for (const [targetId, check] of Object.entries(checks)) {
    if (!check || check.pending || check.busy) continue;
    if (selectedProject && !scopedIds.has(targetId)) continue;
    const status = connectionStatus(check);
    if (status.tone === 'danger' || status.tone === 'warning') {
      const targetRecord = targetById.get(targetId);
      const targetName = targetRecord?.name ?? 'Service';
      alerts.push({
        id: `alert-check-${targetId}`,
        category: 'Alert',
        tone: status.tone === 'danger' ? 'danger' : 'warning',
        timestamp: check.snapshot?.collectedAt,
        sortTime: check.snapshot?.collectedAt ? Date.parse(check.snapshot.collectedAt) : Date.now(),
        sourceKind: 'system',
        source: targetName,
        showSourceTag: true,
        title: `Connection check: ${status.label}`,
        detail: check.error ?? 'Inspect component status and credentials.',
        href: `/targets/detail/?id=${targetId}`,
        linkLabel: 'Inspect service',
        onRefresh: targetRecord ? () => { void inspect(targetRecord); } : undefined,
      });
    }
  }

  const scopedRuns = runs?.items ?? [];
  const scopedSnapshots = snapshots?.items ?? [];

  const events: ActivityItem[] = [];

  for (const run of scopedRuns) {
    const failed = run.status === 'FAILED' || run.status === 'ABORTED';
    const runDisplay = resolveRunResultName(run, names);
    const titleRepeatsSource = runDisplay.title.toLowerCase().includes(runDisplay.sourceName.toLowerCase());
    const verdictPart = run.verdict && !['UNEVALUATED', 'EVALUATING'].includes(run.verdict)
      ? `SLO ${humanize(run.verdict)}`
      : null;
    const latencyPart = run.latencyMs != null
      ? `${(run.latencyPercentile ?? 'p95').toLowerCase()} ${Math.round(run.latencyMs)} ms`
      : null;
    const detailParts = [
      humanize(run.status),
      verdictPart,
      latencyPart,
      !titleRepeatsSource ? `From ${runDisplay.sourceName}` : null,
    ].filter(Boolean);
    events.push({
      id: `run-${run.id}`,
      category: 'Run',
      tone: failed || run.verdict === 'FAIL' ? 'danger' : run.verdict === 'PASS' ? 'success' : 'info',
      timestamp: run.listedAt,
      sortTime: Date.parse(run.listedAt) || 0,
      sourceKind: 'system',
      source: run.targetName ?? 'Service',
      showSourceTag: true,
      title: runDisplay.title,
      detail: detailParts.join(' · '),
      href: `/experiments/monitor/?run=${run.id}`,
      linkLabel: 'Open run',
    });
  }

  for (const snap of scopedSnapshots) {
    events.push({
      id: `snap-${snap.id}`,
      category: 'Snapshot',
      tone: 'neutral',
      timestamp: snap.listedAt,
      sortTime: Date.parse(snap.listedAt) || 0,
      sourceKind: 'system',
      source: snap.targetName ?? 'Service',
      showSourceTag: true,
      title: resolveExperimentName(snap, names),
      detail: 'Locked inputs ready to review and start',
      href: `/experiments/review/?snapshot=${snap.id}`,
      linkLabel: 'Review & start',
    });
  }

  for (const target of targets) {
    events.push({
      id: `target-${target.id}`,
      category: 'Service',
      tone: 'neutral',
      timestamp: target.updatedAt,
      sortTime: Date.parse(target.updatedAt) || 0,
      sourceKind: 'system',
      source: target.name,
      showSourceTag: true,
      title: 'Service configuration',
      detail: `${humanize(target.environment)} · ${target.namespace} / ${target.deployment}`,
      href: `/targets/detail/?id=${target.id}`,
      linkLabel: 'Open service',
    });
  }

  events.sort((a, b) => b.sortTime - a.sortTime);

  // Until a cluster is connected, connecting it is the first step to adding services.
  const connected = (scopeLoading && projects.length === 0)
    || (selectedProject ? selectedProject.hasClusterConnection : projects.some(project => project.hasClusterConnection));
  const connectHref = selectedProject ? `/projects/?wizard=1&project=${encodeURIComponent(selectedProject.namespace)}` : '/projects/?wizard=1';
  const addServiceHref = selectedProject ? `/targets/detail/?new=1&project=${encodeURIComponent(selectedProject.namespace)}` : '/targets/detail/?new=1';
  const activityLoading = runs === null && snapshots === null;
  const feed: ActivityItem[] = [...alerts, ...events].slice(0, 5);
  if (!activityLoading && feed.length === 0 && (systemTotal === 0 || (selectedProject && targets.length === 0))) {
    feed.push({
      id: 'empty-onboarding',
      category: 'Get started',
      tone: 'info',
      sortTime: 0,
      sourceKind: 'platform',
      source: selectedProject ? selectedProject.name : 'Workspace',
      showSourceTag: true,
      title: selectedProject ? `No services in ${selectedProject.name}` : 'No services yet',
      detail: connected ? 'Add a service to inspect metrics and run load tests.' : 'Connect your cluster to find services automatically.',
      href: connected ? addServiceHref : connectHref,
      linkLabel: connected ? 'Add service' : 'Connect cluster',
    });
  }

  const servicesDisplay = systemTotal === null
    ? '—'
    : selectedProject
      ? String(targets.length)
      : String(systemTotal);

  const runsDisplay = runs === null
    ? '—'
    : runs.total !== undefined
      ? String(runs.total)
      : `${runs.items.length}${runs.hasMore ? '+' : ''}`;

  const snapshotsDisplay = snapshots === null
    ? '—'
    : snapshots.total !== undefined
      ? String(snapshots.total)
      : `${snapshots.items.length}${snapshots.hasMore ? '+' : ''}`;

  return (
    <div className={styles.dashboard}>
      <PageHeading title="Dashboard" />

      <div className={styles.healthStrip} aria-label="Workspace totals">
        <Link className={styles.healthCellLink} href="/targets/">
          <span className={styles.healthLabel}><Icon name="server" width={14} height={14} />Services</span>
          <span className={styles.healthValue}>{servicesDisplay}</span>
        </Link>
        <Link className={styles.healthCellLink} href="/scenarios/">
          <span className={styles.healthLabel}><Icon name="scenarios" width={14} height={14} />Scripts</span>
          <span className={styles.healthValue}>{scriptTotal === null ? '—' : scriptTotal}</span>
        </Link>
        <Link className={styles.healthCellLink} href="/experiments/">
          <span className={styles.healthLabel}><Icon name="activity" width={14} height={14} />Runs</span>
          <span className={styles.healthValue}>{runsDisplay}</span>
        </Link>
        <Link className={styles.healthCellLink} href="/experiments/review/">
          <span className={styles.healthLabel}><Icon name="shield" width={14} height={14} />Snapshots</span>
          <span className={styles.healthValue}>{snapshotsDisplay}</span>
        </Link>
      </div>

      <section className={styles.navSection} aria-labelledby="dashboard-nav-title">
        <h2 id="dashboard-nav-title" className={styles.navTitle}>Quick actions</h2>
        <nav className={styles.navGrid} aria-label="Quick actions">
          <Link className={styles.quickAction} href={connected ? addServiceHref : connectHref}>
            <Icon name={connected ? 'plus' : 'activity'} width={15} height={15} />
            <span>{connected ? 'Add service' : 'Connect cluster'}</span>
            <Icon name="arrow" width={14} height={14} className={styles.quickArrow} />
          </Link>
          <Link className={styles.quickAction} href="/scenarios/editor/">
            <Icon name="scenarios" width={15} height={15} />
            <span>New script</span>
            <Icon name="arrow" width={14} height={14} className={styles.quickArrow} />
          </Link>
          <Link className={styles.quickAction} href="/experiments/new/">
            <Icon name="experiments" width={15} height={15} />
            <span>New experiment</span>
            <Icon name="arrow" width={14} height={14} className={styles.quickArrow} />
          </Link>
          <button type="button" className={styles.quickAction} onClick={() => dock.openChat()}>
            <Icon name="sparkles" width={15} height={15} />
            <span>Assistant</span>
            <Icon name="arrow" width={14} height={14} className={styles.quickArrow} />
          </button>
        </nav>
      </section>

      <ClusterMetrics />

      <section className={styles.noticePanel} aria-labelledby="dashboard-notices-title">
        <div className={styles.panelHead}>
          <h2 id="dashboard-notices-title">Recent activity</h2>
          <button
            type="button"
            className={styles.headRefreshBtn}
            disabled={refreshing}
            onClick={() => void refreshDashboard()}
          >
            <Icon name="refresh" width={13} height={13} />
            <span>{refreshing ? 'Refreshing…' : 'Refresh'}</span>
          </button>
        </div>
        {activityLoading && feed.length === 0 ? (
          <p className={styles.emptyActivity} role="status">Loading recent activity…</p>
        ) : feed.length > 0 ? (
          <ul className={styles.noticeList}>
            {feed.map(item => (
              <li
                key={item.id}
                className={styles.activityRow}
                data-alert={item.category === 'Alert' ? item.tone : undefined}
              >
                <div className={styles.activityMeta}>
                  <StatusBadge tone={item.tone}>{item.category}</StatusBadge>
                  {item.timestamp ? (
                    <time
                      className={styles.activityTime}
                      dateTime={item.timestamp}
                      title={new Date(item.timestamp).toLocaleString()}
                    >
                      {formatRelativeTime(item.timestamp, 'Just now')}
                    </time>
                  ) : (
                    <span className={styles.activityTime}>Current</span>
                  )}
                </div>

                <div className={styles.activityBody}>
                  <div className={styles.activityHead}>
                    {item.showSourceTag && (
                      <span className={styles.sourceTag}>
                        <Icon name={item.sourceKind === 'platform' ? 'shield' : 'server'} width={12} height={12} />
                        <span>{item.source}</span>
                      </span>
                    )}
                    <strong>{item.title}</strong>
                  </div>
                  <span className={styles.activityDetail}>{item.detail}</span>
                </div>

                {(item.onRefresh || (item.href && item.linkLabel)) && (
                  <div className={styles.activityActions}>
                    {item.onRefresh && (
                      <button
                        type="button"
                        className={styles.rowRefreshBtn}
                        onClick={item.onRefresh}
                      >
                        <Icon name="refresh" width={13} height={13} />
                        <span>Refresh</span>
                      </button>
                    )}
                    {item.href && item.linkLabel && (
                      <Link className={styles.noticeLink} href={item.href}>
                        <span>{item.linkLabel}</span>
                        <Icon name="arrow" width={13} height={13} />
                      </Link>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.emptyActivity} role="status">No recent activity.</p>
        )}
      </section>
    </div>
  );
}
