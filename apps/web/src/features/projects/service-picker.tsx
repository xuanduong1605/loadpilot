'use client';

import { Button, SelectField, TextField } from '../../components/form-controls';
import type { DiscoveredDeployment } from '../targets/connection-types';
import type { SelectableService } from './service-selection';
import styles from './cluster-onboarding-wizard.module.css';

export type ServiceErrors = Record<string, { deployment?: string; container?: string }>;

const FILTER_FROM = 9;

export function serviceFieldId(key: string, field: 'deployment' | 'container'): string {
  return `wizard-${field}-${key.replace(':', '-')}`;
}

function workloadText(item: SelectableService): string {
  if (item.deployment && item.container) return `${item.deployment} / ${item.container}`;
  return item.deployment ? `${item.deployment} / choose a container` : 'Choose its Deployment to add it';
}

export function ServicePicker({ items, deployments, errors, filter, disabled, onFilter, onChange }: {
  items: SelectableService[];
  deployments: DiscoveredDeployment[];
  errors: ServiceErrors;
  filter: string;
  disabled: boolean;
  onFilter: (value: string) => void;
  onChange: (items: SelectableService[]) => void;
}) {
  const query = filter.trim().toLowerCase();
  const visible = items.filter(item => !query || `${item.name} ${item.baseUrl} ${item.deployment}`.toLowerCase().includes(query));
  const visibleKeys = new Set(visible.map(item => item.key));
  const update = (key: string, patch: Partial<SelectableService>) =>
    onChange(items.map(item => (item.key === key ? { ...item, ...patch } : item)));
  const setVisible = (choose: (item: SelectableService) => boolean) =>
    onChange(items.map(item => (visibleKeys.has(item.key) && !item.alreadyRegistered ? { ...item, selected: choose(item) } : item)));

  return (
    <div className={styles.picker}>
      <div className={styles.pickerTools}>
        {items.length >= FILTER_FROM && (
          <input
            type="search"
            className={styles.filter}
            aria-label="Filter services"
            placeholder="Filter services…"
            value={filter}
            onChange={event => onFilter(event.target.value)}
          />
        )}
        <Button variant="secondary" disabled={disabled} onClick={() => setVisible(item => item.selected || item.recommended)}>Select matched</Button>
        <Button variant="secondary" disabled={disabled} onClick={() => setVisible(() => false)}>Clear</Button>
      </div>
      {visible.length === 0 && <p className={styles.plainText} role="status">No services match “{filter.trim()}”.</p>}
      <ul className={styles.serviceList}>
        {visible.map(item => {
          const containers = deployments.find(candidate => candidate.name === item.deployment)?.containers ?? [];
          const error = errors[item.key] ?? {};
          return (
            <li key={item.key} className={styles.serviceRow}>
              <label className={styles.serviceChoice}>
                <input
                  type="checkbox"
                  checked={item.selected}
                  disabled={item.alreadyRegistered || disabled}
                  onChange={event => update(item.key, { selected: event.target.checked })}
                />
                <span className={styles.serviceMeta}>
                  <strong>{item.name}{item.alreadyRegistered && ' (already added)'}</strong>
                  <small>{item.baseUrl}</small>
                  {!item.alreadyRegistered && <small>{workloadText(item)}</small>}
                </span>
              </label>
              {item.selected && !item.matched && (
                <div className={styles.grid2}>
                  {deployments.length > 0 ? (
                    <SelectField
                      id={serviceFieldId(item.key, 'deployment')}
                      label={`Deployment for ${item.name}`}
                      disabled={disabled}
                      value={item.deployment}
                      error={error.deployment}
                      onChange={event => {
                        const next = deployments.find(candidate => candidate.name === event.target.value);
                        update(item.key, { deployment: event.target.value, container: next?.containers.length === 1 ? next.containers[0] : '' });
                      }}
                    >
                      <option value="">Choose a Deployment</option>
                      {deployments.map(candidate => <option key={candidate.name}>{candidate.name}</option>)}
                    </SelectField>
                  ) : (
                    <TextField
                      id={serviceFieldId(item.key, 'deployment')}
                      label={`Deployment for ${item.name}`}
                      maxLength={253}
                      disabled={disabled}
                      value={item.deployment}
                      error={error.deployment}
                      onChange={event => update(item.key, { deployment: event.target.value })}
                    />
                  )}
                  {deployments.length > 0 ? (
                    <SelectField
                      id={serviceFieldId(item.key, 'container')}
                      label={`Container for ${item.name}`}
                      disabled={disabled || !item.deployment}
                      value={item.container}
                      error={error.container}
                      onChange={event => update(item.key, { container: event.target.value })}
                    >
                      <option value="">{item.deployment ? 'Choose a container' : 'Choose a Deployment first'}</option>
                      {containers.map(name => <option key={name}>{name}</option>)}
                    </SelectField>
                  ) : (
                    <TextField
                      id={serviceFieldId(item.key, 'container')}
                      label={`Container for ${item.name}`}
                      maxLength={63}
                      disabled={disabled}
                      value={item.container}
                      error={error.container}
                      onChange={event => update(item.key, { container: event.target.value })}
                    />
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
