'use client';

import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { Button, Notice, TextField } from '../../components/form-controls';
import { StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import { useSystemScope } from '../../components/system-scope';
import { ApiError, api, mutate } from '../../lib/api';
import { saveProjectMeta } from '../projects/project-store';
import { CONNECTION_FILE_LIMIT, emptyConnection, readConnectionFile, type ConnectionValues } from './connection-file';
import type { ConnectionPolicy, PreviewInspection } from './connection-types';
import { isDnsLabel, isDnsSubdomain, isValidBearerToken, validateEndpointUrl, validatePemCertificate } from './registration-validation';
import { credentialTransportEligibility, SECURE_TRANSPORT_REJECTION_MESSAGE } from './transport-eligibility';
import type { Target, TargetInput } from './types';
import styles from './service-quick-add.module.css';

type WorkerDraft = { url: string; namespace: string; ca: string; token: string };
const emptyWorker: WorkerDraft = { url: '', namespace: 'loadpilot-workers', ca: '', token: '' };

type DiscoveredService = {
  serviceName: string;
  namespace: string;
  port: number;
  portName: string;
  scheme: string;
  url: string;
  type: string;
  selector: Record<string, string>;
};

type DiscoveredDeployment = {
  name: string;
  containers: string[];
  labels: Record<string, string>;
};

type DiscoveryResult = {
  collectedAt: string;
  namespace: string;
  status: { state: string; message: string };
  services: DiscoveredService[];
  deployments: DiscoveredDeployment[];
};

function checkTone(state: string): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (state === 'READY') return 'success';
  if (state === 'NOT_CONFIGURED' || state === 'NOT_COLLECTED') return 'neutral';
  if (state === 'INCOMPLETE' || state === 'BUSY' || state === 'CONTAINER_NOT_FOUND') return 'warning';
  return 'danger';
}

function checkLabel(state: string): string {
  if (state === 'READY') return 'Ready';
  if (state === 'NOT_CONFIGURED' || state === 'NOT_COLLECTED') return 'Not configured';
  if (state === 'DESTINATION_DENIED' || state === 'SCOPE_DENIED') return 'Origin denied';
  if (state === 'UNAUTHORIZED' || state === 'AUTHENTICATION_FAILED') return 'Auth failed';
  if (state === 'FORBIDDEN' || state === 'PERMISSION_DENIED') return 'Forbidden';
  return state.replaceAll('_', ' ');
}

function matchDeploymentForService(
  svc: DiscoveredService,
  deployments: DiscoveredDeployment[],
): DiscoveredDeployment | undefined {
  const selectorEntries = Object.entries(svc.selector ?? {});
  if (selectorEntries.length > 0) {
    const bySelector = deployments.find(dep =>
      selectorEntries.every(([key, val]) => dep.labels?.[key] === val),
    );
    if (bySelector) return bySelector;
  }
  return deployments.find(dep => dep.name === svc.serviceName);
}

