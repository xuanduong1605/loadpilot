'use client';

import { useState } from 'react';
import { StatusBadge } from '../../components/console-ui';
import { formatUtcWindowRange, humanize } from '../../lib/format';
import { formatConditionSource } from '../experiments/slo-format';
import {
  humanizeEvidenceText,
  providerIssueBadge,
  providerIssueMessage,
  type EvidenceId,
  type RunAnalysis,
  type SuggestedRunChange,
} from './assistant-data';
import { SanitizedMarkdown } from './markdown-view';
import styles from './assistant.module.css';

const evidenceLabel = {
  WHOLE_RUN: 'Whole-run k6 summary',
  PARTIAL_HTTP: 'Partial HTTP window',
  COMPARISON_WHOLE_RUN: 'Comparison whole-run summary',
  MEASUREMENT_WINDOW: 'Post-warm-up window',
  COMPARISON_MEASUREMENT_WINDOW: 'Comparison post-warm-up window',
} satisfies Record<EvidenceId, string>;

const changeDescription = {
  CAPTURE_POST_WARMUP_WINDOW: 'Plan a stable phase after warm-up and collect its full measurement window.',
  CHECK_MEASUREMENT_CAPTURE: 'Verify completed-pod log capture and persisted SLO verdict retrieval rather than re-configuring the window.',
  ISOLATE_FAILING_REQUEST: 'Isolate the failing request in a separate diagnostic script for review.',
  REPEAT_MATCHED_RUN: 'Repeat with the same approved inputs and record the full measurement window.',
} satisfies Record<SuggestedRunChange, string>;

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 2 });

function verdictTone(verdict: string): 'neutral' | 'success' | 'warning' | 'danger' {
  const upper = verdict.toUpperCase();
  if (upper === 'PASS' || upper === 'PASSED') return 'success';
  if (upper === 'FAIL' || upper === 'FAILED') return 'danger';
  if (upper.includes('INSUFFICIENT') || upper.includes('PENDING')) return 'warning';
  return 'neutral';
}

function conditionTone(status?: string | null): 'neutral' | 'success' | 'warning' | 'danger' {
  if (!status) return 'neutral';
  return verdictTone(status);
}

