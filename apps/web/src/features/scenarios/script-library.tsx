'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import rowLink from '../../components/row-link.module.css';
import { Skeleton } from '../../components/skeleton';
import { useQueryState } from '../../lib/query-state';
import { api } from '../../lib/api';
import { formatRelativeTime } from '../../lib/format';
import { Button, Notice } from '../../components/form-controls';
import { PageHeading } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import controls from '../../components/form-controls.module.css';
import styles from './scenarios.module.css';

type Scripts = { items: { id: string; name: string; latestVersion: number; createdAt?: string; updatedAt?: string }[]; total: number };

export function ScriptLibrary() {
  const [data, setData] = useState<Scripts>();
  const [page, setPage] = useQueryState('page', '1');
  const offset = Math.max(0, (Number.parseInt(page, 10) || 1) - 1) * 12;
  const setOffset = (next: number) => setPage(String(next / 12 + 1));
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [query, setQuery] = useQueryState('q');

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setData(undefined);
    setError('');
    void api<Scripts>('/api/scenarios?offset=' + offset + '&limit=12', { signal: controller.signal })
      .then(value => { if (active) setData(value); })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : 'Cannot load scripts.'); });
    return () => { active = false; controller.abort(); };
  }, [offset, retry]);

  const q = query.trim().toLowerCase();
  const filtered = data ? data.items.filter(item => !q || item.name.toLowerCase().includes(q)) : [];
  const loading = !data && !error;

  return <>
    <PageHeading
      title="Scripts"
      actions={!data?.items.length ? undefined : (
        <>
          <Link href="/scenarios/editor/?ai=1" className={`${controls.button} ${controls.secondary}`}>
            Draft with AI
          </Link>
          <Link href="/scenarios/editor/" className={controls.button}>New script</Link>
        </>
      )}
    />

    {error && (
      <div className={styles.errorStack}>
        <Notice title="Cannot load scripts" tone="error">{error}</Notice>
        <div><Button onClick={() => setRetry(value => value + 1)}>Try again</Button></div>
      </div>
    )}

    {loading && <Skeleton label="Loading scripts" height={48} />}

    {data && (
      <>
        {data.items.length > 0 ? (
          <section className={styles.libraryPanel} aria-label="Saved scripts">
            {(data.items.length > 5 || query) && (
              <div className={styles.toolbar}>
                <label className={styles.search}>
                  <Icon name="search" width={15} height={15} />
                  <input
                    type="search"
                    aria-label="Search scripts"
                    value={query}
                    onChange={event => setQuery(event.target.value)}
                    placeholder="Search scripts"
                  />
                </label>
              </div>
            )}

            {filtered.length > 0 ? (
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th scope="col">Script</th>
                      <th scope="col" className={styles.actionCell}>Last edited</th>
                      <th className={styles.chevronCell}><span className={styles.srOnly}>Open</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map(item => {
                      const editedAt = item.updatedAt ?? item.createdAt;
                      return (
                        <tr key={item.id} className={rowLink.row}>
                          <th scope="row">
                            <Link
                              className={`${styles.scriptIdentity} ${rowLink.link}`}
                              href={'/scenarios/editor/?id=' + encodeURIComponent(item.id)}
                            >
                              {item.name}
                            </Link>
                          </th>
                          <td className={styles.actionCell}>
                            {editedAt ? (
                              <time dateTime={editedAt} title={new Date(editedAt).toLocaleString()}>
                                {formatRelativeTime(editedAt)}
                              </time>
                            ) : (
                              <span>Unknown</span>
                            )}
                          </td>
                          <td className={styles.chevronCell}><Icon name="chevron" width={16} height={16} className={rowLink.chevron} /></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
            ) : (
              <div className={styles.emptyInline}>
                <p>No scripts match “{query}”.</p>
                <Button variant="secondary" onClick={() => setQuery('')}>Clear search</Button>
              </div>
            )}
          </section>
        ) : (
          <section className={styles.emptyPanel}>
            <h2>{offset ? 'No scripts on this page' : 'No scripts yet'}</h2>
            {!offset && (
              <div className={styles.actions}>
                <Link href="/scenarios/editor/" className={controls.button}>
                  New script
                </Link>
                <Link href="/scenarios/editor/?ai=1" className={`${controls.button} ${controls.secondary}`}>
                  Draft with AI
                </Link>
              </div>
            )}
          </section>
        )}

        {(offset > 0 || data.total > 12) && (
          <div className={styles.pagination}>
            <Button variant="secondary" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 12))}>Previous</Button>
            <span>Page {Math.floor(offset / 12) + 1} of {Math.ceil(data.total / 12)}</span>
            <Button variant="secondary" disabled={offset + 12 >= data.total} onClick={() => setOffset(offset + 12)}>Next</Button>
          </div>
        )}
      </>
    )}
  </>;
}
