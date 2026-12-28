'use client';

import { useState } from 'react';
import { HelpTip } from '../../components/help-tip';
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
  WHOLE_RUN: 'Whole run',
  PARTIAL_HTTP: 'Last sample',
  COMPARISON_WHOLE_RUN: 'Candidate, whole run',
  MEASUREMENT_WINDOW: 'After warm-up',
  COMPARISON_MEASUREMENT_WINDOW: 'Candidate, after warm-up',
} satisfies Record<EvidenceId, string>;

const changeDescription = {
  CAPTURE_POST_WARMUP_WINDOW: 'Keep the load steady after warm-up and measure all of it.',
  CHECK_MEASUREMENT_CAPTURE: 'Check why the measurements were not saved. The settings do not need to change.',
  ISOLATE_FAILING_REQUEST: 'Test the failing request in a separate script.',
  REPEAT_MATCHED_RUN: 'Run the same experiment again and measure all of it.',
} satisfies Record<SuggestedRunChange, string>;

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 2 });

const achieved = (rate: number | null | undefined) => rate != null ? `${number.format(rate)} iter/s` : 'an unknown load';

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
    if (report.comparison && scope === 'WHOLE_RUN') return 'Baseline, whole run';
    if (report.comparison && scope === 'MEASUREMENT_WINDOW') return 'Baseline, after warm-up';
    return evidenceLabel[scope];
  };
  const hasMeasurement = report.observations.some(o => o.id === 'MEASUREMENT_WINDOW' || o.id === 'COMPARISON_MEASUREMENT_WINDOW');
  const aiBadge = report.status === 'PROVIDER_UNAVAILABLE' ? providerIssueBadge(report.providerIssue) : null;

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
            {report.comparison.baselineAchievedIterationsPerSecond == null && report.comparison.candidateAchievedIterationsPerSecond == null
              ? 'The achieved load was not measured.'
              : `The baseline reached ${achieved(report.comparison.baselineAchievedIterationsPerSecond)} and the candidate ${achieved(report.comparison.candidateAchievedIterationsPerSecond)}.${report.comparison.achievedLoadVerified ? '' : ' These values are not verified.'}`}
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
              {([['p90', item.p90LatencyMs], ['p95', item.p95LatencyMs], ['p99', item.p99LatencyMs]] as const).map(([name, value]) => value != null && (
                <div key={name}><dt>{name} latency</dt><dd>{number.format(value)} ms</dd></div>
              ))}
              <div>
                <dt>Error rate</dt>
                <dd>{percent.format(item.httpFailureRatio)}</dd>
              </div>
              {item.httpRequestsPerSecond != null && (
                <div>
                  <dt>Throughput</dt>
                  <dd>
                    {number.format(item.httpRequestsPerSecond)} req/s
                  </dd>
                </div>
              )}
              {item.cpuUsageMillicores != null && (
                <div>
                  <dt>Max CPU</dt>
                  <dd>{number.format(item.cpuUsageMillicores)} mCPU</dd>
                </div>
              )}
              {item.memoryWorkingSetMiB != null && (
                <div>
                  <dt>Max memory</dt>
                  <dd>{number.format(item.memoryWorkingSetMiB)} MiB</dd>
                </div>
              )}
            </dl>
            {formattedSource && (
              <p className={styles.runNote}>
                CPU and memory from{' '}
                <SanitizedMarkdown
                  inline
                  text={humanizeEvidenceText(
                    formattedSource.detail
                      ? `${formattedSource.primary}: ${formattedSource.detail}`
                      : formattedSource.primary,
                  )}
                />
              </p>
            )}
          </div>
        );
      })}

      {report.sloContext?.resourceConditions && report.sloContext.resourceConditions.length > 0 && (
        <ul className={styles.resourceConditionList} aria-label="CPU and memory SLO">
          {report.sloContext.resourceConditions.map((cond, idx) => (
            <li key={`${cond.metric}-${idx}`} className={styles.resourceConditionItem}>
              <span className={styles.resourceConditionLabel}>{cond.label || humanizeEvidenceText(cond.metric)}</span>
              <span className={styles.resourceConditionValue}>
                {cond.actualValue != null ? number.format(cond.actualValue) : '—'}
                {cond.thresholdValue != null ? ` ${cond.operator ?? '<='} ${number.format(cond.thresholdValue)}` : ''}
                {cond.unit ? ` ${cond.unit}` : ''}
              </span>
              {cond.status && <span className={styles.verdict} data-outcome={cond.status}>{humanize(cond.status)}</span>}
            </li>
          ))}
        </ul>
      )}

      {report.sloContext && (
        <p className={styles.runNote}>
          SLO: {report.sloContext.latencyPercentile.toLowerCase()} ≤ {number.format(report.sloContext.latencyThresholdMs)} ms,
          {' '}error ≤ {percent.format(report.sloContext.maximumErrorRatio)}.{' '}
          <SanitizedMarkdown inline text={humanizeEvidenceText(report.sloContext.coverageGapReason)} />
        </p>
      )}
      {report.comparison?.sloContext && (
        <p className={styles.runNote}>
          Candidate: <SanitizedMarkdown inline text={humanizeEvidenceText(report.comparison.sloContext.coverageGapReason)} />
        </p>
      )}
      {!report.sloContext && (
        <p className={styles.runNote}>
          {hasMeasurement
            ? 'Warm-up is not included.'
            : 'Warm-up is included, so these values cannot decide the SLO.'}
        </p>
      )}
    </div>
  );

  return (
    <section className={styles.runReport} aria-labelledby={`analysis-${id}`}>
      <div className={styles.runReportHead}>
        <h2 id={`analysis-${id}`} tabIndex={-1}>{report.comparison ? 'Run comparison' : 'Run analysis'}</h2>
        <div className={styles.runReportBadges}>
          {aiBadge && <StatusBadge tone={aiBadge.tone}>{aiBadge.label}</StatusBadge>}
          {!report.comparison && <span>{humanize(report.runStatus)}</span>}
          {!report.comparison && <span className={styles.verdict} data-outcome={report.verdict}>SLO {humanize(report.verdict).toLowerCase()}</span>}
        </div>
      </div>

      {report.status === 'INSUFFICIENT_DATA' && (
        <p className={styles.runNote}>There is not enough data for AI findings.</p>
      )}
      {report.status === 'PROVIDER_UNAVAILABLE' && (
        <p className={styles.runNote}>
          {providerIssueMessage(report.providerIssue, false)}
        </p>
      )}

      {report.status === 'READY' && (
        <div className={styles.runFindingsBlock}>
          <div className={styles.runSubheadRow}>
            <h3>AI findings</h3>
            <HelpTip label="AI findings">These are suggestions. They do not change the SLO verdict.</HelpTip>
          </div>
          {report.findings.length ? (
            <ul className={styles.runFindings}>
              {report.findings.map((finding, index) => (
                <li key={index} className={styles.findingItem}>
                  <p>
                    <span className={styles.findingLabel}>Possible cause</span>{' '}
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
            <p className={styles.runNote}>AI found nothing to add.</p>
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
              <span className={styles.evidenceDrawerTitle}>Results</span>
            </summary>
            <div className={styles.evidenceDrawerBody}>
              {evidenceContent}
            </div>
          </details>
        ) : (
          <div className={styles.evidenceSection}>
            <div className={styles.runSubheadRow}>
              <h3>Results</h3>
            </div>
            {evidenceContent}
          </div>
        )
      )}

      {(report.observations.length > 0 || (report.status === 'PROVIDER_UNAVAILABLE' && onRetry)) && (
        <div className={styles.replyActions}>
          {report.observations.length > 0 && (
            <button type="button" disabled={disabled} onClick={onAsk}>Ask about this report</button>
          )}
          {report.status === 'PROVIDER_UNAVAILABLE' && onRetry && (
            <button type="button" disabled={disabled} onClick={onRetry}>Analyze again</button>
          )}
        </div>
      )}
    </section>
  );
}
