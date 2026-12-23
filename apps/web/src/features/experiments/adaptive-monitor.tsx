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
import { mixedLoads, type SearchMethod } from './adaptive-format';
import runStyles from './run-monitor.module.css';

type AdaptiveTrial = {
  trialIndex: number;
  requestedRate: number;
  achievedRate: number | null;
  outcome: 'PASS' | 'FAIL' | 'INSUFFICIENT_DATA';
  evidenceId: string | null;
  elapsedSeconds: number;
  generatorSaturated: boolean;
  note: string | null;
};

type AdaptiveSessionView = {
  summary: {
    id: string;
    snapshotId: string;
    targetId: string;
    status: string;
    algorithmVersion: string;
    method?: SearchMethod;
    conclusion: string;
    highestValidPassRate: number | null;
    lowestValidFailRate: number | null;
    nextProposedRate: number | null;
    stopReason: string | null;
    usedTrials: number;
    elapsedSeconds: number;
    createdBy: string;
    createdAt: string;
    updatedAt: string;
    activeTrialIndex?: number | null;
    activeRunId?: string | null;
    activeTrialSnapshotId?: string | null;
    waitingReason?: string | null;
    waitingDetail?: string | null;
    waitingProfileSha256?: string | null;
  };
  config: {
    minimumRate: number;
    maximumRate: number;
    precisionStep: number;
    repetitions: number;
    maximumTrials: number;
    totalBudgetSeconds: number;
    trialDurationSeconds: number;
    maxInsufficientRetriesPerLoad: number;
  };
  trials: AdaptiveTrial[];
  replayVerified: boolean;
  trialRunIds?: Record<string, string>;
};

function tone(state: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (['COMPLETED', 'PASS', 'BRACKETED_INTERVAL', 'ALL_PASS_LOWER_BOUND'].includes(state)) return 'success';
  if (['ACTIVE', 'CONTINUE'].includes(state)) return 'info';
  if (['INSUFFICIENT_DATA', 'BUDGET_EXHAUSTED', 'INCONCLUSIVE_CONTRADICTORY', 'INCONCLUSIVE_INSUFFICIENT_DATA', 'CANCELLED'].includes(state)) return 'warning';
  if (['FAIL', 'FAILED', 'NO_PASSING_LOAD_IN_RANGE'].includes(state)) return 'danger';
  return 'neutral';
}

