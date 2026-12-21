'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { StatusBadge } from '../../components/console-ui';
import { Button, Notice, TextField } from '../../components/form-controls';
import { Icon } from '../../components/icon';
import { ApiError, api, mutate } from '../../lib/api';
import { formatUtcDateTime } from '../../lib/format';
import { cleanUserMessage } from '../../lib/user-errors';
import { CONNECTION_FILE_LIMIT, importConnectionBundleFiles } from '../targets/connection-file';
import type {
  ConnectionPolicy,
  DiscoveredDeployment,
  DiscoveredMonitoring,
  DiscoveredService,
  DiscoveryResult,
  InspectionRenewalResult,
  PrometheusAuthMode,
} from '../targets/connection-types';
import { isDnsLabel, isDnsSubdomain, isValidBearerToken, validateEndpointUrl, validatePemCertificate } from '../targets/registration-validation';
import { credentialTransportEligibility, SECURE_TRANSPORT_REJECTION_MESSAGE } from '../targets/transport-eligibility';
import type { Target } from '../targets/types';
import { saveProjectMeta, type Project, type ServerProject } from './project-store';
import styles from './cluster-onboarding-wizard.module.css';

type WizardStep = 'connect' | 'authorize' | 'discover' | 'select' | 'ready';

type SelectableService = {
  key: string;
  selected: boolean;
  alreadyRegistered: boolean;
  name: string;
  baseUrl: string;
  deployment: string;
  container: string;
  serviceName: string;
  serviceUid?: string | null;
  port: number;
};

type BatchResult = {
  namespace: string;
  created: Target[];
  skipped: string[];
};

const STEPS: { id: WizardStep; label: string }[] = [
  { id: 'connect', label: 'Connect cluster' },
  { id: 'authorize', label: 'Authorize access' },
  { id: 'discover', label: 'Discover' },
  { id: 'select', label: 'Select services' },
  { id: 'ready', label: 'Ready' },
];

function matchDeployment(svc: DiscoveredService, deployments: DiscoveredDeployment[]): DiscoveredDeployment | undefined {
  const entries = Object.entries(svc.selector ?? {});
  if (entries.length > 0) {
    const bySelector = deployments.find(dep => entries.every(([k, v]) => dep.labels?.[k] === v));
    if (bySelector) return bySelector;
  }
  return deployments.find(dep => dep.name === svc.serviceName)
    ?? deployments.find(dep => svc.serviceName.startsWith(dep.name) || dep.name.startsWith(svc.serviceName));
}

