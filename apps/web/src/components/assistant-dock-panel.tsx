'use client';

import dynamic from 'next/dynamic';
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { AssistantChat } from '../features/ai-assistant/assistant-chat';
import { ThreadTitle } from '../features/ai-assistant/thread-title';
import {
  formatRelativeAge,
  type Capabilities,
  type Conversation,
  type History,
  type Summary,
} from '../features/ai-assistant/assistant-data';
import { api } from '../lib/api';
import { MAX_DOCK_WIDTH, MIN_DOCK_WIDTH, useAssistantDock } from './assistant-dock';
import { Icon } from './icon';
import styles from './assistant-dock.module.css';

const SettingsAssistant = dynamic(
  () => import('../features/experiments/settings-assistant').then(mod => mod.SettingsAssistant),
  { ssr: false },
);
const ScriptDraftAssistant = dynamic(
  () => import('../features/scenarios/script-draft-assistant').then(mod => mod.ScriptDraftAssistant),
  { ssr: false },
);

const THREAD_PAGE_SIZE = 20;

export function AssistantDockPanel() {
  const {
    visible,
    width,
    chatId,
    initialConversation,
    mode,
    prompt,
    promptVersion,
    pageBridge,
    setWidth,
    setChatId,
    setMode,
    startNewThread,
    openFullPage,
    close,
    consumeSkipFocusRestore,
    consumeOpenedByUser,
    consumeOpenerElement,
    clearInitialConversation,
    setDraft,
  } = useAssistantDock();

  const [capabilities, setCapabilities] = useState<Capabilities>();
  const [recent, setRecent] = useState<Conversation>();
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [threads, setThreads] = useState<Summary[]>([]);
  const [threadsOffset, setThreadsOffset] = useState(0);
  const [threadsHasMore, setThreadsHasMore] = useState(false);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [threadsError, setThreadsError] = useState('');
  const [threadsRetry, setThreadsRetry] = useState(0);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [isOverlay, setIsOverlay] = useState(false);
  const threadsMenuRef = useRef<HTMLDivElement>(null);
  const threadsBtnRef = useRef<HTMLButtonElement>(null);
  const threadsPopupRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const threadsOpenRef = useRef(false);
  threadsOpenRef.current = threadsOpen;
  const didMountRef = useRef(false);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    resizeCleanupRef.current?.();
    resizeCleanupRef.current = null;
  }, []);

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 999px)');
    const sync = () => setIsOverlay(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  // Keyboard & focus management: modal trap on overlay (<= 999px), immediate focus + Escape + focus return on desktop too
  useEffect(() => {
    const mounted = didMountRef.current;
    didMountRef.current = true;
    if (!visible) return;

    const explicitOpen = consumeOpenedByUser();
    const providedOpener = consumeOpenerElement();
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const fallbackEl = activeEl && activeEl !== document.body && !dockRef.current?.contains(activeEl)
      ? activeEl
      : document.getElementById('assistant-dock-toggle');
    const capturedOpener = providedOpener && !dockRef.current?.contains(providedOpener)
      ? providedOpener
      : fallbackEl;
    openerRef.current = capturedOpener;

    const backgroundNodes: HTMLElement[] = [];
    if (isOverlay) {
      const main = document.getElementById('main-content');
      const nav = document.getElementById('workspace-navigation')?.closest('aside');
      if (main instanceof HTMLElement) backgroundNodes.push(main);
      if (nav instanceof HTMLElement) backgroundNodes.push(nav);
      for (const node of backgroundNodes) {
        node.setAttribute('inert', '');
        node.setAttribute('aria-hidden', 'true');
      }
    }

    const shouldMoveFocus = isOverlay || explicitOpen || mounted;
    const focusTimer = shouldMoveFocus
      ? window.requestAnimationFrame(() => {
          const target = dockRef.current?.querySelector<HTMLElement>('textarea:not([disabled]), input:not([disabled])')
            ?? dockRef.current?.querySelector<HTMLElement>('button:not([disabled])')
            ?? closeBtnRef.current;
          target?.focus({ preventScroll: true });
        })
      : 0;

    const restoreOpenerFocus = () => {
      if (consumeSkipFocusRestore()) return;
      const candidate = openerRef.current ?? capturedOpener;
      const target = candidate && document.contains(candidate) && !(candidate as HTMLButtonElement).disabled
        ? candidate
        : document.getElementById('assistant-dock-toggle');
      target?.focus({ preventScroll: true });
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (threadsOpenRef.current) {
          event.preventDefault();
          setThreadsOpen(false);
          threadsBtnRef.current?.focus({ preventScroll: true });
          return;
        }
        if (!isOverlay) {
          const externalModal = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]'))
            .some(el => !dockRef.current?.contains(el));
          if (externalModal) return;
          const active = document.activeElement;
          const focusInDock = Boolean(dockRef.current && active && dockRef.current.contains(active));
          const focusOnToggle = active?.id === 'assistant-dock-toggle';
          if (!focusInDock && !focusOnToggle) return;
        }
        event.preventDefault();
        close();
        if (!isOverlay) {
          window.requestAnimationFrame(restoreOpenerFocus);
        }
        return;
      }
      if (!isOverlay || event.key !== 'Tab' || !dockRef.current) return;
      const focusable = Array.from(
        dockRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(el => el.offsetParent !== null);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey) {
        if (document.activeElement === first || !dockRef.current.contains(document.activeElement)) {
          event.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !dockRef.current.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      if (focusTimer) window.cancelAnimationFrame(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
      for (const node of backgroundNodes) {
        node.removeAttribute('inert');
        node.removeAttribute('aria-hidden');
      }
      if (isOverlay) {
        restoreOpenerFocus();
      }
      openerRef.current = null;
    };
  }, [visible, isOverlay, close, consumeSkipFocusRestore, consumeOpenedByUser, consumeOpenerElement]);

  useEffect(() => {
    if (!visible || capabilities) return;
    let active = true;
    const controller = new AbortController();
    void api<Capabilities>('/api/assistant/capabilities', { signal: controller.signal })
      .then(info => { if (active) setCapabilities(info); })
      .catch(() => {});
    return () => { active = false; controller.abort(); };
  }, [visible, capabilities]);

  useEffect(() => {
    if (!visible || !threadsOpen) return;
    let active = true;
    const controller = new AbortController();
    setThreadsLoading(true);
    setThreadsError('');
    void api<History>(`/api/assistant/conversations?offset=${threadsOffset}`, { signal: controller.signal })
      .then(page => {
        if (!active) return;
        setThreads(current => threadsOffset > 0
          ? [...current, ...page.items.filter(item => !current.some(existing => existing.id === item.id))]
          : page.items);
        setThreadsHasMore(page.hasMore);
      })
      .catch(reason => {
        if (active) setThreadsError(reason instanceof Error ? reason.message : 'Cannot load saved threads.');
      })
      .finally(() => { if (active) setThreadsLoading(false); });
    return () => { active = false; controller.abort(); };
  }, [visible, threadsOpen, threadsOffset, threadsRetry, historyVersion]);

  useEffect(() => {
    if (!threadsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (threadsMenuRef.current && !threadsMenuRef.current.contains(event.target as Node)) {
        setThreadsOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [threadsOpen]);

  useEffect(() => {
    if (!threadsOpen || threadsLoading || threadsOffset > 0) return;
    const firstItem = threadsPopupRef.current?.querySelector<HTMLElement>('[role="menuitem"]');
    firstItem?.focus({ preventScroll: true });
  }, [threadsOpen, threadsLoading, threadsOffset]);

  if (!visible) return null;

  function closeWithFocusRestore() {
    const candidate = openerRef.current;
    close();
    if (!isOverlay) {
      window.requestAnimationFrame(() => {
        const target = candidate && document.contains(candidate) && !(candidate as HTMLButtonElement).disabled
          ? candidate
          : document.getElementById('assistant-dock-toggle');
        target?.focus({ preventScroll: true });
      });
    }
  }

  function toggleThreadsMenu() {
    setThreadsOpen(open => {
      const next = !open;
      if (next) {
        setThreadsOffset(0);
        setThreadsError('');
      }
      return next;
    });
  }

  function handleMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const items = Array.from(threadsPopupRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    if (items.length === 0) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(currentIndex + 1 + items.length) % items.length].focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(currentIndex - 1 + items.length) % items.length].focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0].focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1].focus();
    }
  }

  function beginResize(event: React.PointerEvent<HTMLDivElement>) {
    event.preventDefault();
    resizeCleanupRef.current?.();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    try {
      handle.setPointerCapture(pointerId);
    } catch { /* Synthetic pointer events without an active pointer ID */ }
    const startX = event.clientX;
    const startWidth = width;
    setDragging(true);

    const onMove = (moveEvent: PointerEvent) => {
      const delta = startX - moveEvent.clientX;
      setWidth(Math.max(MIN_DOCK_WIDTH, Math.min(MAX_DOCK_WIDTH, startWidth + delta)));
    };
    const cleanup = () => {
      setDragging(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      window.removeEventListener('blur', cleanup);
      try {
        if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      } catch { /* Ignore release errors after unmount */ }
      if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null;
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
    window.addEventListener('blur', cleanup);
  }

  function handleResizeKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 40 : 16;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setWidth(Math.min(MAX_DOCK_WIDTH, width + step));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setWidth(Math.max(MIN_DOCK_WIDTH, width - step));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setWidth(MIN_DOCK_WIDTH);
    } else if (event.key === 'End') {
      event.preventDefault();
      setWidth(MAX_DOCK_WIDTH);
    }
  }

  function handleSaved(conversation: Conversation, first: boolean) {
    setHistoryVersion(v => v + 1);
    if (first) {
      setRecent(conversation);
      setChatId(conversation.summary.id);
    }
  }

  const activeMode = pageBridge && mode === 'page' ? 'page' : 'chat';
  const aiLive = capabilities?.providerAvailable !== false;
  const effectiveInitial = recent?.summary.id === chatId
    ? recent
    : initialConversation?.summary.id === chatId
      ? initialConversation
      : undefined;

  return (
    <>
      <div className={styles.mobileScrim} aria-hidden="true" onClick={() => close()} />
      <aside
        id="assistant-dock-panel"
        ref={dockRef}
        className={styles.dock}
        data-dragging={dragging || undefined}
        role={isOverlay ? 'dialog' : undefined}
        aria-modal={isOverlay ? true : undefined}
        aria-label={isOverlay ? 'AI Assistant' : 'AI Assistant side panel'}
      >
        <div
          className={styles.resizeHandle}
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize AI Assistant panel"
          aria-valuenow={Math.round(width)}
          aria-valuemin={MIN_DOCK_WIDTH}
          aria-valuemax={MAX_DOCK_WIDTH}
          aria-valuetext={`${Math.round(width)} pixels`}
          onPointerDown={beginResize}
          onKeyDown={handleResizeKeyDown}
        />

        <div className={styles.dockInner}>
          <header className={styles.header}>
            <div className={styles.headerLeft}>
              {pageBridge ? (
                <div className={styles.modeTabs} role="tablist" aria-label="Assistant mode">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeMode === 'chat'}
                    className={styles.modeTab}
                    onClick={() => setMode('chat')}
                  >
                    Chat
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeMode === 'page'}
                    className={styles.modeTab}
                    onClick={() => setMode('page')}
                  >
                    {pageBridge.title}
                  </button>
                </div>
              ) : (
                <span className={styles.title}>Assistant</span>
              )}
              {!aiLive && (
                <span
                  className={styles.offlineTag}
                  title="AI Assistant provider is currently offline. Built-in guidance remains available."
                >
                  Offline
                </span>
              )}
            </div>

            <div className={styles.headerActions}>
              {activeMode === 'chat' && (
                <>
                  <div className={styles.threadPicker} ref={threadsMenuRef}>
                    <button
                      ref={threadsBtnRef}
                      type="button"
                      className={styles.iconBtn}
                      aria-label="Saved threads"
                      aria-haspopup="menu"
                      aria-expanded={threadsOpen}
                      title="Saved threads"
                      onClick={toggleThreadsMenu}
                    >
                      <Icon name="clock" width={15} height={15} />
                    </button>
                    {threadsOpen && (
                      <div
                        ref={threadsPopupRef}
                        className={styles.threadMenu}
                        role="menu"
                        aria-label="Saved threads"
                        onKeyDown={handleMenuKeyDown}
                      >
                        {threadsError ? (
                          <div className={styles.threadError}>
                            <p role="alert">{threadsError}</p>
                            <button
                              type="button"
                              className={styles.threadActionBtn}
                              onClick={() => setThreadsRetry(v => v + 1)}
                            >
                              Retry
                            </button>
                          </div>
                        ) : threadsLoading && threads.length === 0 ? (
                          <p className={styles.threadEmpty} role="status">Loading…</p>
                        ) : threads.length === 0 ? (
                          <p className={styles.threadEmpty}>No saved threads yet.</p>
                        ) : (
                          <>
                            <ul>
                              {threads.map(item => (
                                <li key={item.id}>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    data-active={item.id === chatId || undefined}
                                    onClick={() => {
                                      setRecent(undefined);
                                      clearInitialConversation();
                                      setChatId(item.id);
                                      setThreadsOpen(false);
                                    }}
                                  >
                                    <ThreadTitle title={item.title} />
                                    <time dateTime={item.updatedAt}>{formatRelativeAge(item.updatedAt)}</time>
                                  </button>
                                </li>
                              ))}
                            </ul>
                            {threadsHasMore && (
                              <button
                                type="button"
                                className={styles.threadActionBtn}
                                disabled={threadsLoading}
                                onClick={() => setThreadsOffset(v => v + THREAD_PAGE_SIZE)}
                              >
                                {threadsLoading ? 'Loading…' : 'Show more'}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    className={styles.iconBtn}
                    aria-label="New thread"
                    title="New thread"
                    onClick={() => {
                      setRecent(undefined);
                      startNewThread();
                    }}
                  >
                    <Icon name="plus" width={15} height={15} />
                  </button>
                </>
              )}

              <button
                type="button"
                className={styles.iconBtn}
                disabled={activeMode === 'page'}
                aria-label="Open full-screen Assistant"
                title={activeMode === 'page' ? 'Switch to Chat to open full-screen Assistant' : 'Open full-screen Assistant'}
                onClick={openFullPage}
              >
                <Icon name="expand" width={14} height={14} />
              </button>

              <button
                ref={closeBtnRef}
                type="button"
                className={styles.iconBtn}
                aria-label="Close Assistant panel"
                title="Close (Ctrl+I)"
                onClick={closeWithFocusRestore}
              >
                <Icon name="close" width={15} height={15} />
              </button>
            </div>
          </header>

          <div className={styles.paneBody}>
            {pageBridge && activeMode === 'page' && (
              <div className={styles.pageToolScroll}>
                {pageBridge.kind === 'script' ? (
                  <ScriptDraftAssistant
                    readSource={pageBridge.readSource}
                    version={pageBridge.version}
                    disabled={pageBridge.disabled}
                    apply={pageBridge.apply}
                  />
                ) : (
                  <SettingsAssistant
                    read={pageBridge.read}
                    apply={pageBridge.apply}
                    labels={pageBridge.labels}
                    disabled={pageBridge.disabled}
                  />
                )}
              </div>
            )}
            <div className={styles.chatSlot} hidden={activeMode !== 'chat'}>
              <AssistantChat
                key={chatId ?? `dock-${prompt}-${promptVersion}`}
                id={chatId}
                initial={effectiveInitial}
                prompt={prompt}
                focusOnOpen={false}
                capabilities={capabilities}
                compact
                onSaved={handleSaved}
                onDraftChange={setDraft}
              />
            </div>
          </div>
        </div>
      </aside>
    </>
  );
}
