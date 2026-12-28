'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './icon';
import styles from './help-tip.module.css';

/** Secondary explanation behind a small help button. It opens on hover, focus and tap. */
export function HelpTip({ id, label, children }: { id?: string; label: string; children: ReactNode }) {
  const button = useRef<HTMLButtonElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const el = tip.current;
    const anchor = button.current;
    if (!open || !el || !anchor) return;
    // The top layer keeps the text clear of scrolling panels and dialogs.
    el.showPopover?.();
    const box = anchor.getBoundingClientRect();
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    const above = box.bottom + 6 + height > window.innerHeight && box.top - 6 - height >= 0;
    el.style.left = `${Math.max(8, Math.min(box.left + box.width / 2 - width / 2, window.innerWidth - width - 8))}px`;
    el.style.top = `${above ? box.top - 6 - height : box.bottom + 6}px`;
    const close = () => setOpen(false);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
      if (el.isConnected) el.hidePopover?.();
    };
  }, [open]);

  return (
    <span className={styles.wrap} onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button
        ref={button}
        type="button"
        className={styles.trigger}
        aria-label={`Help: ${label}`}
        aria-describedby={id}
        aria-expanded={open}
        onClick={event => { event.preventDefault(); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={event => {
          if (event.key === 'Escape' && open) { event.stopPropagation(); setOpen(false); }
        }}
      >
        <Icon name="help" width={14} height={14} />
      </button>
      <span ref={tip} id={id} role="tooltip" popover="manual" className={styles.tip}>{children}</span>
    </span>
  );
}
