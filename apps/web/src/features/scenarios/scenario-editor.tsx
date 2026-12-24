'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Button, Notice } from '../../components/form-controls';
import { api, mutate } from '../../lib/api';
import styles from './scenarios.module.css';
import CodeEditor from './code-editor';
import { useAssistantDock, useAssistantPageBridge } from '../../components/assistant-dock';
import { Icon } from '../../components/icon';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import controls from '../../components/form-controls.module.css';
import { ScriptTitle } from './script-title';
import { useSystemScope } from '../../components/system-scope';
import { useUnsavedChanges } from '../../lib/unsaved-changes';
import { originOf, renderLoginScript, renderScript, renderVaryingScript, scriptOrigins, usesTestAccount } from './script-source';
import { TestAccountHelp } from './test-account-help';

type Version = { scenarioId: string; name: string; version: number; source: string; sha256: string; createdBy: string; createdAt: string; approved: boolean };
type Finding = { code: string; message: string; line: number; column: number };
type ScriptReview = { id: string; version: number; sha256: string; syntaxValid: boolean; policyAccepted: boolean; policyVersion: string; parserVersion: string; runtimeCheckRequired: boolean; findings: Finding[]; execution?: { targetName: string; accepted: boolean; findings: Finding[] } };

const TEMPLATE_TIMEOUT_MS = 2000;
const SIZE_WARNING_BYTES = 65536 * 0.8;
const starterTemplates = [
  { id: 'health-check', label: 'GET health check', path: '/health' },
  { id: 'browse-api', label: 'GET product list', path: '/products' },
  { id: 'varying-path', label: 'GET a different product each time', render: renderVaryingScript },
  { id: 'log-in-first', label: 'Log in, then GET orders', render: renderLoginScript },
];

