'use client';

import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { Icon } from '../../components/icon';
import { Button } from '../../components/form-controls';
import { connectionStatus, useConnectionChecks } from './connection-checks';
import type { Target } from './types';
import styles from './system-table.module.css';

export function SystemTable({ systems, filterable = false, extraControls }: { systems: Target[]; filterable?: boolean; extraControls?: ReactNode }) {
  const [query, setQuery] = useState('');
  const { checks, inspect } = useConnectionChecks();
  const filtered = systems.filter(system =>
    `${system.name} ${system.namespace} ${system.deployment} ${system.container} ${system.baseUrl}`
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );

  return <>
    {filterable && <div className={styles.filters}>
      <label className={styles.search}><Icon name="search" width={16} height={16} /><span className={styles.srOnly}>Search services</span>
        <input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search services…" /></label>
      {query && <button className={styles.clear} type="button" onClick={() => setQuery('')}>Clear</button>}
      {query && filtered.length > 0 && <span className={styles.resultCount} role="status">{filtered.length} of {systems.length}</span>}
      {extraControls && <div className={styles.extraControls}>{extraControls}</div>}
    </div>}
    {filtered.length ? <div className={styles.scroll} role="region" aria-label="Services table" tabIndex={0}>
      <table className={styles.table}>
        <thead><tr><th scope="col">Service</th><th scope="col" className={styles.context}>Project</th><th scope="col" className={styles.context}>Workload</th><th scope="col">Connection</th></tr></thead>
        <tbody>{filtered.map(system => {
          const check = checks[system.id]?.revision === system.revision ? checks[system.id] : undefined;
          const status = connectionStatus(check);
          return <tr key={system.id}>
            <th scope="row">
              <Link className={styles.identity} href={`/targets/detail/?id=${system.id}`} aria-label={system.name}>
                <span className={styles.systemIcon}><Icon name="server" width={18} height={18} /></span>
                <span>
                  <strong>
                    {system.name}
                    {system.environment === 'PRODUCTION' && <span className={styles.environment} data-environment="PRODUCTION">production</span>}
                  </strong>
                  <small>{system.baseUrl}</small>
                </span>
              </Link>
            </th>
            <td className={styles.context}><span className={styles.workload}>{system.namespace}</span></td>
            <td className={styles.context}><span className={styles.workload}>{system.deployment}</span><small>{system.container}</small></td>
            <td>{system.archivedAt ? <span className={styles.archived}>Archived</span> : <div className={styles.connection}>
              <div aria-live="polite"><span className={styles.status} data-tone={status.tone}>{status.label}</span>
                {check?.snapshot && !check.pending && !check.error && <small>Checked <time dateTime={check.snapshot.collectedAt}>{new Date(check.snapshot.collectedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</time></small>}</div>
              <Button variant="secondary" busy={check?.pending} aria-label={`Check ${system.name}`} onClick={() => void inspect(system)}>Check</Button>
            </div>}</td>
          </tr>;
        })}</tbody>
      </table>
    </div> : <div className={styles.noMatches}><p>No services match “{query}”.</p><Button variant="secondary" onClick={() => setQuery('')}>Clear search</Button></div>}
  </>;
}
