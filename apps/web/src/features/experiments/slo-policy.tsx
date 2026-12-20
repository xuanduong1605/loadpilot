'use client';

import { TextField } from '../../components/form-controls';
import styles from './settings.module.css';

export type ResourceCondition = { metric: string; threshold: number; scope: string; aggregation: string; operator: string };
export type SloPolicy = { latencyPercentile: string; latencyThresholdMs: number; maximumErrorRatio: number; successDefinition: string; throughputKind?: string | null; minimumThroughputRps?: number | null; throughputOperator?: string | null; resourceConditions?: ResourceCondition[] | null };
export type SloValues = { latencyPercentile: string; throughputChoice: string; minimumThroughputRps: string; resourceChoice: string; cpu: string; memory: string };

export function sloValues(policy?: SloPolicy | null): SloValues {
  return policy ? {
    latencyPercentile: policy.latencyPercentile,
    throughputChoice: policy.throughputKind ?? 'NONE',
    minimumThroughputRps: policy.minimumThroughputRps == null ? '' : String(policy.minimumThroughputRps),
    resourceChoice: policy.resourceConditions == null ? '' : policy.resourceConditions.length ? 'CUSTOM' : 'NONE',
    cpu: String(policy.resourceConditions?.find(item => item.metric === 'CPU_USAGE_MILLICORES')?.threshold ?? ''),
    memory: String(policy.resourceConditions?.find(item => item.metric === 'MEMORY_WORKING_SET_MIB')?.threshold ?? ''),
  } : { latencyPercentile: 'P95', throughputChoice: 'NONE', minimumThroughputRps: '', resourceChoice: 'NONE', cpu: '', memory: '' };
}

export function encodeSlo(value: SloValues, settings: Record<string, number>): SloPolicy {
  const throughput = value.throughputChoice !== 'NONE' && Boolean(value.throughputChoice);
  return {
    latencyPercentile: value.latencyPercentile,
    latencyThresholdMs: settings.p95LatencyMs,
    maximumErrorRatio: settings.maximumErrorRatio,
    successDefinition: 'HTTP_200_399_WITHOUT_TRANSPORT_ERROR',
    throughputKind: throughput ? value.throughputChoice : null,
    minimumThroughputRps: throughput ? Number(value.minimumThroughputRps) : null,
    throughputOperator: throughput ? 'GE' : null,
    resourceConditions: !value.resourceChoice ? null : value.resourceChoice === 'NONE' ? [] : [
      ...(value.cpu ? [{ metric: 'CPU_USAGE_MILLICORES', threshold: Number(value.cpu), scope: 'SELECTED_CONTAINER_ALL_DEPLOYMENT_PODS', aggregation: 'MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW', operator: 'LE' }] : []),
      ...(value.memory ? [{ metric: 'MEMORY_WORKING_SET_MIB', threshold: Number(value.memory), scope: 'SELECTED_CONTAINER_ALL_DEPLOYMENT_PODS', aggregation: 'MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW', operator: 'LE' }] : []),
    ],
  };
}

