'use client';

import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import { Button } from '../../components/form-controls';
import row from '../../components/row-link.module.css';
import { useQueryState } from '../../lib/query-state';
import { connectionStatus, useConnectionChecks } from './connection-checks';
import type { Target } from './types';
import styles from './system-table.module.css';

const ROW_LIMIT = 10;

export function SystemTable({ systems, filterable = false, showProject = true, extraControls }: {
  systems: Target[]; filterable?: boolean; showProject?: boolean; extraControls?: ReactNode;
}) {
  const [query, setQuery] = useQueryState('q');
  const [showAll, setShowAll] = useState(false);
  const { checks, inspect } = useConnectionChecks();
  const filtered = systems.filter(system =>
    `${system.name} ${system.namespace} ${system.deployment} ${system.container} ${system.baseUrl}`
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );

  return <>
    {filterable && <div className={styles.filters}>
      {(systems.length > 5 || query) && <label className={styles.search}><Icon name="search" width={16} height={16} /><span className={styles.srOnly}>Search services</span>
        <input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search services" /></label>}
      {extraControls && <div className={styles.extraControls}>{extraControls}</div>}
    </div>}
    {filtered.length ? <div className={styles.scroll} role="region" aria-label="Services table" tabIndex={0}>
      <table className={styles.table}>
        <thead><tr>
          <th scope="col">Service</th>
          {showProject && <th scope="col" className={styles.context}>Project</th>}
          <th scope="col" className={styles.context}>Deployment</th>
          <th scope="col">Connection</th>
        </tr></thead>
        <tbody>{(showAll ? filtered : filtered.slice(0, ROW_LIMIT)).map(system => {
          const check = checks[system.id]?.revision === system.revision ? checks[system.id] : undefined;
          const status = connectionStatus(check);
          return <tr key={system.id} className={row.row}>
            <th scope="row">
              <Link className={`${row.link} ${styles.identity}`} href={`/targets/detail/?id=${system.id}`}>{system.name}</Link>
              {system.environment === 'PRODUCTION' && <> <StatusBadge tone="warning">Production</StatusBadge></>}
            </th>
            {showProject && <td className={styles.context}>{system.namespace}</td>}
            <td className={styles.context}>{system.deployment}</td>
            <td><div className={styles.connection}>
              <span aria-live="polite"><StatusBadge tone={system.archivedAt ? 'neutral' : status.tone}>{system.archivedAt ? 'Archived' : status.label}</StatusBadge></span>
              <span className={styles.rowEnd}>
                {!system.archivedAt && <Button className={row.control} variant="secondary" busy={check?.pending} aria-label={`Check ${system.name}`} onClick={() => void inspect(system)}>Check connection</Button>}
                <Icon name="chevron" width={16} height={16} className={row.chevron} />
              </span>
            </div></td>
          </tr>;
        })}</tbody>
      </table>
      {!showAll && filtered.length > ROW_LIMIT && (
        <div className={styles.more}><Button variant="secondary" onClick={() => setShowAll(true)}>Show more</Button></div>
      )}
    </div> : <div className={styles.noMatches}><p>No services match “{query}”.</p><Button variant="secondary" onClick={() => setQuery('')}>Clear search</Button></div>}
  </>;
}
