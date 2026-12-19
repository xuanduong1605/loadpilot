'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Fragment, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { Button, Notice, TextField } from '../../components/form-controls';
import { PageHeading } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import { useSystemScope } from '../../components/system-scope';
import { ApiError, api, mutate } from '../../lib/api';
import { CONNECTION_FILE_LIMIT, readConnectionFile } from '../targets/connection-file';
import type { ConnectionPolicy } from '../targets/connection-types';
import { isDnsLabel, isValidBearerToken, validateEndpointUrl, validatePemCertificate } from '../targets/registration-validation';
import { credentialTransportEligibility, SECURE_TRANSPORT_REJECTION_MESSAGE } from '../targets/transport-eligibility';
import { removeStoredProject, saveProjectMeta, type Project } from './project-store';
import styles from './projects.module.css';

function summarizeServices(project: Project): string {
  if (project.services.length === 0) return 'No services yet';
  const names = project.services.slice(0, 2).map(svc => svc.deployment || svc.name);
  const rest = project.services.length - names.length;
  return rest > 0 ? `${names.join(', ')} +${rest} more` : names.join(', ');
}

function summarizeConnection(project: Project): string {
  if (project.hasWorkerConnection) return 'Cluster & worker ready';
  if (project.hasClusterConnection) return 'Read-only inspection';
  return 'Not configured';
}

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

  // Shared Project Cluster & Worker connection drawer
  const [connectNs, setConnectNs] = useState<string | null>(null);
  const [kubeUrl, setKubeUrl] = useState('');
  const [kubeToken, setKubeToken] = useState('');
  const [kubeCa, setKubeCa] = useState('');
  const [promUrl, setPromUrl] = useState('');
  const [promCa, setPromCa] = useState('');
  const [promToken, setPromToken] = useState('');
  const [readOnlyAck, setReadOnlyAck] = useState(false);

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
    setPromUrl(project.prometheusUrl ?? '');
    setPromCa(project.prometheusCa ?? '');
    setPromToken('');
    setReadOnlyAck(project.hasClusterConnection);
    setIncludeWorker(false);
    setWorkerUrl(project.workerUrl ?? project.clusterUrl ?? '');
    setWorkerNs(project.workerNamespace ?? 'loadpilot-workers');
    setWorkerToken('');
    setWorkerCa(project.workerCa ?? project.clusterCa ?? '');
    setWorkerAck(false);
    setConnError('');
    setConnNotice('');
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
      const parsed = readConnectionFile(await file.text());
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
        prometheusToken: promToken.trim(),
        readOnlyAcknowledged: readOnlyAck,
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
          !showingForm && (
            <Button onClick={openCreate}>
              <Icon name="plus" width={15} height={15} />New project
            </Button>
          )
        }
      />

      {showingForm ? (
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
                <Button onClick={openCreate}>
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
                                <span
                                  className={styles.status}
                                  data-tone={project.hasClusterConnection ? 'success' : 'neutral'}
                                >
                                  {project.hasClusterConnection ? 'Connected' : 'Not connected'}
                                </span>
                                {project.hasClusterConnection && <small>{summarizeConnection(project)}</small>}
                              </td>

                              <td className={styles.actionsCell}>
                                <div className={styles.rowActions}>
                                  <Link
                                    className={styles.actionBtn}
                                    href={`/targets/detail/?new=1&project=${encodeURIComponent(project.namespace)}`}
                                  >
                                    <Icon name="plus" width={13} height={13} />Add service
                                  </Link>
                                  <button
                                    type="button"
                                    className={styles.actionBtn}
                                    aria-expanded={isConnecting}
                                    onClick={() => (isConnecting ? setConnectNs(null) : openConnect(project))}
                                  >
                                    <Icon name="lock" width={13} height={13} />
                                    {project.hasClusterConnection ? 'Cluster' : 'Connect'}
                                  </button>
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
                                        <div className={styles.formGrid}>
                                          <TextField
                                            id={`proj-prom-url-${project.namespace}`}
                                            label="Prometheus URL (https)"
                                            type="url"
                                            value={promUrl}
                                            placeholder="https://127.0.0.1:19090"
                                            onChange={event => setPromUrl(event.target.value)}
                                          />
                                          <TextField
                                            id={`proj-prom-token-${project.namespace}`}
                                            label="Prometheus bearer token (optional)"
                                            type="password"
                                            autoComplete="off"
                                            value={promToken}
                                            onChange={event => setPromToken(event.target.value)}
                                          />
                                        </div>
                                        <label className={styles.textareaField}>
                                          <span>Prometheus CA certificate (PEM, optional)</span>
                                          <textarea
                                            rows={2}
                                            value={promCa}
                                            placeholder="-----BEGIN CERTIFICATE-----"
                                            onChange={event => setPromCa(event.target.value)}
                                          />
                                        </label>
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
