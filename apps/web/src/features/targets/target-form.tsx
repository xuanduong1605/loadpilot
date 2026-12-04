'use client';

import { useState, type FormEvent } from 'react';
import { Button, Notice, TextField } from '../../components/form-controls';
import { mutate } from '../../lib/api';
import type { Target, TargetInput } from './types';
import styles from './targets.module.css';

export function TargetForm({ target, onSaved, onCancel }: { target: Target; onSaved: (target: Target) => void; onCancel: () => void }) {
  const [values, setValues] = useState<TargetInput>({
    name: target.name,
    baseUrl: target.baseUrl,
    environment: target.environment,
    namespace: target.namespace,
    deployment: target.deployment,
    container: target.container,
    credentialRef: target.credentialRef ?? '',
    monitoringRef: target.monitoringRef ?? '',
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  const field = (key: keyof TargetInput) => ({
    value: values[key] ?? '',
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => setValues(previous => ({ ...previous, [key]: event.target.value })),
  });

  async function save(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError('');
    try {
      const saved = await mutate<Target>(`/api/targets/${target.id}`, 'PUT', { ...values, revision: target.revision });
      onSaved(saved);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Cannot save this service.');
    } finally {
      setPending(false);
    }
  }

  return (
    <form className={`${styles.form} ${styles.panel}`} onSubmit={save} aria-busy={pending}>
      {error && <Notice title="Service was not saved" tone="error">{error}</Notice>}
      <fieldset className={styles.fields} disabled={pending}>
        <legend>Edit service</legend>
        <TextField id="target-name" label="Service name" required maxLength={100} {...field('name')} />
        <TextField id="target-namespace" label="Project namespace" required maxLength={63} pattern={'[a-z0-9]([a-z0-9\\-]*[a-z0-9])?'} {...field('namespace')} />
        <div className={styles.wide}><TextField id="target-url" label="API base URL" type="url" required maxLength={2048} placeholder="https://api.example.com" {...field('baseUrl')} /></div>
        <TextField id="target-deployment" label="Deployment" required maxLength={253} {...field('deployment')} />
        <TextField id="target-container" label="Container" required maxLength={63} pattern={'[a-z0-9]([a-z0-9\\-]*[a-z0-9])?'} {...field('container')} />
        <div className={styles.wide}>
          <label className={styles.confirm}>
            <input
              type="checkbox"
              checked={values.environment === 'PRODUCTION'}
              onChange={event => setValues(previous => ({ ...previous, environment: event.target.checked ? 'PRODUCTION' : 'STAGING' }))}
            />
            <span>Production safety lock</span>
          </label>
        </div>
      </fieldset>
      <div className={styles.actions}>
        <Button type="submit" busy={pending}>Save changes</Button>
        <Button variant="secondary" disabled={pending} onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}