export function ServiceQuickAdd({
  initialProject,
  onSaved,
  onCancel,
}: {
  initialProject?: string | null;
  onSaved: (target: Target, check: boolean) => void;
  onCancel: () => void;
}) {
  const { projects, selectedProjectNamespace } = useSystemScope();

  const defaultNs =
    initialProject?.trim()
    || (selectedProjectNamespace && selectedProjectNamespace !== 'all' ? selectedProjectNamespace : '')
    || projects[0]?.namespace
    || '';

  const [projectChoice, setProjectChoice] = useState(defaultNs || '__new__');
  const [customNamespace, setCustomNamespace] = useState(defaultNs ? '' : 'loadpilot-lab');
  const [userPickedProject, setUserPickedProject] = useState(false);
  const [newProjectProdLock, setNewProjectProdLock] = useState(false);
  const [newProjectDefaultUrl, setNewProjectDefaultUrl] = useState('');

  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [userEditedUrl, setUserEditedUrl] = useState(false);
  const [deployment, setDeployment] = useState('');
  const [container, setContainer] = useState('');

  // Auto-discovered core/v1 Services & apps/v1 Deployments
  const [discovering, setDiscovering] = useState(false);
  const [discovery, setDiscovery] = useState<DiscoveryResult>();
  const [discoveryNote, setDiscoveryNote] = useState('');
  const [selectedEndpoint, setSelectedEndpoint] = useState('');

  // Compact optional cluster connection drawer
  const [connectOpen, setConnectOpen] = useState(false);
  const [connectTab, setConnectTab] = useState<'direct' | 'bundle'>('direct');
  const [connection, setConnection] = useState<ConnectionValues>({ ...emptyConnection });
  const [readOnlyAck, setReadOnlyAck] = useState(false);

  const [connectWorker, setConnectWorker] = useState(false);
  const [worker, setWorker] = useState<WorkerDraft>({ ...emptyWorker });
  const [workerAck, setWorkerAck] = useState(false);

  const [bundleText, setBundleText] = useState('');
  const [bundleNotice, setBundleNotice] = useState('');

  const [policy, setPolicy] = useState<ConnectionPolicy>();
  const [browserSecure, setBrowserSecure] = useState(true);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<PreviewInspection>();
  const [probeError, setProbeError] = useState('');

  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (userPickedProject) return;
    if (defaultNs && projectChoice === '__new__') {
      setProjectChoice(defaultNs);
    }
  }, [defaultNs, projectChoice, userPickedProject]);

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

  const namespace = (projectChoice === '__new__' ? customNamespace : projectChoice).trim().toLowerCase();
  const matchedProject = projects.find(p => p.namespace === namespace);
  const projectDefaultUrl = matchedProject?.defaultBaseUrl?.trim() || (projectChoice === '__new__' ? newProjectDefaultUrl.trim() : '');
  const projectHasCluster = Boolean(matchedProject?.hasClusterConnection);
  const seedTargetId = matchedProject?.services[0]?.id ?? null;
  const isProd = matchedProject ? matchedProject.productionLocked : newProjectProdLock;
  const environment: TargetInput['environment'] = isProd ? 'PRODUCTION' : 'STAGING';

  const hasClusterCreds = connectOpen && (Boolean(connection.kubernetesUrl.trim()) || Boolean(connection.kubernetesToken.trim()));
  const hasWorkerCreds = connectOpen && connectWorker && (Boolean(worker.url.trim()) || Boolean(worker.token.trim()));

  // Prefill API base URL from Project default URL if user hasn't typed a custom one
  useEffect(() => {
    if (!userEditedUrl && projectDefaultUrl) {
      setBaseUrl(projectDefaultUrl);
      setSelectedEndpoint('__project_default__');
    }
  }, [projectDefaultUrl, userEditedUrl]);

  // Auto-discover core/v1 services using Project shared connection (or an existing connected target, or inline creds on manual click)
  const connRef = useRef(connection);
  connRef.current = connection;

  const discoverFromCluster = useCallback(async (mode: 'auto' | 'manual', signal?: AbortSignal) => {
    if (!namespace || !isDnsLabel(namespace)) {
      if (mode === 'manual') setDiscoveryNote('Enter a valid namespace first.');
      return;
    }
    const conn = connRef.current;
    const useInlineCreds = mode === 'manual' && Boolean(conn.kubernetesUrl.trim() && conn.kubernetesToken.trim());
    if (!useInlineCreds && !projectHasCluster && !seedTargetId) {
      if (mode === 'manual') setDiscoveryNote('Connect a cluster on the project or open Cluster connection below to discover services.');
      return;
    }

    setDiscovering(true);
    if (mode === 'manual') setDiscoveryNote('');
    try {
      const result = useInlineCreds
        ? await mutate<DiscoveryResult>('/api/integrations/discover-services', 'POST', {
            namespace,
            kubernetesUrl: conn.kubernetesUrl.trim(),
            kubernetesCa: conn.kubernetesCa.trim(),
            kubernetesToken: conn.kubernetesToken.trim(),
          })
        : projectHasCluster
          ? await api<DiscoveryResult>(`/api/projects/${encodeURIComponent(namespace)}/discover-services`, { signal })
          : await api<DiscoveryResult>(`/api/integrations/targets/${encodeURIComponent(seedTargetId!)}/discover-services`, { signal });

      if (signal?.aborted) return;
      setDiscovery(result);
      if (result.status.state !== 'READY') {
        if (mode === 'manual') setDiscoveryNote(result.status.message || 'Could not discover services from cluster.');
      } else if (result.services.length === 0 && mode === 'manual') {
        setDiscoveryNote(`No TCP core/v1 Services found in namespace ${namespace}.`);
      } else {
        setDiscoveryNote('');
      }
    } catch (reason) {
      if (mode === 'manual' && !signal?.aborted) {
        setDiscoveryNote(reason instanceof Error ? reason.message : 'Service discovery failed.');
      }
    } finally {
      if (!signal?.aborted) setDiscovering(false);
    }
  }, [namespace, projectHasCluster, seedTargetId]);

  useEffect(() => {
    setDiscovery(undefined);
    setDiscoveryNote('');
    if (!projectHasCluster && !seedTargetId) return;
    const controller = new AbortController();
    void discoverFromCluster('auto', controller.signal);
    return () => controller.abort();
  }, [projectHasCluster, seedTargetId, discoverFromCluster]);

  function onSelectDiscoveredEndpoint(value: string) {
    setSelectedEndpoint(value);
    if (!value) return;
    if (value === '__project_default__' && projectDefaultUrl) {
      setBaseUrl(projectDefaultUrl);
      setUserEditedUrl(false);
      setError('');
      return;
    }
    const svc = discovery?.services.find(item => `${item.serviceName}:${item.port}` === value);
    if (!svc) return;
    setBaseUrl(svc.url);
    setUserEditedUrl(true);
    setError('');
    if (!name.trim()) setName(svc.serviceName);
    const matchedDep = matchDeploymentForService(svc, discovery?.deployments ?? []);
    if (matchedDep) {
      if (!deployment.trim()) setDeployment(matchedDep.name);
      if (!container.trim() && matchedDep.containers[0]) setContainer(matchedDep.containers[0]);
    }
  }

  function buildTargetPayload(): TargetInput {
    return {
      name: name.trim(),
      baseUrl: baseUrl.trim(),
      environment,
      namespace,
      deployment: deployment.trim(),
      container: container.trim(),
      credentialRef: '',
      monitoringRef: '',
    };
  }

  function validateCore(): string | null {
    if (!name.trim()) return 'Enter a service name.';
    if (!namespace || !isDnsLabel(namespace)) return 'Choose a project or enter a valid lowercase Kubernetes namespace.';
    const urlCheck = validateEndpointUrl(baseUrl.trim(), { requireTls: false, allowedOrigins: policy?.allowedOrigins });
    if (!urlCheck.valid) return `API base URL: ${urlCheck.error ?? 'Enter a valid http:// or https:// URL.'}`;
    if (!deployment.trim() || !isDnsSubdomain(deployment.trim())) return 'Enter a valid Kubernetes Deployment name.';
    if (!container.trim() || !isDnsLabel(container.trim())) return 'Enter a valid container name (lowercase letters, digits, hyphens).';
    return null;
  }

  function validateConnection(): string | null {
    if (!connectOpen) return null;
    if (hasClusterCreds) {
      const k8sUrlErr = validateEndpointUrl(connection.kubernetesUrl.trim(), { requireTls: true, allowedOrigins: policy?.allowedOrigins });
      if (!k8sUrlErr.valid) return `Cluster API URL: ${k8sUrlErr.error ?? 'Enter a valid https:// URL.'}`;
      if (!isValidBearerToken(connection.kubernetesToken.trim())) return 'Enter a valid read-only ServiceAccount bearer token.';
      if (connection.kubernetesCa.trim()) {
        const caErr = validatePemCertificate(connection.kubernetesCa);
        if (!caErr.valid) return `Cluster CA: ${caErr.error ?? 'Invalid PEM certificate.'}`;
      }
      if (connection.prometheusUrl.trim()) {
        const promErr = validateEndpointUrl(connection.prometheusUrl.trim(), { requireTls: true, allowedOrigins: policy?.allowedOrigins });
        if (!promErr.valid) return `Prometheus URL: ${promErr.error ?? 'Enter a valid https:// URL.'}`;
      }
      if (!readOnlyAck) return 'Confirm the read-only token scope checkbox before saving cluster credentials.';
    }
    if (hasWorkerCreds) {
      const wUrlErr = validateEndpointUrl(worker.url.trim(), { requireTls: true, allowedOrigins: policy?.allowedOrigins });
      if (!wUrlErr.valid) return `Worker API URL: ${wUrlErr.error ?? 'Enter a valid https:// URL.'}`;
      if (!worker.namespace.trim() || !isDnsLabel(worker.namespace.trim())) return 'Enter a valid runner namespace.';
      if (!isValidBearerToken(worker.token.trim())) return 'Enter a valid worker ServiceAccount bearer token.';
      if (!workerAck) return 'Confirm the worker runner scope checkbox before saving worker credentials.';
    }
    return null;
  }

  async function applyBundle(raw: string) {
    setError('');
    setBundleNotice('');
    try {
      const parsed = readConnectionFile(raw);
      if (parsed.system.name) setName(parsed.system.name);
      if (parsed.system.baseUrl) {
        setBaseUrl(parsed.system.baseUrl);
        setUserEditedUrl(true);
      }
      if (parsed.system.deployment) setDeployment(parsed.system.deployment);
      if (parsed.system.container) setContainer(parsed.system.container);
      if (parsed.system.namespace) {
        const ns = parsed.system.namespace.trim().toLowerCase();
        setUserPickedProject(true);
        if (projects.some(p => p.namespace === ns)) {
          setProjectChoice(ns);
        } else {
          setProjectChoice('__new__');
          setCustomNamespace(ns);
        }
      }
      setConnection(parsed.connection);
      setConnectTab('direct');
      setConnectOpen(true);
      setBundleNotice('Imported bundle into the fields below. Review and save or test connection.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not parse connection bundle JSON.');
    }
  }

  async function onBundleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > CONNECTION_FILE_LIMIT) {
      setError('Connection file is too large.');
      return;
    }
    const text = await file.text();
    await applyBundle(text);
    event.target.value = '';
  }

  async function runPreflight() {
    const coreErr = validateCore();
    if (coreErr) { setProbeError(coreErr); return; }
    setProbing(true);
    setProbeError('');
    setProbeResult(undefined);
    try {
      const result = await mutate<PreviewInspection>('/api/integrations/preview-check', 'POST', {
        baseUrl: baseUrl.trim(),
        namespace,
        deployment: deployment.trim(),
        container: container.trim(),
        connection: hasClusterCreds ? {
          kubernetesUrl: connection.kubernetesUrl.trim(),
          kubernetesCa: connection.kubernetesCa.trim(),
          kubernetesToken: connection.kubernetesToken.trim(),
          prometheusUrl: connection.prometheusUrl.trim(),
          prometheusCa: connection.prometheusCa.trim(),
          prometheusToken: connection.prometheusToken.trim(),
          readOnlyAcknowledged: readOnlyAck,
        } : null,
        worker: hasWorkerCreds ? {
          url: worker.url.trim(),
          ca: worker.ca.trim(),
          namespace: worker.namespace.trim(),
          token: worker.token.trim(),
          scopeAcknowledged: workerAck,
        } : null,
      });
      setProbeResult(result);
    } catch (reason) {
      setProbeError(reason instanceof Error ? reason.message : 'Preflight check failed.');
    } finally {
      setProbing(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    const coreErr = validateCore();
    if (coreErr) { setError(coreErr); return; }
    const connErr = validateConnection();
    if (connErr) { setError(connErr); return; }

    setPending(true);
    setError('');
    try {
      const targetPayload = buildTargetPayload();
      let saved: Target;
      if (hasClusterCreds || hasWorkerCreds) {
        saved = await mutate<Target>('/api/integrations/systems', 'POST', {
          system: targetPayload,
          connection: hasClusterCreds ? {
            revision: 0,
            targetRevision: 1,
            kubernetesUrl: connection.kubernetesUrl.trim(),
            kubernetesCa: connection.kubernetesCa.trim(),
            kubernetesToken: connection.kubernetesToken.trim(),
            prometheusUrl: connection.prometheusUrl.trim(),
            prometheusCa: connection.prometheusCa.trim(),
            prometheusToken: connection.prometheusToken.trim(),
            readOnlyAcknowledged: readOnlyAck,
          } : null,
          worker: hasWorkerCreds ? {
            version: 0,
            targetRevision: 1,
            url: worker.url.trim(),
            ca: worker.ca.trim(),
            namespace: worker.namespace.trim(),
            token: worker.token.trim(),
            scopeAcknowledged: workerAck,
          } : null,
        });
      } else {
        saved = await mutate<Target>('/api/targets', 'POST', targetPayload);
      }

      saveProjectMeta({
        namespace,
        productionLocked: isProd,
        defaultBaseUrl: projectChoice === '__new__' && newProjectDefaultUrl.trim() ? newProjectDefaultUrl.trim() : undefined,
        clusterUrl: hasClusterCreds ? connection.kubernetesUrl.trim() : undefined,
      });
      if (projectChoice === '__new__') {
        void mutate(`/api/projects/${encodeURIComponent(namespace)}`, 'PUT', {
          name: namespace,
          defaultBaseUrl: newProjectDefaultUrl.trim(),
          productionLocked: isProd,
        }).catch(() => {});
      }
      window.dispatchEvent(new Event('loadpilot:targets-changed'));
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
      onSaved(saved, hasClusterCreds || hasWorkerCreds || projectHasCluster);
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === 'SECURE_TRANSPORT_REQUIRED') {
        setConnection(previous => ({ ...previous, kubernetesToken: '', prometheusToken: '' }));
        setWorker(previous => ({ ...previous, token: '' }));
        setReadOnlyAck(false);
        setWorkerAck(false);
        setError(SECURE_TRANSPORT_REJECTION_MESSAGE);
      } else {
        setError(reason instanceof Error ? reason.message : 'Could not save this service.');
      }
    } finally {
      setPending(false);
    }
  }

  const discoveredServices = discovery?.services ?? [];
  const hasSuggestions = discoveredServices.length > 0 || Boolean(projectDefaultUrl);

  return (
    <form className={styles.shell} onSubmit={event => void submit(event)} noValidate aria-busy={pending}>
      <section className={styles.card}>
        <div className={styles.cardHead}>
          <div className={styles.cardTitle}>
            <Icon name="server" width={15} height={15} />
            <h2>Service workload</h2>
          </div>
          {isProd && <StatusBadge tone="warning">Production lock</StatusBadge>}
        </div>

        <div className={styles.cardBody}>
          <div className={styles.row2}>
            <div className={styles.selectField}>
              <label htmlFor="service-project">Project (Namespace) *</label>
              <select
                id="service-project"
                value={projectChoice}
                onChange={event => {
                  setUserPickedProject(true);
                  setProjectChoice(event.target.value);
                  setUserEditedUrl(false);
                  setSelectedEndpoint('');
                  setError('');
                }}
              >
                {projects.map(project => (
                  <option key={project.namespace} value={project.namespace}>
                    {project.name === project.namespace ? project.namespace : `${project.name} (${project.namespace})`}
                  </option>
                ))}
                <option value="__new__">+ New project namespace…</option>
              </select>
            </div>

            {projectChoice === '__new__' ? (
              <TextField
                id="service-new-namespace"
                label="New namespace *"
                required
                maxLength={63}
                value={customNamespace}
                placeholder="e.g. loadpilot-lab"
                onChange={event => { setCustomNamespace(event.target.value); setError(''); }}
              />
            ) : (
              <TextField
                id="service-name"
                label="Service name *"
                required
                maxLength={100}
                value={name}
                placeholder="e.g. order-api"
                onChange={event => { setName(event.target.value); setError(''); }}
              />
            )}
          </div>

          {projectChoice === '__new__' && (
            <>
              <div className={styles.row2}>
                <TextField
                  id="service-name"
                  label="Service name *"
                  required
                  maxLength={100}
                  value={name}
                  placeholder="e.g. catalog-api"
                  onChange={event => { setName(event.target.value); setError(''); }}
                />
                <TextField
                  id="project-new-default-url"
                  label="Project default URL (optional)"
                  type="url"
                  maxLength={2048}
                  value={newProjectDefaultUrl}
                  placeholder="e.g. http://shop-gateway.loadpilot-lab.svc.cluster.local:8080"
                  onChange={event => setNewProjectDefaultUrl(event.target.value)}
                />
              </div>
              <label className={styles.checkRow}>
                <input
                  type="checkbox"
                  checked={newProjectProdLock}
                  onChange={event => setNewProjectProdLock(event.target.checked)}
                />
                <span>
                  <strong>Production safety lock</strong>
                  <small>Requires explicit authorization before running load against this project.</small>
                </span>
              </label>
            </>
          )}

          {/* Auto-suggested Kubernetes core/v1 Service URLs & Project Default */}
          {(hasSuggestions || projectHasCluster || seedTargetId || hasClusterCreds) && (
            <div className={styles.discoverBox}>
              <div className={styles.discoverHead}>
                <label htmlFor="service-discovered-url">Target endpoint (auto-suggested)</label>
                <button
                  type="button"
                  className={styles.discoverBtn}
                  disabled={discovering}
                  onClick={() => void discoverFromCluster('manual')}
                >
                  <Icon name="refresh" width={13} height={13} />
                  {discovering ? 'Discovering…' : 'Discover cluster services'}
                </button>
              </div>
              {hasSuggestions && (
                <select
                  id="service-discovered-url"
                  className={styles.discoverSelect}
                  value={selectedEndpoint}
                  onChange={event => onSelectDiscoveredEndpoint(event.target.value)}
                >
                  <option value="">Choose a discovered Kubernetes Service or enter URL below…</option>
                  {projectDefaultUrl && (
                    <option value="__project_default__">
                      Project default · {projectDefaultUrl}
                    </option>
                  )}
                  {discoveredServices.map(svc => (
                    <option key={`${svc.serviceName}:${svc.port}`} value={`${svc.serviceName}:${svc.port}`}>
                      {svc.serviceName}{svc.portName ? ` (${svc.portName})` : ''} · {svc.url}
                    </option>
                  ))}
                </select>
              )}
              {discoveryNote && <p className={styles.discoverNote} role="status">{discoveryNote}</p>}
            </div>
          )}

          <TextField
            id="service-url"
            label="API base URL *"
            type="url"
            required
            maxLength={2048}
            value={baseUrl}
            placeholder="http://catalog-service.loadpilot-lab.svc.cluster.local:8080"
            hint={
              projectDefaultUrl && baseUrl === projectDefaultUrl
                ? 'From project default.'
                : 'Injected as __ENV.TARGET_URL in k6 scripts.'
            }
            onChange={event => {
              setBaseUrl(event.target.value);
              setUserEditedUrl(true);
              setSelectedEndpoint('');
              setError('');
            }}
          />

          {policy && policy.allowedOrigins.length > 0 && (
            <details className={styles.inlineDisclosure}>
              <summary>Allowed origins ({policy.allowedOrigins.length})</summary>
              <div className={styles.originList}>
                {policy.allowedOrigins.map(origin => (
                  <button
                    key={origin}
                    type="button"
                    className={styles.originChip}
                    onClick={() => { setBaseUrl(origin); setUserEditedUrl(true); }}
                  >
                    {origin}
                  </button>
                ))}
              </div>
            </details>
          )}

          <div className={styles.row2}>
            <TextField
              id="service-deployment"
              label="Deployment *"
              required
              maxLength={253}
              value={deployment}
              placeholder="e.g. catalog-service"
              onChange={event => { setDeployment(event.target.value); setError(''); }}
            />
            <TextField
              id="service-container"
              label="Container *"
              required
              maxLength={63}
              value={container}
              placeholder="e.g. catalog"
              onChange={event => { setContainer(event.target.value); setError(''); }}
            />
          </div>
        </div>
      </section>

      <section className={styles.card}>
        <div className={styles.drawerHead}>
          <div>
            <h2>{projectHasCluster ? `Cluster inherited from ${matchedProject!.name}` : 'Cluster connection'}</h2>
            {!projectHasCluster && <p>Optional — can also be set once on the project.</p>}
          </div>
          <Button
            variant="secondary"
            aria-expanded={connectOpen}
            onClick={() => setConnectOpen(open => !open)}
          >
            {connectOpen ? 'Hide' : projectHasCluster ? 'Override' : 'Connect cluster'}
          </Button>
        </div>

        {connectOpen && (
          <div className={styles.drawerBody}>
            {!transport.canWriteCredentials && (
              <Notice title={transport.warningTitle} tone="error">{transport.warningMessage}</Notice>
            )}
            <div className={styles.tabStrip} role="tablist" aria-label="Cluster connection method">
              <button
                type="button"
                role="tab"
                aria-selected={connectTab === 'direct'}
                className={styles.tabBtn}
                onClick={() => setConnectTab('direct')}
              >
                Direct credentials
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={connectTab === 'bundle'}
                className={styles.tabBtn}
                onClick={() => setConnectTab('bundle')}
              >
                Import bundle JSON
              </button>
            </div>

            {bundleNotice && <Notice title="Bundle imported">{bundleNotice}</Notice>}

            {connectTab === 'bundle' ? (
              <div className={styles.bundlePane}>
                <div className={styles.bundleActions}>
                  <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={event => void onBundleFile(event)} />
                  <Button variant="secondary" onClick={() => fileRef.current?.click()}>
                    <Icon name="upload" width={14} height={14} />Choose JSON file
                  </Button>
                  <span className={styles.mutedNote}>Supports <code>loadpilot-connection-v1</code> generated by <code>connect-system.ps1</code>.</span>
                </div>
                <label className={styles.textareaField}>
                  <span>Or paste bundle JSON</span>
                  <textarea
                    rows={5}
                    value={bundleText}
                    placeholder='{"format": "loadpilot-connection-v1", ...}'
                    onChange={event => setBundleText(event.target.value)}
                  />
                </label>
                <div>
                  <Button variant="secondary" disabled={!bundleText.trim()} onClick={() => void applyBundle(bundleText)}>
                    Apply JSON
                  </Button>
                </div>
              </div>
            ) : (
              <div className={styles.directPane}>
                <div className={styles.row2}>
                  <TextField
                    id="cluster-kube-url"
                    label="Kubernetes API URL *"
                    type="url"
                    value={connection.kubernetesUrl}
                    placeholder="https://127.0.0.1:16443"
                    onChange={event => setConnection(c => ({ ...c, kubernetesUrl: event.target.value }))}
                  />
                  <TextField
                    id="cluster-kube-token"
                    label="Read-only ServiceAccount token *"
                    type="password"
                    autoComplete="off"
                    value={connection.kubernetesToken}
                    placeholder="Paste bearer token"
                    onChange={event => setConnection(c => ({ ...c, kubernetesToken: event.target.value }))}
                  />
                </div>

                <label className={styles.checkRow}>
                  <input type="checkbox" checked={readOnlyAck} onChange={event => setReadOnlyAck(event.target.checked)} />
                  <span>
                    <strong>Read-only inspection scope</strong>
                    <small>These credentials are scoped for read-only Deployment and Pod metrics inspection.</small>
                  </span>
                </label>

                <details className={styles.inlineDisclosure}>
                  <summary>Optional: Custom cluster CA &amp; Prometheus endpoint</summary>
                  <div className={styles.disclosureBody}>
                    <label className={styles.textareaField}>
                      <span>Cluster CA certificate (PEM)</span>
                      <textarea
                        rows={3}
                        value={connection.kubernetesCa}
                        placeholder="-----BEGIN CERTIFICATE-----"
                        onChange={event => setConnection(c => ({ ...c, kubernetesCa: event.target.value }))}
                      />
                    </label>
                    <div className={styles.row2}>
                      <TextField
                        id="cluster-prom-url"
                        label="Prometheus URL"
                        type="url"
                        value={connection.prometheusUrl}
                        placeholder="https://127.0.0.1:19090"
                        onChange={event => setConnection(c => ({ ...c, prometheusUrl: event.target.value }))}
                      />
                      <TextField
                        id="cluster-prom-token"
                        label="Prometheus bearer token (optional)"
                        type="password"
                        autoComplete="off"
                        value={connection.prometheusToken}
                        onChange={event => setConnection(c => ({ ...c, prometheusToken: event.target.value }))}
                      />
                    </div>
                  </div>
                </details>

                <details className={styles.inlineDisclosure} open={connectWorker} onToggle={event => setConnectWorker(event.currentTarget.open)}>
                  <summary>Optional: k6 Worker execution credential</summary>
                  <div className={styles.disclosureBody}>
                    <div className={styles.workerTop}>
                      <span className={styles.mutedNote}>Dedicated token for launching k6 Jobs in the runner namespace.</span>
                      {connection.kubernetesUrl && (
                        <button
                          type="button"
                          className={styles.linkBtn}
                          onClick={() => setWorker(w => ({ ...w, url: connection.kubernetesUrl, ca: connection.kubernetesCa }))}
                        >
                          Reuse cluster URL &amp; CA
                        </button>
                      )}
                    </div>
                    <div className={styles.row2}>
                      <TextField
                        id="worker-kube-url"
                        label="Worker Kubernetes API URL *"
                        type="url"
                        value={worker.url}
                        placeholder="https://127.0.0.1:16443"
                        onChange={event => setWorker(w => ({ ...w, url: event.target.value }))}
                      />
                      <TextField
                        id="worker-runner-ns"
                        label="Runner namespace *"
                        value={worker.namespace}
                        placeholder="loadpilot-workers"
                        onChange={event => setWorker(w => ({ ...w, namespace: event.target.value }))}
                      />
                    </div>
                    <TextField
                      id="worker-kube-token"
                      label="Worker ServiceAccount token *"
                      type="password"
                      autoComplete="off"
                      value={worker.token}
                      placeholder="Paste runner bearer token"
                      onChange={event => setWorker(w => ({ ...w, token: event.target.value }))}
                    />
                    <label className={styles.checkRow}>
                      <input type="checkbox" checked={workerAck} onChange={event => setWorkerAck(event.target.checked)} />
                      <span>
                        <strong>Runner namespace scope</strong>
                        <small>This token is scoped to the approved runner namespace for k6 Job execution.</small>
                      </span>
                    </label>
                  </div>
                </details>

                <div className={styles.probeRow}>
                  <Button variant="secondary" busy={probing} disabled={probing || (!hasClusterCreds && !hasWorkerCreds)} onClick={() => void runPreflight()}>
                    Test connection
                  </Button>
                  {probeError && <span className={styles.probeError} role="alert">{probeError}</span>}
                </div>

                {probeResult && (
                  <ul className={styles.probeList} aria-label="Preflight probe results">
                    <li><span>API</span><StatusBadge tone={checkTone(probeResult.api.state)}>{checkLabel(probeResult.api.state)}</StatusBadge></li>
                    <li><span>Kubernetes</span><StatusBadge tone={checkTone(probeResult.kubernetes.state)}>{checkLabel(probeResult.kubernetes.state)}</StatusBadge></li>
                    <li><span>Metrics</span><StatusBadge tone={checkTone(probeResult.metrics.state)}>{checkLabel(probeResult.metrics.state)}</StatusBadge></li>
                    <li><span>Prometheus</span><StatusBadge tone={checkTone(probeResult.prometheus.state)}>{checkLabel(probeResult.prometheus.state)}</StatusBadge></li>
                    {probeResult.worker && (
                      <li><span>Worker runner</span><StatusBadge tone={checkTone(probeResult.worker.state)}>{checkLabel(probeResult.worker.state)}</StatusBadge></li>
                    )}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {error && <Notice title="Service was not saved" tone="error">{error}</Notice>}

      <div className={styles.footer}>
        <Button type="submit" busy={pending}>
          {hasClusterCreds || hasWorkerCreds ? 'Connect & add service' : 'Add service'}
        </Button>
        <Button variant="secondary" disabled={pending} onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}
