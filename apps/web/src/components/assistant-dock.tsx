'use client';

import { usePathname, useRouter } from 'next/navigation';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { LoadProfile } from '../features/experiments/load-profile';
import type { SettingsChange, SettingsSnapshot } from '../features/experiments/settings-assistant';

type ScriptEditorBridge = {
  kind: 'script';
  title: string;
  readSource: () => string;
  version: string;
  disabled: boolean;
  apply: (source: string) => void;
};

type ExperimentSettingsBridge = {
  kind: 'settings';
  title: string;
  read: () => SettingsSnapshot;
  apply: (changes: SettingsChange[], profile?: LoadProfile) => void;
  labels: Readonly<Record<string, string>>;
  disabled: boolean;
};

type AssistantPageBridge = ScriptEditorBridge | ExperimentSettingsBridge;
type AssistantDockMode = 'chat' | 'page';

type OpenChatOptions = {
  chatId?: string | null;
  prompt?: string;
};

type AssistantDockContextValue = {
  open: boolean;
  visible: boolean;
  width: number;
  chatId: string | null;
  mode: AssistantDockMode;
  prompt: string;
  promptVersion: number;
  pageBridge: AssistantPageBridge | null;
  setOpen: (value: boolean) => void;
  toggle: () => void;
  close: (options?: { restoreFocus?: boolean }) => void;
  consumeSkipFocusRestore: () => boolean;
  setWidth: (width: number) => void;
  setChatId: (chatId: string | null) => void;
  setMode: (mode: AssistantDockMode) => void;
  openChat: (options?: OpenChatOptions) => void;
  openPageAction: () => void;
  startNewThread: () => void;
  openFullPage: () => void;
  registerPageBridge: (bridge: AssistantPageBridge | null) => void;
};

const OPEN_STORAGE_KEY = 'loadpilot:assistant-dock:open';
const WIDTH_STORAGE_KEY = 'loadpilot:assistant-dock:width';
const DEFAULT_WIDTH = 400;
export const MIN_DOCK_WIDTH = 320;
export const MAX_DOCK_WIDTH = 620;

const AssistantDockContext = createContext<AssistantDockContextValue | null>(null);

export function AssistantDockProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpenState] = useState(false);
  const [width, setWidthState] = useState(DEFAULT_WIDTH);
  const [chatId, setChatId] = useState<string | null>(null);
  const [mode, setMode] = useState<AssistantDockMode>('chat');
  const [prompt, setPrompt] = useState('');
  const [promptVersion, setPromptVersion] = useState(0);
  const [pageBridge, setPageBridge] = useState<AssistantPageBridge | null>(null);
  const skipFocusRestoreRef = useRef(false);

  // Hydrate persisted width & session open state after mount
  useEffect(() => {
    try {
      const savedOpen = sessionStorage.getItem(OPEN_STORAGE_KEY);
      if (savedOpen === '1') setOpenState(true);
      const savedWidth = Number(localStorage.getItem(WIDTH_STORAGE_KEY));
      if (Number.isFinite(savedWidth) && savedWidth >= MIN_DOCK_WIDTH && savedWidth <= MAX_DOCK_WIDTH) {
        setWidthState(savedWidth);
      }
    } catch { /* Storage unavailable */ }
  }, []);

  const setOpen = useCallback((value: boolean) => {
    setOpenState(value);
    try {
      sessionStorage.setItem(OPEN_STORAGE_KEY, value ? '1' : '0');
    } catch { /* ignore */ }
  }, []);

  const setWidth = useCallback((next: number) => {
    const clamped = Math.max(MIN_DOCK_WIDTH, Math.min(MAX_DOCK_WIDTH, Math.round(next)));
    setWidthState(clamped);
    try {
      localStorage.setItem(WIDTH_STORAGE_KEY, String(clamped));
    } catch { /* ignore */ }
  }, []);

  const onFullAssistantPage = pathname === '/assistant' || pathname.startsWith('/assistant/');
  const visible = open && !onFullAssistantPage;

  // Reset mode back to chat if current page has no live bridge
  useEffect(() => {
    if (!pageBridge && mode === 'page') setMode('chat');
  }, [pageBridge, mode]);

  const toggle = useCallback(() => {
    if (onFullAssistantPage) return;
    setOpenState(prev => {
      const next = !prev;
      try {
        sessionStorage.setItem(OPEN_STORAGE_KEY, next ? '1' : '0');
      } catch { /* ignore */ }
      return next;
    });
  }, [onFullAssistantPage]);

  const close = useCallback((options?: { restoreFocus?: boolean }) => {
    skipFocusRestoreRef.current = options?.restoreFocus === false;
    setOpen(false);
  }, [setOpen]);

  const consumeSkipFocusRestore = useCallback(() => {
    const skip = skipFocusRestoreRef.current;
    skipFocusRestoreRef.current = false;
    return skip;
  }, []);

  const openChat = useCallback((options?: OpenChatOptions) => {
    if (options && 'chatId' in options) setChatId(options.chatId ?? null);
    if (options?.prompt !== undefined) {
      setPrompt(options.prompt);
      setPromptVersion(v => v + 1);
    }
    setMode('chat');
    setOpen(true);
  }, [setOpen]);

  const openPageAction = useCallback(() => {
    setMode('page');
    setOpen(true);
  }, [setOpen]);

  const startNewThread = useCallback(() => {
    setChatId(null);
    setPrompt('');
    setPromptVersion(v => v + 1);
    setMode('chat');
  }, []);

  const openFullPage = useCallback(() => {
    const href = chatId ? `/assistant/?chat=${encodeURIComponent(chatId)}` : '/assistant/';
    setOpen(false);
    router.push(href);
  }, [chatId, router, setOpen]);

  const registerPageBridge = useCallback((bridge: AssistantPageBridge | null) => {
    setPageBridge(prev => (sameBridgeMetadata(prev, bridge) ? prev : bridge));
  }, []);

  const value = useMemo<AssistantDockContextValue>(() => ({
    open,
    visible,
    width,
    chatId,
    mode,
    prompt,
    promptVersion,
    pageBridge,
    setOpen,
    toggle,
    close,
    consumeSkipFocusRestore,
    setWidth,
    setChatId,
    setMode,
    openChat,
    openPageAction,
    startNewThread,
    openFullPage,
    registerPageBridge,
  }), [
    open, visible, width, chatId, mode, prompt, promptVersion, pageBridge,
    setOpen, toggle, close, consumeSkipFocusRestore, setWidth, openChat, openPageAction, startNewThread, openFullPage, registerPageBridge,
  ]);

  return (
    <AssistantDockContext.Provider value={value}>
      {children}
    </AssistantDockContext.Provider>
  );
}

