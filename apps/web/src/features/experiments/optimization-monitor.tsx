'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { Button, Notice } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import controls from '../../components/form-controls.module.css';
import { api, mutate } from '../../lib/api';
import { formatUtcDateTime, humanize } from '../../lib/format';
import { cleanUserMessage } from '../../lib/user-errors';
import { StopConfirm } from './stop-confirm';
import runStyles from './run-monitor.module.css';

type OptimizationView = {
  summary: {
    id: string;
    snapshotId: string;
    targetId: string;
    workloadSessionId: string | null;
    status: string;
    algorithmVersion: string;
    conclusion: string;
    bestCandidateIndex: number | null;
    bestAllocatedCpuMillicores: number | null;
    recommendedReplicas: number | null;
    recommendedCpuMillicores: number | null;
    stopReason: string | null;
    restorationState: string;
    createdBy: string;
    createdAt: string;
    updatedAt: string;
  };
  policy: {
    minCpuMillicores: number;
    maxCpuMillicores: number;
    cpuStepMillicores: number;
    minReplicas: number;
    maxReplicas: number;
    replicaStep: number;
    requiredLoadRate: number;
    maximumCandidates: number;
  };
  candidates: {
    candidateIndex: number;
    spec: { replicas: number; cpuMillicores: number };
    testedLoadRate: number;
    rolloutSucceeded: boolean;
    verdict: string;
    measuredP95LatencyMs: number | null;
    measuredErrorRatio: number | null;
    evidenceId: string | null;
    selectionReason: string;
    note: string | null;
  }[];
  rankedFeasible: {
    rank: number;
    totalAllocatedCpuMillicores: number;
    observation: { candidateIndex: number; spec: { replicas: number; cpuMillicores: number } };
  }[];
  workloadSession: {
    id: string;
    workloadUid: string;
    scope: { namespace: string; deployment: string; container: string };
    originalFields: { replicas: number; cpuRequestMillicores: number };
    appliedFields: { replicas: number; cpuRequestMillicores: number } | null;
    originalMemoryRequest: string | null;
    originalMemoryLimit: string | null;
    mutationState: string;
    restorationState: string;
    conflictReason: string | null;
  } | null;
};

function tone(state: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (['COMPLETED', 'RESTORED', 'PASS', 'BEST_TESTED_FOUND'].includes(state)) return 'success';
  if (['ACTIVE', 'CONTINUE', 'RUNNING'].includes(state)) return 'info';
  if (['PENDING', 'CANCELLED', 'INSUFFICIENT_DATA', 'STAGNATION_REACHED', 'BUDGET_EXHAUSTED'].includes(state)) return 'warning';
  if (['FAIL', 'FAILED', 'ROLLOUT_FAILED', 'DRIFT_DETECTED', 'NO_FEASIBLE_CANDIDATE'].includes(state)) return 'danger';
  return 'neutral';
}

