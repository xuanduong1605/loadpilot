'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { humanize } from '../../lib/format';
import { StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import runStyles from './run-monitor.module.css';

type AdaptiveSummary = {
  id: string;
  status: string;
  conclusion: string;
  highestValidPassRate: number | null;
  lowestValidFailRate: number | null;
  nextProposedRate: number | null;
  usedTrials: number;
  stopReason: string | null;
};

type OptimizationSummary = {
  id: string;
  status: string;
  conclusion: string;
  bestAllocatedCpuMillicores: number | null;
  recommendedReplicas: number | null;
  recommendedCpuMillicores: number | null;
  restorationState: string;
  stopReason: string | null;
};

type WorkloadSession = {
  id: string;
  scope: { namespace: string; deployment: string; container: string };
  originalFields: { replicas: number; cpuRequestMillicores: number };
  appliedFields: { replicas: number; cpuRequestMillicores: number } | null;
  mutationState: string;
  restorationState: string;
  conflictReason: string | null;
};

function badgeTone(state: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (['COMPLETED', 'RESTORED', 'BRACKETED_INTERVAL', 'BEST_TESTED_FOUND', 'ALL_PASS_LOWER_BOUND'].includes(state)) return 'success';
  if (['ACTIVE', 'APPLYING', 'RUNNING', 'CONTINUE'].includes(state)) return 'info';
  if (['PENDING', 'BUDGET_EXHAUSTED', 'INCONCLUSIVE_CONTRADICTORY', 'INCONCLUSIVE_INSUFFICIENT_DATA', 'STAGNATION_REACHED'].includes(state)) return 'warning';
  if (['FAILED', 'DRIFT_DETECTED', 'ROLLOUT_FAILED', 'NO_PASSING_LOAD_IN_RANGE'].includes(state)) return 'danger';
  return 'neutral';
}

export function EnginesOverview() {
  const [adaptive, setAdaptive] = useState<AdaptiveSummary[]>([]);
  const [optimizations, setOptimizations] = useState<OptimizationSummary[]>([]);
  const [workloads, setWorkloads] = useState<WorkloadSession[]>([]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const opts = { signal: controller.signal };
    void Promise.allSettled([
      api<AdaptiveSummary[]>('/api/experiments/adaptive?limit=10', opts),
      api<OptimizationSummary[]>('/api/experiments/optimizations?limit=10', opts),
      api<WorkloadSession[]>('/api/workloads/sessions?limit=10', opts),
    ]).then(([a, o, w]) => {
      if (!active) return;
      if (a.status === 'fulfilled' && Array.isArray(a.value)) setAdaptive(a.value);
      if (o.status === 'fulfilled' && Array.isArray(o.value)) setOptimizations(o.value);
      if (w.status === 'fulfilled' && Array.isArray(w.value)) setWorkloads(w.value);
    });
    return () => { active = false; controller.abort(); };
  }, []);

  if (adaptive.length === 0 && optimizations.length === 0 && workloads.length === 0) {
    return null;
  }

  return (
    <div className={runStyles.resultsStack}>
      {adaptive.length > 0 && (
        <section className={runStyles.card} aria-labelledby="adaptive-sessions-title">
          <div className={runStyles.cardHead}>
            <div className={runStyles.cardTitleRow}>
              <Icon name="activity" width={15} height={15} />
              <h2 id="adaptive-sessions-title">Adaptive capacity intervals</h2>
            </div>
            <StatusBadge tone="info">{adaptive.length} recorded</StatusBadge>
          </div>
          <div className={runStyles.cardBody}>
            <div className={runStyles.tableWrap}>
              <table className={runStyles.verdictTable}>
                <thead>
                  <tr>
                    <th>Session</th>
                    <th>Observed interval</th>
                    <th>Trials</th>
                    <th>Conclusion</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {adaptive.map((s, index) => (
                    <tr key={s.id}>
                      <td>
                        <Link className={runStyles.tableLink} href={`/experiments/monitor/?adaptive=${encodeURIComponent(s.id)}`}>Session #{adaptive.length - index}</Link>
                      </td>
                      <td className={runStyles.metricCell}>
                        {s.highestValidPassRate != null && s.lowestValidFailRate != null
                          ? `[${s.highestValidPassRate}, ${s.lowestValidFailRate}) iter/s`
                          : s.highestValidPassRate != null
                            ? `≥ ${s.highestValidPassRate} iter/s`
                            : s.lowestValidFailRate != null
                              ? `< ${s.lowestValidFailRate} iter/s`
                              : 'Pending'}
                      </td>
                      <td className={runStyles.metricCell}>{s.usedTrials}</td>
                      <td><StatusBadge tone={badgeTone(s.conclusion)}>{humanize(s.conclusion)}</StatusBadge></td>
                      <td><StatusBadge tone={badgeTone(s.status)}>{humanize(s.status)}</StatusBadge></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      {optimizations.length > 0 && (
        <section className={runStyles.card} aria-labelledby="optimization-sessions-title">
          <div className={runStyles.cardHead}>
            <div className={runStyles.cardTitleRow}>
              <Icon name="sliders" width={15} height={15} />
              <h2 id="optimization-sessions-title">CPU &amp; replica optimization</h2>
            </div>
            <StatusBadge tone="info">{optimizations.length} recorded</StatusBadge>
          </div>
          <div className={runStyles.cardBody}>
            <div className={runStyles.tableWrap}>
              <table className={runStyles.verdictTable}>
                <thead>
                  <tr>
                    <th>Session</th>
                    <th>Best tested candidate</th>
                    <th>Allocated CPU proxy</th>
                    <th>Conclusion</th>
                    <th>Restoration</th>
                  </tr>
                </thead>
                <tbody>
                  {optimizations.map((o, index) => (
                    <tr key={o.id}>
                      <td>
                        <Link className={runStyles.tableLink} href={`/experiments/monitor/?optimization=${encodeURIComponent(o.id)}`}>Session #{optimizations.length - index}</Link>
                      </td>
                      <td className={runStyles.metricCell}>
                        {o.recommendedReplicas != null && o.recommendedCpuMillicores != null
                          ? `${o.recommendedReplicas}× ${o.recommendedCpuMillicores} mCPU`
                          : 'None feasible'}
                      </td>
                      <td className={runStyles.metricCell}>
                        {o.bestAllocatedCpuMillicores != null ? `${o.bestAllocatedCpuMillicores} mCPU` : '—'}
                      </td>
                      <td><StatusBadge tone={badgeTone(o.conclusion)}>{humanize(o.conclusion)}</StatusBadge></td>
                      <td><StatusBadge tone={badgeTone(o.restorationState)}>{humanize(o.restorationState)}</StatusBadge></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      {workloads.length > 0 && (
        <section className={runStyles.card} aria-labelledby="workload-restoration-title">
          <div className={runStyles.cardHead}>
            <div className={runStyles.cardTitleRow}>
              <Icon name="shield" width={15} height={15} />
              <h2 id="workload-restoration-title">Workload control &amp; restoration</h2>
            </div>
            <StatusBadge tone="neutral">{workloads.length} sessions</StatusBadge>
          </div>
          <div className={runStyles.cardBody}>
            <div className={runStyles.tableWrap}>
              <table className={runStyles.verdictTable}>
                <thead>
                  <tr>
                    <th>Workload</th>
                    <th>Original</th>
                    <th>Last candidate</th>
                    <th>Mutation</th>
                    <th>Restoration</th>
                  </tr>
                </thead>
                <tbody>
                  {workloads.map(w => (
                    <tr key={w.id}>
                      <td className={runStyles.metricCell}>{w.scope.namespace}/{w.scope.deployment}:{w.scope.container}</td>
                      <td className={runStyles.metricCell}>{w.originalFields.replicas}× {w.originalFields.cpuRequestMillicores} mCPU</td>
                      <td className={runStyles.metricCell}>
                        {w.appliedFields ? `${w.appliedFields.replicas}× ${w.appliedFields.cpuRequestMillicores} mCPU` : 'Unchanged'}
                      </td>
                      <td><StatusBadge tone={badgeTone(w.mutationState)}>{humanize(w.mutationState)}</StatusBadge></td>
                      <td><StatusBadge tone={badgeTone(w.restorationState)}>{humanize(w.restorationState)}</StatusBadge></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
