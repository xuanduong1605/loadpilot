'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api } from '../lib/api';
import { confirmLeave } from '../lib/unsaved-changes';
import {
  applyCompactLayout,
  getCompactLayout,
  getStoredTheme,
  subscribeCompactLayout,
  subscribeTheme,
  toggleTheme,
} from '../lib/theme';
import type { TargetPage } from '../features/targets/types';
import type { Entry } from '../features/experiments/experiment-records';
import { Icon, type IconName } from './icon';
import styles from './command-palette.module.css';

type CommandItem = {
  id: string;
  group: 'Pages' | 'Create' | 'Services' | 'Recent runs' | 'Scripts' | 'Workspace';
  label: string;
  meta?: string;
  icon: IconName;
  href?: string;
  action?: () => void;
};

type ScriptsPage = { items: { id: string; name: string; latestVersion: number; createdAt?: string; updatedAt?: string }[]; total: number };
type LibraryPage = { items: Entry[]; hasMore: boolean };

const staticNav: CommandItem[] = [
  { id: 'nav-dashboard', group: 'Pages', label: 'Dashboard', icon: 'grid', href: '/' },
  { id: 'nav-projects', group: 'Pages', label: 'Projects', icon: 'layers', href: '/projects/' },
  { id: 'nav-systems', group: 'Pages', label: 'Services', icon: 'server', href: '/targets/' },
  { id: 'nav-scripts', group: 'Pages', label: 'Scripts', icon: 'scenarios', href: '/scenarios/' },
  { id: 'nav-experiments', group: 'Pages', label: 'Experiments', icon: 'experiments', href: '/experiments/' },
  { id: 'nav-compare', group: 'Pages', label: 'Compare', icon: 'compare', href: '/comparisons/' },
  { id: 'nav-assistant', group: 'Pages', label: 'Assistant', icon: 'message', href: '/assistant/' },
  { id: 'nav-settings', group: 'Pages', label: 'Settings', icon: 'settings', href: '/settings/' },
  { id: 'act-new-project', group: 'Create', label: 'New project', icon: 'layers', href: '/projects/?new=1' },
  { id: 'act-register', group: 'Create', label: 'Add service', icon: 'plus', href: '/targets/detail/?new=1' },
  { id: 'act-new-exp', group: 'Create', label: 'New experiment', icon: 'experiments', href: '/experiments/new/' },
  { id: 'act-new-script', group: 'Create', label: 'New script', icon: 'terminal', href: '/scenarios/editor/' },
];

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [dynamicItems, setDynamicItems] = useState<CommandItem[]>([]);
  const [loadingResources, setLoadingResources] = useState(false);

  const theme = useSyncExternalStore(subscribeTheme, getStoredTheme, () => 'dark' as const);
  const compact = useSyncExternalStore(subscribeCompactLayout, getCompactLayout, () => false);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (open) {
      if (!el.open) el.showModal();
      setQuery('');
      setSelectedIndex(0);
      requestAnimationFrame(() => input.current?.focus());

      let active = true;
      const controller = new AbortController();
      setLoadingResources(true);
      void Promise.allSettled([
        api<TargetPage>('/api/targets?offset=0&limit=12&includeArchived=false', { signal: controller.signal }),
        api<LibraryPage>('/api/experiments/library?kind=RUNS&limit=8&offset=0', { signal: controller.signal }),
        api<ScriptsPage>('/api/scenarios?offset=0&limit=12', { signal: controller.signal }),
      ]).then(([targetsRes, runsRes, scriptsRes]) => {
        if (!active) return;
        const next: CommandItem[] = [];
        if (targetsRes.status === 'fulfilled') {
          for (const t of targetsRes.value.items) {
            next.push({
              id: `sys-${t.id}`,
              group: 'Services',
              label: t.name,
              meta: t.namespace,
              icon: 'server',
              href: `/targets/detail/?id=${encodeURIComponent(t.id)}`,
            });
          }
        }
        if (runsRes.status === 'fulfilled') {
          for (const r of runsRes.value.items) {
            next.push({
              id: `run-${r.id}`,
              group: 'Recent runs',
              label: r.displayName ?? r.scriptName ?? 'Unnamed run',
              meta: r.targetName ?? undefined,
              icon: 'activity',
              href: `/experiments/monitor/?run=${encodeURIComponent(r.id)}`,
            });
          }
        }
        if (scriptsRes.status === 'fulfilled') {
          for (const s of scriptsRes.value.items) {
            next.push({
              id: `scr-${s.id}`,
              group: 'Scripts',
              label: s.name,
              icon: 'scenarios',
              href: `/scenarios/editor/?id=${encodeURIComponent(s.id)}`,
            });
          }
        }
        setDynamicItems(next);
        setLoadingResources(false);
      });
      return () => { active = false; controller.abort(); };
    } else if (el.open) {
      el.close();
    }
  }, [open]);

  const workspaceItems: CommandItem[] = useMemo(() => [
    {
      id: 'ws-theme',
      group: 'Workspace',
      label: theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode',
      icon: theme === 'dark' ? 'sun' : 'moon',
      action: () => { toggleTheme(); onClose(); },
    },
    {
      id: 'ws-compact',
      group: 'Workspace',
      label: compact ? 'Disable compact layout' : 'Enable compact layout',
      icon: 'sliders',
      action: () => { applyCompactLayout(!compact); onClose(); },
    },
  ], [theme, compact, onClose]);

  const allItems = useMemo(() => [...staticNav, ...dynamicItems, ...workspaceItems], [dynamicItems, workspaceItems]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allItems;
    return allItems.filter(item =>
      `${item.group} ${item.label} ${item.meta ?? ''}`.toLowerCase().includes(q)
    );
  }, [allItems, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const activeItem = filtered[selectedIndex] ?? filtered[0];
  const activeOptionId = activeItem ? `cmd-opt-${activeItem.id}` : undefined;

  useEffect(() => {
    if (!open || !activeOptionId) return;
    const node = resultsRef.current?.querySelector<HTMLElement>(`#${CSS.escape(activeOptionId)}`);
    node?.scrollIntoView({ block: 'nearest' });
  }, [open, activeOptionId]);

  function execute(item: CommandItem) {
    onClose();
    if (item.action) {
      item.action();
    } else if (item.href && confirmLeave()) {
      router.push(item.href);
    }
  }

  function handleKeyDown(event: React.KeyboardEvent) {
    if (!filtered.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setSelectedIndex(i => (i + 1) % filtered.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setSelectedIndex(i => (i - 1 + filtered.length) % filtered.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = filtered[selectedIndex] ?? filtered[0];
      if (target) execute(target);
    }
  }

  const grouped = useMemo(() => {
    const map = new Map<CommandItem['group'], { item: CommandItem; flatIndex: number }[]>();
    filtered.forEach((item, flatIndex) => {
      const list = map.get(item.group) ?? [];
      list.push({ item, flatIndex });
      map.set(item.group, list);
    });
    return Array.from(map.entries());
  }, [filtered]);

  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-label="Search"
      onClose={onClose}
      onClick={event => {
        if (event.target === dialog.current) onClose();
      }}
      onKeyDown={handleKeyDown}
    >
      <div className={styles.searchHeader}>
        <Icon name="search" width={16} height={16} className={styles.searchIcon} />
        <input
          ref={input}
          type="search"
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-controls="command-palette-results"
          aria-activedescendant={activeOptionId}
          className={styles.input}
          placeholder="Search"
          aria-label="Search"
          value={query}
          onChange={event => setQuery(event.target.value)}
        />
        {loadingResources && <span className={styles.syncing} role="status">Loading</span>}
        <button
          type="button"
          className={styles.closeButton}
          aria-label="Close search"
          onClick={onClose}
        >
          <Icon name="close" width={15} height={15} />
        </button>
      </div>

      <div id="command-palette-results" ref={resultsRef} className={styles.results} role="listbox" aria-label="Results" aria-busy={loadingResources}>
        {grouped.length === 0 ? (
          <div className={styles.empty}>
            <p>No results for “{query}”.</p>
          </div>
        ) : (
          grouped.map(([group, entries]) => (
            <div key={group} className={styles.group}>
              <div className={styles.groupLabel}>{group}</div>
              {entries.map(({ item, flatIndex }) => (
                <button
                  key={item.id}
                  id={`cmd-opt-${item.id}`}
                  type="button"
                  role="option"
                  aria-selected={flatIndex === selectedIndex}
                  className={styles.option}
                  data-selected={flatIndex === selectedIndex}
                  onMouseEnter={() => setSelectedIndex(flatIndex)}
                  onClick={() => execute(item)}
                >
                  <span className={styles.optionIcon}><Icon name={item.icon} width={16} height={16} /></span>
                  <span className={styles.optionText}>
                    <strong>{item.label}</strong>
                    {item.meta && <small>{item.meta}</small>}
                  </span>
                  <span className={styles.optionHint}><Icon name="arrow" width={13} height={13} /></span>
                </button>
              ))}
            </div>
          ))
        )}
      </div>
    </dialog>
  );
}
