'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ExperimentSettingsForm } from './settings-form';
import { SavedExperimentInputs } from './experiment-review';
import { LiveMonitor } from './live-monitor';
import { AdaptiveMonitor } from './adaptive-monitor';
import { OptimizationMonitor } from './optimization-monitor';
import { PageHeading } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import { ExperimentHub, ExperimentRecords } from './experiment-records';
import { EnginesOverview } from './engines-overview';
import controls from '../../components/form-controls.module.css';

export type ExperimentScreen = 'history' | 'setup' | 'review' | 'monitor';

export function ExperimentWorkspace({ screen = 'history' }: { screen?: ExperimentScreen }) {
  const query = useSearchParams();
  const router = useRouter();
  const snapshotId = query.get('snapshot');
  const draftId = query.get('draft');
  const cloneDraft = query.get('clone') === '1';
  const runId = query.get('run');
  const adaptiveId = query.get('adaptive');
  const optimizationId = query.get('optimization');
  const current = query.get('view') === 'live' ? 'monitor' : snapshotId ? 'review' : draftId ? 'setup' : screen;

  if (current === 'review' && snapshotId) return <SavedExperimentInputs key={snapshotId} id={snapshotId} />;
  if (current === 'monitor' && adaptiveId) return <AdaptiveMonitor sessionId={adaptiveId} />;
  if (current === 'monitor' && optimizationId) return <OptimizationMonitor sessionId={optimizationId} />;
  if (current === 'monitor' && runId) return <LiveMonitor />;

  const titles: Record<ExperimentScreen, string> = {
    history: 'Experiments',
    setup: 'Configure experiment',
    review: 'Saved inputs',
    monitor: 'Results & monitor',
  };

  const breadcrumbs = current === 'review'
    ? [{ label: 'Experiments', href: '/experiments/' }, { label: 'Saved inputs' }]
    : current === 'monitor'
      ? [{ label: 'Experiments', href: '/experiments/' }, { label: 'Results & monitor' }]
      : undefined;

  return <>
    {current !== 'setup' && (
      <PageHeading
        title={titles[current]}
        breadcrumbs={breadcrumbs}
        actions={
          <Link className={controls.button} href="/experiments/new/">
            <Icon name="plus" width={15} height={15} />New experiment
          </Link>
        }
      />
    )}
    {current === 'history' && <>
      <ExperimentHub />
      <EnginesOverview />
    </>}
    {current === 'monitor' && <LiveMonitor />}
    {current === 'review' && <ExperimentRecords kind="SNAPSHOTS" title="Finalized inputs" searchable />}
    {current === 'setup' && (
      <ExperimentSettingsForm
        clone={cloneDraft}
        onFinalized={id => router.push(`/experiments/review/?snapshot=${encodeURIComponent(id)}`)}
      />
    )}
  </>;
}
