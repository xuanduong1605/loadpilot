'use client';

import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'loadpilot:experiment-names:v1';

export type NameMap = Record<string, string>;

const listeners = new Set<() => void>();
let cachedRaw: string | null = null;
let cachedMap: NameMap = {};

function readMap(): NameMap {
  if (typeof window === 'undefined') return cachedMap;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === cachedRaw) return cachedMap;
    cachedRaw = raw;
    if (!raw) {
      cachedMap = {};
      return cachedMap;
    }
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const clean: NameMap = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof k === 'string' && typeof v === 'string' && v.trim()) {
          clean[k] = v.trim().slice(0, 120);
        }
      }
      cachedMap = clean;
    } else {
      cachedMap = {};
    }
  } catch {
    cachedMap = {};
  }
  return cachedMap;
}

function notify() {
  listeners.forEach(listener => listener());
}

export function subscribeExperimentNames(listener: () => void) {
  listeners.add(listener);
  if (typeof window !== 'undefined') {
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) notify();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      listeners.delete(listener);
      window.removeEventListener('storage', onStorage);
    };
  }
  return () => { listeners.delete(listener); };
}

export function useExperimentNames(): NameMap {
  return useSyncExternalStore(subscribeExperimentNames, readMap, () => ({}));
}

export function setCustomRecordName(id: string, name: string): boolean {
  if (typeof window === 'undefined' || !id) return false;
  const trimmed = name.trim().slice(0, 120);
  const next: NameMap = { ...readMap() };
  if (trimmed) next[id] = trimmed;
  else delete next[id];
  try {
    const serialized = JSON.stringify(next);
    window.localStorage.setItem(STORAGE_KEY, serialized);
    cachedRaw = serialized;
    cachedMap = next;
    notify();
    return true;
  } catch {
    cachedMap = next;
    notify();
    return false;
  }
}

export type NameableRecord = {
  id: string;
  displayName?: string | null;
  draftId?: string | null;
  targetName?: string | null;
  scriptName?: string | null;
  scriptVersion?: number | null;
};

export function defaultExperimentName(entry: Pick<NameableRecord, 'targetName' | 'scriptName' | 'scriptVersion'>): string {
  if (entry.scriptName) {
    return entry.scriptName;
  }
  return entry.targetName ? `${entry.targetName} draft` : 'Untitled experiment';
}

export function resolveExperimentName(entry: NameableRecord, names: NameMap): string {
  return entry.displayName?.trim() || names[entry.id] || (entry.draftId ? names[entry.draftId] : '') || defaultExperimentName(entry);
}

export function resolveRunResultName(
  run: NameableRecord,
  names: NameMap,
  sourceExperimentName?: string,
): { title: string; sourceName: string; isCustom: boolean } {
  const serverName = run.displayName?.trim();
  const sourceName = sourceExperimentName
    || serverName
    || (run.draftId && names[run.draftId])
    || defaultExperimentName(run);
  const custom = names[run.id];
  if (custom) {
    return { title: custom, sourceName, isCustom: true };
  }
  if (serverName) {
    return { title: serverName, sourceName: serverName, isCustom: true };
  }
  return { title: `Result of ${sourceName}`, sourceName, isCustom: false };
}
