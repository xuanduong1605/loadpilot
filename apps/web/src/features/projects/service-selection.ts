import type { DiscoveredDeployment, DiscoveredMonitoring, DiscoveredService } from '../targets/connection-types';

export type SelectableService = {
  key: string;
  selected: boolean;
  alreadyRegistered: boolean;
  /** True when the cluster itself identifies one Deployment and one application container. */
  matched: boolean;
  /** Certain match, first endpoint of its workload, and not a metrics port. */
  recommended: boolean;
  name: string;
  baseUrl: string;
  deployment: string;
  container: string;
  serviceName: string;
  serviceUid?: string | null;
  port: number;
};

/** Largest batch the server accepts in one request. */
export const SERVICE_BATCH_LIMIT = 50;

type RegisteredService = { name: string; deployment: string; container: string };

/** Selector ownership first, then an exact name. Similar names are never treated as a match. */
export function matchDeployment(
  service: DiscoveredService,
  deployments: DiscoveredDeployment[],
): DiscoveredDeployment | undefined {
  const selector = Object.entries(service.selector ?? {});
  if (selector.length > 0) {
    const owners = deployments.filter(item => selector.every(([key, value]) => item.labels?.[key] === value));
    if (owners.length > 0) return owners.length === 1 ? owners[0] : owners.find(item => item.name === service.serviceName);
  }
  return deployments.find(item => item.name === service.serviceName);
}

/** A sidecar is indistinguishable from the application unless a container is alone or shares the workload's name. */
function matchContainer(service: DiscoveredService, deployment: DiscoveredDeployment): string {
  if (deployment.containers.length === 1) return deployment.containers[0];
  return deployment.containers.find(name => name === deployment.name || name === service.serviceName) ?? '';
}

function isMonitoring(service: DiscoveredService): boolean {
  return service.serviceName.toLowerCase().includes('prometheus') || service.port === 9090
    || /metrics|prometheus/i.test(service.portName ?? '');
}

/** Pre-select only certain matches, once per workload. Everything else stays listed for the user to complete. */
export function buildSelectableServices(
  services: DiscoveredService[],
  deployments: DiscoveredDeployment[],
  registered: RegisteredService[],
): SelectableService[] {
  const seen = new Set<string>();
  const usedNames = new Set<string>();
  const selectedWorkloads = new Set<string>();
  const items: SelectableService[] = [];
  for (const service of services) {
    const key = `${service.serviceName}:${service.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const owner = matchDeployment(service, deployments);
    const deployment = owner?.name ?? '';
    const container = owner ? matchContainer(service, owner) : '';
    const matched = Boolean(deployment && container);
    const workload = `${deployment}/${container}`;
    const recommended = matched && !isMonitoring(service) && !selectedWorkloads.has(workload);
    if (recommended) selectedWorkloads.add(workload);
    items.push({
      key, selected: recommended, alreadyRegistered: false, matched, recommended, name: service.serviceName, baseUrl: service.url,
      deployment, container, serviceName: service.serviceName, serviceUid: service.serviceUid ?? null, port: service.port,
    });
  }
  // Several ports of one Service need distinct names; the recommended port keeps the plain one.
  for (const item of [...items].sort((a, b) => Number(b.recommended) - Number(a.recommended))) {
    if (usedNames.has(item.serviceName)) item.name = `${item.serviceName}-${item.port}`;
    usedNames.add(item.serviceName);
  }
  return markRegistered(items, registered);
}

/** Registered services stay listed but can never be chosen again. */
export function markRegistered(items: SelectableService[], registered: RegisteredService[]): SelectableService[] {
  return items.map(item => {
    const already = item.alreadyRegistered || registered.some(existing =>
      [item.name, item.serviceName].some(name => name.toLowerCase() === existing.name.toLowerCase())
      || (item.matched && existing.deployment === item.deployment && existing.container === item.container));
    return already ? { ...item, alreadyRegistered: true, selected: false } : item;
  });
}

export function inBatches<T>(items: T[], size = SERVICE_BATCH_LIMIT): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));
}

/** Only an unambiguous, responding Prometheus may be connected without asking. */
export function automaticMonitoring(found: DiscoveredMonitoring[] | undefined): DiscoveredMonitoring | null {
  const ready = (found ?? []).filter(item => item.status === 'READY');
  return ready.length === 1 ? ready[0] : null;
}
