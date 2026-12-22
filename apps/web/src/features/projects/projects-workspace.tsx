'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Fragment, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { Button, Notice, TextField } from '../../components/form-controls';
import { PageHeading } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import { useSystemScope } from '../../components/system-scope';
import { ApiError, api, mutate } from '../../lib/api';
import { formatUtcDateTime } from '../../lib/format';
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

function projectConnectionBadge(project: Project): { label: string; tone: 'success' | 'info' | 'warning' | 'danger' | 'neutral'; sub: string } {
  if (!project.hasClusterConnection) {
    return { label: 'Not connected', tone: 'neutral', sub: '' };
  }
  const status = project.inspectionRenewalStatus || 'NOT_ENROLLED';
  const expMs = project.kubernetesTokenExpiresAt ? Date.parse(project.kubernetesTokenExpiresAt) : NaN;
  const expired = Number.isFinite(expMs) && expMs <= Date.now();
  if (expired || status === 'ACTION_REQUIRED') {
    return { label: 'Action required', tone: 'danger', sub: expired ? 'Inspection token expired' : 'Re-authorization needed' };
  }
  if (status === 'RENEWING') {
    return { label: 'Renewing', tone: 'info', sub: 'Rotating inspection token…' };
  }
  if (status === 'RECONNECTING') {
    return { label: 'Reconnecting', tone: 'warning', sub: 'Retrying cluster connection' };
  }
  if (status === 'PERMISSION_DENIED') {
    return { label: 'Partially available', tone: 'warning', sub: 'Renewal RBAC needed' };
  }
  if (project.inspectionAutoRenewable) {
    return {
      label: 'Connected',
      tone: 'success',
      sub: project.hasWorkerConnection ? 'Auto-renewing · Worker ready' : 'Auto-renewing inspection',
    };
  }
  return {
    label: 'Connected',
    tone: 'warning',
    sub: 'Legacy token · Enable auto-renewal',
  };
}

const CONNECT_BUTTON = 'projects-connect-cluster';

