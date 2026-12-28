'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { Button, Notice } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import { Skeleton } from '../../components/skeleton';
import rowLink from '../../components/row-link.module.css';
import controls from '../../components/form-controls.module.css';
import { api, mutate } from '../../lib/api';
import { humanize } from '../../lib/format';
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
      if (!signal?.aborted) setError(reason instanceof Error ? reason.message : 'Cannot load this search.');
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
      setError(reason instanceof Error ? reason.message : 'Cannot stop the search.');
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
      setError(reason instanceof Error ? reason.message : 'Cannot check the search.');
    } finally {
      setAdvancing(false);
    }
  }

  const s = session?.summary;
  const cfg = session?.config;
  const passing = s?.highestValidPassRate ?? null;
  const failing = s?.lowestValidFailRate ?? null;
  const mixed = session ? mixedLoads(session.trials) : null;
  const headline = passing != null ? `${passing} iter/s` : active ? 'Not known yet' : s?.conclusion === 'NO_PASSING_LOAD_IN_RANGE' ? 'No load passed' : 'Not found';

  return (
    <div className={runStyles.resultsStack}>
      <PageHeading
        title={s?.method === 'FULL_SWEEP' ? 'Full load sweep' : s?.method === 'STOPPING_SWEEP' ? 'Load sweep' : 'Load search'}
        breadcrumbs={[{ label: 'Experiments', href: '/experiments/' }]}
        actions={s && (
          <>
            <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/review/?snapshot=${encodeURIComponent(s.snapshotId)}`}>View snapshot</Link>
            {active && (
              <>
                <Button variant="secondary" busy={advancing} onClick={() => void advanceNow()}>Check now</Button>
                <Button
                  variant="danger"
                  disabled={stopping}
                  aria-expanded={confirmStop}
                  aria-controls={confirmStop ? 'stop-adaptive' : undefined}
                  onClick={() => setConfirmStop(value => !value)}
                >
                  Stop search
                </Button>
              </>
            )}
          </>
        )}
      />

      {confirmStop && active && (
        <StopConfirm id="stop-adaptive" title="Stop this search?" busy={stopping} onCancel={() => setConfirmStop(false)} onConfirm={() => void stopSession()}>
          The current run is stopped too. Finished runs are kept.
        </StopConfirm>
      )}
      {error && <Notice title="Cannot update this search" tone="error">{error}</Notice>}
      {!session && !error && <Skeleton label="Loading search" rows={2} height={200} />}

      {session && s && cfg && (
        <>
          <section className={runStyles.card} aria-labelledby="adaptive-summary-title">
            <div className={runStyles.cardBody}>
              <div className={runStyles.headline}>
                <h2 id="adaptive-summary-title">Highest load that passed</h2>
                <p>{headline}</p>
              </div>
              <dl className={runStyles.factLine}>
                <div><dt>Status</dt><dd>{s.status === 'FAILED' ? <StatusBadge tone="danger">Failed</StatusBadge> : active ? 'Running' : humanize(s.status)}</dd></div>
                {failing != null && <div><dt>Lowest load that failed</dt><dd>{failing} iter/s</dd></div>}
                <div><dt>Loads searched</dt><dd>{cfg.minimumRate} to {cfg.maximumRate} iter/s</dd></div>
                <div><dt>Runs</dt><dd>{s.usedTrials} of {cfg.maximumTrials}</dd></div>
              </dl>
              {s.activeRunId && (
                <p className={runStyles.cardNote}>
                  Testing {s.nextProposedRate} iter/s now. <Link href={`/experiments/monitor/?run=${encodeURIComponent(s.activeRunId)}`}>Watch this run</Link>
                </p>
              )}
              {!active && passing != null && failing == null && <p className={runStyles.cardNote}>Every tested load passed, so the real limit may be higher.</p>}
              {mixed && <Notice title="Results differ at the same load" tone="warning">{mixed}</Notice>}
              {s.stopReason && !active && !['BRACKETED_INTERVAL', 'ALL_PASS_LOWER_BOUND'].includes(s.conclusion) && <p className={runStyles.cardNote}>{cleanUserMessage(s.stopReason)}</p>}
              {!active && !session.replayVerified && <Notice title="This result could not be verified" tone="warning">The saved runs do not reproduce it.</Notice>}
              {s.waitingReason && (
                <Notice title={s.nextProposedRate != null ? `Waiting to test ${s.nextProposedRate} iter/s` : 'Waiting for the next run'} tone="warning">
                  <p>{cleanUserMessage(s.waitingDetail, 'Check the worker before the next run.')}</p>
                  {s.activeTrialSnapshotId && (
                    <Link className={`${controls.button} ${controls.secondary}`} href={`/experiments/review/?snapshot=${encodeURIComponent(s.activeTrialSnapshotId)}`}>Check worker</Link>
                  )}
                </Notice>
              )}
            </div>
          </section>

          {session.trials.length > 0 && (
            <section className={runStyles.card} aria-labelledby="adaptive-trials-title">
              <div className={runStyles.cardHead}>
                <h2 id="adaptive-trials-title">Runs</h2>
                <div className={runStyles.aiBarActions}>
                  <a className={`${controls.button} ${controls.secondary}`} href={`/api/reports/evaluation?table=TRIALS&targetId=${encodeURIComponent(s.targetId)}`}>Export runs</a>
                  <a className={`${controls.button} ${controls.secondary}`} href={`/api/reports/evaluation?table=SESSIONS&targetId=${encodeURIComponent(s.targetId)}`}>Export searches</a>
                </div>
              </div>
              <div className={runStyles.cardBody}>
                <div className={runStyles.tableWrap}>
                  <table className={runStyles.verdictTable}>
                    <thead>
                      <tr>
                        <th>Requested load</th>
                        <th>Achieved load</th>
                        <th>SLO</th>
                        <th>Worker</th>
                        <th><span className={runStyles.srOnly}>Open</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      {session.trials.map(trial => {
                        const runId = session.trialRunIds?.[String(trial.trialIndex)];
                        return (
                          <tr key={trial.trialIndex} className={runId ? rowLink.row : undefined}>
                            <td className={runStyles.metricCell}>
                              {runId
                                ? <Link className={rowLink.link} href={`/experiments/monitor/?run=${encodeURIComponent(runId)}`}>{trial.requestedRate} iter/s</Link>
                                : `${trial.requestedRate} iter/s`}
                            </td>
                            <td className={runStyles.metricCell}>{trial.achievedRate != null ? `${trial.achievedRate.toFixed(2)} iter/s` : 'Unavailable'}</td>
                            <td><span className={runStyles.verdictText} data-outcome={trial.outcome}>{humanize(trial.outcome)}</span></td>
                            <td>{trial.generatorSaturated ? <StatusBadge tone="warning">Overloaded</StatusBadge> : 'Not overloaded'}</td>
                            <td className={runStyles.chevronCell}>{runId && <Icon name="chevron" width={16} height={16} className={rowLink.chevron} />}</td>
                          </tr>
                        );
                      })}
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
