'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { humanize } from '../../lib/format';
import { StatusBadge } from '../../components/console-ui';
import { Button, Notice } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import rowLink from '../../components/row-link.module.css';
import { Restoration, setupLabel } from './restoration';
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

const ACTIVE = ['PENDING', 'ACTIVE', 'RUNNING', 'STOPPING'];

function adaptiveResult(session: AdaptiveSummary) {
  if (ACTIVE.includes(session.status)) return 'Running';
  switch (session.conclusion) {
    case 'BRACKETED_INTERVAL': return 'Limit found';
    case 'ALL_PASS_LOWER_BOUND': return 'Every load passed';
    case 'NO_PASSING_LOAD_IN_RANGE': return 'No load passed';
    case 'INCONCLUSIVE_CONTRADICTORY': return 'Results disagree';
    case 'INCONCLUSIVE_INSUFFICIENT_DATA': return 'Insufficient data';
    case 'BUDGET_EXHAUSTED': return 'Run or time limit reached';
    case 'CONTINUE': return 'Not finished';
    default: return humanize(session.conclusion);
  }
}

function optimizationResult(session: OptimizationSummary) {
  if (ACTIVE.includes(session.status)) return 'Running';
  switch (session.conclusion) {
    case 'BEST_TESTED_FOUND': return 'Best setup found';
    case 'NO_FEASIBLE_CANDIDATE': return 'No setup passed';
    case 'STAGNATION_REACHED': return 'No better setup found';
    case 'BUDGET_EXHAUSTED': return 'Run or time limit reached';
    case 'CONTINUE': return 'Not finished';
    default: return humanize(session.conclusion);
  }
}

const LIST_LIMIT = 10;