export function AssistantRunReport({
  id,
  report,
  compact = false,
  onAsk,
  onRetry,
  disabled,
}: {
  id: string;
  report: RunAnalysis;
  compact?: boolean;
  onAsk: () => void;
  onRetry?: () => void;
  disabled: boolean;
}) {
  const collapseEvidenceByDefault = compact && report.status === 'READY' && report.observations.length > 0;
  const [evidenceOpen, setEvidenceOpen] = useState(!collapseEvidenceByDefault);

  const evidenceAnchor = (scope: EvidenceId) => `evidence-${id}-${scope.toLowerCase()}`;
  const scopeLabel = (scope: EvidenceId) => {
    if (report.comparison && scope === 'WHOLE_RUN') return 'Baseline whole-run summary (fallback)';
    if (report.comparison && scope === 'MEASUREMENT_WINDOW') return 'Baseline post-warm-up window';
    return evidenceLabel[scope];
  };
  const hasMeasurement = report.observations.some(o => o.id === 'MEASUREMENT_WINDOW' || o.id === 'COMPARISON_MEASUREMENT_WINDOW');
  const aiBadge = report.status === 'READY'
    ? { tone: 'success' as const, label: 'AI Advisory' }
    : report.status === 'PROVIDER_UNAVAILABLE'
      ? providerIssueBadge(report.providerIssue)
      : { tone: 'neutral' as const, label: 'Built-in evidence only' };

  const primaryObs = report.observations[0];
  const evidenceSummaryPreview = primaryObs
    ? `${number.format(primaryObs.httpRequests)} reqs · p95 ${number.format(primaryObs.p95LatencyMs)} ms · ${percent.format(primaryObs.httpFailureRatio)} err`
    : `${report.observations.length} recorded`;

  function jumpToEvidence(scope: EvidenceId) {
    const targetId = evidenceAnchor(scope);
    if (!evidenceOpen) {
      setEvidenceOpen(true);
      window.requestAnimationFrame(() => {
        const el = document.getElementById(targetId);
        el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        el?.focus({ preventScroll: true });
      });
      return;
    }
    const el = document.getElementById(targetId);
    el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    el?.focus({ preventScroll: true });
  }

  const evidenceContent = (
    <div className={styles.runSection}>
      {report.comparison && (
        <div className={styles.runSection}>
          <dl className={styles.runMetrics}>
            <div>
              <dt>Baseline status</dt>
              <dd>{humanize(report.runStatus)}</dd>
            </div>
            <div>
              <dt>Baseline SLO</dt>
              <dd>{humanize(report.verdict)}</dd>
            </div>
            <div>
              <dt>Candidate status</dt>
              <dd>{humanize(report.comparison.runStatus)}</dd>
            </div>
            <div>
              <dt>Candidate SLO</dt>
              <dd>{humanize(report.comparison.verdict)}</dd>
            </div>
          </dl>
          <p className={styles.runNote}>
            Requested {number.format(report.comparison.requestedIterationsPerSecond)} iter/s.{' '}
            {report.comparison.achievedLoadVerified
              && report.comparison.baselineAchievedIterationsPerSecond != null
              && report.comparison.candidateAchievedIterationsPerSecond != null
              ? `Verified achieved load: ${number.format(report.comparison.baselineAchievedIterationsPerSecond)} iter/s (baseline) vs ${number.format(report.comparison.candidateAchievedIterationsPerSecond)} iter/s (candidate).`
              : report.comparison.baselineAchievedIterationsPerSecond != null || report.comparison.candidateAchievedIterationsPerSecond != null
                ? `Recorded achieved load: ${report.comparison.baselineAchievedIterationsPerSecond != null ? `${number.format(report.comparison.baselineAchievedIterationsPerSecond)} iter/s` : 'unrecorded'} (baseline) vs ${report.comparison.candidateAchievedIterationsPerSecond != null ? `${number.format(report.comparison.candidateAchievedIterationsPerSecond)} iter/s` : 'unrecorded'} (candidate) — window validity unverified.`
                : 'Achieved iteration rate is unverified (no valid post-warm-up iteration measurement recorded).'}
          </p>
        </div>
      )}

      {report.observations.map(item => {
        const formattedSource = item.resourceSource ? formatConditionSource(item.resourceSource) : null;
        return (
          <div key={item.id} className={styles.runObservation}>
            <div className={styles.runObsHead}>
              <h3 id={evidenceAnchor(item.id)} tabIndex={-1}>{scopeLabel(item.id)}</h3>
              <span className={styles.obsWindow} title={`${item.from} → ${item.until}`}>
                {formatUtcWindowRange(item.from, item.until)}
              </span>
            </div>
            <dl className={styles.runMetrics}>
              <div>
                <dt>Requests</dt>
                <dd>{number.format(item.httpRequests)}</dd>
              </div>
              <div>
                <dt>p90 / p95 / p99</dt>
                <dd>
                  {item.p90LatencyMs != null ? number.format(item.p90LatencyMs) : '—'}
                  {' / '}
                  {number.format(item.p95LatencyMs)}
                  {' / '}
                  {item.p99LatencyMs != null ? number.format(item.p99LatencyMs) : '—'} ms
                </dd>
              </div>
              <div>
                <dt>{item.id === 'PARTIAL_HTTP' ? 'Error ratio' : 'Failure rate'}</dt>
                <dd>{percent.format(item.httpFailureRatio)}</dd>
              </div>
              {item.httpRequestsPerSecond != null && (
                <div>
                  <dt>Throughput</dt>
                  <dd>
                    {number.format(item.httpRequestsPerSecond)} req/s
                    {item.k6DurationSeconds != null && (
                      <span className={styles.metricSub}>
                        {' '}({number.format(item.k6DurationSeconds)} s{item.podSpanSeconds != null ? `; ${number.format(item.podSpanSeconds)} s pod` : ''})
                      </span>
                    )}
                  </dd>
                </div>
              )}
              {item.cpuUsageMillicores != null && (
                <div>
                  <dt>Window max CPU</dt>
                  <dd>{number.format(item.cpuUsageMillicores)} mCPU</dd>
                </div>
              )}
              {item.memoryWorkingSetMiB != null && (
                <div>
                  <dt>Window max memory</dt>
                  <dd>{number.format(item.memoryWorkingSetMiB)} MiB</dd>
                </div>
              )}
            </dl>
            {formattedSource && (
              <p className={styles.runNote}>
                Resource provenance:{' '}
                <SanitizedMarkdown
                  inline
                  text={humanizeEvidenceText(
                    formattedSource.detail
                      ? `${formattedSource.primary} — ${formattedSource.detail}`
                      : formattedSource.primary,
                  )}
                />
              </p>
            )}
          </div>
        );
      })}

      {report.sloContext?.resourceConditions && report.sloContext.resourceConditions.length > 0 && (
        <ul className={styles.resourceConditionList} aria-label="Resource SLO conditions">
          {report.sloContext.resourceConditions.map((cond, idx) => (
            <li key={`${cond.metric}-${idx}`} className={styles.resourceConditionItem}>
              <span className={styles.resourceConditionLabel}>{cond.label || humanizeEvidenceText(cond.metric)}</span>
              <span className={styles.resourceConditionValue}>
                {cond.actualValue != null ? number.format(cond.actualValue) : '—'}
                {cond.thresholdValue != null ? ` ${cond.operator ?? '<='} ${number.format(cond.thresholdValue)}` : ''}
                {cond.unit ? ` ${cond.unit}` : ''}
              </span>
              {cond.status && <StatusBadge tone={conditionTone(cond.status)}>{humanize(cond.status)}</StatusBadge>}
            </li>
          ))}
        </ul>
      )}

      {report.sloContext && (
        <p className={styles.runNote}>
          Configured SLO: {report.sloContext.latencyPercentile.toLowerCase()} ≤ {number.format(report.sloContext.latencyThresholdMs)} ms,
          {' '}error ≤ {percent.format(report.sloContext.maximumErrorRatio)} ({report.sloContext.plannedWarmupSeconds} s warm-up, {report.sloContext.plannedMeasurementSeconds} s window).{' '}
          <SanitizedMarkdown inline text={humanizeEvidenceText(report.sloContext.coverageGapReason)} />
        </p>
      )}
      {report.comparison?.sloContext && (
        <p className={styles.runNote}>
          Comparison window: <SanitizedMarkdown inline text={humanizeEvidenceText(report.comparison.sloContext.coverageGapReason)} />
        </p>
      )}
      {!report.sloContext && (
        <p className={styles.runNote}>
          {hasMeasurement
            ? 'Post-warm-up measurement windows exclude warm-up.'
            : 'Whole-run summaries include warm-up; SLO verdicts require a validated post-warm-up measurement window.'}
        </p>
      )}
    </div>
  );

  return (
    <section className={styles.runReport} aria-labelledby={`analysis-${id}`}>
      <div className={styles.runReportHead}>
        <h2 id={`analysis-${id}`} tabIndex={-1}>{report.comparison ? 'Run comparison' : 'Run analysis'}</h2>
        <div className={styles.runReportBadges}>
          <StatusBadge tone={aiBadge.tone}>{aiBadge.label}</StatusBadge>
          <StatusBadge tone="neutral">{humanize(report.runStatus)}</StatusBadge>
          <StatusBadge tone={verdictTone(report.verdict)}>SLO: {humanize(report.verdict)}</StatusBadge>
        </div>
      </div>

      {report.status === 'INSUFFICIENT_DATA' && (
        <p className={styles.runNote}>Insufficient recorded HTTP data for AI findings.</p>
      )}
      {report.status === 'PROVIDER_UNAVAILABLE' && (
        <p className={styles.runNote}>
          {providerIssueMessage(report.providerIssue)} Saved observations remain available below.
        </p>
      )}

      {report.status === 'READY' && (
        <div className={styles.runFindingsBlock}>
          <div className={styles.runSubheadRow}>
            <h3>AI advisory findings</h3>
            <span className={styles.advisoryHint}>Does not alter SLO verdict</span>
          </div>
          {report.findings.length ? (
            <ul className={styles.runFindings}>
              {report.findings.map((finding, index) => (
                <li key={index} className={styles.findingItem}>
                  <p>
                    <span className={styles.findingLabel}>Hypothesis</span>{' '}
                    <SanitizedMarkdown inline text={finding.hypothesis} />
                  </p>
                  <p>
                    <span className={styles.findingLabel}>Check</span>{' '}
                    <SanitizedMarkdown inline text={finding.suggestedCheck} />
                  </p>
                  {finding.suggestedChange && (
                    <p>
                      <span className={styles.findingLabel}>Next step</span>{' '}
                      {changeDescription[finding.suggestedChange]}
                    </p>
                  )}
                  {finding.evidenceIds.length > 0 && (
                    <div className={styles.citationRow} aria-label="Cited evidence">
                      {finding.evidenceIds.map(evId => (
                        <button
                          key={evId}
                          type="button"
                          className={styles.citationPill}
                          onClick={() => jumpToEvidence(evId)}
                        >
                          {scopeLabel(evId)}
                        </button>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.runNote}>No additional AI findings beyond the recorded observations and official SLO verdict.</p>
          )}
        </div>
      )}

      {report.observations.length > 0 && (
        collapseEvidenceByDefault ? (
          <details
            className={styles.evidenceDrawer}
            open={evidenceOpen}
            onToggle={event => setEvidenceOpen(event.currentTarget.open)}
          >
            <summary className={styles.evidenceDrawerSummary}>
              <span className={styles.evidenceDrawerTitle}>
                Recorded evidence ({report.observations.length} {report.observations.length === 1 ? 'window' : 'windows'})
              </span>
              <span className={styles.evidenceDrawerPreview}>{evidenceSummaryPreview}</span>
            </summary>
            <div className={styles.evidenceDrawerBody}>
              {evidenceContent}
            </div>
          </details>
        ) : (
          <div className={styles.evidenceSection}>
            <div className={styles.runSubheadRow}>
              <h3>Recorded evidence</h3>
              <span className={styles.advisoryHint}>Authoritative run data</span>
            </div>
            {evidenceContent}
          </div>
        )
      )}

      {(report.observations.length > 0 || (report.status === 'PROVIDER_UNAVAILABLE' && onRetry)) && (
        <div className={styles.replyActions}>
          {report.observations.length > 0 && (
            <button type="button" disabled={disabled} onClick={onAsk}>Follow up on this report</button>
          )}
          {report.status === 'PROVIDER_UNAVAILABLE' && onRetry && (
            <button type="button" disabled={disabled} onClick={onRetry}>Retry analysis</button>
          )}
        </div>
      )}
    </section>
  );
}
