'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../components/icon';
import { Button, Notice, TextField } from '../../components/form-controls';
import controls from '../../components/form-controls.module.css';
import { useSystemScope } from '../../components/system-scope';
import { api, mutate } from '../../lib/api';
import type { TargetPage } from '../targets/types';
import { diffLines, isValidPath, MAX_REQUESTS, mentionedPaths, renderScript, type ScriptRequest } from './script-source';
import styles from './scenarios.module.css';

type ScriptDraft = {
  source: string | null;
  method: ScriptRequest['method'] | null;
  expectedStatus: number | null;
  errors: string[];
  steps?: ScriptRequest[];
  resolvedPath?: string | null;
};
type Row = { id: number; method: ScriptRequest['method']; path: string; status: string };
type Preview = { rows: Row[]; baseUrl: string; editorSource: string; version: string };
const PAGE_SIZE = 20;

const validStatus = (status: string) => !status || (/^\d{3}$/.test(status) && Number(status) >= 200 && Number(status) <= 599);

export function ScriptDraftAssistant({ readSource, version, disabled, apply }: {
  readSource: () => string; version: string; disabled: boolean; apply: (source: string) => void;
}) {
  const { scopedSystems, systems: allSystems, total: scopedTotal, loading: scopeLoading, selectedSystem } = useSystemScope();
  const [extraTargets, setExtraTargets] = useState<TargetPage>();
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [targetsError, setTargetsError] = useState('');
  const [targetId, setTargetId] = useState('');
  const [timeout, setTimeoutValue] = useState('2000');
  const [goal, setGoal] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const preselected = useRef(false);
  const nextRowId = useRef(1);

  const timeoutMs = Number(timeout);
  const validTimeout = /^\d+$/.test(timeout) && timeoutMs >= 1 && timeoutMs <= 120000;
  const paths = mentionedPaths(goal);
  const invalidPath = paths.find(path => !isValidPath(path));
  const goalError = invalidPath
    ? `Remove the query string, fragment or dot segment from ${invalidPath}.`
    : paths.length > MAX_REQUESTS ? `Describe up to ${MAX_REQUESTS} paths. You have ${paths.length}.` : undefined;

  useEffect(() => {
    if (preselected.current || targetId) return;
    const candidate = selectedSystem ?? scopedSystems[0] ?? allSystems[0];
    if (!candidate) return;
    preselected.current = true;
    setTargetId(candidate.id);
  }, [selectedSystem, scopedSystems, allSystems, targetId]);

  useEffect(() => {
    if (offset === 0 && retry === 0) return;
    const controller = new AbortController();
    let active = true;
    setTargetsError('');
    void api<TargetPage>(`/api/targets?offset=${offset}&limit=${PAGE_SIZE}`, { signal: controller.signal })
      .then(page => {
        if (active) setExtraTargets(prior => ({ ...page, items: offset && prior ? [...prior.items, ...page.items] : page.items }));
      }).catch(reason => { if (active && !controller.signal.aborted) setTargetsError(reason.message); });
    return () => { active = false; controller.abort(); };
  }, [offset, retry]);

  const targets: TargetPage | undefined = extraTargets
    ?? (scopedTotal !== null ? { items: allSystems, total: scopedTotal, offset: 0, limit: allSystems.length } : undefined);
  const target = targets?.items.find(item => item.id === targetId);

  const rowsValid = Boolean(preview?.rows.length && preview.rows.every(row => isValidPath(row.path) && validStatus(row.status)));
  const draftSource = useMemo(() => preview && rowsValid && validTimeout
    ? renderScript(preview.baseUrl, preview.rows.map(row => ({ method: row.method, path: row.path, expectedStatus: row.status ? Number(row.status) : null })), timeoutMs)
    : '', [preview, rowsValid, validTimeout, timeoutMs]);
  const replaces = Boolean(preview?.editorSource.trim());
  const diff = useMemo(() => preview && draftSource && replaces ? diffLines(preview.editorSource, draftSource) : [], [preview, draftSource, replaces]);
  const unchanged = replaces && Boolean(draftSource) && diff.every(line => line.kind === 'same');

  function clearPreview() { setPreview(undefined); setError(''); }

  function editRow(id: number, change: Partial<Row>) {
    setPreview(current => current && { ...current, rows: current.rows.map(row => row.id === id ? { ...row, ...change } : row) });
  }

  async function requestDraft() {
    if (busy || disabled || !target || !goal.trim() || !validTimeout || goalError) return;
    clearPreview(); setBusy(true);
    try {
      const draft = await mutate<ScriptDraft>('/api/assistant/script-draft', 'POST', {
        targetId, goal: goal.trim(), requestTimeoutMs: timeoutMs, paths: paths.length ? paths : undefined,
      });
      if (!draft.source || draft.errors.length) {
        setError(draft.errors.join(' ') || 'Assistant did not return a script draft.');
        return;
      }
      const requests: ScriptRequest[] = draft.steps?.length
        ? draft.steps
        : [{ method: draft.method ?? 'GET', path: draft.resolvedPath || '/', expectedStatus: draft.expectedStatus }];
      setPreview({
        rows: requests.map(request => ({ id: nextRowId.current++, method: request.method, path: request.path, status: request.expectedStatus ? String(request.expectedStatus) : '' })),
        baseUrl: target.baseUrl, editorSource: readSource(), version,
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not request a script draft.');
    } finally { setBusy(false); }
  }

  function useDraft() {
    if (!preview || !draftSource) return;
    if (preview.editorSource !== readSource() || preview.version !== version) {
      setPreview({ ...preview, editorSource: readSource(), version });
      setError('The editor changed after this draft. The comparison below is now up to date; review it again.');
      return;
    }
    apply(draftSource);
    clearPreview();
  }

  return (
    <div className={styles.scriptDraft}>
      <div className={controls.field}>
        <label htmlFor="script-draft-system">Service</label>
        <select id="script-draft-system" className={controls.input} value={targetId} disabled={disabled || busy}
          onChange={event => { setTargetId(event.target.value); clearPreview(); }}>
          <option value="">Choose a service</option>
          {targets?.items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        {scopeLoading && !targets && !targetsError && <span role="status" className={controls.hint}>Loading services…</span>}
        {targets?.total === 0 && <span className={controls.hint}>Add a service before drafting.</span>}
        {targetsError ? <><Notice title="Cannot load services" tone="error">{targetsError}</Notice>
          <div><Button variant="secondary" onClick={() => setRetry(value => value + 1)}>Retry</Button></div></>
          : targets && targets.items.length < targets.total && <div><Button variant="secondary" disabled={busy || offset >= targets.items.length}
            onClick={() => setOffset(targets.items.length)}>Load more services</Button></div>}
      </div>

      <div className={controls.field}>
        <label htmlFor="script-draft-goal">What should the script request?</label>
        <textarea id="script-draft-goal" className={controls.input} value={goal} readOnly={disabled || busy} rows={3} maxLength={2000}
          placeholder="GET /products and check for HTTP 200" aria-invalid={goalError ? true : undefined}
          aria-describedby={goalError ? 'script-draft-goal-error' : 'script-draft-goal-hint'}
          onChange={event => { setGoal(event.target.value); clearPreview(); }} />
        {goalError
          ? <span id="script-draft-goal-error" className={controls.error}>{goalError}</span>
          : <span id="script-draft-goal-hint" className={controls.hint}>
            {goal.trim() && !paths.length && target ? <>No path yet, so this requests <code>{target.baseUrl}</code>. </> : 'GET and HEAD only. '}
            Paths are replaced with placeholders before the AI sees this.
          </span>}
      </div>

      <TextField id="script-draft-timeout" className={styles.shortInput} label="Request timeout (ms)" inputMode="numeric" value={timeout} maxLength={6}
        disabled={disabled || busy} error={!validTimeout ? 'Enter a whole number from 1 to 120000.' : undefined}
        onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }}
        onChange={event => setTimeoutValue(event.target.value)} />

      <div className={styles.actions}>
        <Button className={styles.compactButton} variant={preview ? 'secondary' : 'primary'} busy={busy}
          disabled={disabled || !target || !validTimeout || !goal.trim() || Boolean(goalError)} onClick={() => void requestDraft()}>
          {busy ? 'Drafting…' : preview ? 'Draft again' : 'Draft'}
        </Button>
      </div>

      {error && <Notice title={preview ? 'Editor changed' : 'No draft'} tone={preview ? 'warning' : 'error'}>{error}</Notice>}

      {preview && <section className={styles.draftResult} aria-label="Draft">
        <fieldset className={styles.requestRows} disabled={disabled}>
          <legend>Requests per iteration</legend>
          {preview.rows.map((row, index) => (
            <div key={row.id} className={styles.requestRow}>
              <select className={controls.input} aria-label={`Request ${index + 1} method`} value={row.method}
                onChange={event => editRow(row.id, { method: event.target.value as Row['method'] })}>
                <option>GET</option><option>HEAD</option>
              </select>
              <input className={controls.input} aria-label={`Request ${index + 1} path`} value={row.path} spellCheck={false}
                aria-invalid={!isValidPath(row.path) || undefined} onChange={event => editRow(row.id, { path: event.target.value.trim() })} />
              <input className={controls.input} aria-label={`Request ${index + 1} expected status, blank for any 2xx or 3xx`} value={row.status}
                inputMode="numeric" maxLength={3} placeholder="2xx–3xx" aria-invalid={!validStatus(row.status) || undefined}
                onChange={event => editRow(row.id, { status: event.target.value.trim() })} />
              <button type="button" className={styles.closeTray} aria-label={`Remove request ${index + 1}`} disabled={preview.rows.length === 1}
                onClick={() => setPreview({ ...preview, rows: preview.rows.filter(item => item.id !== row.id) })}>
                <Icon name="close" width={13} height={13} />
              </button>
            </div>
          ))}
          {!rowsValid && <span className={controls.error} role="alert">Paths start with / and have no query string. A status is 200 to 599, or blank.</span>}
          {preview.rows.length < MAX_REQUESTS && (
            <div><Button className={styles.compactButton} variant="secondary"
              onClick={() => setPreview({ ...preview, rows: [...preview.rows, { id: nextRowId.current++, method: 'GET', path: '/', status: '200' }] })}>
              <Icon name="plus" width={13} height={13} />Add request
            </Button></div>
          )}
        </fieldset>

        {draftSource && <>
          <pre className={styles.scriptDraftSource} aria-label={replaces ? 'Changes to the editor script' : 'Drafted script'} tabIndex={0}>
            {replaces
              ? diff.map((line, index) => <span key={index} className={styles.diffLine} data-kind={line.kind}>
                <span className={styles.diffMark}>{line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '}</span>{line.text}{'\n'}
              </span>)
              : draftSource}
          </pre>
          {unchanged && <p className={styles.status}>This draft matches the script in the editor.</p>}
        </>}
        <div className={styles.actions}>
          <Button className={styles.compactButton} disabled={disabled || !draftSource || unchanged} onClick={useDraft}>
            {replaces ? 'Replace whole script' : 'Use this script'}
          </Button>
          <Button className={styles.compactButton} variant="secondary" onClick={clearPreview}>Discard</Button>
        </div>
      </section>}
    </div>
  );
}
