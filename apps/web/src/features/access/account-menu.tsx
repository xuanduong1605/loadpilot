'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from '../../components/icon';
import styles from './session.module.css';

export function AccountMenu({ username, leaving, onLogout }: { username: string; leaving: boolean; onLogout: () => void }) {
  const [open, setOpen] = useState(false);

  const account = useRef<HTMLDivElement>(null);
  const avatar = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const firstFocus = useRef<'first' | 'last'>('first');

  useEffect(() => {
    if (!open) return;
    const items = menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
    items?.[firstFocus.current === 'last' ? items.length - 1 : 0]?.focus();
    const dismiss = (event: PointerEvent) => {
      if (!account.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  function close(restoreFocus = false) {
    setOpen(false);
    if (restoreFocus) avatar.current?.focus();
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') { event.preventDefault(); close(true); return; }
    if (event.key === 'Tab') { close(true); return; }
    const items = Array.from(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    if (!items.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }

  return (
    <div className={styles.account} ref={account}>
      <button
        ref={avatar}
        className={styles.avatar}
        type="button"
        aria-label={`Account menu for ${username}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? 'account-menu' : undefined}
        disabled={leaving}
        aria-busy={leaving}
        onClick={() => { firstFocus.current = 'first'; setOpen(value => !value); }}
        onKeyDown={event => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            firstFocus.current = event.key === 'ArrowUp' ? 'last' : 'first';
            setOpen(true);
          }
        }}
      >
        <span aria-hidden="true">{Array.from(username)[0]?.toUpperCase()}</span>
      </button>

      {open && (
        <div ref={menu} id="account-menu" role="menu" aria-label="Account" className={styles.accountMenu} onKeyDown={navigate}>
          <div className={styles.menuIdentity} role="presentation">{username}</div>
          <Link role="menuitem" tabIndex={-1} href="/settings/" className={styles.menuItem} onClick={() => close()}>
            <Icon name="settings" width={16} height={16} />Settings
          </Link>
          <div role="separator" className={styles.menuSeparator} />
          <button
            role="menuitem"
            tabIndex={-1}
            type="button"
            className={`${styles.menuItem} ${styles.signOut}`}
            onClick={() => { close(); onLogout(); }}
          >
            <Icon name="logout" width={16} height={16} />Sign out
          </button>
        </div>
      )}
    </div>
  );
}
