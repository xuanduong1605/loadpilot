import type { ReactNode } from 'react';
import { ProfilePreview } from './profile-preview';
import type { LoadProfile } from './load-profile';
import type { ResourceCondition } from './slo-policy';
import styles from './experiment-summary.module.css';

type Value = number | string | null | undefined;
type TargetValue = { value: Value; unit: string; operator?: string; empty?: string };
type SloSummaryProps = {
  percentile?: string;
  latency: Value;
  errorRatio: Value;
  ceiling?: string;
  throughputKind?: string | null;
  throughput: Value;
  throughputOperator?: string;
  throughputEmpty?: string;
  resources?: ResourceCondition[] | null;
  resourceEmpty?: string;
  edit?: ReactNode;
};

function asNumber(value: Value) {
  if (value == null || value === '' || !Number.isFinite(Number(value))) return undefined;
  return Number(value);
}

function TargetValue({ value, unit, operator = '≤', empty = 'Not set' }: TargetValue) {
  const amount = asNumber(value);
  return amount === undefined ? <span className={styles.unset}>{empty}</span> : (
    <span className={styles.amount}>
      <span className={styles.operator}>{operator}</span> {String(amount)} <span className={styles.unit}>{unit}</span>
    </span>
  );
}

export function SloSummary({
  percentile, latency, errorRatio, ceiling = '≤',
  throughputKind, throughput, throughputOperator = '≥', throughputEmpty,
  resources, resourceEmpty, edit,
}: SloSummaryProps) {
  const ratio = asNumber(errorRatio);
  return (
    <section className={styles.section} aria-label="SLO">
      <div className={styles.sectionHead}>
        <div className={styles.sectionTitleRow}>
          <h3>SLO</h3>
        </div>
        {edit}
      </div>
      <div className={styles.sectionBody}>
        <dl className={styles.targets}>
          <div>
            <dt>{percentile ? `${percentile.toLowerCase()} latency` : 'Latency'}</dt>
            <dd><TargetValue value={percentile ? latency : undefined} unit="ms" operator={ceiling} empty={percentile ? undefined : 'Choose percentile'} /></dd>
          </div>
          <div>
            <dt>Max error rate</dt>
            <dd><TargetValue value={ratio === undefined ? undefined : Number((ratio * 100).toPrecision(15))} unit="%" operator={ceiling} /></dd>
          </div>
          {(throughputKind || throughputEmpty) && <div>
            <dt>{throughputKind === 'SUCCESSFUL' ? 'Successful throughput' : 'Throughput'}</dt>
            <dd><TargetValue value={throughputKind ? throughput : undefined} unit="req/s" operator={throughputOperator} empty={throughputEmpty} /></dd>
          </div>}
        </dl>

        {(!!resources?.length || resourceEmpty) && (
          <dl className={styles.resourceTargets}>
            {resources?.length ? resources.map(({ metric, threshold, operator }) => {
              const cpu = metric === 'CPU_USAGE_MILLICORES';
              return (
                <div key={metric}>
                  <dt>{cpu ? 'Max CPU' : 'Max memory'}</dt>
                  <dd><TargetValue value={threshold} unit={cpu ? 'mCPU' : 'MiB'} operator={operator === 'LE' ? '≤' : operator} /></dd>
                </div>
              );
            }) : resourceEmpty && (
              <div>
                <dt>CPU and memory</dt>
                <dd className={styles.unset}>{resourceEmpty}</dd>
              </div>
            )}
          </dl>
        )}

      </div>
    </section>
  );
}

export function SummaryRows({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className={styles.rows}>
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value ?? 'Not set'}</dd>
        </div>
      ))}
    </dl>
  );
}

export function LoadSummary({ rows, profile, duration, warmup, edit }: {
  rows: [string, ReactNode][];
  profile?: LoadProfile | null;
  duration?: number;
  warmup?: number;
  edit?: ReactNode;
}) {
  return (
    <section className={styles.section} aria-label="Load">
      <div className={styles.sectionHead}>
        <div className={styles.sectionTitleRow}>
          <h3>Load</h3>
        </div>
        {edit}
      </div>
      <div className={styles.sectionBody}>
        <div className={styles.load}>
          <SummaryRows rows={rows} />
          {profile && duration !== undefined && warmup !== undefined && (
            <ProfilePreview profile={profile} durationSeconds={duration} warmupSeconds={warmup} />
          )}
        </div>
        {!!profile?.stages.length && (
          <details className={styles.disclosure}>
            <summary>Load stages</summary>
            <ol>{profile.stages.map((stage, index) => <li key={index}>{stage.durationSeconds} s to {stage.targetRate} iter/s</li>)}</ol>
          </details>
        )}
      </div>
    </section>
  );
}
