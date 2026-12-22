'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button, Notice, TextField } from '../../components/form-controls';
import formStyles from '../../components/form-controls.module.css';
import { StatusBadge } from '../../components/console-ui';
import { Icon } from '../../components/icon';
import { useSystemScope } from '../../components/system-scope';
import { api, mutate } from '../../lib/api';
import { saveProjectMeta } from '../projects/project-store';
import type { ConnectionPolicy } from './connection-types';
import { isDnsLabel, isDnsSubdomain, validateEndpointUrl } from './registration-validation';
import type { Target, TargetInput } from './types';
import styles from './service-quick-add.module.css';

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

  const [policy, setPolicy] = useState<ConnectionPolicy>();

  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (userPickedProject) return;
    if (defaultNs && projectChoice === '__new__') {
      setProjectChoice(defaultNs);
    }
  }, [defaultNs, projectChoice, userPickedProject]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void api<ConnectionPolicy>('/api/integrations/config', { signal: controller.signal })
      .then(cfg => { if (active) setPolicy(cfg); })
      .catch(() => {});
    return () => { active = false; controller.abort(); };
  }, []);

  const namespace = (projectChoice === '__new__' ? customNamespace : projectChoice).trim().toLowerCase();
  const matchedProject = projects.find(p => p.namespace === namespace);
  const projectDefaultUrl = matchedProject?.defaultBaseUrl?.trim() || (projectChoice === '__new__' ? newProjectDefaultUrl.trim() : '');
  const projectHasCluster = Boolean(matchedProject?.hasClusterConnection);
  const seedTargetId = matchedProject?.services[0]?.id ?? null;
  const isProd = matchedProject ? matchedProject.productionLocked : newProjectProdLock;
  const environment: TargetInput['environment'] = isProd ? 'PRODUCTION' : 'STAGING';

  // Prefill API base URL from Project default URL if user hasn't typed a custom one
  useEffect(() => {
    if (!userEditedUrl && projectDefaultUrl) {
      setBaseUrl(projectDefaultUrl);
      setSelectedEndpoint('__project_default__');
    }
  }, [projectDefaultUrl, userEditedUrl]);

  // Discover services through the project's shared connection, or an existing connected target.
  const discoverFromCluster = useCallback(async (mode: 'auto' | 'manual', signal?: AbortSignal) => {
    if (!namespace || !isDnsLabel(namespace)) {
      if (mode === 'manual') setDiscoveryNote('Enter a valid namespace first.');
      return;
    }
    if (!projectHasCluster && !seedTargetId) {
      if (mode === 'manual') setDiscoveryNote('Connect this project to a cluster to discover services.');
      return;
    }

    setDiscovering(true);
    if (mode === 'manual') setDiscoveryNote('');
    try {
      const result = projectHasCluster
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

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    const coreErr = validateCore();
    if (coreErr) { setError(coreErr); return; }

    setPending(true);
    setError('');
    try {
      const saved = await mutate<Target>('/api/targets', 'POST', buildTargetPayload());

      saveProjectMeta({
        namespace,
        productionLocked: isProd,
        defaultBaseUrl: projectChoice === '__new__' && newProjectDefaultUrl.trim() ? newProjectDefaultUrl.trim() : undefined,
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
      onSaved(saved, projectHasCluster);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save this service.');
    } finally {
      setPending(false);
    }
  }

  const discoveredServices = discovery?.services ?? [];
  const hasSuggestions = discoveredServices.length > 0 || Boolean(projectDefaultUrl);

  return (
    <form className={styles.shell} onSubmit={event => void submit(event)} noValidate aria-busy={pending}>
      {!projectHasCluster && (
        <section className={`${styles.card} ${styles.connectPrompt}`}>
          <div>
            <h2>Connect the cluster first</h2>
            <p>Loadpilot can then find your services and fill in their details.</p>
          </div>
          <Link
            className={`${formStyles.button} ${formStyles.secondary}`}
            href={matchedProject ? `/projects/?wizard=1&project=${encodeURIComponent(matchedProject.namespace)}` : '/projects/?wizard=1'}
          >
            Connect cluster
          </Link>
        </section>
      )}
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
          {(hasSuggestions || projectHasCluster || seedTargetId) && (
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

      {error && <Notice title="Service was not saved" tone="error">{error}</Notice>}

      <div className={styles.footer}>
        <Button type="submit" busy={pending}>
          Add service
        </Button>
        <Button variant="secondary" disabled={pending} onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}
