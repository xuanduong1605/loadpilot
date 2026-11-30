'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { Button, Notice } from '../../components/form-controls';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import guide from '../../components/task-guide.module.css';
import styles from '../../components/feature-workspace.module.css';
import recordsStyles from '../experiments/experiment-records.module.css';

type Scripts = { items: { id: string; name: string; latestVersion: number }[]; total: number };

export function ScriptLibrary() {
  const [data, setData] = useState<Scripts>();
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');

  useEffect(() => {
    let active = true; const controller = new AbortController(); setData(undefined); setError('');
    void api<Scripts>('/api/scenarios?offset=' + offset + '&limit=12', { signal: controller.signal })
      .then(value => { if (active) setData(value); })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : 'Cannot load saved scripts.'); });
    return () => { active = false; controller.abort(); };
  }, [offset, retry]);

  const q = query.trim().toLowerCase();
  const filtered = data ? data.items.filter(item => !q || item.name.toLowerCase().includes(q)) : [];

  return <>
    <PageHeading
      title="Scripts"
      description="Version, validate and approve exact k6 scripts before attaching them to an experiment."
      actions={
        <>
          <Link href="/assistant/?task=SCRIPT" className={guide.secondary}>
            <Icon name="sparkles" width={15} height={15} />Draft with Assistant
          </Link>
          <Link href="/scenarios/editor/" className={guide.button}>
            <Icon name="plus" width={15} height={15} />New script
          </Link>
        </>
      }
    />
    {!data && !error && <p role="status">Loading saved scripts…</p>}
    {error && <><Notice title="Cannot load scripts" tone="error">{error}</Notice><div className={styles.actions}><Button onClick={() => setRetry(value => value + 1)}>Retry list</Button></div></>}
    {data && <>
      {data.items.length ? (
        <section className={recordsStyles.panel} aria-label="Saved scripts">
          <div className={recordsStyles.filterBar}>
            <label className={recordsStyles.searchBox}>
              <Icon name="search" width={15} height={15} />
              <span className={recordsStyles.srOnly}>Search scripts on this page</span>
              <input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search scripts on this page…" />
            </label>
            {query && <button type="button" className={recordsStyles.clearFilter} onClick={() => setQuery('')}>Clear</button>}
          </div>
          {filtered.length > 0 ? (
            <ul className={`${recordsStyles.records} ${recordsStyles.recordsFlush}`}>
              {filtered.map(item => (
                <li key={item.id}>
                  <Link className={recordsStyles.record} href={'/scenarios/editor/?id=' + encodeURIComponent(item.id) + '&version=' + item.latestVersion}>
                    <span className={recordsStyles.identity}>
                      <strong>{item.name}</strong>
                      <span className={recordsStyles.subline}>k6 load scenario</span>
                    </span>
                    <span className={recordsStyles.meta}>
                      <StatusBadge tone="info">v{item.latestVersion}</StatusBadge>
                      <span className={recordsStyles.cue}>Open in editor <Icon name="arrow" width={13} height={13} /></span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <div className={recordsStyles.emptyBox}>
              <p>No scripts on this page match “{query}”.</p>
              <Button variant="secondary" onClick={() => setQuery('')}>Clear search</Button>
            </div>
          )}
        </section>
      ) : (
        <section className={styles.quiet}>
          <h2>{offset ? 'No scripts on this page' : 'Write your first k6 script'}</h2>
          <p>{offset ? 'Return to the previous page.' : 'Create, validate and approve a saved script version before referencing it in an experiment.'}</p>
          {!offset && <Link href="/scenarios/editor/" className={guide.button}>Create script</Link>}
        </section>
      )}
      {(offset > 0 || data.total > 12) && (
        <div className={styles.actions} style={{ marginTop: 16 }}>
          <Button variant="secondary" disabled={!offset} onClick={() => setOffset(value => Math.max(0, value - 12))}>Previous</Button>
          <small>{data.total} saved · Page {Math.floor(offset / 12) + 1}</small>
          <Button variant="secondary" disabled={offset + 12 >= data.total} onClick={() => setOffset(value => value + 12)}>Next</Button>
        </div>
      )}
    </>}
  </>;
}
