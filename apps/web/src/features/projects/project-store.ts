'use client';

import { useSyncExternalStore } from 'react';
import type { PrometheusAuthMode } from '../targets/connection-types';
import type { Target } from '../targets/types';

export type ServerProjectWorker = {
  revision: number;
  version: number;
  url: string;
  ca: string;
  namespace: string | null;
  accountName: string | null;
  accountUid: string | null;
  legacy: boolean;
};

export type ServerProject = {
  namespace: string;
  name: string;
  defaultBaseUrl: string;
  productionLocked: boolean;
  revision: number;
  updatedAt: string;
  hasClusterConnection: boolean;
  connectionRevision: number;
  kubernetesUrl: string;
  kubernetesCa?: string;
  prometheusUrl: string;
  prometheusCa?: string;
  hasPrometheusToken: boolean;
  worker: ServerProjectWorker | null;
  connectionVersion?: number;
  prometheusVersion?: number;
  prometheusAuthMode?: PrometheusAuthMode;
  inspectionAccountName?: string | null;
  inspectionAccountUid?: string | null;
  inspectionAutoRenewable?: boolean;
  kubernetesTokenExpiresAt?: string | null;
  kubernetesTokenExpiringSoon?: boolean | null;
  prometheusTokenExpiresAt?: string | null;
  prometheusTokenExpiringSoon?: boolean | null;
  inspectionRenewalStatus?: string | null;
  inspectionRenewalMessage?: string | null;
  inspectionLastRenewedAt?: string | null;
};

export type StoredProjectMeta = {
  namespace: string;
  name?: string;
  productionLocked?: boolean;
  clusterUrl?: string;
  defaultBaseUrl?: string;
  createdAt?: string;
};

export type Project = {
  namespace: string;
  name: string;
  productionLocked: boolean;
  clusterUrl?: string;
  clusterCa?: string;
  defaultBaseUrl?: string;
  hasClusterConnection: boolean;
  connectionRevision: number;
  connectionVersion: number;
  prometheusUrl?: string;
  prometheusCa?: string;
  hasPrometheusToken: boolean;
  prometheusAuthMode: PrometheusAuthMode;
  prometheusVersion: number;
  inspectionAccountName?: string | null;
  inspectionAccountUid?: string | null;
  inspectionAutoRenewable: boolean;
  kubernetesTokenExpiresAt?: string | null;
  kubernetesTokenExpiringSoon?: boolean | null;
  prometheusTokenExpiresAt?: string | null;
  prometheusTokenExpiringSoon?: boolean | null;
  inspectionRenewalStatus: string;
  inspectionRenewalMessage?: string | null;
  inspectionLastRenewedAt?: string | null;
  hasWorkerConnection: boolean;
  workerVersion: number;
  workerUrl?: string;
  workerCa?: string;
  workerNamespace?: string;
  persisted: boolean;
  services: Target[];
};

const STORAGE_KEY = 'loadpilot:projects:v1';
const EMPTY_LIST: StoredProjectMeta[] = [];
const listeners = new Set<() => void>();

let cachedRaw: string | null = null;
let cachedParsed: StoredProjectMeta[] = EMPTY_LIST;

function readStored(): StoredProjectMeta[] {
  if (typeof window === 'undefined') return EMPTY_LIST;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === cachedRaw) return cachedParsed;
    cachedRaw = raw;
    if (!raw) {
      cachedParsed = EMPTY_LIST;
      return cachedParsed;
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      cachedParsed = EMPTY_LIST;
      return cachedParsed;
    }
    cachedParsed = parsed.filter(
      (item): item is StoredProjectMeta =>
        Boolean(item) && typeof item === 'object' && typeof item.namespace === 'string' && item.namespace.trim().length > 0,
    );
    return cachedParsed;
  } catch {
    return EMPTY_LIST;
  }
}

