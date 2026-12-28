'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { Button, Notice, SelectField, TextField } from '../../components/form-controls';
import formStyles from '../../components/form-controls.module.css';
import { BrandLogo } from '../../components/brand-logo';
import { PageHeading, StatusBadge } from '../../components/console-ui';
import { HelpTip } from '../../components/help-tip';
import { Icon } from '../../components/icon';
import rowLink from '../../components/row-link.module.css';
import { Skeleton } from '../../components/skeleton';
import { useSystemScope } from '../../components/system-scope';
import { ApiError, api, mutate } from '../../lib/api';
import { formatUtcDateTime } from '../../lib/format';
import { useQueryState } from '../../lib/query-state';
import { cleanUserMessage } from '../../lib/user-errors';
import { CONNECTION_FILE_LIMIT, importConnectionBundleFiles } from '../targets/connection-file';
import type { ConnectionPolicy, InspectionRenewalResult, PrometheusAuthMode } from '../targets/connection-types';
import { isDnsLabel, isValidBearerToken, validateEndpointUrl, validatePemCertificate } from '../targets/registration-validation';
import { credentialTransportEligibility, SECURE_TRANSPORT_REJECTION_MESSAGE } from '../targets/transport-eligibility';
import { ClusterOnboardingWizard } from './cluster-onboarding-wizard';
import { RenewalPanel } from './renewal-panel';
import { removeStoredProject, saveProjectMeta, type Project } from './project-store';
import styles from './projects.module.css';

function summarizeServices(project: Project): string {
  if (project.services.length === 0) return 'No services yet';
  const names = project.services.slice(0, 2).map(svc => svc.deployment || svc.name);
  const rest = project.services.length - names.length;
  return rest > 0 ? `${names.join(', ')} +${rest} more` : names.join(', ');
}

function projectConnection(project: Project): { label: string; tone: 'info' | 'warning' | 'danger' | 'neutral' } {
  if (!project.hasClusterConnection) return { label: 'Not connected', tone: 'neutral' };
  const status = project.inspectionRenewalStatus;
  if (status === 'ACTION_REQUIRED' || (project.kubernetesTokenExpiresAt && Date.parse(project.kubernetesTokenExpiresAt) <= Date.now())) {
    return { label: 'Token expired', tone: 'danger' };
  }
  if (status === 'RECONNECTING') return { label: 'Reconnecting', tone: 'warning' };
  return { label: status === 'RENEWING' ? 'Renewing' : 'Connected', tone: 'info' };
}

const ROW_LIMIT = 10;
const CONNECT_BUTTON = 'projects-connect-cluster';

