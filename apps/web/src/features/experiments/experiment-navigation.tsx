'use client';
import { FeatureNav } from '../../components/feature-nav';
export type ExperimentScreen = 'history' | 'setup' | 'review' | 'monitor' | 'compare' | 'assistance';
export function ExperimentNavigation({ screen }: { screen: ExperimentScreen }) {
  return <FeatureNav label="Experiments" items={[
    { label: 'Overview', href: '/experiments/', active: screen === 'history' },
    { label: 'Configure test', href: '/experiments/new/', active: screen === 'setup' || screen === 'assistance' },
    { label: 'Saved inputs', href: '/experiments/review/', active: screen === 'review' },
    { label: 'Results & monitor', href: '/experiments/monitor/', active: screen === 'monitor' },
    { label: 'Compare & export', href: '/comparisons/', active: screen === 'compare' },
  ]} />;
}
