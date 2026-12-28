import { StatusBadge } from '../../components/console-ui';
import { humanize } from '../../lib/format';

/** Restoration is its own fact: a search can succeed while the service still runs changed settings. */
export function Restoration({ state }: { state: string }) {
  if (state === 'FAILED' || state === 'DRIFT_DETECTED') {
    return <StatusBadge tone="danger">{state === 'FAILED' ? 'Not restored' : 'Changed by someone else'}</StatusBadge>;
  }
  return <>{state === 'NOT_REQUIRED' ? 'Unchanged' : state === 'RUNNING' ? 'Restoring' : state === 'PENDING' ? 'Not restored yet' : humanize(state)}</>;
}

export const setupLabel = (replicas: number, cpuMillicores: number) => `${replicas} ${replicas === 1 ? 'replica' : 'replicas'} at ${cpuMillicores} mCPU`;
