import Link from 'next/link';
import { PageHeading } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import guide from '../../components/task-guide.module.css';
import { TargetList } from '../targets/target-list';
import { ExperimentRecords } from '../experiments/experiment-records';
import styles from './overview.module.css';

export function Overview() {
  return (
    <div className={styles.dashboard}>
      <PageHeading
        title="Dashboard"
        description="Check connected systems, inspect recent test results, or start configuring a new load experiment."
        actions={
          <>
            <Link className={guide.secondary} href="/targets/detail/?new=1">
              <Icon name="plus" width={15} height={15} />Register system
            </Link>
            <Link className={guide.button} href="/experiments/new/">
              <Icon name="experiments" width={15} height={15} />New experiment
            </Link>
          </>
        }
      />
      <nav className={styles.quickBar} aria-label="Quick workflows">
        <Link className={styles.quickAction} href="/experiments/new/">
          <span className={styles.quickIcon}><Icon name="experiments" width={18} height={18} /></span>
          <span className={styles.quickText}>
            <strong>Configure experiment</strong>
            <span>Set target, SLOs, load profile and limits</span>
          </span>
          <Icon name="arrow" width={15} height={15} className={styles.quickArrow} />
        </Link>
        <Link className={styles.quickAction} href="/scenarios/editor/">
          <span className={styles.quickIcon}><Icon name="scenarios" width={18} height={18} /></span>
          <span className={styles.quickText}>
            <strong>Write k6 script</strong>
            <span>Edit, validate and approve exact source</span>
          </span>
          <Icon name="arrow" width={15} height={15} className={styles.quickArrow} />
        </Link>
        <Link className={styles.quickAction} href="/experiments/monitor/">
          <span className={styles.quickIcon}><Icon name="activity" width={18} height={18} /></span>
          <span className={styles.quickText}>
            <strong>Inspect test results</strong>
            <span>Open saved run metrics and live telemetry</span>
          </span>
          <Icon name="arrow" width={15} height={15} className={styles.quickArrow} />
        </Link>
        <Link className={styles.quickAction} href="/comparisons/">
          <span className={styles.quickIcon}><Icon name="compare" width={18} height={18} /></span>
          <span className={styles.quickText}>
            <strong>Compare &amp; export</strong>
            <span>Diff saved inputs and export JSON</span>
          </span>
          <Icon name="arrow" width={15} height={15} className={styles.quickArrow} />
        </Link>
      </nav>
      <ExperimentRecords kind="RUNS" title="Recent runs" preview />
      <section aria-label="Systems" className={styles.systemsSection}>
        <TargetList dashboard />
      </section>
    </div>
  );
}
