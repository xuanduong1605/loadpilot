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
    setOpen(!open);
  }, [onFullAssistantPage, open, setOpen]);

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
    setPageBridge(bridge);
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

export function useAssistantPageBridge(bridge: AssistantPageBridge | null) {
  const { registerPageBridge } = useAssistantDock();

  useEffect(() => {
    registerPageBridge(bridge);
  }, [bridge, registerPageBridge]);

  useEffect(() => {
    return () => {
      registerPageBridge(null);
    };
  }, [registerPageBridge]);
}