export function ClusterOnboardingWizard({
  initialProject,
  mode = 'onboard',
  onClose,
  onComplete,
}: {
  initialProject?: Project | null;
  mode?: 'onboard' | 'migrate';
  onClose: () => void;
  onComplete: (namespace: string) => void;
}) {
  const [step, setStep] = useState<WizardStep>('connect');
  const [policy, setPolicy] = useState<ConnectionPolicy | null>(null);
  const [browserSecure, setBrowserSecure] = useState(true);

  // Step 1 inputs
  const [namespace, setNamespace] = useState(initialProject?.namespace ?? '');
  const [projectName, setProjectName] = useState(
    initialProject && initialProject.name !== initialProject.namespace ? initialProject.name : '',
  );
  const [kubeUrl, setKubeUrl] = useState(initialProject?.clusterUrl ?? '');
  const [kubeCa, setKubeCa] = useState(initialProject?.clusterCa ?? '');
  const [kubeToken, setKubeToken] = useState('');
  const [promAuthMode, setPromAuthMode] = useState<PrometheusAuthMode>(
    initialProject?.prometheusAuthMode ?? 'INDEPENDENT',
  );
  const [promUrl, setPromUrl] = useState(initialProject?.prometheusUrl ?? '');
  const [promCa, setPromCa] = useState(initialProject?.prometheusCa ?? '');
  const [promToken, setPromToken] = useState('');
  const [readOnlyAck, setReadOnlyAck] = useState(Boolean(initialProject?.hasClusterConnection));
  const [bundleNotice, setBundleNotice] = useState('');
  const [expectedServiceAccount, setExpectedServiceAccount] = useState<string | null>(null);
  const [expectedServiceAccountUid, setExpectedServiceAccountUid] = useState<string | null>(null);
  const [bundleTokenExpiresAt, setBundleTokenExpiresAt] = useState<string | null>(null);

  // Step 2 authorization state
  const [connectedProject, setConnectedProject] = useState<ServerProject | null>(null);
  const [verifyOutcome, setVerifyOutcome] = useState<InspectionRenewalResult | null>(null);

  // Step 3 discovery state
  const [discovery, setDiscovery] = useState<DiscoveryResult | null>(null);
  const [applyingProm, setApplyingProm] = useState(false);

  // Step 4 selection state
  const [selectable, setSelectable] = useState<SelectableService[]>([]);

  // Step 5 ready state
  const [batchResult, setBatchResult] = useState<BatchResult | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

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
  const canWrite = transport.canWriteCredentials && (policy?.encryptionAvailable ?? true);
  const stepIndex = STEPS.findIndex(item => item.id === step);

  const existingTargets = useMemo(
    () => initialProject?.services ?? [],
    [initialProject?.services],
  );

  async function onBundleFile(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (!selected.length) return;
    const oversized = selected.find(file => file.size > CONNECTION_FILE_LIMIT);
    if (oversized) {
      setError(`Bundle file "${oversized.name}" is too large (max 32 KiB).`);
      return;
    }
    try {
      const files = await Promise.all(selected.map(async file => ({ name: file.name, text: await file.text() })));
      const imported = importConnectionBundleFiles(files);
      if (imported.kind === 'worker-inspection-v1') {
        if (initialProject && imported.namespace !== initialProject.namespace) {
          setError(`This bundle targets namespace "${imported.namespace}", but this project is bound to "${initialProject.namespace}".`);
          return;
        }
        if (!initialProject) setNamespace(imported.namespace);
        setKubeUrl(imported.connection.kubernetesUrl);
        setKubeCa(imported.connection.kubernetesCa);
        setKubeToken(imported.connection.kubernetesToken);
        setPromAuthMode(imported.prometheusAuthMode);
        setPromUrl(imported.connection.prometheusUrl);
        setPromCa('');
        setPromToken('');
        setExpectedServiceAccount(imported.serviceAccount);
        setExpectedServiceAccountUid(imported.serviceAccountUid);
        setBundleTokenExpiresAt(imported.tokenExpiresAt);
        const promSummary = imported.prometheusAuthMode === 'SHARED_KUBERNETES'
          ? `Shared K8s Prometheus proxy (${imported.prometheusStatus})`
          : 'Prometheus unconfigured';
        setBundleNotice(
          `Imported ${imported.serviceAccount} bundle for ${imported.namespace} · PodMetrics: ${imported.podMetricsStatus} · ${promSummary}. Confirm read-only scope and authorize.`,
        );
      } else {
        if (initialProject && imported.system.namespace && imported.system.namespace !== initialProject.namespace) {
          setError(`This bundle targets namespace "${imported.system.namespace}", but this project is bound to "${initialProject.namespace}".`);
          return;
        }
        if (imported.system.namespace && !initialProject) setNamespace(imported.system.namespace);
        setKubeUrl(imported.connection.kubernetesUrl);
        setKubeCa(imported.connection.kubernetesCa);
        setKubeToken(imported.connection.kubernetesToken);
        setPromAuthMode(imported.prometheusAuthMode);
        setPromUrl(imported.connection.prometheusUrl);
        setPromCa(imported.connection.prometheusCa);
        setPromToken(imported.connection.prometheusToken);
        setExpectedServiceAccount(null);
        setExpectedServiceAccountUid(null);
        setBundleTokenExpiresAt(null);
        setBundleNotice('Imported legacy connection bundle. Confirm read-only scope and continue.');
      }
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not parse connection bundle.');
    }
  }

  async function runDiscovery(ns: string) {
    setStep('discover');
    setBusy(true);
    setError('');
    try {
      const result = await api<DiscoveryResult>(`/api/projects/${encodeURIComponent(ns)}/discover-services`);
      setDiscovery(result);
      const items: SelectableService[] = [];
      const seenServices = new Set<string>();
      for (const svc of result.services) {
        // Avoid duplicating non-HTTP ports for the same service unless distinct
        const dep = matchDeployment(svc, result.deployments);
        const deploymentName = dep?.name ?? svc.serviceName;
        const containerName = dep?.containers[0] ?? svc.serviceName;
        const key = `${svc.serviceName}:${svc.port}`;
        if (seenServices.has(key)) continue;
        seenServices.add(key);
        const already = existingTargets.some(t =>
          t.name.toLowerCase() === svc.serviceName.toLowerCase()
          || (t.deployment === deploymentName && t.container === containerName),
        );
        items.push({
          key,
          selected: !already,
          alreadyRegistered: already,
          name: svc.serviceName,
          baseUrl: svc.url,
          deployment: deploymentName,
          container: containerName,
          serviceName: svc.serviceName,
          serviceUid: svc.serviceUid ?? null,
          port: svc.port,
        });
      }
      setSelectable(items);
    } catch (reason) {
      setError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Discovery failed.');
    } finally {
      setBusy(false);
    }
  }

  async function submitConnectAndAuthorize(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const ns = namespace.trim().toLowerCase();
    if (!ns || !isDnsLabel(ns)) {
      setError('Enter a valid Kubernetes namespace (lowercase letters, digits, and hyphens).');
      return;
    }
    const kubeCheck = validateEndpointUrl(kubeUrl.trim(), { requireTls: true, allowedOrigins: policy?.allowedOrigins });
    if (!kubeCheck.valid) {
      setError(`Kubernetes API URL: ${kubeCheck.error ?? 'Enter a valid https:// URL.'}`);
      return;
    }
    const keepingExisting = Boolean(initialProject?.hasClusterConnection && !kubeToken.trim());
    if (!keepingExisting && !isValidBearerToken(kubeToken.trim())) {
      setError('Enter a valid read-only ServiceAccount bearer token.');
      return;
    }
    if (kubeCa.trim()) {
      const caCheck = validatePemCertificate(kubeCa);
      if (!caCheck.valid) { setError(`Cluster CA: ${caCheck.error}`); return; }
    }
    if (promUrl.trim()) {
      const promCheck = validateEndpointUrl(promUrl.trim(), { requireTls: true, allowedOrigins: policy?.allowedOrigins });
      if (!promCheck.valid) { setError(`Prometheus URL: ${promCheck.error ?? 'Enter a valid https:// URL.'}`); return; }
    }
    if (promAuthMode === 'SHARED_KUBERNETES' && !promUrl.trim()) {
      setError('Enter the Kubernetes Service proxy Prometheus URL (or switch Prometheus to Independent / optional).');
      return;
    }
    if (promCa.trim()) {
      const caCheck = validatePemCertificate(promCa);
      if (!caCheck.valid) { setError(`Prometheus CA: ${caCheck.error}`); return; }
    }
    if (!readOnlyAck) {
      setError('Confirm the read-only inspection scope acknowledgement.');
      return;
    }

    setBusy(true);
    setError('');
    try {
      // 1. Ensure project exists
      await mutate<ServerProject>(`/api/projects/${encodeURIComponent(ns)}`, 'PUT', {
        name: projectName.trim() || ns,
        defaultBaseUrl: initialProject?.defaultBaseUrl ?? '',
        productionLocked: initialProject?.productionLocked ?? false,
      });

      // 2. Save AND verify/enroll inspection access in one step
      const currentRevision = connectedProject?.connectionRevision ?? initialProject?.connectionRevision ?? 0;
      const saved = await mutate<ServerProject>(`/api/projects/${encodeURIComponent(ns)}/connection`, 'PUT', {
        revision: currentRevision,
        kubernetesUrl: kubeUrl.trim(),
        kubernetesCa: kubeCa.trim(),
        kubernetesToken: kubeToken.trim(),
        prometheusUrl: promUrl.trim(),
        prometheusCa: promCa.trim(),
        prometheusToken: promAuthMode === 'SHARED_KUBERNETES' ? '' : promToken.trim(),
        prometheusAuthMode: promUrl.trim() ? promAuthMode : 'INDEPENDENT',
        readOnlyAcknowledged: readOnlyAck,
        verifyAndEnroll: true,
        ...(expectedServiceAccount ? { expectedServiceAccount } : {}),
        ...(expectedServiceAccountUid ? { expectedServiceAccountUid } : {}),
        ...(bundleTokenExpiresAt ? { tokenExpiresAt: bundleTokenExpiresAt } : {}),
      });
      setConnectedProject(saved);
      setKubeToken('');
      setPromToken('');
      setExpectedServiceAccount(null);
      setExpectedServiceAccountUid(null);
      setBundleTokenExpiresAt(null);
      saveProjectMeta({ namespace: ns, name: saved.name, clusterUrl: saved.kubernetesUrl });
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
      setStep('authorize');
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === 'SECURE_TRANSPORT_REQUIRED') {
        setKubeToken('');
        setPromToken('');
        setReadOnlyAck(false);
        setError(SECURE_TRANSPORT_REJECTION_MESSAGE);
      } else {
        setError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Could not authorize Kubernetes connection.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function reverifyEnrollment() {
    const ns = (connectedProject?.namespace ?? namespace).trim().toLowerCase();
    if (!ns || busy) return;
    setBusy(true);
    setError('');
    try {
      const outcome = await mutate<InspectionRenewalResult>(
        `/api/projects/${encodeURIComponent(ns)}/connection/verify`, 'POST', {});
      setVerifyOutcome(outcome);
      const updated = await api<ServerProject>(`/api/projects/${encodeURIComponent(ns)}`);
      setConnectedProject(updated);
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
    } catch (reason) {
      setError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Verification failed.');
    } finally {
      setBusy(false);
    }
  }

  async function applyDiscoveredPrometheus(item: DiscoveredMonitoring) {
    if (!connectedProject || applyingProm || !canWrite) return;
    setApplyingProm(true);
    setError('');
    try {
      const updated = await mutate<ServerProject>(
        `/api/projects/${encodeURIComponent(connectedProject.namespace)}/connection`,
        'PUT',
        {
          revision: connectedProject.connectionRevision,
          kubernetesUrl: connectedProject.kubernetesUrl,
          kubernetesCa: connectedProject.kubernetesCa ?? '',
          kubernetesToken: '',
          prometheusUrl: item.proxyUrl,
          prometheusCa: '',
          prometheusToken: '',
          prometheusAuthMode: 'SHARED_KUBERNETES',
          readOnlyAcknowledged: true,
          verifyAndEnroll: false,
        },
      );
      setConnectedProject(updated);
      setPromUrl(item.proxyUrl);
      setPromAuthMode('SHARED_KUBERNETES');
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
    } catch (reason) {
      setError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Could not apply discovered Prometheus endpoint.');
    } finally {
      setApplyingProm(false);
    }
  }

  async function registerSelectedServices() {
    const ns = (connectedProject?.namespace ?? namespace).trim().toLowerCase();
    const chosen = selectable.filter(item => item.selected && !item.alreadyRegistered);
    if (chosen.length === 0) {
      setBatchResult({ namespace: ns, created: [], skipped: [] });
      setStep('ready');
      onComplete(ns);
      return;
    }
    for (const item of chosen) {
      if (!item.name.trim()) { setError('Each selected service requires a name.'); return; }
      if (!isDnsSubdomain(item.deployment.trim())) { setError(`Invalid Deployment name for ${item.name}.`); return; }
      if (!isDnsLabel(item.container.trim())) { setError(`Invalid container name for ${item.name}.`); return; }
    }

    setBusy(true);
    setError('');
    try {
      const result = await mutate<BatchResult>(
        `/api/projects/${encodeURIComponent(ns)}/services/batch`,
        'POST',
        {
          services: chosen.map(item => ({
            name: item.name.trim(),
            baseUrl: item.baseUrl.trim(),
            deployment: item.deployment.trim(),
            container: item.container.trim(),
            ...(item.serviceName ? { monitoringServiceName: item.serviceName } : {}),
            ...(item.serviceUid ? { monitoringServiceUid: item.serviceUid } : {}),
          })),
        },
      );
      setBatchResult(result);
      window.dispatchEvent(new Event('loadpilot:targets-changed'));
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
      setStep('ready');
      onComplete(ns);
    } catch (reason) {
      setError(reason instanceof Error ? cleanUserMessage(reason.message) : 'Could not register selected services.');
    } finally {
      setBusy(false);
    }
  }

  const selectedCount = selectable.filter(item => item.selected && !item.alreadyRegistered).length;

  return (
    <section className={styles.wizard} aria-labelledby="cluster-wizard-title">
      <div className={styles.header}>
        <div className={styles.headerTitle}>
          <h2 id="cluster-wizard-title">
            {mode === 'migrate'
              ? `Enable automatic renewal · ${initialProject?.name ?? namespace}`
              : 'Connect Kubernetes cluster'}
          </h2>
          <p>Connect once per project namespace. Every service automatically inherits read-only cluster credentials.</p>
        </div>
        <Button variant="secondary" disabled={busy} onClick={onClose}>Close</Button>
      </div>

      <ol className={styles.stepper} aria-label="Onboarding steps">
        {STEPS.map((item, idx) => {
          const state = idx < stepIndex ? 'done' : idx === stepIndex ? 'current' : 'upcoming';
          return (
            <li key={item.id} className={styles.stepItem} data-state={state} aria-current={state === 'current' ? 'step' : undefined}>
              <span className={styles.stepIndex} aria-hidden="true">{state === 'done' ? '✓' : idx + 1}</span>
              <span>{item.label}</span>
            </li>
          );
        })}
      </ol>

      <div className={styles.body}>
        {error && <Notice title="Cannot complete step" tone="error">{error}</Notice>}

        {step === 'connect' && (
          <form onSubmit={event => void submitConnectAndAuthorize(event)} noValidate aria-busy={busy} className={styles.formBody}>
            {!transport.canWriteCredentials && (
              <Notice title={transport.warningTitle} tone="error">{transport.warningMessage}</Notice>
            )}
            {policy && !policy.encryptionAvailable && (
              <Notice title="Credential encryption unavailable" tone="error">Ask the platform operator to configure the connection encryption key.</Notice>
            )}
            {bundleNotice && <Notice title="Bundle imported">{bundleNotice}</Notice>}

            <div className={styles.grid2}>
              <TextField
                id="wizard-namespace"
                label="Kubernetes namespace *"
                required
                disabled={Boolean(initialProject)}
                maxLength={63}
                value={namespace}
                placeholder="e.g. order-lab"
                onChange={event => { setNamespace(event.target.value); setError(''); }}
              />
              <TextField
                id="wizard-project-name"
                label="Project display name (optional)"
                maxLength={80}
                value={projectName}
                placeholder="e.g. Order Lab"
                onChange={event => setProjectName(event.target.value)}
              />
            </div>

            <div className={styles.grid2}>
              <TextField
                id="wizard-kube-url"
                label="Kubernetes API URL *"
                type="url"
                required
                value={kubeUrl}
                placeholder="https://127.0.0.1:16443"
                onChange={event => {
                  setKubeUrl(event.target.value);
                  setExpectedServiceAccount(null);
                  setExpectedServiceAccountUid(null);
                  setBundleTokenExpiresAt(null);
                  setError('');
                }}
              />
              <TextField
                id="wizard-kube-token"
                label={initialProject?.hasClusterConnection
                  ? 'Inspection ServiceAccount token (leave blank to verify saved token)'
                  : 'Inspection ServiceAccount token *'}
                type="password"
                autoComplete="off"
                value={kubeToken}
                placeholder="Paste scoped read-only bearer token"
                onChange={event => {
                  setKubeToken(event.target.value);
                  setExpectedServiceAccount(null);
                  setExpectedServiceAccountUid(null);
                  setBundleTokenExpiresAt(null);
                  setError('');
                }}
              />
            </div>

            <div className={styles.importRow}>
              <input ref={fileRef} id="wizard-bundle-files" type="file" multiple hidden onChange={event => void onBundleFile(event)} />
              <Button variant="secondary" onClick={() => fileRef.current?.click()}>
                <Icon name="upload" width={13} height={13} />Import bootstrap bundle
              </Button>
              <small className={styles.mutedText}>
                Select <code>connection.json</code>, <code>inspection-ca.pem</code>, and <code>inspection-token</code> from <code>scripts/bootstrap-inspection.py</code> (or a legacy JSON file).
              </small>
            </div>

            <details className={styles.details} open={Boolean(kubeCa || promUrl || promCa)}>
              <summary>Optional: Custom CA &amp; Prometheus monitoring</summary>
              <div className={styles.detailsBody}>
                <label className={styles.textareaField}>
                  <span>Kubernetes CA certificate (PEM)</span>
                  <textarea
                    rows={3}
                    value={kubeCa}
                    placeholder="-----BEGIN CERTIFICATE-----"
                    onChange={event => setKubeCa(event.target.value)}
                  />
                </label>

                <div>
                  <span className={styles.fieldLabel}>
                    Prometheus authentication mode
                  </span>
                  <div className={styles.modeGroup} role="group" aria-label="Prometheus authentication mode">
                    <button
                      type="button"
                      className={styles.modeBtn}
                      aria-pressed={promAuthMode === 'INDEPENDENT'}
                      onClick={() => setPromAuthMode('INDEPENDENT')}
                    >
                      Independent endpoint
                    </button>
                    <button
                      type="button"
                      className={styles.modeBtn}
                      aria-pressed={promAuthMode === 'SHARED_KUBERNETES'}
                      onClick={() => setPromAuthMode('SHARED_KUBERNETES')}
                    >
                      Shared Kubernetes Service proxy (auto-renews)
                    </button>
                  </div>
                </div>

                <div className={styles.grid2}>
                  <TextField
                    id="wizard-prom-url"
                    label={promAuthMode === 'SHARED_KUBERNETES'
                      ? 'Prometheus Kubernetes proxy URL (https)'
                      : 'Prometheus URL (optional, https)'}
                    type="url"
                    value={promUrl}
                    placeholder={promAuthMode === 'SHARED_KUBERNETES'
                      ? 'https://127.0.0.1:16443/api/v1/namespaces/monitoring/services/prometheus:9090/proxy'
                      : 'https://127.0.0.1:19090'}
                    onChange={event => setPromUrl(event.target.value)}
                  />
                  {promAuthMode === 'INDEPENDENT' && (
                    <TextField
                      id="wizard-prom-token"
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

            <label className={styles.checkRow}>
              <input type="checkbox" checked={readOnlyAck} onChange={event => setReadOnlyAck(event.target.checked)} />
              <span>
                <strong>Scoped read-only inspection credential</strong>
                <small>Verified via Kubernetes SelfSubjectReview. No Secrets, workload edits, or cluster-admin access.</small>
              </span>
            </label>

            <div className={styles.actions}>
              <Button type="submit" busy={busy} disabled={!canWrite}>
                Authorize &amp; verify access
              </Button>
              <Button variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
            </div>
          </form>
        )}

        {step === 'authorize' && connectedProject && (
          <>
            <Notice
              title={connectedProject.inspectionAutoRenewable
                ? 'Inspection access verified with automatic token renewal'
                : 'Read-only access verified — automatic renewal RBAC missing'}
              tone={connectedProject.inspectionAutoRenewable ? 'info' : 'warning'}
            >
              {connectedProject.inspectionAutoRenewable
                ? 'Loadpilot will automatically renew this ServiceAccount token 30 minutes before expiration without interrupting monitoring or active load tests.'
                : cleanUserMessage(verifyOutcome?.message || connectedProject.inspectionRenewalMessage || 'Add self-only TokenRequest permission for this ServiceAccount to enable automatic renewal.')}
            </Notice>

            <dl className={styles.summaryGrid}>
              <div className={styles.summaryItem}>
                <dt>Project namespace</dt>
                <dd className={styles.mono}>{connectedProject.namespace}</dd>
              </div>
              <div className={styles.summaryItem}>
                <dt>Verified ServiceAccount</dt>
                <dd className={styles.mono}>{connectedProject.inspectionAccountName || 'Verified'}</dd>
              </div>
              <div className={styles.summaryItem}>
                <dt>Automatic renewal</dt>
                <dd>
                  <StatusBadge tone={connectedProject.inspectionAutoRenewable ? 'success' : 'warning'}>
                    {connectedProject.inspectionAutoRenewable ? 'Enabled (auto-renews)' : 'RBAC grant needed'}
                  </StatusBadge>
                </dd>
              </div>
              <div className={styles.summaryItem}>
                <dt>Token expiry &amp; version</dt>
                <dd className={styles.mono}>
                  v{connectedProject.connectionVersion ?? 1}
                  {connectedProject.kubernetesTokenExpiresAt ? ` · ${formatUtcDateTime(connectedProject.kubernetesTokenExpiresAt)}` : ''}
                </dd>
              </div>
            </dl>

            {!connectedProject.inspectionAutoRenewable && (
              <details className={styles.details} open>
                <summary>Required least-privilege RBAC rule for self-renewal</summary>
                <div className={styles.detailsBody}>
                  <pre className={styles.rbacSnippet}>{`- apiGroups: [""]
  resources: ["serviceaccounts/token"]
  resourceNames: ["${(connectedProject.inspectionAccountName ?? '').split(':').pop() || 'loadpilot-inspector'}"]
  verbs: ["create"]`}</pre>
                  <div>
                    <Button variant="secondary" busy={busy} onClick={() => void reverifyEnrollment()}>
                      Re-verify renewal RBAC
                    </Button>
                  </div>
                </div>
              </details>
            )}

            <div className={styles.actions}>
              <Button busy={busy} onClick={() => void runDiscovery(connectedProject.namespace)}>
                Discover services &amp; monitoring
              </Button>
              {mode === 'migrate' && (
                <Button variant="secondary" onClick={() => { onComplete(connectedProject.namespace); onClose(); }}>
                  Done (keep existing services)
                </Button>
              )}
              <Button variant="secondary" disabled={busy} onClick={() => setStep('connect')}>Back</Button>
            </div>
          </>
        )}

        {step === 'discover' && (
          <>
            {busy ? (
              <p role="status">Discovering Services, Deployments, PodMetrics, and Prometheus in <code>{connectedProject?.namespace ?? namespace}</code>…</p>
            ) : discovery ? (
              <>
                <div className={styles.monitoringBox}>
                  <div className={styles.monitoringHead}>
                    <strong>Discovered monitoring capabilities</strong>
                    <StatusBadge tone={discovery.podMetrics?.state === 'READY' ? 'success' : 'warning'}>
                      PodMetrics: {discovery.podMetrics?.state === 'READY' ? 'Ready' : discovery.podMetrics?.state ?? 'Not checked'}
                    </StatusBadge>
                  </div>
                  <small className={styles.mutedText}>
                    {cleanUserMessage(discovery.podMetrics?.message || 'Kubernetes Metrics Server provides live container CPU and memory samples.')}
                  </small>

                  {(discovery.monitoring?.length ?? 0) > 0 && discovery.monitoring!.map(mon => (
                    <div key={mon.proxyUrl} className={styles.monitoringItem}>
                      <div>
                        <strong>Prometheus · {mon.serviceName}:{mon.port}</strong>
                        <small>{cleanUserMessage(mon.message)}</small>
                      </div>
                      {connectedProject?.prometheusUrl === mon.proxyUrl ? (
                        <StatusBadge tone="success">Connected via K8s proxy</StatusBadge>
                      ) : (
                        <Button variant="secondary" busy={applyingProm} disabled={!canWrite} onClick={() => void applyDiscoveredPrometheus(mon)}>
                          Use via K8s proxy (auto-renews)
                        </Button>
                      )}
                    </div>
                  ))}
                </div>

                <Notice
                  title={`Discovered ${discovery.services.length} service endpoint(s) and ${discovery.deployments.length} Deployment(s)`}
                  tone={discovery.status.state === 'READY' ? 'info' : 'warning'}
                >
                  {cleanUserMessage(discovery.status.message)}
                </Notice>

                <div className={styles.actions}>
                  <Button onClick={() => setStep('select')} disabled={selectable.length === 0}>
                    Select services ({selectable.length})
                  </Button>
                  <Button variant="secondary" onClick={() => void runDiscovery(connectedProject?.namespace ?? namespace)}>
                    <Icon name="refresh" width={13} height={13} />Re-scan
                  </Button>
                  {selectable.length === 0 && (
                    <Button variant="secondary" onClick={() => { setStep('ready'); onComplete(connectedProject?.namespace ?? namespace); }}>
                      Finish without services
                    </Button>
                  )}
                </div>
              </>
            ) : null}
          </>
        )}

        {step === 'select' && (
          <>
            <p className={styles.mutedText}>
              Selected services are registered under <code>{connectedProject?.namespace ?? namespace}</code> and automatically inherit this project&apos;s cluster credentials.
            </p>

            <div className={styles.discoveryList}>
              {selectable.map((item, idx) => (
                <div key={item.key} className={styles.serviceRow} data-existing={item.alreadyRegistered || undefined}>
                  <input
                    type="checkbox"
                    aria-label={`Select service ${item.serviceName}`}
                    checked={item.selected}
                    disabled={item.alreadyRegistered}
                    onChange={event => {
                      const checked = event.target.checked;
                      setSelectable(prev => prev.map((row, i) => (i === idx ? { ...row, selected: checked } : row)));
                    }}
                  />
                  <div className={styles.serviceMeta}>
                    <strong>
                      {item.name}
                      {item.alreadyRegistered && ' (already registered)'}
                    </strong>
                    <small>{item.baseUrl}</small>
                  </div>
                  <input
                    type="text"
                    className={styles.inlineInput}
                    aria-label={`Deployment for ${item.serviceName}`}
                    disabled={item.alreadyRegistered}
                    value={item.deployment}
                    onChange={event => {
                      const val = event.target.value;
                      setSelectable(prev => prev.map((row, i) => (i === idx ? { ...row, deployment: val } : row)));
                    }}
                  />
                  <input
                    type="text"
                    className={styles.inlineInput}
                    aria-label={`Container for ${item.serviceName}`}
                    disabled={item.alreadyRegistered}
                    value={item.container}
                    onChange={event => {
                      const val = event.target.value;
                      setSelectable(prev => prev.map((row, i) => (i === idx ? { ...row, container: val } : row)));
                    }}
                  />
                </div>
              ))}
            </div>

            <div className={styles.actions}>
              <Button busy={busy} onClick={() => void registerSelectedServices()}>
                {selectedCount > 0 ? `Register ${selectedCount} ${selectedCount === 1 ? 'service' : 'services'}` : 'Continue to Ready'}
              </Button>
              <Button variant="secondary" disabled={busy} onClick={() => setStep('discover')}>Back</Button>
            </div>
          </>
        )}

        {step === 'ready' && (
          <>
            <Notice title="Cluster connected and ready" tone="info">
              {connectedProject?.inspectionAutoRenewable
                ? 'Loadpilot is maintaining this cluster connection automatically. All services in this project inherit inspection credentials with zero per-service tokens.'
                : 'Project connection is active. All services in this project inherit inspection credentials.'}
              {batchResult && batchResult.created.length > 0 && (
                <> Registered {batchResult.created.length} {batchResult.created.length === 1 ? 'service' : 'services'}.</>
              )}
            </Notice>

            {batchResult && batchResult.created.length > 0 && (
              <div className={styles.readyLinks} aria-label="Registered services">
                {batchResult.created.map(svc => (
                  <Link key={svc.id} href={`/targets/detail/?id=${svc.id}&check=1`} className={styles.servicePill}>
                    <Icon name="activity" width={14} height={14} />
                    <span>{svc.name} metrics</span>
                  </Link>
                ))}
              </div>
            )}

            <div className={styles.actions}>
              <Link className={styles.servicePill} href="/targets/">
                <Icon name="server" width={14} height={14} />Open Services list
              </Link>
              <Button variant="secondary" onClick={onClose}>Done</Button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
