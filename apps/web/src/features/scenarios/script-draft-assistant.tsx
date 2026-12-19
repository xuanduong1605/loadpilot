'use client';

import { useEffect, useRef, useState } from 'react';
import { Button, Notice, TextField } from '../../components/form-controls';
import controls from '../../components/form-controls.module.css';
import { useSystemScope } from '../../components/system-scope';
import { api, mutate } from '../../lib/api';
import type { TargetPage } from '../targets/types';
import styles from './scenarios.module.css';

type Check = { method: 'GET' | 'HEAD'; expectedStatus: number | null };
type ScriptDraft = {
  source: string | null;
  method: Check['method'] | null;
  expectedStatus: number | null;
  errors: string[];
  steps?: (Check & { path: string })[];
  requestTimeoutMs?: number | null;
  resolvedPath?: string | null;
};
const PAGE_SIZE = 20;

export function extractGoalPaths(goal: string): string[] {
  const found: string[] = [];
  const pattern = /(?:^|[\s"'`([,])(\/[^\s"'`)\],;:]*)/g;
  for (const match of goal.matchAll(pattern)) {
    let token = match[1];
    while (token.length > 1 && /[.,;!?]$/.test(token)) token = token.slice(0, -1);
    if (token !== '/' && !found.includes(token)) found.push(token);
  }
  return found;
}

export function ScriptDraftAssistant({ readSource, version, disabled, apply, providerName }: {
  readSource: () => string; version: string; disabled: boolean; apply: (source: string) => void; providerName?: string;
}) {
  const { scopedSystems, systems: allSystems, total: scopedTotal, loading: scopeLoading, selectedSystem } = useSystemScope();
  const [extraTargets, setExtraTargets] = useState<TargetPage>();
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [targetsError, setTargetsError] = useState('');
  const [targetId, setTargetId] = useState('');
  const [timeout, setTimeoutValue] = useState('2000');
  const [pathText, setPathText] = useState('');
  const [goal, setGoal] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [applied, setApplied] = useState(false);
  const [preview, setPreview] = useState<{ draft: ScriptDraft; source: string; version: string }>();
  const preselected = useRef(false);

  const timeoutMs = Number(timeout);
  const validTimeout = /^\d+$/.test(timeout) && timeoutMs >= 1 && timeoutMs <= 120000;
  const paths = pathText.split(/\r?\n/).map(path => path.trim()).filter(Boolean);
  const invalidPaths = paths.length > 4 || paths.some(path => path.length > 512 || !/^\/(?!\/)[^?#\\\s]*$/.test(path) || path.split('/').some(seg => seg === '.' || seg === '..'));
  const detectedPaths = extractGoalPaths(goal);
  const missingDetectedPaths = detectedPaths.filter(p => !paths.includes(p));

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

  function clearPreview() { setPreview(undefined); setError(''); setApplied(false); }

  async function requestDraft() {
    if (busy || disabled || !targetId || !goal.trim() || !validTimeout || invalidPaths) return;
    clearPreview(); setBusy(true);
    try {
      const draft = await mutate<ScriptDraft>('/api/assistant/script-draft', 'POST', {
        targetId, goal: goal.trim(), requestTimeoutMs: timeoutMs, paths: paths.length ? paths : undefined,
      });
      if (!draft.source || draft.errors.length) {
        setError(draft.errors.join(' ') || 'Assistant did not return a script draft.');
        return;
      }
      setPreview({ draft, source: readSource(), version });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not request a script draft.');
    } finally { setBusy(false); }
  }

  function useDraft() {
    if (!preview?.draft.source) return;
    if (preview.source !== readSource() || preview.version !== version) {
      setPreview(undefined);
      setError('The editor changed after this preview. Request a new draft to review it against your current work.');
      return;
    }
    apply(preview.draft.source);
    setPreview(undefined); setApplied(true);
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

      <TextField id="script-draft-timeout" label="Request timeout (ms)" inputMode="numeric" value={timeout} maxLength={6}
        disabled={disabled || busy} error={timeout && !validTimeout ? 'Enter a whole number from 1 to 120000.' : undefined}
        onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }}
        onChange={event => { setTimeoutValue(event.target.value); clearPreview(); }} />

      <div className={controls.field}>
        <label htmlFor="script-draft-goal">Describe GET or HEAD checks</label>
        <textarea id="script-draft-goal" className={controls.input} value={goal} readOnly={disabled || busy} rows={3} maxLength={2000}
          placeholder="Example: GET /products and check for HTTP 200." aria-describedby="script-draft-sharing"
          onChange={event => { setGoal(event.target.value); clearPreview(); }} />
        <span id="script-draft-sharing" className={controls.hint}>
          Provider: {providerName ?? 'Google Gemini'} · Sends only your goal text and path count; selected service URL and paths stay local in Loadpilot. Preview is not saved to chat history.
        </span>
      </div>

      <div className={controls.field}>
        <label htmlFor="script-draft-paths">Request paths on selected origin{paths.length ? ` (${paths.length})` : ' (leave blank only for base URL)'}</label>
        <textarea id="script-draft-paths" className={controls.input} value={pathText} readOnly={disabled || busy} rows={2} maxLength={2051}
          placeholder={'/actuator/health/readiness\n/products'} aria-invalid={invalidPaths || undefined} aria-describedby="script-draft-paths-help"
          onChange={event => { setPathText(event.target.value); clearPreview(); }} />
        <span id="script-draft-paths-help" className={controls.hint}>{invalidPaths
          ? 'Up to 4 paths starting with /, no query strings, fragments, or dot segments.'
          : 'One path per line. Loadpilot builds literal URLs locally from these paths; paths stay local and are never sent to Gemini.'}</span>
        {missingDetectedPaths.length > 0 && (
          <div className={styles.actions}>
            <Button
              className={styles.compactButton}
              variant="secondary"
              disabled={disabled || busy}
              onClick={() => {
                const merged = [...paths, ...missingDetectedPaths].slice(0, 4);
                setPathText(merged.join('\n'));
                clearPreview();
              }}
            >
              Use detected path{missingDetectedPaths.length > 1 ? 's' : ''}: {missingDetectedPaths.join(', ')}
            </Button>
          </div>
        )}
      </div>

      <div className={styles.actions}>
        <Button className={styles.compactButton} variant="secondary" busy={busy}
          disabled={disabled || !targetId || !validTimeout || !goal.trim() || invalidPaths} onClick={() => void requestDraft()}>
          {busy ? 'Drafting…' : 'Preview script'}
        </Button>
      </div>

      {error && <Notice title="Script preview unavailable" tone="error">{error}</Notice>}

      {preview && <>
        {preview.draft.steps?.length ? <div className={styles.scriptDraftSteps}>
          <p className={styles.status}>
            {preview.draft.steps.length} {preview.draft.steps.length === 1 ? 'request' : 'requests'} per iteration
            {' · '}timeout {preview.draft.requestTimeoutMs ?? timeoutMs} ms
          </p>
          <ol aria-label="Proposed request order">{preview.draft.steps.map((step, index) => <li key={index}>
            <strong>{step.method}</strong> <code>{step.path}</code> · HTTP {step.expectedStatus ?? '2xx–3xx'}
          </li>)}</ol>
        </div> : <p className={styles.status}>
          <strong>{preview.draft.method}</strong>{' '}
          <code>{preview.draft.resolvedPath ?? '/'}</code> (service base URL) · HTTP {preview.draft.expectedStatus ?? '2xx–3xx'} · timeout {preview.draft.requestTimeoutMs ?? timeoutMs} ms
        </p>}
        <pre className={styles.scriptDraftSource} aria-label="Proposed script source" tabIndex={0}>{preview.draft.source}</pre>
        <div className={styles.actions}>
          <Button className={styles.compactButton} disabled={disabled} onClick={useDraft}>Use in editor</Button>
          <Button className={styles.compactButton} variant="secondary" onClick={clearPreview}>Discard</Button>
        </div>
      </>}

      {applied && <p className={styles.status} role="status">Applied — save and check to approve.</p>}
    </div>
  );
}
