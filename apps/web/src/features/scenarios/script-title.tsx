'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import { mutate } from '../../lib/api';
import styles from './scenarios.module.css';

/** Renaming changes only the name: versions, approvals and saved experiments stay as they are. */
export function ScriptTitle({ scenarioId, name, disabled, onRenamed }: {
  scenarioId: string; name: string; disabled: boolean; onRenamed: (name: string) => void;
}) {
  const [value, setValue] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const editing = value !== undefined;
  const wasEditing = useRef(false);

  useEffect(() => {
    if (editing) input.current?.select();
    else if (wasEditing.current) button.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  function close() { setValue(undefined); setError(''); }

  async function rename(event: FormEvent) {
    event.preventDefault();
    const next = value?.trim();
    if (!next || busy) return;
    if (next === name) { close(); return; }
    setBusy(true); setError('');
    try {
      const saved = await mutate<{ name: string }>(`/api/scenarios/${scenarioId}/name`, 'PUT', { name: next });
      onRenamed(saved.name);
      close();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Cannot rename this script.');
    } finally { setBusy(false); }
  }

  if (!editing) return (
    <div className={styles.titleRow}>
      <h1>{name}</h1>
      <button ref={button} type="button" className={styles.closeTray} aria-label="Rename script" title="Rename script" disabled={disabled}
        onClick={() => setValue(name)}>
        <Icon name="pencil" width={14} height={14} />
      </button>
    </div>
  );
  return (
    <form className={styles.renameForm} onSubmit={rename} onKeyDown={event => { if (event.key === 'Escape' && !busy) { event.stopPropagation(); close(); } }}>
      <h1 className={styles.srOnly}>{name}</h1>
      <input ref={input} className={styles.nameInput} aria-label="Script name" value={value} required maxLength={120} readOnly={busy}
        aria-invalid={error ? true : undefined} aria-describedby={error ? 'rename-error' : undefined}
        onChange={event => setValue(event.target.value)} />
      <Button className={styles.compactButton} type="submit" busy={busy} disabled={!value.trim()}>Rename</Button>
      <Button className={styles.compactButton} variant="secondary" disabled={busy} onClick={close}>Cancel</Button>
      {error && <span id="rename-error" className={styles.renameError} role="alert">{error}</span>}
    </form>
  );
}
