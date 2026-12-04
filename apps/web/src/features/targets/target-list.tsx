'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Button, Notice } from '../../components/form-controls';
import { PageHeading } from '../../components/console-ui';
import { useSystemScope } from '../../components/system-scope';
import { api } from '../../lib/api';
import { Icon } from '../../components/icon';
import controls from '../../components/form-controls.module.css';
import { SystemTable } from './system-table';
import type { TargetPage } from './types';
import styles from './targets.module.css';

export function TargetList() {
  const {
    systems: scopedAll,
    total: scopeTotal,
    loading: scopeLoading,
    error: scopeError,
    selectedProject,
    selectedProjectNamespace,
    refresh: refreshScope,
  } = useSystemScope();
  const [page, setPage] = useState<TargetPage>();
  const [offset, setOffset] = useState(0);
  const [archived, setArchived] = useState(false);
  const [retry, setRetry] = useState(0);
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState('');

  const useScopeCache = !archived && offset === 0 && retry === 0;

  useEffect(() => {
    if (useScopeCache) {
      setError('');
      setFetching(false);
      return;
    }
    let active = true;
    const controller = new AbortController();
    setFetching(true);
    setError('');
    void api<TargetPage>(`/api/targets?offset=${offset}&limit=50&includeArchived=${archived}`, { signal: controller.signal })
      .then(value => {
        if (!active) return;
        setPage(value);
        if (!archived && offset === 0) {
          window.dispatchEvent(new CustomEvent('loadpilot:targets-loaded', { detail: { items: value.items, total: value.total } }));
        }
      })
      .catch(reason => { if (active) setError(reason.message); })
      .finally(() => { if (active) setFetching(false); });
    return () => { active = false; controller.abort(); };
  }, [offset, archived, retry, useScopeCache]);

  const effectivePage: TargetPage | undefined = useScopeCache
    ? (scopeTotal !== null ? { items: scopedAll, total: scopeTotal, offset: 0, limit: 50 } : undefined)
    : page;
  const loading = useScopeCache ? (scopeLoading && !effectivePage) : fetching;
  const displayError = useScopeCache ? (effectivePage ? '' : scopeError) : error;

  const scopedItems = effectivePage
    ? (selectedProjectNamespace && selectedProjectNamespace !== 'all'
      ? effectivePage.items.filter(item => item.namespace === selectedProjectNamespace)
      : effectivePage.items)
    : [];

  const addServiceHref = selectedProject
    ? `/targets/detail/?new=1&project=${encodeURIComponent(selectedProject.namespace)}`
    : '/targets/detail/?new=1';

  function handleRefresh() {
    if (useScopeCache) refreshScope();
    else setRetry(value => value + 1);
  }

  return <>
    <PageHeading
      title={selectedProject ? `Services · ${selectedProject.name}` : 'Services'}
      breadcrumbs={selectedProject ? [{ label: 'Projects', href: '/projects/' }, { label: selectedProject.name }] : undefined}
      actions={
        <Link className={controls.button} href={addServiceHref}>
          <Icon name="plus" width={15} height={15} />Add service
        </Link>
      }
    />
    {!loading && !displayError && effectivePage && scopedItems.length === 0 && (
      <div className={styles.toolbar}>
        <label className={styles.archiveToggle}>
          <input type="checkbox" checked={archived} onChange={event => { setArchived(event.target.checked); setOffset(0); }} />
          <span>Include archived</span>
        </label>
        <div className={styles.actions}>
          <Button variant="secondary" disabled={loading} onClick={handleRefresh} aria-label="Refresh services">
            <Icon name="refresh" width={14} height={14} />Refresh
          </Button>
        </div>
      </div>
    )}
    {loading && <p role="status">Loading services…</p>}
    {displayError && <><Notice title="Cannot load services" tone="error">{displayError}</Notice><div className={styles.actions}><Button onClick={handleRefresh}>Try again</Button></div></>}
    {!loading && !error && effectivePage && <>
      {scopedItems.length === 0 ? (
        <section className={styles.panel}>
          <h2>{selectedProject ? `No services in ${selectedProject.name} yet` : 'No services yet'}</h2>
          <div className={styles.actions}>
            <Link className={controls.button} href={addServiceHref}>
              <Icon name="plus" width={15} height={15} />Add service
            </Link>
          </div>
        </section>
      ) : (
        <section className={styles.listPanel} aria-label="Registered services">
          <SystemTable
            key={`${offset}-${archived}-${retry}-${selectedProjectNamespace}`}
            systems={scopedItems}
            filterable
            extraControls={
              <>
                <label className={styles.archiveToggle}>
                  <input type="checkbox" checked={archived} onChange={event => { setArchived(event.target.checked); setOffset(0); }} />
                  <span>Include archived</span>
                </label>
                <Button variant="secondary" disabled={loading} onClick={handleRefresh} aria-label="Refresh services">
                  <Icon name="refresh" width={14} height={14} />Refresh
                </Button>
              </>
            }
          />
        </section>
      )}
      {(offset > 0 || effectivePage.total > 50) && (
        <div className={styles.pagination}>
          <Button variant="secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>Previous</Button>
          <span>Page {Math.floor(offset / 50) + 1}</span>
          <Button variant="secondary" disabled={offset + 50 >= effectivePage.total} onClick={() => setOffset(offset + 50)}>Next</Button>
        </div>
      )}
    </>}
  </>;
}
