import { StatusBadge } from '../../components/console-ui';
import { humanize } from '../../lib/format';
import { providerIssueMessage, type EvidenceId, type RunAnalysis, type SuggestedRunChange } from './assistant-data';
import styles from './assistant.module.css';

const evidenceLabel = {
  WHOLE_RUN: 'Whole-run k6 summary',
  PARTIAL_HTTP: 'Partial HTTP window',
  COMPARISON_WHOLE_RUN: 'Comparison whole-run summary',
} satisfies Record<EvidenceId, string>;

const changeDescription = {
  CAPTURE_POST_WARMUP_WINDOW: 'Plan a stable phase after warm-up and collect its full measurement window.',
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
  const scopeLabel = (scope: EvidenceId) => report.comparison && scope === 'WHOLE_RUN' ? 'Baseline summary' : evidenceLabel[scope];

  return (
    <section className={styles.runReport} aria-labelledby={`analysis-${id}`}>
      <div className={styles.runReportHead}>
        <h2 id={`analysis-${id}`} tabIndex={-1}>{report.comparison ? 'Run comparison' : 'Run analysis'}</h2>
        <div className={styles.runReportBadges}>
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
            Requested {number.format(report.comparison.requestedIterationsPerSecond)} iter/s. Achieved load is unverified.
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
                  <dt>p95</dt>
                  <dd>{number.format(item.p95LatencyMs)} ms</dd>
                </div>
                <div>
                  <dt>{item.id === 'PARTIAL_HTTP' ? 'Error ratio' : 'Failure rate'}</dt>
                  <dd>{percent.format(item.httpFailureRatio)}</dd>
                </div>
                {item.httpRequestsPerSecond != null && (
                  <div>
                    <dt>Throughput</dt>
                    <dd>{number.format(item.httpRequestsPerSecond)} req/s</dd>
                  </div>
                )}
              </dl>
            </div>
          ))}
          <p className={styles.runNote}>
            Includes warm-up; SLO verdicts require a validated measurement window.
          </p>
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
            <p className={styles.runNote}>Saved evidence did not support a specific hypothesis.</p>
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
