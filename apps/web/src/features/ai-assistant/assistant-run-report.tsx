import { StatusBadge } from '../../components/console-ui';
import { humanize } from '../../lib/format';
import { providerIssueBadge, providerIssueMessage, type EvidenceId, type RunAnalysis, type SuggestedRunChange } from './assistant-data';
import styles from './assistant.module.css';

const evidenceLabel = {
  WHOLE_RUN: 'Whole-run k6 summary',
  PARTIAL_HTTP: 'Partial HTTP window',
  COMPARISON_WHOLE_RUN: 'Comparison whole-run summary',
  MEASUREMENT_WINDOW: 'Post-warm-up measurement window',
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
const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'medium' });

function verdictTone(verdict: string): 'neutral' | 'success' | 'warning' | 'danger' {
  const upper = verdict.toUpperCase();
  if (upper === 'PASS' || upper === 'PASSED') return 'success';
  if (upper === 'FAIL' || upper === 'FAILED') return 'danger';
  if (upper.includes('INSUFFICIENT') || upper.includes('PENDING')) return 'warning';
  return 'neutral';
}

export function AssistantRunReport({ id, report, onAsk, disabled }: { id: string; report: RunAnalysis; onAsk: () => void; disabled: boolean }) {
  const evidenceAnchor = (scope: EvidenceId) => `evidence-${id}-${scope.toLowerCase()}`;
  const scopeLabel = (scope: EvidenceId) => {
    if (report.comparison && scope === 'WHOLE_RUN') return 'Baseline whole-run summary (fallback)';
    if (report.comparison && scope === 'MEASUREMENT_WINDOW') return 'Baseline post-warm-up window';
    return evidenceLabel[scope];
  };
  const hasMeasurement = report.observations.some(o => o.id === 'MEASUREMENT_WINDOW' || o.id === 'COMPARISON_MEASUREMENT_WINDOW');
  const aiBadge = report.status === 'READY'
    ? { tone: 'success' as const, label: 'Gemini findings' }
    : report.status === 'PROVIDER_UNAVAILABLE'
      ? providerIssueBadge(report.providerIssue)
      : { tone: 'neutral' as const, label: 'Built-in evidence only' };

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

      {report.observations.length > 0 && (
        <div className={styles.runSection}>
          {report.observations.map(item => (
            <div key={item.id} className={styles.runObservation}>
              <div className={styles.runObsHead}>
                <h3 id={evidenceAnchor(item.id)} tabIndex={-1}>{scopeLabel(item.id)}</h3>
                <span className={styles.obsWindow}>
                  <time dateTime={item.from}>{time.format(new Date(item.from))}</time> – <time dateTime={item.until}>{time.format(new Date(item.until))}</time> UTC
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
                        <> ({number.format(item.k6DurationSeconds)} s{item.podSpanSeconds != null ? `; ${number.format(item.podSpanSeconds)} s pod span` : ''})</>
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
              {item.resourceSource && (
                <p className={styles.runNote}>Resource provenance: {item.resourceSource}</p>
              )}
            </div>
          ))}
          {report.sloContext && (
            <p className={styles.runNote}>
              Configured SLO: {report.sloContext.latencyPercentile.toLowerCase()} ≤ {number.format(report.sloContext.latencyThresholdMs)} ms,
              {' '}error ≤ {percent.format(report.sloContext.maximumErrorRatio)} ({report.sloContext.plannedWarmupSeconds} s warm-up, {report.sloContext.plannedMeasurementSeconds} s window).
              {' '}{report.sloContext.coverageGapReason}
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
      )}

      {report.status === 'INSUFFICIENT_DATA' && <p className={styles.runNote}>Insufficient data for AI findings.</p>}
      {report.status === 'PROVIDER_UNAVAILABLE' && (
        <p className={styles.runNote}>{providerIssueMessage(report.providerIssue)} Saved observations remain available.</p>
      )}

      {report.status === 'READY' && (
        <div className={styles.runSection}>
          {report.findings.length ? (
            <ul className={styles.runFindings}>
              {report.findings.map((finding, index) => (
                <li key={index} className={styles.findingItem}>
                  <p><span className={styles.findingLabel}>Hypothesis</span> {finding.hypothesis}</p>
                  <p><span className={styles.findingLabel}>Check</span> {finding.suggestedCheck}</p>
                  {finding.suggestedChange && (
                    <p><span className={styles.findingLabel}>Next step</span> {changeDescription[finding.suggestedChange]}</p>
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
        <div className={styles.replyActions}>
          <button type="button" disabled={disabled} onClick={onAsk}>Follow up on this report</button>
        </div>
      )}
    </section>
  );
}
