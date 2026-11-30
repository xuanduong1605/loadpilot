'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ExperimentSettingsForm } from './settings-form';
import { SavedExperimentInputs } from './experiment-review';
import { LiveMonitor } from './live-monitor';
import { GoalAssistant, OptimizationPlan } from './setup-assistance';
import { PageHeading } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import { ExperimentHub, ExperimentRecords } from './experiment-records';
import { ExperimentNavigation, type ExperimentScreen } from './experiment-navigation';
import guide from '../../components/task-guide.module.css';

export function ExperimentWorkspace({ screen = 'history' }: { screen?: ExperimentScreen }) {
  const query = useSearchParams();
  const router = useRouter();
  const snapshotId = query.get('snapshot');
  const runId = query.get('run');
  const current = query.get('view') === 'live' ? 'monitor' : snapshotId ? 'review' : query.get('draft') ? 'setup' : screen;

  if (current === 'review' && snapshotId) return <SavedExperimentInputs key={snapshotId} id={snapshotId} />;
  if (current === 'monitor' && runId) return <LiveMonitor />;

  const titles: Record<ExperimentScreen, { title: string; description?: string }> = {
    history: {
      title: 'Experiments',
      description: 'Inspect test results, resume drafts, or start runs from finalized input snapshots.',
    },
    setup: { title: 'Configure experiment' },
    review: {
      title: 'Saved inputs',
      description: 'Open an immutable finalized snapshot to inspect exact inputs or start a run.',
    },
    monitor: {
      title: 'Results & monitor',
      description: 'Choose a run to inspect its saved test results, live telemetry and evidence.',
    },
    compare: { title: 'Compare & export' },
    assistance: {
      title: 'Planning tools',
      description: 'Guidance and optimization bounds for bounded capacity experiments.',
    },
  };

  const back = current === 'assistance' ? { href: '/experiments/new/', label: 'Back to experiment setup' } : undefined;
  const breadcrumbs = current === 'assistance'
    ? [{ label: 'Experiments', href: '/experiments/' }, { label: 'Configure test', href: '/experiments/new/' }, { label: 'Planning tools' }]
    : undefined;

  return <>
    {current !== 'setup' && <>
      <PageHeading
        title={titles[current].title}
        description={titles[current].description}
        back={back}
        breadcrumbs={breadcrumbs}
        actions={current === 'history' || current === 'review' || current === 'monitor' ? (
          <Link className={guide.button} href="/experiments/new/">
            <Icon name="plus" width={15} height={15} />New experiment
          </Link>
        ) : undefined}
      />
      <ExperimentNavigation screen={current} />
    </>}
    {current === 'history' && <ExperimentHub />}
    {current === 'monitor' && <LiveMonitor />}
    {current === 'review' && <ExperimentRecords kind="SNAPSHOTS" title="Finalized inputs" searchable />}
    {current === 'setup' && (
      <ExperimentSettingsForm onFinalized={id => router.push(`/experiments/review/?snapshot=${encodeURIComponent(id)}`)} />
    )}
    {current === 'assistance' && <><GoalAssistant /><OptimizationPlan /></>}
  </>;
}
