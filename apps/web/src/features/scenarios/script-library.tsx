'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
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
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setData(undefined);
    setError('');
    void api<Scripts>('/api/scenarios?offset=' + offset + '&limit=12', { signal: controller.signal })
      .then(value => { if (active) setData(value); })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : 'Cannot load saved scripts.'); });
    return () => { active = false; controller.abort(); };
  }, [offset, retry]);

  const q = query.trim().toLowerCase();
  const filtered = data ? data.items.filter(item => !q || item.name.toLowerCase().includes(q)) : [];
  const loading = !data && !error;

  return <>
    <PageHeading
      title="Scripts"
      actions={
        <>
          <Link href="/scenarios/editor/?ai=1" className={`${controls.button} ${controls.secondary}`}>
            <Icon name="sparkles" width={15} height={15} />Draft with AI
          </Link>
          <Link href="/scenarios/editor/" className={controls.button}>
            <Icon name="plus" width={15} height={15} />New script
          </Link>
        </>
      }
    />

    {error && (
      <div className={styles.errorStack}>
        <Notice title="Cannot load scripts" tone="error">{error}</Notice>
        <div><Button onClick={() => setRetry(value => value + 1)}>Retry list</Button></div>
      </div>
    )}

    {loading && (
      <section className={styles.libraryPanel} aria-label="Loading saved scripts">
        <div className={styles.skeletonList} role="status" aria-label="Loading saved scripts">
          <span className={styles.skeletonRow} />
          <span className={styles.skeletonRow} />
          <span className={styles.skeletonRow} />
        </div>
      </section>
    )}

    {data && (
      <>
        {data.items.length > 0 ? (
          <section className={styles.libraryPanel} aria-label="Saved scripts">
            <div className={styles.toolbar}>
              <label className={styles.search}>
                <Icon name="search" width={15} height={15} />
                <span className={styles.srOnly}>Search scripts on this page</span>
                <input
                  type="search"
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                  placeholder="Search scripts…"
                />
              </label>
              {query && (
                <button type="button" className={styles.clearBtn} onClick={() => setQuery('')}>
                  Clear
                </button>
              )}
              <div className={styles.toolbarRight}>
                <span className={styles.countNote} role="status">
                  {query
                    ? `${filtered.length} of ${data.items.length}`
                    : `${data.total} ${data.total === 1 ? 'script' : 'scripts'}`}
                </span>
                <Button variant="secondary" disabled={loading} onClick={() => setRetry(value => value + 1)} aria-label="Refresh scripts">
                  <Icon name="refresh" width={14} height={14} />Refresh
                </Button>
              </div>
            </div>

            {filtered.length > 0 ? (
              <div className={styles.tableScroll} role="region" aria-label="Saved scripts table" tabIndex={0}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th scope="col">Script</th>
                      <th scope="col" className={styles.actionCell}>Last edited</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map(item => {
                      const editedAt = item.updatedAt ?? item.createdAt;
                      return (
                        <tr key={item.id}>
                          <th scope="row">
                            <Link
                              className={styles.scriptIdentity}
                              href={'/scenarios/editor/?id=' + encodeURIComponent(item.id)}
                            >
                              <span className={styles.scriptIcon}><Icon name="scenarios" width={16} height={16} /></span>
                              <strong>{item.name}</strong>
                            </Link>
                          </th>
                          <td className={styles.actionCell}>
                            {editedAt ? (
                              <time dateTime={editedAt} title={new Date(editedAt).toLocaleString()}>
                                {formatRelativeTime(editedAt)}
                              </time>
                            ) : (
                              <span>—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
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
            <p>{offset ? 'Return to the previous page.' : 'Create a k6 script or draft one with AI.'}</p>
            {!offset && (
              <div className={styles.actions}>
                <Link href="/scenarios/editor/" className={controls.button}>
                  <Icon name="plus" width={15} height={15} />Create script
                </Link>
                <Link href="/scenarios/editor/?ai=1" className={`${controls.button} ${controls.secondary}`}>
                  <Icon name="sparkles" width={15} height={15} />Draft with AI
                </Link>
              </div>
            )}
          </section>
        )}

        {(offset > 0 || data.total > 12) && (
          <div className={styles.pagination}>
            <Button variant="secondary" disabled={!offset} onClick={() => setOffset(value => Math.max(0, value - 12))}>Previous</Button>
            <span>Page {Math.floor(offset / 12) + 1} · {data.total} total</span>
            <Button variant="secondary" disabled={offset + 12 >= data.total} onClick={() => setOffset(value => value + 12)}>Next</Button>
          </div>
        )}
      </>
    )}
  </>;
}