export function useAssistantDock() {
  const ctx = useContext(AssistantDockContext);
  if (!ctx) throw new Error('useAssistantDock must be used within AssistantDockProvider');
  return ctx;
}

function sameBridgeMetadata(a: AssistantPageBridge | null, b: AssistantPageBridge | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind || a.title !== b.title || a.disabled !== b.disabled) return false;
  if (a.kind === 'script' && b.kind === 'script') {
    return a.version === b.version;
  }
  if (a.kind === 'settings' && b.kind === 'settings') {
    return a.labels === b.labels;
  }
  return false;
}

export function useAssistantPageBridge(bridge: AssistantPageBridge | null) {
  const { registerPageBridge } = useAssistantDock();
  const latestBridgeRef = useRef<AssistantPageBridge | null>(bridge);
  latestBridgeRef.current = bridge;

  const bridgeKind = bridge?.kind ?? null;
  const bridgeTitle = bridge?.title ?? '';
  const bridgeDisabled = bridge?.disabled ?? false;
  const scriptVersion = bridge?.kind === 'script' ? bridge.version : '';
  const settingsLabels = bridge?.kind === 'settings' ? bridge.labels : null;

  const stableBridge = useMemo<AssistantPageBridge | null>(() => {
    if (!bridgeKind) return null;
    if (bridgeKind === 'script') {
      return {
        kind: 'script',
        title: bridgeTitle,
        version: scriptVersion,
        disabled: bridgeDisabled,
        readSource: () => {
          const current = latestBridgeRef.current;
          return current?.kind === 'script' ? current.readSource() : '';
        },
        apply: (source: string) => {
          const current = latestBridgeRef.current;
          if (current?.kind === 'script') current.apply(source);
        },
      };
    }
    return {
      kind: 'settings',
      title: bridgeTitle,
      labels: settingsLabels ?? {},
      disabled: bridgeDisabled,
      read: () => {
        const current = latestBridgeRef.current;
        if (current?.kind !== 'settings') {
          throw new Error('Settings assistant bridge is no longer active.');
        }
        return current.read();
      },
      apply: (changes: SettingsChange[], profile?: LoadProfile) => {
        const current = latestBridgeRef.current;
        if (current?.kind === 'settings') current.apply(changes, profile);
      },
    };
  }, [bridgeKind, bridgeTitle, bridgeDisabled, scriptVersion, settingsLabels]);

  useEffect(() => {
    registerPageBridge(stableBridge);
  }, [stableBridge, registerPageBridge]);

  useEffect(() => {
    return () => {
      registerPageBridge(null);
    };
  }, [registerPageBridge]);
}
