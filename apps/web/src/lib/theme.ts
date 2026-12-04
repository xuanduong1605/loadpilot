'use client';

export type ThemeMode = 'dark' | 'light';

const THEME_KEY = 'loadpilot:theme';
const COMPACT_KEY = 'loadpilot:compact-layout';
const THEME_EVENT = 'loadpilot:theme-change';
const COMPACT_EVENT = 'loadpilot:compact-change';

export function getStoredTheme(): ThemeMode {
  if (typeof window === 'undefined') return 'dark';
  try {
    return window.localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  }
}

export function applyTheme(mode: ThemeMode): boolean {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = mode;
  }
  let persisted = true;
  try {
    window.localStorage.setItem(THEME_KEY, mode);
  } catch {
    persisted = false;
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<ThemeMode>(THEME_EVENT, { detail: mode }));
  }
  return persisted;
}

export function toggleTheme(): ThemeMode {
  const next: ThemeMode = getStoredTheme() === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  return next;
}

export function subscribeTheme(callback: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === THEME_KEY) {
      document.documentElement.dataset.theme = getStoredTheme();
      callback();
    }
  };
  window.addEventListener(THEME_EVENT, callback);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(THEME_EVENT, callback);
    window.removeEventListener('storage', onStorage);
  };
}

export function getCompactLayout(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(COMPACT_KEY) === 'true';
  } catch {
    return document.documentElement.dataset.compactLayout === 'true';
  }
}

export function applyCompactLayout(compact: boolean): boolean {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.compactLayout = String(compact);
  }
  let persisted = true;
  try {
    window.localStorage.setItem(COMPACT_KEY, String(compact));
  } catch {
    persisted = false;
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<boolean>(COMPACT_EVENT, { detail: compact }));
  }
  return persisted;
}

export function subscribeCompactLayout(callback: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === COMPACT_KEY) {
      document.documentElement.dataset.compactLayout = String(getCompactLayout());
      callback();
    }
  };
  window.addEventListener(COMPACT_EVENT, callback);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(COMPACT_EVENT, callback);
    window.removeEventListener('storage', onStorage);
  };
}
