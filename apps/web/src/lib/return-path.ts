// Only implemented static workspace paths can be return destinations.
export function returnPath(value: string | null): string {
  // Preserve the dashboard as the sign-in destination for the old bare systems entry point.
  if (!value || value === '/targets/' || value === '/targets/?') return '/';
  const path = value.split('?')[0];
  return ['/', '/projects/', '/assistant/', '/targets/', '/targets/detail/', '/scenarios/', '/scenarios/editor/',
    '/experiments/', '/experiments/new/', '/experiments/review/', '/experiments/monitor/',
    '/comparisons/', '/settings/'].includes(path) ? value : '/';
}