export function ProjectsWorkspace() {
  const router = useRouter();
  const params = useSearchParams();
  const {
    projects,
    loading,
    selectedProjectNamespace,
    setSelectedProjectNamespace,
    refresh,
  } = useSystemScope();

  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(params.get('new') === '1');
  const [editingNs, setEditingNs] = useState<string | null>(null);
  const [nameInput, setNameInput] = useState('');
  const [nsInput, setNsInput] = useState('');
  const [defaultUrlInput, setDefaultUrlInput] = useState('');
  const [prodLock, setProdLock] = useState(false);
  const [savingMeta, setSavingMeta] = useState(false);
  const [formError, setFormError] = useState('');
  const [listError, setListError] = useState('');
  const [confirmDeleteNs, setConfirmDeleteNs] = useState<string | null>(null);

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

  // Shared Project Cluster & Worker connection drawer
  const [connectNs, setConnectNs] = useState<string | null>(null);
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

  useEffect(() => {
    const wantNew = params.get('new') === '1';
    setCreating(wantNew);
    if (wantNew) {
      setEditingNs(null);
      setConnectNs(null);
    }
  }, [params]);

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

  function openCreate() {
    setEditingNs(null);
    setConnectNs(null);
    setNameInput('');
    setNsInput('');
    setDefaultUrlInput('');
    setProdLock(false);
    setFormError('');
    setCreating(true);
  }

  function openEdit(project: Project) {
    setCreating(false);
    setConnectNs(null);
    setEditingNs(project.namespace);
    setNameInput(project.name === project.namespace ? '' : project.name);
    setNsInput(project.namespace);
    setDefaultUrlInput(project.defaultBaseUrl ?? '');
    setProdLock(project.productionLocked);
    setFormError('');
  }

  function openConnect(project: Project) {
    setCreating(false);
    setEditingNs(null);
    setConnectNs(project.namespace);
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
      setConnError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Could not verify inspection access.');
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
      setConnError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Could not renew inspection token.');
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
      setConnectNs(null);
    } catch (reason) {
      setConnError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Could not disconnect cluster.');
    } finally {
      setDisconnectingConn(false);
    }
  }

  function closeForm() {
    setCreating(false);
    setEditingNs(null);
    setFormError('');
    if (params.get('new') === '1') router.replace('/projects/', { scroll: false });
  }

  async function submitProject(event: FormEvent) {
    event.preventDefault();
    if (savingMeta) return;
    const ns = nsInput.trim().toLowerCase();
    if (!ns || !isDnsLabel(ns)) {
      setFormError('Enter a valid Kubernetes namespace (lowercase letters, digits, and hyphens, e.g. loadpilot-lab).');
      return;
    }
    const cleanUrl = defaultUrlInput.trim();
    if (cleanUrl) {
      const check = validateEndpointUrl(cleanUrl, { requireTls: false });
      if (!check.valid) {
        setFormError(check.error ?? 'Enter a valid http:// or https:// default API base URL.');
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
      setFormError(reason instanceof Error ? reason.message : 'Could not save project.');
    } finally {
      setSavingMeta(false);
    }
  }

  async function deleteProject(ns: string) {
    setListError('');
    try {
      await mutate(`/api/projects/${encodeURIComponent(ns)}`, 'DELETE', undefined);
      removeStoredProject(ns);
      setConfirmDeleteNs(null);
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
    } catch (reason) {
      setListError(reason instanceof Error ? reason.message : 'Could not remove project.');
      setConfirmDeleteNs(null);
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
      setConnNotice('Bundle imported. Confirm scope and save.');
      setConnError('');
    } catch (reason) {
      setConnError(reason instanceof Error ? reason.message : 'Could not parse connection bundle.');
    } finally {
      event.target.value = '';
    }
  }

  async function submitProjectConnection(event: FormEvent, project: Project) {
    event.preventDefault();
    if (savingConn) return;

    const kubeCheck = validateEndpointUrl(kubeUrl.trim(), { requireTls: true });
    if (!kubeCheck.valid) { setConnError(`Cluster API URL: ${kubeCheck.error ?? 'Enter a valid https:// URL.'}`); return; }
    if (!project.hasClusterConnection && !isValidBearerToken(kubeToken.trim())) {
      setConnError('Enter a valid read-only ServiceAccount bearer token.');
      return;
    }
    if (kubeToken.trim() && !isValidBearerToken(kubeToken.trim())) {
      setConnError('Enter a valid read-only ServiceAccount bearer token.');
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
    if (!readOnlyAck) { setConnError('Confirm the read-only inspection scope checkbox.'); return; }

    if (includeWorker) {
      const wCheck = validateEndpointUrl(workerUrl.trim(), { requireTls: true });
      if (!wCheck.valid) { setConnError(`Worker API URL: ${wCheck.error ?? 'Enter a valid https:// URL.'}`); return; }
      if (!workerNs.trim() || !isDnsLabel(workerNs.trim())) { setConnError('Enter a valid runner namespace.'); return; }
      if (workerCa.trim()) {
        const caCheck = validatePemCertificate(workerCa);
        if (!caCheck.valid) { setConnError(`Worker CA: ${caCheck.error}`); return; }
      }
      if (!isValidBearerToken(workerToken.trim())) { setConnError('Enter a valid worker ServiceAccount token.'); return; }
      if (!workerAck) { setConnError('Confirm the runner namespace scope checkbox.'); return; }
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
      setConnectNs(null);
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === 'SECURE_TRANSPORT_REQUIRED') {
        setKubeToken('');
        setPromToken('');
        setWorkerToken('');
        setReadOnlyAck(false);
        setWorkerAck(false);
        setConnError(SECURE_TRANSPORT_REJECTION_MESSAGE);
      } else {
        setConnError(reason instanceof Error ? reason.message : 'Could not save project cluster connection.');
      }
    } finally {
      setSavingConn(false);
    }
  }

  const wizardNamespace = params.get('project');
  const wizardProject = projects.find(project => project.namespace === wizardNamespace);

  function openWizard(openerId: string, namespace?: string, mode?: 'renew') {
    setCreating(false);
    setEditingNs(null);
    setConnectNs(null);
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

  const showingForm = creating || Boolean(editingNs);

  return (
    <>
      <PageHeading
        title={editingNs ? `Edit project · ${editingNs}` : creating ? 'New project' : 'Projects'}
        breadcrumbs={
          creating
            ? [{ label: 'Projects', href: '/projects/' }, { label: 'New project' }]
            : editingNs
              ? [{ label: 'Projects' }, { label: editingNs }]
              : undefined
        }
        actions={
          !showingForm && !wizardOpen && (
            <div className={styles.formActions}>
              <Button id={CONNECT_BUTTON} onClick={() => openWizard(CONNECT_BUTTON)}>
                <Icon name="activity" width={15} height={15} />Connect cluster
              </Button>
              <Button variant="secondary" onClick={openCreate}>
                <Icon name="plus" width={15} height={15} />New project
              </Button>
            </div>
          )
        }
      />

      {wizardOpen && loading && projects.length === 0 ? (
        <p role="status">Loading projects…</p>
      ) : wizardOpen && renewing && wizardProject?.hasClusterConnection ? (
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
        <form className={styles.formPanel} onSubmit={event => void submitProject(event)} noValidate aria-busy={savingMeta}>
          <div className={styles.formBody}>
            <div className={styles.formGrid}>
              <TextField
                id="project-namespace"
                label="Kubernetes namespace *"
                required
                disabled={Boolean(editingNs)}
                value={nsInput}
                maxLength={63}
                placeholder="e.g. loadpilot-lab"
                onChange={event => { setNsInput(event.target.value); setFormError(''); }}
              />
              <TextField
                id="project-name"
                label="Display name (optional)"
                value={nameInput}
                maxLength={80}
                placeholder="e.g. Shop staging"
                onChange={event => setNameInput(event.target.value)}
              />
            </div>

            <TextField
              id="project-default-url"
              label="Default API base URL (optional)"
              type="url"
              value={defaultUrlInput}
              maxLength={2048}
              placeholder="e.g. http://shop-gateway.loadpilot-lab.svc.cluster.local:8080"
              hint="Pre-fills API base URL for new services in this project."
              onChange={event => { setDefaultUrlInput(event.target.value); setFormError(''); }}
            />

            <label className={styles.lockRow}>
              <input
                type="checkbox"
                checked={prodLock}
                onChange={event => setProdLock(event.target.checked)}
              />
              <span>
                <strong>Production safety lock</strong>
                <small>Requires explicit authorization before running load tests.</small>
              </span>
            </label>

            {formError && <p className={styles.errorText} role="alert">{formError}</p>}

            <div className={styles.formActions}>
              <Button type="submit" busy={savingMeta}>{editingNs ? 'Save project' : 'Create project'}</Button>
              <Button variant="secondary" disabled={savingMeta} onClick={closeForm}>Cancel</Button>
            </div>
          </div>
        </form>
      ) : (
        <>
          {listError && <Notice title="Cannot remove project" tone="error">{listError}</Notice>}

          {loading && projects.length === 0 ? (
            <p role="status">Loading projects…</p>
          ) : projects.length === 0 ? (
            <section className={styles.emptyPanel}>
              <h2>No projects yet</h2>
              <div className={styles.formActions}>
                <Button onClick={() => openWizard(CONNECT_BUTTON)}>
                  <Icon name="activity" width={15} height={15} />Connect cluster
                </Button>
                <Button variant="secondary" onClick={openCreate}>
                  <Icon name="plus" width={15} height={15} />New project
                </Button>
              </div>
            </section>
          ) : (
            <section className={styles.listPanel} aria-label="Projects list">
              <div className={styles.filters}>
                <label className={styles.search}>
                  <Icon name="search" width={16} height={16} />
                  <span className={styles.srOnly}>Search projects</span>
                  <input
                    type="search"
                    value={query}
                    onChange={event => setQuery(event.target.value)}
                    placeholder="Search projects…"
                  />
                </label>
                {query && (
                  <button className={styles.clear} type="button" onClick={() => setQuery('')}>
                    Clear
                  </button>
                )}
                <div className={styles.extraControls}>
                  <span className={styles.resultCount} role="status">
                    {query
                      ? `${filteredProjects.length} of ${projects.length}`
                      : `${projects.length} ${projects.length === 1 ? 'project' : 'projects'}`}
                  </span>
                  <Button variant="secondary" disabled={loading} onClick={refresh} aria-label="Refresh projects">
                    <Icon name="refresh" width={14} height={14} />Refresh
                  </Button>
                </div>
              </div>

              {filteredProjects.length === 0 ? (
                <div className={styles.noMatches}>
                  <p>No projects match “{query}”.</p>
                  <Button variant="secondary" onClick={() => setQuery('')}>Clear search</Button>
                </div>
              ) : (
                <div className={styles.scroll} role="region" aria-label="Projects table" tabIndex={0}>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th scope="col">Project</th>
                        <th scope="col" className={styles.context}>Services</th>
                        <th scope="col" className={styles.context}>Connection</th>
                        <th scope="col" className={styles.actionsHeader}>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredProjects.map(project => {
                        const active = selectedProjectNamespace === project.namespace;
                        const serviceCount = project.services.length;
                        const isConnecting = connectNs === project.namespace;
                        const subtitle = project.defaultBaseUrl
                          || (project.name !== project.namespace ? project.namespace : 'Kubernetes namespace');

                        return (
                          <Fragment key={project.namespace}>
                            <tr data-active={active || undefined}>
                              <th scope="row">
                                <Link
                                  className={styles.identity}
                                  href="/targets/"
                                  onClick={() => setSelectedProjectNamespace(project.namespace)}
                                >
                                  <span className={styles.projectIcon}>
                                    <Icon name="layers" width={18} height={18} />
                                  </span>
                                  <span>
                                    <strong className={styles.projectTitleRow}>
                                      <span>{project.name}</span>
                                      {active && projects.length > 1 && <span className={styles.activeTag}>Active</span>}
                                      {project.productionLocked && (
                                        <span className={styles.lockTag}>Production lock</span>
                                      )}
                                    </strong>
                                    <small>{subtitle}</small>
                                  </span>
                                </Link>
                              </th>

                              <td className={styles.context}>
                                <Link
                                  className={styles.servicesCell}
                                  href="/targets/"
                                  onClick={() => setSelectedProjectNamespace(project.namespace)}
                                >
                                  <span className={styles.workload}>
                                    {serviceCount} {serviceCount === 1 ? 'service' : 'services'}
                                  </span>
                                  <small>{summarizeServices(project)}</small>
                                </Link>
                              </td>

                              <td className={styles.context}>
                                {(() => {
                                  const badge = projectConnectionBadge(project);
                                  return (
                                    <>
                                      <span className={styles.status} data-tone={badge.tone}>
                                        {badge.label}
                                      </span>
                                      {badge.sub && <small>{badge.sub}</small>}
                                    </>
                                  );
                                })()}
                              </td>

                              <td className={styles.actionsCell}>
                                <div className={styles.rowActions}>
                                  {!project.hasClusterConnection ? (
                                    <button
                                      type="button"
                                      id={`connect-${project.namespace}`}
                                      className={styles.actionBtn}
                                      onClick={() => openWizard(`connect-${project.namespace}`, project.namespace)}
                                    >
                                      <Icon name="activity" width={13} height={13} />Connect cluster
                                    </button>
                                  ) : !project.inspectionAutoRenewable ? (
                                    <button
                                      type="button"
                                      id={`renew-${project.namespace}`}
                                      className={styles.actionBtn}
                                      onClick={() => openWizard(`renew-${project.namespace}`, project.namespace, 'renew')}
                                    >
                                      <Icon name="refresh" width={13} height={13} />Enable auto-renewal
                                    </button>
                                  ) : null}
                                  <Link
                                    className={styles.actionBtn}
                                    href={`/targets/detail/?new=1&project=${encodeURIComponent(project.namespace)}`}
                                  >
                                    <Icon name="plus" width={13} height={13} />Add service
                                  </Link>
                                  {project.hasClusterConnection && (
                                    <button
                                      type="button"
                                      className={styles.actionBtn}
                                      aria-expanded={isConnecting}
                                      onClick={() => (isConnecting ? setConnectNs(null) : openConnect(project))}
                                    >
                                      <Icon name="lock" width={13} height={13} />
                                      Cluster
                                    </button>
                                  )}
                                  <button type="button" className={styles.actionBtn} onClick={() => openEdit(project)}>
                                    Edit
                                  </button>
                                  {serviceCount === 0 && (
                                    confirmDeleteNs === project.namespace ? (
                                      <>
                                        <button
                                          type="button"
                                          className={styles.actionDanger}
                                          onClick={() => void deleteProject(project.namespace)}
                                        >
                                          Confirm remove
                                        </button>
                                        <button
                                          type="button"
                                          className={styles.actionBtn}
                                          onClick={() => setConfirmDeleteNs(null)}
                                        >
                                          Cancel
                                        </button>
                                      </>
                                    ) : (
                                      <button
                                        type="button"
                                        className={styles.actionBtn}
                                        onClick={() => { setListError(''); setConfirmDeleteNs(project.namespace); }}
                                      >
                                        Remove
                                      </button>
                                    )
                                  )}
                                </div>
                              </td>
                            </tr>

                            {isConnecting && (
                              <tr className={styles.drawerRow}>
                                <td colSpan={4}>
                                  <form
                                    className={styles.connectDrawer}
                                    onSubmit={event => void submitProjectConnection(event, project)}
                                    noValidate
                                    aria-busy={savingConn}
                                  >
                                    <div className={styles.connectHead}>
                                      <div>
                                        <strong>Cluster connection · {project.name}</strong>
                                        <p>Shared by all services in <code>{project.namespace}</code>.</p>
                                      </div>
                                      <div>
                                        <input
                                          ref={fileRef}
                                          type="file"
                                          accept=".json,application/json"
                                          hidden
                                          onChange={event => void onBundleFile(event)}
                                        />
                                        <Button variant="secondary" onClick={() => fileRef.current?.click()}>
                                          <Icon name="upload" width={13} height={13} />Import JSON bundle
                                        </Button>
                                      </div>
                                    </div>

                                    {!transport.canWriteCredentials && (
                                      <Notice title={transport.warningTitle} tone="error">{transport.warningMessage}</Notice>
                                    )}
                                    {policy && !policy.encryptionAvailable && (
                                      <Notice title="Connection setup is unavailable" tone="error">Ask the platform operator to configure the connection encryption key.</Notice>
                                    )}
                                    {project.hasClusterConnection && (
                                      <div className={styles.renewalBanner}>
                                        <div className={styles.renewalMeta}>
                                          <strong>
                                            {project.inspectionAutoRenewable
                                              ? `Automatic token renewal active (v${project.connectionVersion})`
                                              : 'Legacy manual inspection token'}
                                          </strong>
                                          <small>
                                            {project.inspectionAccountName ? `${project.inspectionAccountName} · ` : ''}
                                            {project.kubernetesTokenExpiresAt
                                              ? `Expires ${formatUtcDateTime(project.kubernetesTokenExpiresAt)}`
                                              : 'Expiry not recorded'}
                                            {project.inspectionLastRenewedAt
                                              ? ` · Last renewed ${formatUtcDateTime(project.inspectionLastRenewedAt)}`
                                              : ''}
                                          </small>
                                        </div>
                                        <div className={styles.renewalActions}>
                                          {!project.inspectionAutoRenewable && (
                                            <Button variant="secondary" busy={verifyingInspection} disabled={renewingInspection} onClick={() => void verifyProjectInspection(project)}>
                                              Verify &amp; enable auto-renewal
                                            </Button>
                                          )}
                                          {project.inspectionAutoRenewable && (
                                            <Button variant="secondary" busy={renewingInspection} disabled={verifyingInspection} onClick={() => void renewProjectInspection(project)}>
                                              Renew token now
                                            </Button>
                                          )}
                                          <Button variant="secondary" disabled={disconnectingConn} onClick={() => void disconnectProjectCluster(project)}>
                                            Disconnect
                                          </Button>
                                        </div>
                                      </div>
                                    )}

                                    {inspectionActionResult && (
                                      <Notice
                                        title={inspectionActionResult.renewed
                                          ? 'Inspection token renewed'
                                          : inspectionActionResult.autoRenewable
                                            ? 'Automatic renewal enabled'
                                            : 'Inspection verification update'}
                                        tone={inspectionActionResult.renewed || inspectionActionResult.autoRenewable ? 'info' : 'warning'}
                                      >
                                        {cleanUserMessage(inspectionActionResult.message)}
                                        {inspectionActionResult.tokenExpiresAt && (
                                          <> Valid until {formatUtcDateTime(inspectionActionResult.tokenExpiresAt)}.</>
                                        )}
                                      </Notice>
                                    )}

                                    {connNotice && <Notice title="Bundle imported">{connNotice}</Notice>}

                                    <div className={styles.formGrid}>
                                      <TextField
                                        id={`proj-kube-url-${project.namespace}`}
                                        label="Kubernetes API URL *"
                                        type="url"
                                        value={kubeUrl}
                                        placeholder="https://127.0.0.1:16443"
                                        onChange={event => setKubeUrl(event.target.value)}
                                      />
                                      <TextField
                                        id={`proj-kube-token-${project.namespace}`}
                                        label={project.hasClusterConnection ? 'Read-only token (leave blank to keep current)' : 'Read-only ServiceAccount token *'}
                                        type="password"
                                        autoComplete="off"
                                        value={kubeToken}
                                        placeholder="Paste bearer token"
                                        onChange={event => setKubeToken(event.target.value)}
                                      />
                                    </div>

                                    <label className={styles.lockRow}>
                                      <input type="checkbox" checked={verifyOnSave} onChange={event => setVerifyOnSave(event.target.checked)} />
                                      <span>
                                        <strong>Verify identity &amp; enable automatic token renewal</strong>
                                        <small>Checks ServiceAccount identity and self-renewal RBAC on save.</small>
                                      </span>
                                    </label>

                                    <label className={styles.lockRow}>
                                      <input type="checkbox" checked={readOnlyAck} onChange={event => setReadOnlyAck(event.target.checked)} />
                                      <span>Read-only inspection token scoped to {project.namespace}</span>
                                    </label>

                                    <details className={styles.inlineDetails} open={Boolean(kubeCa || promUrl || promCa)}>
                                      <summary>Optional: Custom CA &amp; Prometheus</summary>
                                      <div className={styles.detailsBody}>
                                        <label className={styles.textareaField}>
                                          <span>Cluster CA certificate (PEM)</span>
                                          <textarea
                                            rows={3}
                                            value={kubeCa}
                                            placeholder="-----BEGIN CERTIFICATE-----"
                                            onChange={event => setKubeCa(event.target.value)}
                                          />
                                        </label>
                                        <label className={styles.selectField}>
                                          <span>Prometheus authentication mode</span>
                                          <select
                                            value={promAuthMode}
                                            onChange={event => setPromAuthMode(event.target.value === 'SHARED_KUBERNETES' ? 'SHARED_KUBERNETES' : 'INDEPENDENT')}
                                          >
                                            <option value="INDEPENDENT">Independent endpoint &amp; token</option>
                                            <option value="SHARED_KUBERNETES">Shared Kubernetes Service proxy (renews with cluster token)</option>
                                          </select>
                                        </label>
                                        <div className={styles.formGrid}>
                                          <TextField
                                            id={`proj-prom-url-${project.namespace}`}
                                            label={promAuthMode === 'SHARED_KUBERNETES' ? 'Prometheus K8s proxy URL (https)' : 'Prometheus URL (https)'}
                                            type="url"
                                            value={promUrl}
                                            placeholder={promAuthMode === 'SHARED_KUBERNETES'
                                              ? 'https://127.0.0.1:16443/api/v1/namespaces/monitoring/services/prometheus:9090/proxy'
                                              : 'https://127.0.0.1:19090'}
                                            onChange={event => setPromUrl(event.target.value)}
                                          />
                                          {promAuthMode === 'INDEPENDENT' && (
                                            <TextField
                                              id={`proj-prom-token-${project.namespace}`}
                                              label="Prometheus bearer token (optional)"
                                              type="password"
                                              autoComplete="off"
                                              value={promToken}
                                              onChange={event => setPromToken(event.target.value)}
                                            />
                                          )}
                                        </div>
                                        {promAuthMode === 'INDEPENDENT' && (
                                          <label className={styles.textareaField}>
                                            <span>Prometheus CA certificate (PEM, optional)</span>
                                            <textarea
                                              rows={2}
                                              value={promCa}
                                              placeholder="-----BEGIN CERTIFICATE-----"
                                              onChange={event => setPromCa(event.target.value)}
                                            />
                                          </label>
                                        )}
                                      </div>
                                    </details>

                                    <details
                                      className={styles.inlineDetails}
                                      open={includeWorker}
                                      onToggle={event => setIncludeWorker(event.currentTarget.open)}
                                    >
                                      <summary>Optional: Shared k6 Worker credential</summary>
                                      <div className={styles.detailsBody}>
                                        <div className={styles.formGrid}>
                                          <TextField
                                            id={`proj-worker-url-${project.namespace}`}
                                            label="Worker Kubernetes API URL *"
                                            type="url"
                                            value={workerUrl}
                                            placeholder="https://127.0.0.1:16443"
                                            onChange={event => setWorkerUrl(event.target.value)}
                                          />
                                          <TextField
                                            id={`proj-worker-ns-${project.namespace}`}
                                            label="Runner namespace *"
                                            value={workerNs}
                                            placeholder="loadpilot-workers"
                                            onChange={event => setWorkerNs(event.target.value)}
                                          />
                                        </div>
                                        <TextField
                                          id={`proj-worker-token-${project.namespace}`}
                                          label="Worker ServiceAccount token *"
                                          type="password"
                                          autoComplete="off"
                                          value={workerToken}
                                          placeholder="Paste runner bearer token"
                                          onChange={event => setWorkerToken(event.target.value)}
                                        />
                                        <label className={styles.textareaField}>
                                          <span>Worker CA certificate (PEM, optional)</span>
                                          <textarea
                                            rows={2}
                                            value={workerCa}
                                            placeholder="-----BEGIN CERTIFICATE-----"
                                            onChange={event => setWorkerCa(event.target.value)}
                                          />
                                        </label>
                                        <label className={styles.lockRow}>
                                          <input type="checkbox" checked={workerAck} onChange={event => setWorkerAck(event.target.checked)} />
                                          <span>Runner token scoped to the approved runner namespace</span>
                                        </label>
                                      </div>
                                    </details>

                                    {connError && <p className={styles.errorText} role="alert">{connError}</p>}

                                    <div className={styles.formActions}>
                                      <Button type="submit" busy={savingConn} disabled={!canWriteCredentials}>Save cluster connection</Button>
                                      <Button variant="secondary" disabled={savingConn} onClick={() => setConnectNs(null)}>Cancel</Button>
                                    </div>
                                  </form>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}
        </>
      )}
    </>
  );
}