export function EnginesOverview() {
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [allAdaptive, setAllAdaptive] = useState(false);
  const [allOptimizations, setAllOptimizations] = useState(false);
  const [adaptive, setAdaptive] = useState<AdaptiveSummary[]>([]);
  const [optimizations, setOptimizations] = useState<OptimizationSummary[]>([]);
  const [workloads, setWorkloads] = useState<WorkloadSession[]>([]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const opts = { signal: controller.signal };
    void Promise.allSettled([
      api<AdaptiveSummary[]>('/api/experiments/adaptive?limit=100', opts),
      api<OptimizationSummary[]>('/api/experiments/optimizations?limit=100', opts),
      api<WorkloadSession[]>('/api/workloads/sessions?limit=100', opts),
    ]).then(([a, o, w]) => {
      if (!active) return;
      setFailed([a, o, w].some(result => result.status === 'rejected'));
      if (a.status === 'fulfilled' && Array.isArray(a.value)) setAdaptive(a.value);
      if (o.status === 'fulfilled' && Array.isArray(o.value)) setOptimizations(o.value);
      if (w.status === 'fulfilled' && Array.isArray(w.value)) setWorkloads(w.value);
    });
    return () => { active = false; controller.abort(); };
  }, [retry]);

  const unrestored = workloads.filter(w => !['RESTORED', 'NOT_REQUIRED'].includes(w.restorationState));

  // A failed request must not look like "nothing to restore".
  const failure = failed && (
    <Notice title="Cannot load searches and restore status" tone="error">
      <Button variant="secondary" onClick={() => setRetry(value => value + 1)}>Try again</Button>
    </Notice>
  );

  if (adaptive.length === 0 && optimizations.length === 0 && unrestored.length === 0) {
    return failure ? <div className={runStyles.belowRecords}>{failure}</div> : null;
  }

  return (
    <div className={`${runStyles.resultsStack} ${runStyles.belowRecords}`}>
      {failure}
      {adaptive.length > 0 && (
        <section className={runStyles.card} aria-labelledby="adaptive-sessions-title">
          <div className={runStyles.cardHead}>
            <div>
              <h2 id="adaptive-sessions-title">Load searches</h2>
            </div>
          </div>
          <div className={runStyles.cardBody}>
            <div className={runStyles.tableWrap}>
              <table className={runStyles.verdictTable}>
                <thead>
                  <tr>
                    <th>Search</th>
                    <th>Highest passing load</th>
                    <th>Lowest failing load</th>
                    <th>Result</th>
                    <th><span className={runStyles.srOnly}>Open</span></th>
                  </tr>
                </thead>
                <tbody>
                  {(allAdaptive ? adaptive : adaptive.slice(0, LIST_LIMIT)).map((s, index) => (
                    <tr key={s.id} className={rowLink.row}>
                      <td>
                        <Link className={rowLink.link} href={`/experiments/monitor/?adaptive=${encodeURIComponent(s.id)}`}>Search {adaptive.length - index}</Link>
                      </td>
                      <td className={runStyles.metricCell}>
                        {s.highestValidPassRate != null ? `${s.highestValidPassRate} iter/s` : 'None yet'}
                      </td>
                      <td className={runStyles.metricCell}>{s.lowestValidFailRate != null ? `${s.lowestValidFailRate} iter/s` : 'None yet'}</td>
                      <td>{adaptiveResult(s)}</td>
                      <td className={runStyles.chevronCell}><Icon name="chevron" width={16} height={16} className={rowLink.chevron} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!allAdaptive && adaptive.length > LIST_LIMIT && (
              <div><Button variant="secondary" onClick={() => setAllAdaptive(true)}>Show more</Button></div>
            )}
          </div>
        </section>
      )}

      {optimizations.length > 0 && (
        <section className={runStyles.card} aria-labelledby="optimization-sessions-title">
          <div className={runStyles.cardHead}>
            <div>
              <h2 id="optimization-sessions-title">CPU and replica searches</h2>
            </div>
          </div>
          <div className={runStyles.cardBody}>
            <div className={runStyles.tableWrap}>
              <table className={runStyles.verdictTable}>
                <thead>
                  <tr>
                    <th>Search</th>
                    <th>Best setup</th>
                    <th>Total CPU</th>
                    <th>Result</th>
                    <th>Original settings</th>
                    <th><span className={runStyles.srOnly}>Open</span></th>
                  </tr>
                </thead>
                <tbody>
                  {(allOptimizations ? optimizations : optimizations.slice(0, LIST_LIMIT)).map((o, index) => (
                    <tr key={o.id} className={rowLink.row}>
                      <td>
                        <Link className={rowLink.link} href={`/experiments/monitor/?optimization=${encodeURIComponent(o.id)}`}>Search {optimizations.length - index}</Link>
                      </td>
                      <td className={runStyles.metricCell}>
                        {o.recommendedReplicas != null && o.recommendedCpuMillicores != null
                          ? setupLabel(o.recommendedReplicas, o.recommendedCpuMillicores)
                          : 'None'}
                      </td>
                      <td className={runStyles.metricCell}>
                        {o.bestAllocatedCpuMillicores != null ? `${o.bestAllocatedCpuMillicores} mCPU` : 'None'}
                      </td>
                      <td>{optimizationResult(o)}</td>
                      <td><Restoration state={o.restorationState} /></td>
                      <td className={runStyles.chevronCell}><Icon name="chevron" width={16} height={16} className={rowLink.chevron} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!allOptimizations && optimizations.length > LIST_LIMIT && (
              <div><Button variant="secondary" onClick={() => setAllOptimizations(true)}>Show more</Button></div>
            )}
          </div>
        </section>
      )}

      {unrestored.length > 0 && (
        <section className={runStyles.card} aria-labelledby="workload-restoration-title">
          <div className={runStyles.cardHead}>
            <div>
              <h2 id="workload-restoration-title">Original settings not restored</h2>
            </div>
          </div>
          <div className={runStyles.cardBody}>
            <div className={runStyles.tableWrap}>
              <table className={runStyles.verdictTable}>
                <thead>
                  <tr>
                    <th>Deployment</th>
                    <th>Original</th>
                    <th>Now</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {unrestored.map(w => (
                    <tr key={w.id}>
                      <td className={runStyles.metricCell}>{w.scope.deployment}</td>
                      <td className={runStyles.metricCell}>{setupLabel(w.originalFields.replicas, w.originalFields.cpuRequestMillicores)}</td>
                      <td className={runStyles.metricCell}>
                        {w.appliedFields ? setupLabel(w.appliedFields.replicas, w.appliedFields.cpuRequestMillicores) : 'Unchanged'}
                      </td>
                      <td><Restoration state={w.restorationState} /></td>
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
