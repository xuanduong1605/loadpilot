'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AssistantDockProvider, useAssistantDock } from './assistant-dock';
import { BrandLink } from './brand-link';
import { Icon, type IconName } from './icon';
import { SystemScopeProvider, useSystemScope } from './system-scope';
import { ThemeToggle } from './theme-toggle';
import styles from './workspace.module.css';

const AssistantDockPanel = dynamic(
  () => import('./assistant-dock-panel').then(mod => mod.AssistantDockPanel),
  { ssr: false },
);
const CommandPalette = dynamic(
  () => import('./command-palette').then(mod => mod.CommandPalette),
  { ssr: false },
);

type Destination = { href: string; label: string; icon: IconName };
type NavGroup = { heading: string; items: Destination[] };

const navGroups: NavGroup[] = [
  {
    heading: 'Workspace',
    items: [
      { href: '/', label: 'Dashboard', icon: 'grid' },
      { href: '/targets/', label: 'Services', icon: 'server' },
    ],
  },
  {
    heading: 'Testing',
    items: [
      { href: '/scenarios/', label: 'Scripts', icon: 'scenarios' },
      { href: '/experiments/', label: 'Experiments', icon: 'experiments' },
      { href: '/comparisons/', label: 'Compare & Export', icon: 'compare' },
    ],
  },
  {
    heading: 'Tools',
    items: [
      { href: '/assistant/', label: 'Assistant', icon: 'message' },
      { href: '/settings/', label: 'Settings', icon: 'settings' },
    ],
  },
];

const wideScreen = '(min-width: 1000px)';
function subscribeToScreen(callback: () => void) {
  const media = window.matchMedia(wideScreen);
  media.addEventListener('change', callback);
  return () => media.removeEventListener('change', callback);
}

function NavigationCollapseObserver({ onNavigated }: { onNavigated: () => void }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const navigationKey = [
    pathname,
    searchParams.get('id') ?? '',
    searchParams.get('run') ?? '',
    searchParams.get('snapshot') ?? '',
  ].join('|');
  const previousKey = useRef(navigationKey);

  useEffect(() => {
    if (previousKey.current === navigationKey) return;
    previousKey.current = navigationKey;
    onNavigated();
  }, [navigationKey, onNavigated]);

  return null;
}

