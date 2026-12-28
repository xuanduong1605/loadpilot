'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { Button, Notice } from '../../components/form-controls';
import { Skeleton } from '../../components/skeleton';
import controls from '../../components/form-controls.module.css';
import { api, mutate } from '../../lib/api';
import { humanize } from '../../lib/format';
import { cleanUserMessage } from '../../lib/user-errors';
import { StopConfirm } from './stop-confirm';
import { Restoration, setupLabel } from './restoration';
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

function activity({ summary, progress, candidates, trials }: OptimizationView) {
  const setup = progress.setup && setupLabel(progress.setup.replicas, progress.setup.cpuMillicores);
  if (summary.phase === 'CHANGING' && setup) return `Changing the service to ${setup}`;
  if (summary.phase === 'MEASURING' && setup) {
    const test = Math.max(1, trials.filter(t => t.candidateIndex === candidates.length + 1).length);
    return `Testing ${setup}, run ${test}`;
  }
  return 'Preparing the next setup';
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
      if (!signal?.aborted) setError(reason instanceof Error ? reason.message : 'Cannot load this search.');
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
      setError(reason instanceof Error ? reason.message : 'Cannot stop the search.');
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
      setError(reason instanceof Error ? reason.message : 'Cannot check the settings.');
    } finally {
      setRetrying(false);
    }
  }

  const s = session?.summary;
  const wk = session?.workloadSession;
  const restoration = awaitingRestore && wk?.restorationState === 'NOT_REQUIRED' ? 'PENDING' : wk?.restorationState ?? s?.restorationState ?? '';
  const limit = wk?.originalFields.cpuLimitMillicores;
  const original = wk ? `${setupLabel(wk.originalFields.replicas, wk.originalFields.cpuRequestMillicores)}${limit && limit !== wk.originalFields.cpuRequestMillicores ? `, limit ${limit} mCPU` : ''}` : '';
  const best = s?.recommendedReplicas != null && s.recommendedCpuMillicores != null ? setupLabel(s.recommendedReplicas, s.recommendedCpuMillicores) : null;

  return (
    <div className={runStyles.resultsStack}>
      <PageHeading
        title={s?.method === 'FULL_GRID' ? 'Full CPU and replica grid' : 'CPU and replica search'}
        breadcrumbs={[{ label: 'Experiments', href: '/experiments/' }]}
        actions={s && (
          <>
            <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/review/?snapshot=${encodeURIComponent(s.snapshotId)}`}>View snapshot</Link>
            {active && (
              <Button variant="danger" disabled={stopping} aria-expanded={confirmStop} aria-controls={confirmStop ? 'stop-optimization' : undefined} onClick={() => setConfirmStop(value => !value)}>
                Stop and restore
              </Button>
            )}
          </>
        )}
      />

      {confirmStop && active && (
        <StopConfirm id="stop-optimization" title="Stop this search?" busy={stopping} onCancel={() => setConfirmStop(false)} onConfirm={() => void stopOptimization()}>
          The original settings{original && ` (${original})`} are restored. Finished setups are kept, but this search cannot continue.
        </StopConfirm>
      )}
      {awaitingRestore && (
        <Notice title="Original settings not confirmed yet" tone="warning">
          Restoring {original || 'the original settings'}. This page updates when all pods are ready.
        </Notice>
      )}
      {needsPerson && (
        <Notice title="The original settings were not restored" tone="error">
          <p>Someone else changed this service, so Loadpilot did not overwrite it. {original && `Set it back to ${original}, then check again. `}Until then, no test can use this service.</p>
          <Button variant="secondary" busy={retrying} onClick={() => void retryRestore()}>Check again</Button>
        </Notice>
      )}
      {active && session?.progress.waitingReason && (
        <Notice title="Waiting to continue" tone="warning">{cleanUserMessage(session.progress.waitingReason)}</Notice>
      )}
      {wk?.conflictReason && !needsPerson && <Notice title="Cannot change this service" tone="error">{cleanUserMessage(wk.conflictReason)}</Notice>}
      {error && <Notice title="Cannot update this search" tone="error">{error}</Notice>}
      {!session && !error && <Skeleton label="Loading search" rows={2} height={200} />}

      {session && s && (
        <>
          <section className={runStyles.card} aria-labelledby="opt-summary-title">
            <div className={runStyles.cardBody}>
              <div className={runStyles.headline}>
                <h2 id="opt-summary-title">Best tested setup</h2>
                <p>{best ?? (active ? 'Not known yet' : s.conclusion === 'NO_FEASIBLE_CANDIDATE' ? 'No setup passed' : 'Not found')}</p>
              </div>
              <dl className={runStyles.factLine}>
                <div><dt>Status</dt><dd>{s.status === 'FAILED' ? <StatusBadge tone="danger">Failed</StatusBadge> : active ? activity(session) : humanize(s.status)}</dd></div>
                {original && <div><dt>Original settings</dt><dd>{original}</dd></div>}
                <div><dt>Restored</dt><dd><Restoration state={restoration} /></dd></div>
                <div><dt>Tested load</dt><dd>{session.policy.requiredLoadRate} iter/s</dd></div>
                {active && <div><dt>Setups</dt><dd>{session.candidates.length} of up to {session.policy.maximumCandidates}</dd></div>}
              </dl>
              {!active && !best && s.stopReason && <p className={runStyles.cardNote}>{cleanUserMessage(s.stopReason)}</p>}
            </div>
          </section>

          {session.candidates.length > 0 && (
            <section className={runStyles.card} aria-labelledby="opt-candidates-title">
              <div className={runStyles.cardHead}>
                <h2 id="opt-candidates-title">Tested setups</h2>
                <div className={runStyles.aiBarActions}>
                  <a className={`${controls.button} ${controls.secondary}`} href={`/api/reports/evaluation?table=SETUPS&targetId=${encodeURIComponent(s.targetId)}`}>Export setups</a>
                  <a className={`${controls.button} ${controls.secondary}`} href={`/api/reports/evaluation?table=OPTIMIZATIONS&targetId=${encodeURIComponent(s.targetId)}`}>Export searches</a>
                </div>
              </div>
              <div className={runStyles.cardBody}>
                <div className={runStyles.tableWrap}>
                  <table className={runStyles.verdictTable}>
                    <thead>
                      <tr>
                        <th>Setup</th>
                        <th>Total CPU</th>
                        <th>SLO</th>
                        <th>p95 latency</th>
                        <th>Error rate</th>
                        <th>Runs</th>
                      </tr>
                    </thead>
                    <tbody>
                      {session.candidates.map(c => (
                        <tr key={c.candidateIndex}>
                          <td className={runStyles.metricCell}>{setupLabel(c.spec.replicas, c.spec.cpuMillicores)}</td>
                          <td className={runStyles.metricCell}>{c.spec.replicas * c.spec.cpuMillicores} mCPU</td>
                          <td>{c.rolloutSucceeded
                            ? <span className={runStyles.verdictText} data-outcome={c.verdict}>{humanize(c.verdict)}</span>
                            : <StatusBadge tone="danger">Pods did not start</StatusBadge>}</td>
                          <td className={runStyles.metricCell}>{c.measuredP95LatencyMs != null ? `${c.measuredP95LatencyMs.toFixed(1)} ms` : 'Unavailable'}</td>
                          <td className={runStyles.metricCell}>{c.measuredErrorRatio != null ? `${(c.measuredErrorRatio * 100).toFixed(2)}%` : 'Unavailable'}</td>
                          <td>
                            <span className={runStyles.runLinks}>
                              {session.trials.filter(t => t.candidateIndex === c.candidateIndex).map(t => t.runId
                                ? <Link key={t.trialIndex} className={runStyles.tableLink} href={`/experiments/monitor/?run=${encodeURIComponent(t.runId)}`}>{humanize(t.outcome ?? 'STOPPED')}</Link>
                                : <span key={t.trialIndex}>Not started</span>)}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