export function ScenarioEditor() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const routeId = searchParams.get('id');
  const requestedVersion = searchParams.get('version');
  const openAiOnMount = searchParams.get('ai') === '1';
  const savedRouteIdRef = useRef<string | null>(null);

  const [name, setName] = useState('');
  const [source, setSource] = useState('');
  const [current, setCurrent] = useState<Version>();
  const [latest, setLatest] = useState<number>();
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [review, setReview] = useState<ScriptReview>();
  const [acknowledged, setAcknowledged] = useState(false);
  const [drawer, setDrawer] = useState<'none' | 'info'>('none');
  const [trayDismissed, setTrayDismissed] = useState(false);
  const [appliedNotice, setAppliedNotice] = useState('');
  const dock = useAssistantDock();
  const { systems, scopedSystems, selectedSystem, loading: systemsLoading } = useSystemScope();
  const formRef = useRef<HTMLFormElement>(null);
  const { close: closeDock, openPageAction } = dock;
  const nameInputRef = useRef<HTMLInputElement>(null);
  const saveButtonRef = useRef<HTMLButtonElement>(null);

  const sourceRef = useRef(source);
  sourceRef.current = source;

  const sourceBytes = new TextEncoder().encode(source).length;
  const tooLarge = sourceBytes > 65536;

  // A script names its service only through the literal URLs it requests.
  const origins = useMemo(() => scriptOrigins(source), [source]);
  const matchedSystem = systems.find(system => origins.includes(originOf(system.baseUrl) ?? ''));
  const defaultSystem = selectedSystem ?? scopedSystems[0] ?? systems[0];
  const checkSystem = origins.length ? matchedSystem : defaultSystem;

  useUnsavedChanges(dirty, 'This script has unsaved changes. Leave without saving?');

  const canSave = dirty && Boolean(source.trim()) && !tooLarge && !busy;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      if (canSave && !event.repeat) formRef.current?.requestSubmit();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canSave]);

  function accept(value: Version, latestVersion: number) {
    setReview(undefined);
    setAcknowledged(false);
    setCurrent(value);
    setLatest(latestVersion);
    setName(value.name);
    setSource(value.source);
    setDirty(false);
    setTrayDismissed(false);
    setAppliedNotice('');
  }

  useEffect(() => {
    if (openAiOnMount) {
      setDrawer('none');
      openPageAction();
    }
  }, [openAiOnMount, openPageAction]);

  useEffect(() => {
    if (!routeId) {
      savedRouteIdRef.current = null;
      setCurrent(undefined);
      setLatest(undefined);
      setName('');
      setSource('');
      setDirty(false);
      setReview(undefined);
      setAcknowledged(false);
      setError('');
      return;
    }
    if (savedRouteIdRef.current === routeId && !requestedVersion) {
      savedRouteIdRef.current = null;
      return;
    }
    let active = true;
    const controller = new AbortController();
    setBusy(true);
    setError('');
    void api<Version>(`/api/scenarios/${encodeURIComponent(routeId)}`, { signal: controller.signal })
      .then(async newest => {
        const value = requestedVersion
          ? await api<Version>(`/api/scenarios/${encodeURIComponent(routeId)}/versions/${encodeURIComponent(requestedVersion)}`, { signal: controller.signal })
          : newest;
        if (active) accept(value, newest.version);
      }).catch(reason => { if (active && !controller.signal.aborted) setError(reason.message); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; controller.abort(); };
  }, [routeId, requestedVersion]);

  async function reloadLatest(id: string) {
    if (dirty && !window.confirm('Discard unsaved script edits and reload the latest saved script?')) return;
    setBusy(true); setError('');
    try {
      const newest = await api<Version>(`/api/scenarios/${encodeURIComponent(id)}`);
      accept(newest, newest.version);
      savedRouteIdRef.current = id;
      router.replace(`/scenarios/editor/?id=${encodeURIComponent(id)}`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Cannot open scenario.'); }
    finally { setBusy(false); }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (tooLarge) { setError('Script source exceeds the 64 KiB UTF-8 limit.'); setTrayDismissed(false); return; }
    setBusy(true); setError('');
    try {
      const value = await mutate<Version>(current ? `/api/scenarios/${current.scenarioId}/versions` : '/api/scenarios', 'POST',
        { name: name.trim(), source, expectedVersion: current ? latest : undefined });
      accept(value, value.version);
      savedRouteIdRef.current = value.scenarioId;
      router.replace(`/scenarios/editor/?id=${encodeURIComponent(value.scenarioId)}`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Cannot save scenario.'); setTrayDismissed(false); }
    finally { setBusy(false); }
  }

  async function checkScript() {
    if (!current || dirty) return;
    setBusy(true); setError(''); setReview(undefined); setAcknowledged(false); setTrayDismissed(false);
    try {
      setReview(await mutate<ScriptReview>(`/api/scenarios/${current.scenarioId}/versions/${current.version}/validation`, 'POST', { sha256: current.sha256, targetId: checkSystem?.id }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Cannot check script.');
    } finally { setBusy(false); }
  }

  async function approve() {
    if (!current || !review || dirty || !acknowledged) return;
    setBusy(true); setError('');
    try {
      await mutate(`/api/scenarios/${current.scenarioId}/versions/${current.version}/approval`, 'POST', { validationId: review.id, sha256: current.sha256, acknowledged });
      setCurrent({ ...current, approved: true });
      setAcknowledged(false);
      setTrayDismissed(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Cannot approve this script.');
      setTrayDismissed(false);
    } finally { setBusy(false); }
  }

  const edit = useCallback(() => {
    setDirty(true); setReview(undefined); setAcknowledged(false);
  }, []);
  const editSource = useCallback((next: string) => {
    setSource(next);
    edit();
  }, [edit]);
  const hasCurrentRef = useRef(Boolean(current));
  hasCurrentRef.current = Boolean(current);

  const applyDraftSource = useCallback((next: string) => {
    setSource(next);
    edit();
    setAppliedNotice(hasCurrentRef.current
      ? 'Save it as a new version, then run Check & approve.'
      : 'Name and save the script, then run Check & approve.');
    closeDock({ restoreFocus: false });
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const target = nameInputRef.current ?? saveButtonRef.current;
        target?.focus();
      });
    });
  }, [closeDock, edit]);

  const scriptBridge = useMemo(() => ({
    kind: 'script' as const,
    title: 'Draft with AI',
    readSource: () => sourceRef.current,
    version: `${current?.scenarioId ?? 'new'}:${current?.version ?? 0}`,
    disabled: busy,
    apply: applyDraftSource,
  }), [current?.scenarioId, current?.version, busy, applyDraftSource]);
  useAssistantPageBridge(scriptBridge);

  const isSavedClean = Boolean(current && !dirty);
  const staticPassed = Boolean(review?.syntaxValid && review?.policyAccepted);
  const checkPassed = staticPassed && review?.execution?.accepted !== false;
  const findings = (staticPassed ? review?.execution?.findings : review?.findings) ?? [];
  const isApproved = Boolean(current?.approved && !dirty);

  const badgeTone = dirty ? 'warning' : isApproved ? 'success' : current ? 'warning' : 'neutral';
  const badgeLabel = dirty ? 'Unsaved changes' : isApproved ? 'Approved' : current ? 'Unapproved' : 'New';

  const showOutputTray = !trayDismissed && (Boolean(error) || tooLarge || Boolean(review));
  // The service is routine detail (Info panel); only an unregistered address needs attention up here.
  const unregistered = origins.length > 0 && !matchedSystem && !systemsLoading;
  const summary = [
    current && `Version ${current.version}`,
    unregistered && `${origins[0]} is not a registered service`,
  ].filter(Boolean).join(' · ');

  return <>
    <PageHeading
      title={current ? current.name : 'New script'}
      titleContent={current && <ScriptTitle key={current.scenarioId} scenarioId={current.scenarioId} name={current.name} disabled={busy}
        onRenamed={next => { setName(next); setCurrent(value => value && { ...value, name: next }); }} />}
      description={summary || undefined}
      breadcrumbs={[{ label: 'Scripts', href: '/scenarios/' }]}
      actions={
        <>
          <StatusBadge tone={badgeTone}>{badgeLabel}</StatusBadge>
          {isApproved && current && (
            <Link
              className={controls.button}
              href={`/experiments/new/?scenario=${encodeURIComponent(current.scenarioId)}&version=${encodeURIComponent(String(current.version))}`}
            >
              Use in experiment <Icon name="arrow" width={14} height={14} />
            </Link>
          )}
        </>
      }
    />

    <form ref={formRef} className={styles.workbench} data-script-editor onSubmit={save} aria-busy={busy}>
      <div className={styles.ideActionBar}>
        <div className={styles.ideIdentity}>
          {!current && (
            <div className={styles.nameFieldWrap}>
              <label className={styles.srOnly} htmlFor="scenario-name">Script name</label>
              <input
                ref={nameInputRef}
                id="scenario-name"
                className={styles.nameInput}
                type="text"
                value={name}
                required
                maxLength={120}
                disabled={busy}
                placeholder="Script name (e.g. catalog-smoke)"
                onChange={event => { setName(event.target.value); edit(); }}
              />
            </div>
          )}
        </div>

        <div className={styles.ideActions}>
          <Button
            ref={saveButtonRef}
            className={styles.compactButton}
            type="submit"
            variant={dirty || !current ? 'primary' : 'secondary'}
            busy={busy}
            disabled={!dirty || !name.trim() || !source.trim() || tooLarge}
          >
            {current ? 'Save' : 'Save script'}
          </Button>

          <Button
            className={styles.compactButton}
            variant={isSavedClean && !isApproved && !checkPassed ? 'primary' : 'secondary'}
            disabled={busy || dirty || !current}
            onClick={() => void checkScript()}
          >
            Check{isSavedClean && !isApproved ? ' & approve' : ''}
          </Button>

          <span className={styles.ideDivider} aria-hidden="true" />

          <button
            type="button"
            className={styles.drawerToggle}
            aria-expanded={dock.visible && dock.mode === 'page'}
            onClick={() => {
              if (dock.visible && dock.mode === 'page') {
                dock.close();
              } else {
                setDrawer('none');
                dock.openPageAction();
              }
            }}
          >
            <Icon name="sparkles" width={14} height={14} />Draft with AI
          </button>

          {current && (
            <button
              type="button"
              className={styles.drawerToggle}
              aria-pressed={drawer === 'info'}
              onClick={() => {
                const next = drawer === 'info' ? 'none' : 'info';
                if (next === 'info' && dock.visible) dock.close();
                setDrawer(next);
              }}
            >
              <Icon name="fileText" width={14} height={14} />Info
            </button>
          )}
        </div>
      </div>

      {appliedNotice && (
        <Notice title="Draft applied" tone="info">
          {appliedNotice}
        </Notice>
      )}

      {!current && !source.trim() && (
        <div className={styles.templateStrip} role="region" aria-label="Starter templates">
          <span>{defaultSystem ? `Start from a template for ${defaultSystem.name}:` : systemsLoading ? 'Loading services…' : 'Add a service to start from a template.'}</span>
          {defaultSystem && starterTemplates.map(template => (
            <button
              key={template.id}
              type="button"
              className={styles.templateChip}
              disabled={busy}
              onClick={() => {
                if (!name.trim()) setName(template.id);
                editSource(template.render ? template.render(defaultSystem.baseUrl, TEMPLATE_TIMEOUT_MS)
                  : renderScript(defaultSystem.baseUrl, [{ method: 'GET', path: template.path, expectedStatus: 200 }], TEMPLATE_TIMEOUT_MS));
              }}
            >
              <Icon name="scenarios" width={13} height={13} />
              {template.label}
            </button>
          ))}
        </div>
      )}

      {usesTestAccount(source) && checkSystem && <TestAccountHelp targetId={checkSystem.id} targetName={checkSystem.name} />}

      <div className={styles.ideBody}>
        <div className={styles.editorColumn}>
          <CodeEditor
            value={source}
            disabled={busy}
            sourceSize={sourceBytes > SIZE_WARNING_BYTES ? `${sourceBytes.toLocaleString()} / 65,536 bytes` : undefined}
            onChange={editSource}
            tray={showOutputTray ? (
              <section className={styles.outputTray} aria-label="Script checks and output">
                <div className={styles.outputHead}>
                  <span className={styles.outputTitle}>
                    <Icon name={checkPassed && !error && !tooLarge ? 'checkCircle' : 'terminal'} width={14} height={14} />
                    <span>{review ? (checkPassed ? 'Check passed' : `Check failed (${findings.length})`) : 'Output'}</span>
                  </span>
                  <button
                    type="button"
                    className={styles.closeTray}
                    aria-label="Hide output panel"
                    onClick={() => setTrayDismissed(true)}
                  >
                    ×
                  </button>
                </div>

                <div className={styles.outputBody}>
                  {tooLarge && (
                    <Notice title="Script too large" tone="error">
                      Reduce source to 65,536 UTF-8 bytes before saving.
                    </Notice>
                  )}

                  {error && <Notice title="Action failed" tone="error">{error}</Notice>}

                  {review && checkPassed && (
                    <p className={styles.status} role="status">
                      {review.execution
                        ? `Static check and execution rules passed for ${review.execution.targetName}. An experiment also applies its own request timeout limit.`
                        : `Static check passed. Execution rules were not checked because ${origins.length ? `no registered service matches ${origins[0]}` : 'there is no service to check against'}.`}
                      {current?.approved && ' This version is already approved.'}
                    </p>
                  )}

                  {review && staticPassed && !checkPassed && (
                    <p className={styles.status} role="alert">
                      This script cannot run against {review.execution?.targetName}. Fix these before approving.
                    </p>
                  )}

                  {review && !checkPassed && findings.length > 0 && (
                    <ul className={styles.findingsList}>
                      {findings.map((finding, index) => (
                        <li key={index}>
                          <span className={styles.findingLoc}>Ln {finding.line}, Col {finding.column}</span>
                          <span>{finding.message}</span>
                        </li>
                      ))}
                    </ul>
                  )}

                  {review && checkPassed && !current?.approved && (
                    <div className={styles.approvalBar}>
                      <label className={styles.acknowledgment}>
                        <input
                          type="checkbox"
                          checked={acknowledged}
                          disabled={busy || dirty}
                          onChange={event => setAcknowledged(event.target.checked)}
                        />
                        <span>
                          I reviewed this exact script source.{' '}
                          {review.execution ? '(k6 runtime checks still apply at run start.)' : 'It was not tested against a registered service.'}
                        </span>
                      </label>
                      <Button
                        className={styles.compactButton}
                        disabled={busy || dirty || !acknowledged}
                        onClick={() => void approve()}
                      >
                        <Icon name="lock" width={13} height={13} />Approve script
                      </Button>
                    </div>
                  )}
                </div>
              </section>
            ) : undefined}
          />
        </div>

        {drawer === 'info' && current && (
          <aside className={styles.sideDrawer} aria-label="Script details">
            <div className={styles.drawerHead}>
              <h2>
                <Icon name="fileText" width={15} height={15} />
                Script details
              </h2>
              <button
                type="button"
                className={styles.closeTray}
                aria-label="Close panel"
                onClick={() => setDrawer('none')}
              >
                ×
              </button>
            </div>
            <div className={styles.drawerBody}>
              <dl className={styles.infoGrid}>
                <div>
                  <dt>Version</dt>
                  <dd><code>v{current.version}</code></dd>
                </div>
                <div>
                  <dt>Approval</dt>
                  <dd>{current.approved ? 'Approved (runtime checks apply at start)' : 'Unapproved'}</dd>
                </div>
                {origins.length > 0 && (
                  <div>
                    <dt>Sends requests to</dt>
                    <dd>{matchedSystem?.name ?? origins[0]}</dd>
                  </div>
                )}
                <div>
                  <dt>Saved by</dt>
                  <dd>{current.createdBy}</dd>
                </div>
                <div>
                  <dt>Last edited</dt>
                  <dd><time dateTime={current.createdAt}>{new Date(current.createdAt).toLocaleString()}</time></dd>
                </div>
                <div>
                  <dt>SHA-256</dt>
                  <dd><code>{current.sha256}</code></dd>
                </div>
                {review && (
                  <div>
                    <dt>Check versions</dt>
                    <dd>{review.policyVersion} · {review.parserVersion}</dd>
                  </div>
                )}
              </dl>
              <div className={styles.actions}>
                <Button
                  className={styles.compactButton}
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void reloadLatest(current.scenarioId)}
                >
                  <Icon name="refresh" width={13} height={13} />Reload latest
                </Button>
              </div>
            </div>
          </aside>
        )}
      </div>
    </form>
  </>;
}