function WorkspaceShellInner({ children, account }: { children: React.ReactNode; account?: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const wide = useSyncExternalStore(subscribeToScreen, () => window.matchMedia(wideScreen).matches, () => true);
  const {
    systems,
    projects,
    selectedProjectNamespace,
    selectedProject,
    setSelectedProjectNamespace,
  } = useSystemScope();
  const [preference, setPreference] = useState<boolean>();
  const [assistantPreference, setAssistantPreference] = useState<boolean>();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const dock = useAssistantDock();
  const { toggle: toggleDock } = dock;
  // A page tool such as Draft with AI has its own button, so only chat lights up the Assistant toggle.
  const chatOpen = dock.visible && !(dock.mode === 'page' && dock.pageBridge);
  const onAssistantPage = pathname === '/assistant' || pathname.startsWith('/assistant/');
  // Assistant has its own thread list, so the sidebar starts collapsed there and returns to the user's choice elsewhere.
  const expanded = onAssistantPage ? assistantPreference ?? false : preference ?? wide;
  const setExpanded = onAssistantPage ? setAssistantPreference : setPreference;
  const onProjectsPage = pathname === '/projects' || pathname.startsWith('/projects/');
  const toggle = useRef<HTMLButtonElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const pickerTriggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen(value => !value);
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'i') {
        event.preventDefault();
        toggleDock();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleDock]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPickerOpen(false);
        pickerTriggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [pickerOpen]);

  useEffect(() => {
    if (!onAssistantPage) setAssistantPreference(undefined);
  }, [onAssistantPage]);

  const wideRef = useRef(wide);
  wideRef.current = wide;

  const collapseSidebar = useCallback(() => {
    if (wideRef.current) return;
    setPreference(false);
    setAssistantPreference(undefined);
  }, []);

  function handleNavigate() {
    if (!wide) setExpanded(false);
  }

  function renderLink({ href, label, icon }: Destination) {
    const active = href === '/' ? pathname === '/' : pathname.startsWith(href);
    return (
      <Link
        key={href}
        href={href}
        prefetch={false}
        aria-label={label}
        title={expanded ? undefined : label}
        aria-current={active ? 'page' : undefined}
        onNavigate={handleNavigate}
      >
        <Icon name={icon} width={17} height={17} />
        <span>{label}</span>
      </Link>
    );
  }

  const activeLabel = selectedProject
    ? selectedProject.name
    : projects.length > 0
      ? 'All projects'
      : 'No projects';

  return (
    <div
      className={styles.workspace}
      data-navigation={!onAssistantPage && preference === undefined ? 'auto' : expanded ? 'expanded' : 'collapsed'}
    >
      <a className="skip-link" href="#main-content">Skip to content</a>

      <header className={styles.topbar}>
        <div className={styles.topLeft}>
          <button
            ref={toggle}
            type="button"
            className={styles.toggle}
            aria-label={expanded ? 'Collapse sidebar' : 'Expand sidebar'}
            title={expanded ? 'Collapse sidebar' : 'Expand sidebar'}
            aria-expanded={expanded}
            aria-controls="workspace-navigation"
            onClick={() => setExpanded(!expanded)}
          >
            <Icon name="menu" width={18} height={18} />
          </button>
          <BrandLink />
          <span className={styles.topDivider} aria-hidden="true" />
          <div className={styles.systemPicker} ref={pickerRef}>
            <button
              ref={pickerTriggerRef}
              type="button"
              className={styles.systemTrigger}
              aria-haspopup="listbox"
              aria-expanded={pickerOpen}
              aria-label="Select active project"
              title="Switch or manage projects"
              data-active={onProjectsPage ? 'true' : undefined}
              onClick={() => setPickerOpen(open => !open)}
            >
              <Icon name="layers" width={14} height={14} />
              <span className={styles.systemTriggerLabel}>{activeLabel}</span>
              <Icon
                name="chevron"
                width={13}
                height={13}
                className={pickerOpen ? `${styles.pickerChevron} ${styles.pickerChevronOpen}` : styles.pickerChevron}
              />
            </button>

            {pickerOpen && (
              <div className={styles.systemMenu} aria-label="Projects">
                <div className={styles.systemMenuList} role="listbox" aria-label="Projects">
                  {projects.map(project => {
                    const selected = selectedProjectNamespace === project.namespace;
                    const count = project.services.length;
                    return (
                      <button
                        key={project.namespace}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className={styles.systemOption}
                        data-selected={selected ? 'true' : undefined}
                        onClick={() => {
                          setSelectedProjectNamespace(project.namespace);
                          setPickerOpen(false);
                          if (pathname.startsWith('/targets/detail')) {
                            const firstService = project.services[0];
                            router.push(firstService ? `/targets/detail/?id=${encodeURIComponent(firstService.id)}` : '/targets/');
                          }
                        }}
                      >
                        <span className={styles.systemOptionText}>
                          <strong>{project.name}</strong>
                          <small>
                            {count} {count === 1 ? 'service' : 'services'}
                            {project.name !== project.namespace ? ` · ${project.namespace}` : ''}
                            {project.productionLocked ? ' · Production lock' : ''}
                          </small>
                        </span>
                        {selected && <Icon name="check" width={14} height={14} className={styles.systemCheck} />}
                      </button>
                    );
                  })}
                  {projects.length > 1 && (
                    <button
                      type="button"
                      role="option"
                      aria-selected={selectedProjectNamespace === 'all'}
                      className={styles.systemOption}
                      data-selected={selectedProjectNamespace === 'all' ? 'true' : undefined}
                      onClick={() => {
                        setSelectedProjectNamespace('all');
                        setPickerOpen(false);
                        if (pathname.startsWith('/targets/detail')) {
                          router.push('/targets/');
                        }
                      }}
                    >
                      <span className={styles.systemOptionText}>
                        <strong>All projects</strong>
                        <small>{systems.length} {systems.length === 1 ? 'service' : 'services'} total</small>
                      </span>
                      {selectedProjectNamespace === 'all' && <Icon name="check" width={14} height={14} className={styles.systemCheck} />}
                    </button>
                  )}
                  {projects.length === 0 && (
                    <div className={styles.systemEmpty}>No projects yet</div>
                  )}
                </div>
                <div className={styles.systemMenuFooter}>
                  <Link href="/projects/?new=1" onClick={() => setPickerOpen(false)}>
                    <Icon name="plus" width={13} height={13} />
                    <span>New project</span>
                  </Link>
                  <Link href="/projects/" onClick={() => setPickerOpen(false)}>
                    <span>Manage projects</span>
                  </Link>
                </div>
              </div>
            )}
          </div>
        </div>

        <button
          type="button"
          className={styles.searchTrigger}
          aria-label="Open command search (Ctrl+K)"
          onClick={() => setPaletteOpen(true)}
        >
          <Icon name="search" width={15} height={15} />
          <span className={styles.searchLabel}>Search resources, runs, pages…</span>
        </button>

        <div className={styles.accountArea}>
          {!onAssistantPage && (
            <button
              id="assistant-dock-toggle"
              type="button"
              className={styles.assistantToggle}
              aria-label={chatOpen ? 'Close AI Assistant side panel' : 'Open AI Assistant side panel'}
              aria-pressed={chatOpen}
              aria-controls={dock.visible ? 'assistant-dock-panel' : undefined}
              title="Toggle AI Assistant (Ctrl+I)"
              onClick={() => { if (dock.visible && !chatOpen) dock.setMode('chat'); else dock.toggle(); }}
            >
              <Icon name="panelRight" width={15} height={15} />
              <span className={styles.assistantToggleLabel}>Assistant</span>
            </button>
          )}
          <ThemeToggle className={styles.themeToggle} />
          {account}
        </div>
      </header>

      <div
        className={styles.body}
        data-dock={dock.visible ? 'open' : 'closed'}
        style={dock.visible ? ({ '--dock-width': `${dock.width}px` } as React.CSSProperties) : undefined}
      >
        {!wide && expanded && (
          <div className={styles.scrim} aria-hidden="true" onClick={() => setExpanded(false)} />
        )}
        <aside
          className={styles.sidebar}
          onKeyDown={event => {
            if (event.key === 'Escape' && expanded) {
              setExpanded(false);
              toggle.current?.focus();
            }
          }}
        >
          <div className={styles.sidebarControls}>
            <nav id="workspace-navigation" aria-label="Workspace">
              {navGroups.map((group, index) => (
                <div key={group.heading} className={styles.navSection}>
                  {index > 0 && <div className={styles.navDivider} role="separator" />}
                  <div className={styles.navHeading}>{group.heading}</div>
                  <div className={styles.navGroup}>{group.items.map(renderLink)}</div>
                </div>
              ))}
            </nav>
          </div>
        </aside>
        <main id="main-content" className={styles.content} tabIndex={-1}>{children}</main>
        {dock.visible && <AssistantDockPanel />}
      </div>

      <Suspense fallback={null}>
        <NavigationCollapseObserver onNavigated={collapseSidebar} />
      </Suspense>
      {paletteOpen && <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />}
    </div>
  );
}

export function WorkspaceShell({ children, account }: { children: React.ReactNode; account?: React.ReactNode }) {
  return (
    <SystemScopeProvider>
      <AssistantDockProvider>
        <WorkspaceShellInner account={account}>{children}</WorkspaceShellInner>
      </AssistantDockProvider>
    </SystemScopeProvider>
  );
}
