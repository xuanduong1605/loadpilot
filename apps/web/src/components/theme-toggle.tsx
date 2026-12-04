'use client';

import { useSyncExternalStore } from 'react';
import { getStoredTheme, subscribeTheme, toggleTheme } from '../lib/theme';
import { Icon } from './icon';

export function ThemeToggle({ className }: { className?: string }) {
  const theme = useSyncExternalStore(subscribeTheme, getStoredTheme, () => 'dark' as const);
  return (
    <button
      type="button"
      className={className}
      aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
      title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
      onClick={() => toggleTheme()}
    >
      <Icon name={theme === 'dark' ? 'sun' : 'moon'} width={17} height={17} />
    </button>
  );
}