export function OptimizationMonitor({ sessionId }: { sessionId: string }) {
  const [session, setSession] = useState<OptimizationView>();
  const [error, setError] = useState('');
  const [stopping, setStopping] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const data = await api<OptimizationView>(`/api/experiments/optimizations/${encodeURIComponent(sessionId)}`, { signal });
      setSession(data);
      setError('');
    } catch (reason) {
      if (!signal?.aborted) setError(reason instanceof Error ? reason.message : 'Cannot load optimization session.');
    }
  }, [sessionId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const active = session?.summary.status === 'ACTIVE';
  // Stopping only flags the session. The search restores the workload after its current trial,
  // and records the outcome on the session last, so keep polling until that is written.
  const awaitingRestore = session?.summary.status === 'CANCELLED' && session.summary.restorationState === 'NOT_REQUIRED' && session.workloadSession !== null;
  const polling = active || awaitingRestore;
  useEffect(() => {
    if (!polling) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [polling, load]);

  async function stopOptimization() {
    if (stopping || !active) return;
    setStopping(true);
    try {
      const updated = await mutate<OptimizationView>(`/api/experiments/optimizations/${encodeURIComponent(sessionId)}/stop`, 'POST', {});
      setSession(updated);
      setConfirmStop(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not stop optimization session.');
    } finally {
      setStopping(false);
    }
  }

  const s = session?.summary;
  const wk = session?.workloadSession;
  const restoration = awaitingRestore && wk?.restorationState === 'NOT_REQUIRED' ? 'PENDING' : wk?.restorationState ?? s?.restorationState ?? '';
  const original = wk ? `${wk.originalFields.replicas}× ${wk.originalFields.cpuRequestMillicores} mCPU` : '';

  return (
    <div className={runStyles.resultsStack}>
      <PageHeading
        title="CPU & replica optimization"
        description={session ? `Required load ${session.policy.requiredLoadRate} iter/s · CPU ${session.policy.minCpuMillicores}–${session.policy.maxCpuMillicores} mCPU · Replicas ${session.policy.minReplicas}–${session.policy.maxReplicas} (memory fixed)` : undefined}
        breadcrumbs={[
          { label: 'Experiments', href: '/experiments/' },
          { label: 'Optimization monitor' },
        ]}
        actions={s && (
          <>
            <StatusBadge tone={tone(s.status)}>{humanize(s.status)}</StatusBadge>
            <StatusBadge tone={tone(restoration)}>Restore: {humanize(restoration)}</StatusBadge>
            {active && (
              <Button variant="danger" disabled={stopping} aria-expanded={confirmStop} aria-controls={confirmStop ? 'stop-optimization' : undefined} onClick={() => setConfirmStop(value => !value)}>
                Stop &amp; restore
              </Button>
            )}
          </>
        )}
      />

      {confirmStop && active && (
        <StopConfirm id="stop-optimization" title="Stop this optimization?" busy={stopping} onCancel={() => setConfirmStop(false)} onConfirm={() => void stopOptimization()}>
          The trial in progress finishes first, then the original settings{original && ` (${original})`} are restored. Finished trials are kept, but this search cannot be resumed.
        </StopConfirm>
      )}
      {awaitingRestore && (
        <Notice title="Original settings not confirmed yet" tone="warning">
          The search is stopping. {original ? `${original} is` : 'The original settings are'} restored once the trial in progress ends. This page updates when the restore is checked.
        </Notice>
      )}
      {error && <Notice title="Optimization error" tone="error">{error}</Notice>}
      {!session && !error && <p role="status">Loading optimization session…</p>}

      {session && s && (
        <>
          <section className={runStyles.card} aria-labelledby="opt-summary-title">
            <div className={runStyles.cardHead}>
              <div className={runStyles.cardTitleRow}>
                <Icon name="sliders" width={15} height={15} />
                <h2 id="opt-summary-title">Recommendation &amp; workload restoration</h2>
              </div>
              <StatusBadge tone={tone(s.conclusion)}>{humanize(s.conclusion)}</StatusBadge>
            </div>
            <div className={runStyles.cardBody}>
              <dl className={runStyles.kvGrid3}>
                <div className={runStyles.kvItem}>
                  <dt>Best tested candidate</dt>
                  <dd className={runStyles.kvMono}>{s.recommendedReplicas != null && s.recommendedCpuMillicores != null ? `${s.recommendedReplicas}× ${s.recommendedCpuMillicores} mCPU` : 'None feasible'}</dd>
                </div>
                <div className={runStyles.kvItem}>
                  <dt>Allocated CPU proxy</dt>
                  <dd className={runStyles.kvMono}>{s.bestAllocatedCpuMillicores != null ? `${s.bestAllocatedCpuMillicores} mCPU` : '—'}</dd>
                </div>
                <div className={runStyles.kvItem}>
                  <dt>Original workload</dt>
                  <dd className={runStyles.kvMono}>{original || '—'}</dd>
                </div>
                <div className={runStyles.kvItem}>
                  <dt>Restoration state</dt>
                  <dd>{humanize(restoration)}</dd>
                </div>
                <div className={runStyles.kvItem}>
                  <dt>Updated</dt>
                  <dd className={runStyles.kvMono}>{formatUtcDateTime(s.updatedAt)}</dd>
                </div>
              </dl>
              {s.stopReason && <p className={runStyles.cardNote}><strong>Summary:</strong> {s.stopReason}</p>}
              {wk?.conflictReason && <Notice title="Workload control issue" tone="error">{cleanUserMessage(wk.conflictReason)}</Notice>}
            </div>
          </section>

          <section className={runStyles.card} aria-labelledby="opt-candidates-title">
            <div className={runStyles.cardHead}>
              <div className={runStyles.cardTitleRow}>
                <Icon name="activity" width={15} height={15} />
                <h2 id="opt-candidates-title">Tested candidates ({session.candidates.length})</h2>
              </div>
              <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/review/?snapshot=${encodeURIComponent(s.snapshotId)}`}>
                Parent snapshot
              </Link>
            </div>
            <div className={runStyles.cardBody}>
              {session.candidates.length === 0 ? (
                <p role="status">No candidates evaluated yet.</p>
              ) : (
                <div className={runStyles.tableWrap}>
                  <table className={runStyles.verdictTable}>
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>Allocation</th>
                        <th>Total CPU</th>
                        <th>Tested load</th>
                        <th>Rollout</th>
                        <th>SLO verdict</th>
                        <th>Latency / errors</th>
                      </tr>
                    </thead>
                    <tbody>
                      {session.candidates.map(c => (
                        <tr key={c.candidateIndex}>
                          <td className={runStyles.metricCell}>#{c.candidateIndex}</td>
                          <td className={runStyles.metricCell}>{c.spec.replicas}× {c.spec.cpuMillicores} mCPU</td>
                          <td className={runStyles.metricCell}>{c.spec.replicas * c.spec.cpuMillicores} mCPU</td>
                          <td className={runStyles.metricCell}>{c.testedLoadRate} iter/s</td>
                          <td><StatusBadge tone={c.rolloutSucceeded ? 'success' : 'danger'}>{c.rolloutSucceeded ? 'Ready' : 'Failed'}</StatusBadge></td>
                          <td><StatusBadge tone={tone(c.verdict)}>{humanize(c.verdict)}</StatusBadge></td>
                          <td className={runStyles.metricCell}>
                            {c.measuredP95LatencyMs != null ? `${c.measuredP95LatencyMs.toFixed(1)} ms` : '—'}
                            {' · '}
                            {c.measuredErrorRatio != null ? `${(c.measuredErrorRatio * 100).toFixed(2)}%` : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
