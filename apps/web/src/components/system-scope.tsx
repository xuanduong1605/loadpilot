'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import {
  deriveProjects,
  useStoredProjects,
  type Project,
  type ServerProject,
} from '../features/projects/project-store';
import type { Target, TargetPage } from '../features/targets/types';

type SystemScopeValue = {
  systems: Target[];
  scopedSystems: Target[];
  projects: Project[];
  total: number | null;
  loading: boolean;
  error: string;
  selectedId: string;
  selectedSystem: Target | null;
  setSelectedId: (id: string) => void;
  selectedProjectNamespace: string;
  selectedProject: Project | null;
  setSelectedProjectNamespace: (namespace: string) => void;
  refresh: () => void;
};

const SystemScopeContext = createContext<SystemScopeValue | null>(null);

export function SystemScopeProvider({ children }: { children: React.ReactNode }) {
  const [systems, setSystems] = useState<Target[]>([]);
  const [serverProjects, setServerProjects] = useState<ServerProject[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedId, setSelectedIdState] = useState('');
  const [selectedProjectNamespace, setSelectedProjectState] = useState('');
  const [revision, setRevision] = useState(0);
  const storedProjects = useStoredProjects();

  const refresh = useCallback(() => {
    setRevision(value => value + 1);
  }, []);

  const projects = useMemo(
    () => deriveProjects(systems, serverProjects, storedProjects),
    [systems, serverProjects, storedProjects],
  );

  const applyTargets = useCallback((items: Target[], nextTotal: number) => {
    setSystems(items);
    setTotal(nextTotal);
    setSelectedIdState(current => {
      if (current === 'all') return items.length > 0 ? 'all' : '';
      if (current && items.some(item => item.id === current)) return current;
      return items[0]?.id ?? 'all';
    });
    setSelectedProjectState(current => {
      if (current === 'all') return items.length > 0 ? 'all' : '';
      if (current) return current;
      return items[0]?.namespace ?? 'all';
    });
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setLoading(true);
    void Promise.allSettled([
      api<TargetPage>('/api/targets?offset=0&limit=50&includeArchived=false', { signal: controller.signal }),
      api<{ items: ServerProject[] }>('/api/projects', { signal: controller.signal }),
    ])
      .then(([targetsResult, projectsResult]) => {
        if (!active) return;
        if (projectsResult.status === 'fulfilled' && Array.isArray(projectsResult.value?.items)) {
          setServerProjects(projectsResult.value.items);
          if (targetsResult.status !== 'fulfilled' && projectsResult.value.items.length > 0) {
            setSelectedProjectState(current => current || projectsResult.value.items[0].namespace);
          }
        }
        if (targetsResult.status === 'fulfilled') {
          setError('');
          applyTargets(targetsResult.value.items, targetsResult.value.total);
          // Without this, a failed request would look like an account with no projects.
          if (projectsResult.status === 'rejected' && !controller.signal.aborted) {
            setError(projectsResult.reason instanceof Error ? projectsResult.reason.message : 'Cannot load projects.');
          }
        } else if (!controller.signal.aborted) {
          const reason = targetsResult.reason;
          setError(reason instanceof Error ? reason.message : 'Cannot load services.');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [revision, applyTargets]);

  useEffect(() => {
    const onLoaded = (event: Event) => {
      const detail = (event as CustomEvent<{ items: Target[]; total: number }>).detail;
      if (detail && Array.isArray(detail.items) && typeof detail.total === 'number') {
        applyTargets(detail.items, detail.total);
        setLoading(false);
      }
    };
    const onChanged = () => refresh();
    window.addEventListener('loadpilot:targets-loaded', onLoaded);
    window.addEventListener('loadpilot:targets-changed', onChanged);
    window.addEventListener('loadpilot:projects-changed', onChanged);
    return () => {
      window.removeEventListener('loadpilot:targets-loaded', onLoaded);
      window.removeEventListener('loadpilot:targets-changed', onChanged);
      window.removeEventListener('loadpilot:projects-changed', onChanged);
    };
  }, [applyTargets, refresh]);

  const setSelectedId = useCallback((id: string) => {
    setSelectedIdState(id);
    if (id === 'all') {
      setSelectedProjectState('all');
      return;
    }
    const found = systems.find(item => item.id === id);
    if (found) setSelectedProjectState(found.namespace);
  }, [systems]);

  const setSelectedProjectNamespace = useCallback((namespace: string) => {
    setSelectedProjectState(namespace);
    if (namespace === 'all') {
      setSelectedIdState('all');
      return;
    }
    const firstInProject = systems.find(item => item.namespace === namespace);
    setSelectedIdState(firstInProject ? firstInProject.id : '');
  }, [systems]);

  const selectedProject = useMemo(() => {
    if (!selectedProjectNamespace || selectedProjectNamespace === 'all') return null;
    return projects.find(p => p.namespace === selectedProjectNamespace) ?? null;
  }, [projects, selectedProjectNamespace]);

  const scopedSystems = useMemo(() => {
    if (!selectedProjectNamespace || selectedProjectNamespace === 'all') return systems;
    return systems.filter(item => item.namespace === selectedProjectNamespace);
  }, [systems, selectedProjectNamespace]);

  const selectedSystem = useMemo(() => {
    if (selectedId && selectedId !== 'all') {
      return systems.find(item => item.id === selectedId) ?? null;
    }
    return null;
  }, [selectedId, systems]);

  const contextValue = useMemo<SystemScopeValue>(() => ({
    systems,
    scopedSystems,
    projects,
    total,
    loading,
    error,
    selectedId,
    selectedSystem,
    setSelectedId,
    selectedProjectNamespace,
    selectedProject,
    setSelectedProjectNamespace,
    refresh,
  }), [
    systems,
    scopedSystems,
    projects,
    total,
    loading,
    error,
    selectedId,
    selectedSystem,
    setSelectedId,
    selectedProjectNamespace,
    selectedProject,
    setSelectedProjectNamespace,
    refresh,
  ]);

  return (
    <SystemScopeContext.Provider value={contextValue}>
      {children}
    </SystemScopeContext.Provider>
  );
}

export function useSystemScope(): SystemScopeValue {
  const ctx = useContext(SystemScopeContext);
  if (!ctx) {
    throw new Error('useSystemScope must be used within SystemScopeProvider');
  }
  return ctx;
}