export function ProjectsWorkspace() {
  const router = useRouter();
  const params = useSearchParams();
  const {
    projects,
    loading,
    error: loadError,
    selectedProjectNamespace,
    setSelectedProjectNamespace,
    refresh,
  } = useSystemScope();

  const [query, setQuery] = useQueryState('q');
  const [showAll, setShowAll] = useState(false);
  const creating = params.get('new') === '1';
  const editingNs = params.get('edit');
  const editing = projects.find(project => project.namespace === editingNs);
  const [nameInput, setNameInput] = useState('');
  const [nsInput, setNsInput] = useState('');
  const [defaultUrlInput, setDefaultUrlInput] = useState('');
  const [prodLock, setProdLock] = useState(false);
  const [savingMeta, setSavingMeta] = useState(false);
  const [formError, setFormError] = useState('');
  const [listError, setListError] = useState('');
  const [confirmingRemove, setConfirmingRemove] = useState(false);

  // Connect-once cluster onboarding wizard
  // The address holds what is open, so refresh, Back and Forward all work.
  const wizardOpen = params.get('wizard') === '1';
  const renewing = params.get('mode') === 'renew';
  const returnFocus = useRef<string | null>(null);
  useEffect(() => {
    if (wizardOpen || !returnFocus.current) return;
    const opener = document.getElementById(returnFocus.current) ?? document.getElementById(CONNECT_BUTTON);
    returnFocus.current = null;
    opener?.focus();
  }, [wizardOpen]);

  // Cluster and worker connection shared by the project's services
  const [kubeUrl, setKubeUrl] = useState('');
  const [kubeToken, setKubeToken] = useState('');
  const [kubeCa, setKubeCa] = useState('');
  const [promAuthMode, setPromAuthMode] = useState<PrometheusAuthMode>('INDEPENDENT');
  const [promUrl, setPromUrl] = useState('');
  const [promCa, setPromCa] = useState('');
  const [promToken, setPromToken] = useState('');
  const [verifyOnSave, setVerifyOnSave] = useState(true);
  const [readOnlyAck, setReadOnlyAck] = useState(false);
  const [renewingInspection, setRenewingInspection] = useState(false);
  const [verifyingInspection, setVerifyingInspection] = useState(false);
  const [disconnectingConn, setDisconnectingConn] = useState(false);
  const [inspectionActionResult, setInspectionActionResult] = useState<InspectionRenewalResult | null>(null);

  const [includeWorker, setIncludeWorker] = useState(false);
  const [workerUrl, setWorkerUrl] = useState('');
  const [workerNs, setWorkerNs] = useState('loadpilot-workers');
  const [workerToken, setWorkerToken] = useState('');
  const [policy, setPolicy] = useState<ConnectionPolicy | null>(null);
  const [browserSecure, setBrowserSecure] = useState(true);

  useEffect(() => {
    setBrowserSecure(window.isSecureContext);
    let active = true;
    const controller = new AbortController();
    void api<ConnectionPolicy>('/api/integrations/config', { signal: controller.signal })
      .then(cfg => { if (active) setPolicy(cfg); })
      .catch(() => {});
    return () => { active = false; controller.abort(); };
  }, []);

  const transport = credentialTransportEligibility(browserSecure, policy?.secureTransport);
  const canWriteCredentials = transport.canWriteCredentials && (policy?.encryptionAvailable ?? true);
  const [workerCa, setWorkerCa] = useState('');
  const [workerAck, setWorkerAck] = useState(false);

  const [savingConn, setSavingConn] = useState(false);
  const [connError, setConnError] = useState('');
  const [connNotice, setConnNotice] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const openForm = editing?.namespace ?? (creating ? '' : null);
  useEffect(() => {
    if (openForm === null) return;
    setFormError('');
    setListError('');
    setConfirmingRemove(false);
    setNameInput(editing && editing.name !== editing.namespace ? editing.name : '');
    setNsInput(editing?.namespace ?? '');
    setDefaultUrlInput(editing?.defaultBaseUrl ?? '');
    setProdLock(editing?.productionLocked ?? false);
    if (editing) loadConnection(editing);
    // Refreshed project data must not replace what is being typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openForm]);

  const filteredProjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(project => {
      const servicesText = project.services.map(svc => `${svc.name} ${svc.deployment}`).join(' ');
      return `${project.name} ${project.namespace} ${project.defaultBaseUrl ?? ''} ${servicesText}`
        .toLowerCase()
        .includes(q);
    });
  }, [projects, query]);

  function loadConnection(project: Project) {
    setKubeUrl(project.clusterUrl ?? '');
    setKubeToken('');
    setKubeCa(project.clusterCa ?? '');
    setPromAuthMode(project.prometheusAuthMode ?? 'INDEPENDENT');
    setPromUrl(project.prometheusUrl ?? '');
    setPromCa(project.prometheusCa ?? '');
    setPromToken('');
    setVerifyOnSave(true);
    setReadOnlyAck(project.hasClusterConnection);
    setIncludeWorker(false);
    setWorkerUrl(project.workerUrl ?? project.clusterUrl ?? '');
    setWorkerNs(project.workerNamespace ?? 'loadpilot-workers');
    setWorkerToken('');
    setWorkerCa(project.workerCa ?? project.clusterCa ?? '');
    setWorkerAck(false);
    setConnError('');
    setConnNotice('');
    setInspectionActionResult(null);
  }

  async function verifyProjectInspection(project: Project) {
    if (verifyingInspection || renewingInspection) return;
    setVerifyingInspection(true);
    setConnError('');
    setInspectionActionResult(null);
    try {
      const outcome = await mutate<InspectionRenewalResult>(
        `/api/projects/${encodeURIComponent(project.namespace)}/connection/verify`, 'POST', {});
      setInspectionActionResult(outcome);
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
    } catch (reason) {
      setConnError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Cannot check the token.');
    } finally {
      setVerifyingInspection(false);
    }
  }

  async function renewProjectInspection(project: Project) {
    if (renewingInspection || verifyingInspection) return;
    setRenewingInspection(true);
    setConnError('');
    setInspectionActionResult(null);
    try {
      const outcome = await mutate<InspectionRenewalResult>(
        `/api/projects/${encodeURIComponent(project.namespace)}/connection/renew`, 'POST', {});
      setInspectionActionResult(outcome);
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
    } catch (reason) {
      setConnError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Cannot renew the token.');
    } finally {
      setRenewingInspection(false);
    }
  }

  async function disconnectProjectCluster(project: Project) {
    if (disconnectingConn) return;
    setDisconnectingConn(true);
    setConnError('');
    try {
      await mutate(`/api/projects/${encodeURIComponent(project.namespace)}/connection`, 'DELETE', undefined);
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
    } catch (reason) {
      setConnError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Cannot disconnect the cluster.');
    } finally {
      setDisconnectingConn(false);
    }
  }

  function closeForm() {
    router.push('/projects/', { scroll: false });
  }

  async function submitProject(event: FormEvent) {
    event.preventDefault();
    if (savingMeta) return;
    const ns = nsInput.trim().toLowerCase();
    if (!ns || !isDnsLabel(ns)) {
      setFormError('Enter a valid Kubernetes namespace (lowercase letters, digits, and hyphens, such as loadpilot-lab).');
      return;
    }
    const cleanUrl = defaultUrlInput.trim();
    if (cleanUrl) {
      const check = validateEndpointUrl(cleanUrl, { requireTls: false });
      if (!check.valid) {
        setFormError(check.error ?? 'Enter a valid http:// or https:// default service URL.');
        return;
      }
    }

    setSavingMeta(true);
    setFormError('');
    try {
      await mutate(`/api/projects/${encodeURIComponent(ns)}`, 'PUT', {
        name: nameInput.trim() || ns,
        defaultBaseUrl: cleanUrl,
        productionLocked: prodLock,
      });
      saveProjectMeta({
        namespace: ns,
        name: nameInput.trim(),
        defaultBaseUrl: cleanUrl,
        productionLocked: prodLock,
      });
      setSelectedProjectNamespace(ns);
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
      closeForm();
    } catch (reason) {
      setFormError(reason instanceof Error ? reason.message : 'Cannot save the project.');
    } finally {
      setSavingMeta(false);
    }
  }

  async function deleteProject(ns: string) {
    setListError('');
    try {
      await mutate(`/api/projects/${encodeURIComponent(ns)}`, 'DELETE', undefined);
      removeStoredProject(ns);
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
      closeForm();
    } catch (reason) {
      setListError(reason instanceof Error ? reason.message : 'Cannot remove the project.');
      setConfirmingRemove(false);
    }
  }

  async function onBundleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > CONNECTION_FILE_LIMIT) {
      setConnError('Connection file is too large.');
      return;
    }
    try {
      const parsed = importConnectionBundleFiles([{ name: file.name, text: await file.text() }]);
      setKubeUrl(parsed.connection.kubernetesUrl);
      setKubeCa(parsed.connection.kubernetesCa);
      setKubeToken(parsed.connection.kubernetesToken);
      setPromUrl(parsed.connection.prometheusUrl);
      setPromCa(parsed.connection.prometheusCa);
      setPromToken(parsed.connection.prometheusToken);
      setConnNotice('Connection file loaded');
      setConnError('');
    } catch (reason) {
      setConnError(reason instanceof Error ? reason.message : 'Cannot read this file.');
    } finally {
      event.target.value = '';
    }
  }

  async function submitProjectConnection(event: FormEvent, project: Project) {
    event.preventDefault();
    if (savingConn) return;

    const kubeCheck = validateEndpointUrl(kubeUrl.trim(), { requireTls: true });
    if (!kubeCheck.valid) { setConnError(`Kubernetes URL: ${kubeCheck.error ?? 'Enter a valid https:// URL.'}`); return; }
    if (!project.hasClusterConnection && !isValidBearerToken(kubeToken.trim())) {
      setConnError('Enter a valid cluster token.');
      return;
    }
    if (kubeToken.trim() && !isValidBearerToken(kubeToken.trim())) {
      setConnError('Enter a valid cluster token.');
      return;
    }
    if (kubeCa.trim()) {
      const caCheck = validatePemCertificate(kubeCa);
      if (!caCheck.valid) { setConnError(`Cluster CA: ${caCheck.error}`); return; }
    }
    if (promUrl.trim()) {
      const promCheck = validateEndpointUrl(promUrl.trim(), { requireTls: true });
      if (!promCheck.valid) { setConnError(`Prometheus URL: ${promCheck.error ?? 'Enter a valid https:// URL.'}`); return; }
    }
    if (promCa.trim()) {
      const caCheck = validatePemCertificate(promCa);
      if (!caCheck.valid) { setConnError(`Prometheus CA: ${caCheck.error}`); return; }
    }
    if (!readOnlyAck) { setConnError('Confirm that this token is read-only.'); return; }

    if (includeWorker) {
      const wCheck = validateEndpointUrl(workerUrl.trim(), { requireTls: true });
      if (!wCheck.valid) { setConnError(`Worker API URL: ${wCheck.error ?? 'Enter a valid https:// URL.'}`); return; }
      if (!workerNs.trim() || !isDnsLabel(workerNs.trim())) { setConnError('Enter a valid worker namespace.'); return; }
      if (workerCa.trim()) {
        const caCheck = validatePemCertificate(workerCa);
        if (!caCheck.valid) { setConnError(`Worker CA: ${caCheck.error}`); return; }
      }
      if (!isValidBearerToken(workerToken.trim())) { setConnError('Enter a valid worker ServiceAccount token.'); return; }
      if (!workerAck) { setConnError('Confirm that this namespace is only for the worker.'); return; }
    }

    setSavingConn(true);
    setConnError('');
    setConnNotice('');
    try {
      await mutate(`/api/projects/${encodeURIComponent(project.namespace)}/connection`, 'PUT', {
        revision: project.connectionRevision,
        kubernetesUrl: kubeUrl.trim(),
        kubernetesCa: kubeCa.trim(),
        kubernetesToken: kubeToken.trim(),
        prometheusUrl: promUrl.trim(),
        prometheusCa: promCa.trim(),
        prometheusToken: promAuthMode === 'SHARED_KUBERNETES' ? '' : promToken.trim(),
        prometheusAuthMode: promUrl.trim() ? promAuthMode : 'INDEPENDENT',
        readOnlyAcknowledged: readOnlyAck,
        verifyAndEnroll: verifyOnSave,
      });

      if (includeWorker) {
        await mutate(`/api/projects/${encodeURIComponent(project.namespace)}/worker`, 'PUT', {
          version: project.workerVersion,
          url: workerUrl.trim(),
          ca: workerCa.trim(),
          namespace: workerNs.trim(),
          token: workerToken.trim(),
          scopeAcknowledged: workerAck,
        });
      }

      window.dispatchEvent(new Event('loadpilot:projects-changed'));
      setKubeToken('');
      setPromToken('');
      setWorkerToken('');
      setIncludeWorker(false);
      setConnNotice('Cluster connection saved');
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === 'SECURE_TRANSPORT_REQUIRED') {
        setKubeToken('');
        setPromToken('');
        setWorkerToken('');
        setReadOnlyAck(false);
        setWorkerAck(false);
        setConnError(SECURE_TRANSPORT_REJECTION_MESSAGE);
      } else {
        setConnError(reason instanceof Error ? reason.message : 'Cannot save the cluster connection.');
      }
    } finally {
      setSavingConn(false);
    }
  }

  const wizardNamespace = params.get('project');
  const wizardProject = projects.find(project => project.namespace === wizardNamespace);

  function openWizard(openerId: string, namespace?: string, mode?: 'renew') {
    returnFocus.current = openerId;
    const target = namespace ? `&project=${encodeURIComponent(namespace)}` : '';
    router.push(`/projects/?wizard=1${mode ? `&mode=${mode}` : ''}${target}`, { scroll: false });
  }

  /** Choosing services is a new history entry, so the browser's Back button returns to the first step. */
  function showWizardStep(step: 'connect' | 'services', namespace: string) {
    const address = `/projects/?wizard=1&project=${encodeURIComponent(namespace)}${step === 'services' ? '&step=services' : ''}`;
    if (step === 'services') router.push(address, { scroll: false });
    else router.replace(address, { scroll: false });
  }

  function closeWizard() {
    returnFocus.current ??= CONNECT_BUTTON;
    router.replace('/projects/', { scroll: false });
  }

  const connectionForm = editing && (
    <section className={styles.formPanel} aria-labelledby="project-connection-title">
      <div className={styles.panelHead}>
        <BrandLogo brand="kubernetes" size={20} />
        <h2 id="project-connection-title">Cluster connection</h2>
        {editing.hasClusterConnection && (
          <div className={styles.headActions}>
            {editing.inspectionAutoRenewable ? (
              <Button variant="secondary" busy={renewingInspection} disabled={verifyingInspection} onClick={() => void renewProjectInspection(editing)}>Renew token</Button>
            ) : (
              <Button variant="secondary" busy={verifyingInspection} disabled={renewingInspection} onClick={() => void verifyProjectInspection(editing)}>Turn on automatic renewal</Button>
            )}
            <Button variant="secondary" busy={disconnectingConn} onClick={() => void disconnectProjectCluster(editing)}>Disconnect cluster</Button>
          </div>
        )}
      </div>
      {!editing.hasClusterConnection ? (
        <div className={styles.formBody}>
          <div><Button variant="secondary" onClick={() => openWizard(CONNECT_BUTTON, editing.namespace)}>Connect cluster</Button></div>
        </div>
      ) : (
        <form className={styles.formBody} onSubmit={event => void submitProjectConnection(event, editing)} noValidate aria-busy={savingConn}>
          {!transport.canWriteCredentials && <Notice title={transport.warningTitle} tone="error">{transport.warningMessage}</Notice>}
          {policy && !policy.encryptionAvailable && (
            <Notice title="Tokens cannot be saved" tone="error">Ask your administrator to turn on credential encryption.</Notice>
          )}
          {inspectionActionResult && (
            <Notice
              title={inspectionActionResult.renewed ? 'Token renewed' : inspectionActionResult.autoRenewable ? 'Automatic renewal is on' : 'Automatic renewal is not on'}
              tone={inspectionActionResult.renewed || inspectionActionResult.autoRenewable ? 'info' : 'warning'}
            >
              {inspectionActionResult.renewed || inspectionActionResult.autoRenewable ? null : cleanUserMessage(inspectionActionResult.message)}
            </Notice>
          )}
          {connNotice && <p className={styles.savedText} role="status">{connNotice}</p>}

          <div className={styles.formGrid}>
            <TextField id="project-kube-url" label="Kubernetes URL" type="url" value={kubeUrl}
              placeholder="https://cluster.example.com:6443" onChange={event => setKubeUrl(event.target.value)} />
            <TextField id="project-kube-token" label="New cluster token" type="password" autoComplete="off" value={kubeToken}
              hint="Leave empty to keep the saved token." onChange={event => setKubeToken(event.target.value)} />
          </div>
          {editing.kubernetesTokenExpiresAt && !editing.inspectionAutoRenewable && (
            <p className={styles.expiry}>The saved token expires {formatUtcDateTime(editing.kubernetesTokenExpiresAt)}.</p>
          )}

          <label className={styles.checkRow}>
            <input type="checkbox" checked={verifyOnSave} onChange={event => setVerifyOnSave(event.target.checked)} />
            <span>Renew the token automatically</span>
          </label>
          <label className={styles.checkRow}>
            <input type="checkbox" checked={readOnlyAck} onChange={event => setReadOnlyAck(event.target.checked)} />
            <span>This token can only read {editing.namespace}</span>
          </label>

          <details className={styles.inlineDetails}>
            <summary>Certificate and Prometheus</summary>
            <div className={styles.detailsBody}>
              <label className={styles.textareaField}>
                <span>Cluster CA certificate (PEM)</span>
                <textarea rows={3} value={kubeCa} placeholder="-----BEGIN CERTIFICATE-----" onChange={event => setKubeCa(event.target.value)} />
              </label>
              <div className={styles.formGrid}>
                <TextField id="project-prom-url" label="Prometheus URL" type="url" value={promUrl}
                  placeholder={promAuthMode === 'SHARED_KUBERNETES'
                    ? 'https://cluster.example.com:6443/api/v1/namespaces/monitoring/services/prometheus:9090/proxy'
                    : 'https://prometheus.example.com'}
                  onChange={event => setPromUrl(event.target.value)} />
                <SelectField id="project-prom-auth" label="Prometheus token" value={promAuthMode}
                  onChange={event => setPromAuthMode(event.target.value === 'SHARED_KUBERNETES' ? 'SHARED_KUBERNETES' : 'INDEPENDENT')}>
                  <option value="INDEPENDENT">Its own token</option>
                  <option value="SHARED_KUBERNETES">The cluster token</option>
                </SelectField>
              </div>
              {promAuthMode === 'INDEPENDENT' && (
                <>
                  <TextField id="project-prom-token" label="New Prometheus token" type="password" autoComplete="off" value={promToken}
                    onChange={event => setPromToken(event.target.value)} />
                  <label className={styles.textareaField}>
                    <span>Prometheus CA certificate (PEM)</span>
                    <textarea rows={2} value={promCa} placeholder="-----BEGIN CERTIFICATE-----" onChange={event => setPromCa(event.target.value)} />
                  </label>
                </>
              )}
            </div>
          </details>

          <details className={styles.inlineDetails} open={includeWorker} onToggle={event => setIncludeWorker(event.currentTarget.open)}>
            <summary>{editing.hasWorkerConnection ? 'Replace worker' : 'Add worker'}</summary>
            <div className={styles.detailsBody}>
              <div className={styles.formGrid}>
                <TextField id="project-worker-url" label="Worker Kubernetes URL" type="url" value={workerUrl}
                  placeholder="https://cluster.example.com:6443" onChange={event => setWorkerUrl(event.target.value)} />
                <TextField id="project-worker-ns" label="Worker namespace" value={workerNs}
                  placeholder="loadpilot-workers" onChange={event => setWorkerNs(event.target.value)} />
              </div>
              <TextField id="project-worker-token" label="Worker token" type="password" autoComplete="off" value={workerToken}
                onChange={event => setWorkerToken(event.target.value)} />
              <label className={styles.textareaField}>
                <span>Worker CA certificate (PEM)</span>
                <textarea rows={2} value={workerCa} placeholder="-----BEGIN CERTIFICATE-----" onChange={event => setWorkerCa(event.target.value)} />
              </label>
              <label className={styles.checkRow}>
                <input type="checkbox" checked={workerAck} onChange={event => setWorkerAck(event.target.checked)} />
                <span>This token can only start workers in this namespace</span>
              </label>
            </div>
          </details>

          {connError && <p className={styles.errorText} role="alert">{connError}</p>}
          <div className={styles.formActions}>
            <Button variant="secondary" type="submit" busy={savingConn} disabled={!canWriteCredentials}>Save connection</Button>
            <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={event => void onBundleFile(event)} />
            <Button variant="secondary" onClick={() => fileRef.current?.click()}>Fill in from connection file</Button>
          </div>
        </form>
      )}
    </section>
  );

  const showingForm = creating || Boolean(editing);
  const connectButton = (secondary: boolean) => (
    <Button id={CONNECT_BUTTON} variant={secondary ? 'secondary' : 'primary'} onClick={() => openWizard(CONNECT_BUTTON)}>Connect cluster</Button>
  );
  const createLink = <Link className={`${formStyles.button} ${formStyles.secondary}`} href="/projects/?new=1">New project</Link>;

  if (loading && projects.length === 0) {
    return (
      <>
        <PageHeading title="Projects" />
        <Skeleton label="Loading projects" />
      </>
    );
  }

  if (loadError && projects.length === 0) {
    return (
      <>
        <PageHeading title="Projects" />
        <Notice title="Cannot load projects" tone="error">
          <p>{loadError}</p>
          <Button variant="secondary" onClick={refresh}>Try again</Button>
        </Notice>
      </>
    );
  }

  return (
    <>
      <PageHeading
        title={editing && !wizardOpen ? editing.name : creating ? 'New project' : 'Projects'}
        breadcrumbs={showingForm && !wizardOpen ? [{ label: 'Projects', href: '/projects/' }] : undefined}
        actions={wizardOpen ? undefined : editing ? (
          editing.services.length === 0 && (confirmingRemove ? (
            <div className={styles.formActions}>
              <Button variant="danger" onClick={() => void deleteProject(editing.namespace)}>Remove {editing.name}</Button>
              <Button variant="secondary" onClick={() => setConfirmingRemove(false)}>Keep project</Button>
            </div>
          ) : <Button variant="secondary" onClick={() => setConfirmingRemove(true)}>Remove project</Button>)
        ) : !showingForm && projects.length > 0 ? (
          <div className={styles.formActions}>{createLink}{connectButton(false)}</div>
        ) : undefined}
      />

      {listError && <Notice title="Project was not removed" tone="error">{listError}</Notice>}

      {wizardOpen && renewing && wizardProject?.hasClusterConnection ? (
        <RenewalPanel
          project={wizardProject}
          onReplaceAccess={() => router.replace(`/projects/?wizard=1&project=${encodeURIComponent(wizardProject.namespace)}`, { scroll: false })}
          onClose={closeWizard}
        />
      ) : wizardOpen ? (
        <ClusterOnboardingWizard
          initialProject={wizardProject}
          projects={projects}
          resumeNamespace={params.get('step') === 'services' ? params.get('project') : null}
          policy={policy}
          addressStep={params.get('step') === 'services' ? 'services' : 'connect'}
          onStep={showWizardStep}
          onClose={closeWizard}
          onComplete={ns => {
            setSelectedProjectNamespace(ns);
            refresh();
          }}
        />
      ) : showingForm ? (
        <div className={styles.forms}>
          <form className={styles.formPanel} onSubmit={event => void submitProject(event)} noValidate aria-busy={savingMeta}>
            <div className={styles.formBody}>
              <div className={styles.formGrid}>
                <TextField id="project-namespace" label="Kubernetes namespace" required disabled={Boolean(editing)}
                  value={nsInput} maxLength={63} placeholder="loadpilot-lab"
                  onChange={event => { setNsInput(event.target.value); setFormError(''); }} />
                <TextField id="project-name" label="Name" value={nameInput} maxLength={80} placeholder="Shop staging"
                  hint="Leave empty to use the namespace." onChange={event => setNameInput(event.target.value)} />
              </div>
              <TextField id="project-default-url" label="Default service URL" type="url" value={defaultUrlInput} maxLength={2048}
                placeholder="http://shop-gateway.loadpilot-lab.svc.cluster.local:8080" hint="Fills in the URL when you add a service."
                onChange={event => { setDefaultUrlInput(event.target.value); setFormError(''); }} />
              <div className={styles.checkLine}>
                <label className={styles.checkRow}>
                  <input type="checkbox" checked={prodLock} onChange={event => setProdLock(event.target.checked)} />
                  <span>Production lock</span>
                </label>
                <HelpTip label="Production lock">Load tests on this project need extra approval.</HelpTip>
              </div>
              {formError && <p className={styles.errorText} role="alert">{formError}</p>}
              <div className={styles.formActions}>
                <Button type="submit" busy={savingMeta}>{editing ? 'Save project' : 'Create project'}</Button>
                <Button variant="secondary" disabled={savingMeta} onClick={closeForm}>Cancel</Button>
              </div>
            </div>
          </form>
          {connectionForm}
        </div>
      ) : projects.length === 0 ? (
        <section className={styles.emptyPanel}>
          <h2>Connect your cluster</h2>
          <p>Loadpilot creates the project and finds its services.</p>
          <div className={styles.formActions}>{connectButton(false)}{createLink}</div>
        </section>
      ) : (
        <section className={styles.listPanel} aria-label="Projects">
          {(projects.length > 5 || query) && (
            <div className={styles.filters}>
              <label className={styles.search}>
                <Icon name="search" width={16} height={16} />
                <input type="search" aria-label="Search projects" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search projects" />
              </label>
            </div>
          )}
          {filteredProjects.length === 0 ? (
            <div className={styles.noMatches}>
              <p>No projects match “{query}”.</p>
              <Button variant="secondary" onClick={() => setQuery('')}>Clear search</Button>
            </div>
          ) : (
            <table className={styles.table}>
              <thead>
                <tr>
                  <th scope="col">Project</th>
                  <th scope="col" className={styles.context}>Services</th>
                  <th scope="col">Connection</th>
                  <th scope="col"><span className={styles.srOnly}>Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {(showAll ? filteredProjects : filteredProjects.slice(0, ROW_LIMIT)).map(project => {
                  const connection = projectConnection(project);
                  const ns = encodeURIComponent(project.namespace);
                  return (
                    <tr key={project.namespace} className={rowLink.row}>
                      <th scope="row">
                        <Link className={`${styles.name} ${rowLink.link}`} href="/targets/" onClick={() => setSelectedProjectNamespace(project.namespace)}>
                          {project.name}
                        </Link>
                        {project.productionLocked && <Icon name="lock" width={13} height={13} className={styles.lock} role="img" aria-hidden={undefined} aria-label="Production lock" />}
                        {project.name !== project.namespace && <small>{project.namespace}</small>}
                      </th>
                      <td className={styles.context}>{summarizeServices(project)}</td>
                      <td><StatusBadge tone={connection.tone}>{connection.label}</StatusBadge></td>
                      <td className={styles.actionsCell}>
                        <div className={`${styles.rowActions} ${rowLink.control}`}>
                          {!project.hasClusterConnection ? (
                            <Button variant="secondary" id={`connect-${project.namespace}`} onClick={() => openWizard(`connect-${project.namespace}`, project.namespace)}>Connect cluster</Button>
                          ) : !project.inspectionAutoRenewable ? (
                            <Button variant="secondary" id={`renew-${project.namespace}`} onClick={() => openWizard(`renew-${project.namespace}`, project.namespace, 'renew')}>Turn on automatic renewal</Button>
                          ) : null}
                          <Link className={`${formStyles.button} ${formStyles.secondary}`} href={`/projects/?edit=${ns}`} aria-label={`Edit ${project.name}`}>Edit</Link>
                          <Icon name="chevron" width={16} height={16} className={rowLink.chevron} />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {!showAll && filteredProjects.length > ROW_LIMIT && (
            <div className={styles.more}><Button variant="secondary" onClick={() => setShowAll(true)}>Show more</Button></div>
          )}
        </section>
      )}
    </>
  );
}