export function AdaptiveMonitor({ sessionId }: { sessionId: string }) {
  const [session, setSession] = useState<AdaptiveSessionView>();
  const [error, setError] = useState('');
  const [stopping, setStopping] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [advancing, setAdvancing] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const data = await api<AdaptiveSessionView>(`/api/experiments/adaptive/${encodeURIComponent(sessionId)}`, { signal });
      setSession(data);
      setError('');
    } catch (reason) {
      if (!signal?.aborted) setError(reason instanceof Error ? reason.message : 'Cannot load adaptive session.');
    }
  }, [sessionId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const active = session?.summary.status === 'ACTIVE';
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [active, load]);

  async function stopSession() {
    if (stopping || !active) return;
    setStopping(true);
    try {
      const updated = await mutate<AdaptiveSessionView>(`/api/experiments/adaptive/${encodeURIComponent(sessionId)}/stop`, 'POST', {});
      setSession(updated);
      setConfirmStop(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not stop adaptive session.');
    } finally {
      setStopping(false);
    }
  }

  async function advanceNow() {
    if (advancing || !active) return;
    setAdvancing(true);
    try {
      const updated = await mutate<AdaptiveSessionView>(`/api/experiments/adaptive/${encodeURIComponent(sessionId)}/advance`, 'POST', {});
      setSession(updated);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not advance adaptive session.');
    } finally {
      setAdvancing(false);
    }
  }

  const s = session?.summary;
  const cfg = session?.config;
  const remainingBudget = s && cfg ? Math.max(0, cfg.totalBudgetSeconds - s.elapsedSeconds) : null;
  const intervalLabel = !s ? '—'
    : s.highestValidPassRate != null && s.lowestValidFailRate != null
      ? `[${s.highestValidPassRate}, ${s.lowestValidFailRate}) iter/s`
      : s.highestValidPassRate != null
        ? `≥ ${s.highestValidPassRate} iter/s (lower bound)`
        : s.lowestValidFailRate != null
          ? `< ${s.lowestValidFailRate} iter/s (no passing load)`
          : 'Unestablished';

  const mixed = session ? mixedLoads(session.trials) : null;

  return (
    <div className={runStyles.resultsStack}>
      <PageHeading
        title={s?.method === 'FULL_SWEEP' ? 'Full capacity sweep' : s?.method === 'STOPPING_SWEEP' ? 'Stopping capacity sweep' : 'Adaptive capacity'}
        description={cfg ? `Range ${cfg.minimumRate}–${cfg.maximumRate} iter/s · step ${cfg.precisionStep} iter/s · max ${cfg.maximumTrials} trials` : undefined}
        breadcrumbs={[
          { label: 'Experiments', href: '/experiments/' },
          { label: 'Adaptive monitor' },
        ]}
        actions={s && (
          <>
            <StatusBadge tone={tone(s.status)}>{humanize(s.status)}</StatusBadge>
            <StatusBadge tone={tone(s.conclusion)}>{humanize(s.conclusion)}</StatusBadge>
            {active && (
              <>
                <Button variant="secondary" busy={advancing} onClick={() => void advanceNow()}>
                  <Icon name="refresh" width={14} height={14} />Check &amp; advance
                </Button>
                <Button
                  variant="danger"
                  disabled={stopping}
                  aria-expanded={confirmStop}
                  aria-controls={confirmStop ? 'stop-adaptive' : undefined}
                  onClick={() => setConfirmStop(value => !value)}
                >
                  <Icon name="stop" width={14} height={14} />Stop adaptive session
                </Button>
              </>
            )}
          </>
        )}
      />

      {confirmStop && active && (
        <StopConfirm id="stop-adaptive" title="Stop this adaptive session?" busy={stopping} onCancel={() => setConfirmStop(false)} onConfirm={() => void stopSession()}>
          Ends the search and stops any trial in progress. Finished trials are kept.
        </StopConfirm>
      )}
      {error && <Notice title="Adaptive session error" tone="error">{error}</Notice>}
      {!session && !error && <p role="status">Loading adaptive capacity session…</p>}

      {session && s && cfg && (
        <>
          <section className={runStyles.card} aria-labelledby="adaptive-summary-title">
            <div className={runStyles.cardHead}>
              <div className={runStyles.cardTitleRow}>
                <Icon name="activity" width={15} height={15} />
                <h2 id="adaptive-summary-title">Capacity bounds &amp; budget</h2>
              </div>
              <StatusBadge tone={session.replayVerified ? 'success' : 'warning'}>
                {session.replayVerified ? 'Verified' : 'Check pending'}
              </StatusBadge>
            </div>
            <div className={runStyles.cardBody}>
              <dl className={runStyles.kvGrid3}>
                <div className={runStyles.kvItem}><dt>Observed interval</dt><dd className={runStyles.kvMono}>{intervalLabel}</dd></div>
                <div className={runStyles.kvItem}><dt>Current / next rate</dt><dd className={runStyles.kvMono}>{s.nextProposedRate != null ? `${s.nextProposedRate} iter/s` : 'Completed'}</dd></div>
                <div className={runStyles.kvItem}><dt>Trials used</dt><dd className={runStyles.kvMono}>{s.usedTrials} / {cfg.maximumTrials}</dd></div>
                <div className={runStyles.kvItem}><dt>Remaining budget</dt><dd className={runStyles.kvMono}>{remainingBudget} s / {cfg.totalBudgetSeconds} s</dd></div>
                <div className={runStyles.kvItem}><dt>Algorithm</dt><dd className={runStyles.kvMono}>{s.algorithmVersion}</dd></div>
                <div className={runStyles.kvItem}><dt>Matching results per load</dt><dd className={runStyles.kvMono}>{cfg.repetitions}</dd></div>
                <div className={runStyles.kvItem}><dt>Updated</dt><dd className={runStyles.kvMono}>{formatUtcDateTime(s.updatedAt)}</dd></div>
              </dl>
              {mixed && <p className={runStyles.cardNote}><strong>Mixed results:</strong> {mixed}</p>}
              {s.stopReason && <p className={runStyles.cardNote}><strong>Stop reason:</strong> {s.stopReason}</p>}
              {s.activeRunId && (
                <Notice title={`Trial #${s.activeTrialIndex ?? s.usedTrials + 1} is running`}>
                  Executing bounded single-run trial at {s.nextProposedRate} iter/s.{' '}
                  <Link href={`/experiments/monitor/?run=${encodeURIComponent(s.activeRunId)}`}>
                    Open live trial monitor →
                  </Link>
                </Notice>
              )}
              {s.waitingReason && (
                <Notice title={`Waiting to run trial at ${s.nextProposedRate ?? '?'} iter/s`} tone="warning">
                  <p>{cleanUserMessage(s.waitingDetail, 'Worker readiness check is required before the next trial can start.')}</p>
                  {s.activeTrialSnapshotId && (
                    <p>
                      <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/review/?snapshot=${encodeURIComponent(s.activeTrialSnapshotId)}`}>
                        Check trial readiness
                      </Link>
                    </p>
                  )}
                </Notice>
              )}
            </div>
          </section>

          <section className={runStyles.card} aria-labelledby="adaptive-trials-title">
            <div className={runStyles.cardHead}>
              <div className={runStyles.cardTitleRow}>
                <Icon name="sliders" width={15} height={15} />
                <h2 id="adaptive-trials-title">Recorded trials</h2>
              </div>
              <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/review/?snapshot=${encodeURIComponent(s.snapshotId)}`}>
                Parent snapshot
              </Link>
              <a className={`${controls.button} ${controls.secondary}`} href={`/api/reports/evaluation?table=SESSIONS&targetId=${encodeURIComponent(s.targetId)}`}>
                Export sessions
              </a>
              <a className={`${controls.button} ${controls.secondary}`} href={`/api/reports/evaluation?table=TRIALS&targetId=${encodeURIComponent(s.targetId)}`}>
                Export trials
              </a>
            </div>
            <div className={runStyles.cardBody}>
              {session.trials.length === 0 ? (
                <p role="status">No completed trials recorded yet.</p>
              ) : (
                <div className={runStyles.tableWrap}>
                  <table className={runStyles.verdictTable}>
                    <thead>
                      <tr>
                        <th>Trial</th>
                        <th>Requested</th>
                        <th>Achieved</th>
                        <th>SLO Verdict</th>
                        <th>Generator</th>
                        <th>Elapsed</th>
                        <th>Run evidence</th>
                      </tr>
                    </thead>
                    <tbody>
                      {session.trials.map(trial => {
                        const runId = session.trialRunIds?.[String(trial.trialIndex)];
                        return (
                          <tr key={trial.trialIndex}>
                            <td className={runStyles.metricCell}>#{trial.trialIndex}</td>
                            <td className={runStyles.metricCell}>{trial.requestedRate} iter/s</td>
                            <td className={runStyles.metricCell}>{trial.achievedRate != null ? `${trial.achievedRate.toFixed(2)} iter/s` : 'Unverified'}</td>
                            <td><StatusBadge tone={tone(trial.outcome)}>{humanize(trial.outcome)}</StatusBadge></td>
                            <td>{trial.generatorSaturated ? 'Overloaded (inconclusive)' : 'No overload found'}</td>
                            <td className={runStyles.metricCell}>{trial.elapsedSeconds} s</td>
                            <td>
                              {runId ? (
                                <Link className={runStyles.tableLink} href={`/experiments/monitor/?run=${encodeURIComponent(runId)}`}>
                                  View run →
                                </Link>
                              ) : '—'}
                            </td>
                          </tr>
                        );
                      })}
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