function writeStored(list: StoredProjectMeta[]) {
  if (typeof window === 'undefined') return;
  try {
    const raw = JSON.stringify(list);
    window.localStorage.setItem(STORAGE_KEY, raw);
    cachedRaw = raw;
    cachedParsed = list;
  } catch {
    /* ignore storage quota/privacy mode failures */
  }
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (typeof window === 'undefined') return () => { listeners.delete(listener); };
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) {
      cachedRaw = null;
      listener();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function useStoredProjects(): StoredProjectMeta[] {
  return useSyncExternalStore(subscribe, readStored, () => EMPTY_LIST);
}

export function saveProjectMeta(input: StoredProjectMeta) {
  const namespace = input.namespace.trim().toLowerCase();
  if (!namespace) return;
  const current = readStored();
  const existing = current.find(item => item.namespace === namespace);
  const nextItem: StoredProjectMeta = {
    namespace,
    name: input.name !== undefined ? (input.name.trim() || undefined) : existing?.name,
    productionLocked: input.productionLocked !== undefined ? input.productionLocked : existing?.productionLocked,
    clusterUrl: input.clusterUrl !== undefined ? (input.clusterUrl.trim() || undefined) : existing?.clusterUrl,
    defaultBaseUrl: input.defaultBaseUrl !== undefined ? (input.defaultBaseUrl.trim() || undefined) : existing?.defaultBaseUrl,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
  };
  const next = existing
    ? current.map(item => (item.namespace === namespace ? nextItem : item))
    : [nextItem, ...current];
  writeStored(next);
}

export function removeStoredProject(namespace: string) {
  const key = namespace.trim().toLowerCase();
  const current = readStored();
  writeStored(current.filter(item => item.namespace !== key));
}

export function deriveProjects(
  systems: Target[],
  serverProjects: ServerProject[],
  stored: StoredProjectMeta[],
): Project[] {
  const byNamespace = new Map<string, Project>();

  // 1. Server-persisted projects are the primary source of truth
  for (const sp of serverProjects) {
    const ns = sp.namespace.trim().toLowerCase();
    if (!ns) continue;
    byNamespace.set(ns, {
      namespace: ns,
      name: sp.name?.trim() || ns,
      productionLocked: Boolean(sp.productionLocked),
      clusterUrl: sp.kubernetesUrl || undefined,
      clusterCa: sp.kubernetesCa || undefined,
      defaultBaseUrl: sp.defaultBaseUrl || undefined,
      hasClusterConnection: Boolean(sp.hasClusterConnection),
      connectionRevision: sp.connectionRevision ?? 0,
      connectionVersion: sp.connectionVersion ?? (sp.hasClusterConnection ? 1 : 0),
      prometheusUrl: sp.prometheusUrl || undefined,
      prometheusCa: sp.prometheusCa || undefined,
      hasPrometheusToken: Boolean(sp.hasPrometheusToken),
      prometheusAuthMode: sp.prometheusAuthMode === 'SHARED_KUBERNETES' ? 'SHARED_KUBERNETES' : 'INDEPENDENT',
      prometheusVersion: sp.prometheusVersion ?? (sp.hasClusterConnection ? 1 : 0),
      inspectionAccountName: sp.inspectionAccountName ?? null,
      inspectionAccountUid: sp.inspectionAccountUid ?? null,
      inspectionAutoRenewable: Boolean(sp.inspectionAutoRenewable),
      kubernetesTokenExpiresAt: sp.kubernetesTokenExpiresAt ?? null,
      kubernetesTokenExpiringSoon: sp.kubernetesTokenExpiringSoon ?? null,
      prometheusTokenExpiresAt: sp.prometheusTokenExpiresAt ?? null,
      prometheusTokenExpiringSoon: sp.prometheusTokenExpiringSoon ?? null,
      inspectionRenewalStatus: sp.inspectionRenewalStatus || 'NOT_ENROLLED',
      inspectionRenewalMessage: sp.inspectionRenewalMessage ?? null,
      inspectionLastRenewedAt: sp.inspectionLastRenewedAt ?? null,
      hasWorkerConnection: Boolean(sp.worker),
      workerVersion: sp.worker?.version ?? 0,
      workerUrl: sp.worker?.url || undefined,
      workerCa: sp.worker?.ca || undefined,
      workerNamespace: sp.worker?.namespace || undefined,
      persisted: true,
      services: [],
    });
  }

  // 2. Fallback to browser-local metadata only when not yet present from server
  for (const meta of stored) {
    const ns = meta.namespace.trim().toLowerCase();
    if (!ns || byNamespace.has(ns)) continue;
    byNamespace.set(ns, {
      namespace: ns,
      name: meta.name?.trim() || ns,
      productionLocked: Boolean(meta.productionLocked),
      clusterUrl: meta.clusterUrl,
      defaultBaseUrl: meta.defaultBaseUrl,
      hasClusterConnection: false,
      connectionRevision: 0,
      connectionVersion: 0,
      hasPrometheusToken: false,
      prometheusAuthMode: 'INDEPENDENT',
      prometheusVersion: 0,
      inspectionAutoRenewable: false,
      inspectionRenewalStatus: 'NOT_ENROLLED',
      hasWorkerConnection: false,
      workerVersion: 0,
      persisted: false,
      services: [],
    });
  }

  // 3. Attach every registered target to its namespace project
  for (const target of systems) {
    const ns = target.namespace.trim().toLowerCase() || 'default';
    const existing = byNamespace.get(ns);
    if (existing) {
      existing.services.push(target);
      if (target.environment === 'PRODUCTION') existing.productionLocked = true;
    } else {
      byNamespace.set(ns, {
        namespace: ns,
        name: ns,
        productionLocked: target.environment === 'PRODUCTION',
        hasClusterConnection: false,
        connectionRevision: 0,
        connectionVersion: 0,
        hasPrometheusToken: false,
        prometheusAuthMode: 'INDEPENDENT',
        prometheusVersion: 0,
        inspectionAutoRenewable: false,
        inspectionRenewalStatus: 'NOT_ENROLLED',
        hasWorkerConnection: false,
        workerVersion: 0,
        persisted: false,
        services: [target],
      });
    }
  }

  return Array.from(byNamespace.values()).sort((a, b) => {
    if (b.services.length !== a.services.length) return b.services.length - a.services.length;
    return a.name.localeCompare(b.name);
  });
}
