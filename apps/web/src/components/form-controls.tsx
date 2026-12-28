import type { ButtonHTMLAttributes, InputHTMLAttributes, Ref, SelectHTMLAttributes } from 'react';
import { HelpTip } from './help-tip';
import styles from './form-controls.module.css';

export function Button({ children, busy = false, disabled, type = 'button', className = '', variant = 'primary', ...props }:
  ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean; variant?: 'primary' | 'secondary' | 'danger'; ref?: Ref<HTMLButtonElement> }) {
  return (
    <button {...props} type={type} disabled={disabled || busy} aria-busy={busy} className={`${styles.button} ${variant === 'primary' ? '' : styles[variant]} ${className}`}>
      {busy && <span className={styles.spinner} aria-hidden="true" />}{children}
    </button>
  );
}

export function TextField({ id, label, error, hint, className = '', ...props }:
  InputHTMLAttributes<HTMLInputElement> & { id: string; label: string; error?: string; hint?: string }) {
  const description = [hint && `${id}-hint`, error && `${id}-error`, props['aria-describedby']].filter(Boolean).join(' ');
  return (
    <div className={styles.field}>
      <div className={styles.labelRow}>
        <label htmlFor={id}>{label}</label>
        {hint && <HelpTip id={`${id}-hint`} label={label}>{hint}</HelpTip>}
      </div>
      <input {...props} id={id} className={`${styles.input} ${className}`}
        aria-invalid={error ? true : props['aria-invalid']} aria-describedby={description || undefined} />
      {error && <span className={styles.error} id={`${id}-error`}>{error}</span>}
    </div>
  );
}

export function SelectField({ id, label, error, hint, children, ...props }:
  SelectHTMLAttributes<HTMLSelectElement> & { id: string; label: string; error?: string; hint?: string }) {
  return (
    <div className={styles.field}>
      <div className={styles.labelRow}>
        <label htmlFor={id}>{label}</label>
        {hint && <HelpTip id={`${id}-hint`} label={label}>{hint}</HelpTip>}
      </div>
      <select {...props} id={id} className={styles.input} aria-invalid={error ? true : undefined}
        aria-describedby={[hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ') || undefined}>
        {children}
      </select>
      {error && <span className={styles.error} id={`${id}-error`}>{error}</span>}
    </div>
  );
}

export function Notice({ id, title, children, tone = 'info' }: {
  id?: string;
  title: string;
  children: React.ReactNode;
  tone?: 'info' | 'warning' | 'error';
}) {
  const toneClass = tone === 'error'
    ? styles.noticeError
    : tone === 'warning'
      ? styles.noticeWarning
      : '';
  return (
    <div id={id} className={`${styles.notice} ${toneClass}`} role={tone === 'error' ? 'alert' : 'status'}>
      <strong className={styles.noticeTitle}>{title}</strong>
      <div className={styles.noticeBody}>{children}</div>
    </div>
  );
}
