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
    phase: 'PREPARING' | 'CHANGING' | 'MEASURING' | 'RESTORING' | 'FINISHED';
    finishedAt: string | null;
    method: 'SEARCH' | 'FULL_GRID';
  };
  progress: {
    matchingResults: number;
    timeBudgetSeconds: number | null;
    setup: { replicas: number; cpuMillicores: number } | null;
    waitingReason: string | null;
  };
  trials: { candidateIndex: number; trialIndex: number; runId: string | null; outcome: string | null }[];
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
    originalFields: { replicas: number; cpuRequestMillicores: number; cpuLimitMillicores?: number };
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
  if (['FAIL', 'FAILED', 'ROLLOUT_FAILED', 'DRIFT_DETECTED', 'NO_FEASIBLE_CANDIDATE', 'INTERRUPTED'].includes(state)) return 'danger';
  return 'neutral';
}

function activity({ summary, progress, candidates, trials }: OptimizationView) {
  const setup = progress.setup && `setup ${candidates.length + 1}: ${progress.setup.replicas}× ${progress.setup.cpuMillicores} mCPU`;
  if (summary.phase === 'CHANGING' && setup) return `Changing the service to ${setup}. Waiting until all pods are ready.`;
  if (summary.phase === 'MEASURING' && setup) {
    const test = Math.max(1, trials.filter(t => t.candidateIndex === candidates.length + 1).length);
    return `Testing ${setup}, test ${test}.`;
  }
  return 'Preparing the next setup.';
}

export function OptimizationMonitor({ sessionId }: { sessionId: string }) {
  const [session, setSession] = useState<OptimizationView>();
  const [error, setError] = useState('');
  const [stopping, setStopping] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [retrying, setRetrying] = useState(false);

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
  // Every end of a search, also a stop, still has to put the original settings back.
  const awaitingRestore = session?.summary.phase === 'RESTORING';
  const needsPerson = session?.summary.phase === 'FINISHED' && session.workloadSession !== null && session.workloadSession.restorationState !== 'RESTORED';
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

  async function retryRestore() {
    if (retrying) return;
    setRetrying(true);
    try {
      setSession(await mutate<OptimizationView>(`/api/experiments/optimizations/${encodeURIComponent(sessionId)}/restore`, 'POST', {}));
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not try the restore again.');
    } finally {
      setRetrying(false);
    }
  }

  const s = session?.summary;
  const wk = session?.workloadSession;
  const restoration = awaitingRestore && wk?.restorationState === 'NOT_REQUIRED' ? 'PENDING' : wk?.restorationState ?? s?.restorationState ?? '';
  const limit = wk?.originalFields.cpuLimitMillicores;
  const original = wk ? `${wk.originalFields.replicas}× ${wk.originalFields.cpuRequestMillicores} mCPU${limit && limit !== wk.originalFields.cpuRequestMillicores ? `, limit ${limit} mCPU` : ''}` : '';

  return (
    <div className={runStyles.resultsStack}>
      <PageHeading
        title={s?.method === 'FULL_GRID' ? 'CPU & replica full grid' : 'CPU & replica optimization'}
        description={session ? `Required load ${session.policy.requiredLoadRate} iter/s · CPU ${session.policy.minCpuMillicores}–${session.policy.maxCpuMillicores} mCPU · Replicas ${session.policy.minReplicas}–${session.policy.maxReplicas} (memory fixed)` : undefined}
        breadcrumbs={[
          { label: 'Experiments', href: '/experiments/' },
          { label: 'CPU & replica optimization' },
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
          The running test is stopped and the original settings{original && ` (${original})`} are restored. Finished setups are kept, but this search cannot be resumed.
        </StopConfirm>
      )}
      {awaitingRestore && (
        <Notice title="Original settings not confirmed yet" tone="warning">
          The search has ended. {original ? `${original} is` : 'The original settings are'} being restored. This page updates when all original pods are ready.
        </Notice>
      )}
      {needsPerson && (
        <Notice title="The original settings were not restored" tone="error">
          <p>Someone else changed this service, so Loadpilot did not overwrite it. {original && `Set it back to ${original}, then check again. `}Until then, no test can use this service.</p>
          <Button variant="secondary" busy={retrying} onClick={() => void retryRestore()}>Check again</Button>
        </Notice>
      )}
      {active && session && (
        <Notice title={activity(session)} tone={session.progress.waitingReason ? 'warning' : 'info'}>
          {session.progress.waitingReason ? cleanUserMessage(session.progress.waitingReason) : `${session.candidates.length} of up to ${session.policy.maximumCandidates} setups finished.`}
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
                <h2 id="opt-summary-title">Result &amp; restore</h2>
              </div>
              <StatusBadge tone={tone(s.conclusion)}>{humanize(s.conclusion)}</StatusBadge>
            </div>
            <div className={runStyles.cardBody}>
              <dl className={runStyles.kvGrid3}>
                <div className={runStyles.kvItem}>
                  <dt>Best tested setup</dt>
                  <dd className={runStyles.kvMono}>{s.recommendedReplicas != null && s.recommendedCpuMillicores != null ? `${s.recommendedReplicas}× ${s.recommendedCpuMillicores} mCPU` : active ? 'Not known yet' : 'None passed'}</dd>
                </div>
                <div className={runStyles.kvItem}>
                  <dt>Its total CPU</dt>
                  <dd className={runStyles.kvMono}>{s.bestAllocatedCpuMillicores != null ? `${s.bestAllocatedCpuMillicores} mCPU` : '—'}</dd>
                </div>
                <div className={runStyles.kvItem}>
                  <dt>Original settings</dt>
                  <dd className={runStyles.kvMono}>{original || '—'}</dd>
                </div>
                <div className={runStyles.kvItem}>
                  <dt>Restore</dt>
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
                <h2 id="opt-candidates-title">Tested setups ({session.candidates.length})</h2>
              </div>
              <a className={`${controls.button} ${controls.secondary}`} href={`/api/reports/evaluation?table=SETUPS&targetId=${encodeURIComponent(s.targetId)}`}>
                Export setups
              </a>
              <a className={`${controls.button} ${controls.secondary}`} href={`/api/reports/evaluation?table=OPTIMIZATIONS&targetId=${encodeURIComponent(s.targetId)}`}>
                Export sessions
              </a>
              <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/review/?snapshot=${encodeURIComponent(s.snapshotId)}`}>
                Parent snapshot
              </Link>
            </div>
            <div className={runStyles.cardBody}>
              {session.candidates.length === 0 ? (
                <p role="status">No setup finished yet.</p>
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
                        <th>Tests</th>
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
                          <td>
                            {session.trials.filter(t => t.candidateIndex === c.candidateIndex).map(t => (
                              <span key={t.trialIndex}>
                                {t.trialIndex > 1 && ', '}
                                {t.runId ? <Link className={runStyles.tableLink} href={`/experiments/monitor/?run=${encodeURIComponent(t.runId)}`}>{humanize(t.outcome ?? 'STOPPED')}</Link> : 'Not started'}
                              </span>
                            ))}
                          </td>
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