export function SloPolicyEditor({ value, onChange, latencyThreshold, errorRatio, onLatency, onError }: {
  value: SloValues;
  onChange: (value: SloValues) => void;
  latencyThreshold: string;
  errorRatio: string;
  onLatency: (value: string) => void;
  onError: (value: string) => void;
}) {
  const errorPercentValue = errorRatio !== '' && Number.isFinite(Number(errorRatio))
    ? String(Number((Number(errorRatio) * 100).toPrecision(12)))
    : '';

  const errorHint = errorRatio !== '' && Number.isFinite(Number(errorRatio)) && Number(errorRatio) >= 0 && Number(errorRatio) <= 1
    ? `Allows up to ${errorPercentValue}% failed HTTP requests`
    : 'Enter a percentage from 0 to 100 (e.g. 1 for 1%)';

  const hasOptional = (value.throughputChoice !== 'NONE' && Boolean(value.throughputChoice))
    || value.resourceChoice === 'CUSTOM'
    || value.throughputChoice === ''
    || value.resourceChoice === '';

  return (
    <div className={styles.sectionBlock}>
      <div className={styles.subGroup}>
        <h3>SLO targets</h3>
        <div className={styles.boundFields3}>
          <div className={styles.selectField}>
            <label htmlFor="slo-percentile">Latency percentile</label>
            <select id="slo-percentile" required value={value.latencyPercentile}
              onChange={event => onChange({ ...value, latencyPercentile: event.target.value })}>
              <option value="">Choose percentile</option>
              <option value="P90">p90</option>
              <option value="P95">p95</option>
              <option value="P99">p99</option>
            </select>
          </div>
          <TextField id="p95LatencyMs" name="p95LatencyMs" label="Max latency (ms)"
            type="number" min={1} max={600000} step={1} required value={latencyThreshold}
            onChange={event => onLatency(event.target.value)} />
          <div>
            <TextField id="maximumErrorPercent" label="Max error rate (%)"
              type="number" min={0} max={100} step="any" required value={errorPercentValue}
              onChange={event => {
                const raw = event.target.value;
                if (raw === '') {
                  onError('');
                  return;
                }
                const pct = Number(raw);
                onError(Number.isFinite(pct) ? String(Number((pct / 100).toPrecision(12))) : '');
              }}
              hint={errorHint} />
            <input type="hidden" name="maximumErrorRatio" value={errorRatio} />
          </div>
        </div>
      </div>

      <details className={styles.inlineDisclosure} open={hasOptional || undefined}>
        <summary>Optional: Throughput &amp; target resource SLOs</summary>
        <div className={styles.disclosureBody}>
          <div className={styles.boundFields}>
            <div className={styles.selectField}>
              <label htmlFor="slo-throughput">Throughput SLO</label>
              <select id="slo-throughput" required value={value.throughputChoice}
                onChange={event => onChange({ ...value, throughputChoice: event.target.value })}>
                <option value="NONE">Not configured</option>
                <option value="TOTAL">Total HTTP throughput</option>
                <option value="SUCCESSFUL">Successful HTTP throughput</option>
              </select>
            </div>
            {value.throughputChoice && value.throughputChoice !== 'NONE' && (
              <TextField id="slo-minimum-throughput" label="Min HTTP throughput (req/s)"
                type="number" min={0} max={1000000} step="any" required value={value.minimumThroughputRps}
                onChange={event => onChange({ ...value, minimumThroughputRps: event.target.value })} />
            )}

            <div className={styles.selectField}>
              <label htmlFor="slo-resources">Target resource SLO</label>
              <select id="slo-resources" required value={value.resourceChoice}
                onChange={event => onChange({ ...value, resourceChoice: event.target.value })}>
                <option value="NONE">Not configured</option>
                <option value="CUSTOM">CPU and/or memory limit</option>
              </select>
            </div>
          </div>

          {value.resourceChoice === 'CUSTOM' && (
            <div className={styles.boundFields}>
              <TextField id="slo-cpu" label="Max target CPU usage (mCPU)"
                type="number" min={0} max={1000000000} step="any" required={!value.memory}
                value={value.cpu} onChange={event => onChange({ ...value, cpu: event.target.value })} />
              <TextField id="slo-memory" label="Max target memory working set (MiB)"
                type="number" min={0} max={1000000000} step="any" required={!value.cpu}
                value={value.memory} onChange={event => onChange({ ...value, memory: event.target.value })} />
            </div>
          )}
        </div>
      </details>

      <details className={styles.inlineDisclosure}>
        <summary>How SLO thresholds are evaluated</summary>
        <p>HTTP success means 200–399 without transport errors. Total throughput counts all outcomes; successful throughput counts only successes. Missing required evidence yields Insufficient data.</p>
      </details>
    </div>
  );
}
