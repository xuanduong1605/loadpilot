import { useEffect } from 'react';

let pending = '';

/** Ask before a scripted navigation. Links, Back and tab close are covered by useUnsavedChanges. */
export function confirmLeave(): boolean {
  return !pending || window.confirm(pending);
}

type TraverseEvent = Event & { navigationType?: string };

export function useUnsavedChanges(dirty: boolean, message: string) {
  useEffect(() => {
    if (!dirty) return;
    pending = message;
    const onBeforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    const onClick = (event: MouseEvent) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
      if (!link || link.hasAttribute('download') || (link.target && link.target !== '_self') || link.origin !== window.location.origin) return;
      if (confirmLeave()) return;
      event.preventDefault();
      event.stopPropagation();
    };
    // Back and Forward can only be cancelled through the Navigation API, where the browser has it.
    const navigation = (window as unknown as { navigation?: EventTarget }).navigation;
    const onNavigate = (event: TraverseEvent) => {
      if (event.navigationType === 'traverse' && event.cancelable && !confirmLeave()) event.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('click', onClick, true);
    navigation?.addEventListener('navigate', onNavigate);
    return () => {
      pending = '';
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('click', onClick, true);
      navigation?.removeEventListener('navigate', onNavigate);
    };
  }, [dirty, message]);
}
