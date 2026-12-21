'use client';

import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { ApiError, api } from '../../lib/api';
import type { ConnectionView, Inspection } from './connection-types';
import { InspectionQueue } from './inspection-queue';
import type { Target } from './types';

export const MAX_CONCURRENT_INSPECTIONS = 2;

export type Check = {
  revision: number;
  pending: boolean;
  busy?: boolean;
  busyMessage?: string;
  unconfigured?: boolean;
  error?: string;
  snapshot?: Inspection;
};

const CheckContext = createContext<{
  checks: Readonly<Record<string, Check | undefined>>;
  inspect: (target: Target, connectionRevision?: number, options?: { background?: boolean }) => Promise<void>;
  invalidate: (id: string) => void;
} | null>(null);

export function ConnectionChecks({ children }: { children: ReactNode }) {
  const [checks, setChecks] = useState<Record<string, Check | undefined>>({});
  const requests = useRef(new Map<string, { revision: number; promise: Promise<void> }>());
  const backoff = useRef(new Map<string, { until: number; attempts: number }>());
  const scheduler = useRef<InspectionQueue | null>(null);
  if (!scheduler.current) {
    scheduler.current = new InspectionQueue(MAX_CONCURRENT_INSPECTIONS);
  }

  const enqueue = useCallback((key: string, run: () => Promise<void>) => {
    return scheduler.current!.enqueue(key, run);
  }, []);

  const invalidate = useCallback((id: string) => {
    requests.current.delete(id);
    backoff.current.delete(id);
    setChecks(previous => ({ ...previous, [id]: undefined }));
  }, []);

  const inspect = useCallback((target: Target, connectionRevision?: number, options?: { background?: boolean }): Promise<void> => {
    const { id, revision } = target;
    if (target.archivedAt) return Promise.resolve();
    const existing = requests.current.get(id);
    if (existing?.revision === revision) return existing.promise;

    const cooldown = backoff.current.get(id);
    if (cooldown && Date.now() < cooldown.until) {
      return Promise.resolve();
    }

    const token = { revision, promise: Promise.resolve() };
    // Register token BEFORE scheduling so queued callbacks always observe themselves as current.
    requests.current.set(id, token);
    setChecks(previous => ({ ...previous, [id]: {
      revision,
      pending: true,
      busy: previous[id]?.revision === revision ? previous[id]?.busy : undefined,
      busyMessage: previous[id]?.revision === revision ? previous[id]?.busyMessage : undefined,
      snapshot: previous[id]?.revision === revision ? previous[id]?.snapshot : undefined,
    } }));

    function finish(value: Partial<Check>) {
      if (requests.current.get(id) !== token) return;
      requests.current.delete(id);
      setChecks(previous => ({ ...previous, [id]: { ...previous[id], ...value, revision, pending: false } }));
    }

    const promise = enqueue(`${id}:${revision}`, async () => {
      if (requests.current.get(id) !== token) return;
      try {
        const expected = connectionRevision ?? (await api<ConnectionView>(`/api/integrations/targets/${id}/connection`)).revision;
        if (requests.current.get(id) !== token) return;
        if (!expected) {
          backoff.current.delete(id);
          finish({ unconfigured: true, snapshot: undefined, error: undefined, busy: false, busyMessage: undefined });
          return;
        }
        const headers = options?.background ? undefined : { 'X-Loadpilot-Interactive': 'true' };
        const snapshot = await api<Inspection>(`/api/integrations/targets/${id}/status`, headers ? { headers } : undefined);
        if (snapshot.targetId !== id || snapshot.targetRevision !== revision || snapshot.connectionRevision !== expected)
          throw new Error('The service or connection changed. Refresh and check again.');
        backoff.current.delete(id);
        finish({ snapshot, error: undefined, busy: false, busyMessage: undefined, unconfigured: false });
      } catch (reason) {
        if (reason instanceof ApiError && (reason.status === 429 || reason.code === 'INSPECTION_BUSY')) {
          const prior = backoff.current.get(id);
          const attempts = (prior?.attempts ?? 0) + 1;
          const baseSeconds = reason.retryAfterSeconds ?? Math.min(15, 2 ** Math.min(attempts, 4));
          const jitterMs = Math.floor(Math.random() * 500);
          backoff.current.set(id, { until: Date.now() + baseSeconds * 1000 + jitterMs, attempts });
          finish({
            busy: true,
            busyMessage: reason.message || 'The platform is checking other systems. Showing last valid sample.',
            error: undefined,
          });
          return;
        }
        backoff.current.delete(id);
        finish({
          busy: false,
          busyMessage: undefined,
          error: reason instanceof Error ? reason.message : 'Connection check failed.',
        });
      }
    });

    token.promise = promise;
    return promise;
  }, [enqueue]);

  return <CheckContext.Provider value={{ checks, inspect, invalidate }}>{children}</CheckContext.Provider>;
}

export function useConnectionChecks() {
  const context = useContext(CheckContext);
  if (!context) throw new Error('Connection checks require a workspace session.');
  return context;
}

export function connectionStatus(check: Check | undefined) {
  if (check?.pending) return { label: 'Connecting', tone: 'warning' };
  if (check?.busy) {
    return check.snapshot
      ? { label: 'Reconnecting', tone: 'warning' }
      : { label: 'Reconnecting', tone: 'warning' };
  }
  if (check?.error) return { label: 'Action required', tone: 'danger' };
  if (check?.unconfigured) return { label: 'Not connected', tone: 'warning' };
  if (!check?.snapshot) return { label: 'Not checked', tone: 'warning' };
  const { api, kubernetes, metrics, prometheus } = check.snapshot;
  if (kubernetes.state === 'NOT_CONFIGURED') return { label: 'Not connected', tone: 'warning' };
  if (['OFFLINE', 'TIMEOUT', 'HTTP_ERROR'].includes(kubernetes.state)) return { label: 'Reconnecting', tone: 'warning' };
  if (kubernetes.state !== 'READY') return { label: 'Action required', tone: 'danger' };
  const apiOk = api.state === 'READY' || api.state === 'DESTINATION_DENIED';
  const metricsOk = metrics.state === 'READY';
  const promOk = ['READY', 'NOT_CONFIGURED', 'NOT_COLLECTED'].includes(prometheus.state);
  if (apiOk && metricsOk && promOk) return { label: 'Connected', tone: 'success' };
  return { label: 'Partially available', tone: 'warning' };
}
