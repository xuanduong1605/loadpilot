'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { Button } from '../../components/form-controls';
import runStyles from './run-monitor.module.css';

/** Inline confirmation for stopping live work. Takes focus on open and hands it back on close. */
export function StopConfirm({ id, title, children, busy, onCancel, onConfirm }: {
  id: string;
  title: string;
  children: ReactNode;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancel.current?.focus();
    return () => {
      // Only recover focus that closing this panel dropped; never pull it from where the user went.
      if (document.activeElement && document.activeElement !== document.body) return;
      const usable = opener?.isConnected && !opener.matches(':disabled');
      (usable ? opener : document.getElementById('main-content'))?.focus();
    };
  }, []);

  return (
    <section
      id={id}
      className={runStyles.stopConfirm}
      role="group"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-detail`}
      onKeyDown={event => {
        if (event.key !== 'Escape' || busy) return;
        event.stopPropagation();
        onCancel();
      }}
    >
      <div>
        <h2 id={`${id}-title`}>{title}</h2>
        <p id={`${id}-detail`}>{children}</p>
      </div>
      <div className={runStyles.stopActions}>
        <Button ref={cancel} variant="secondary" disabled={busy} onClick={onCancel}>Keep running</Button>
        <Button variant="danger" busy={busy} onClick={onConfirm}>Confirm stop</Button>
      </div>
    </section>
  );
}
