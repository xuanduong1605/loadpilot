'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent, type ReactNode } from 'react';
import { StatusBadge } from '../../components/console-ui';
import { Button, Notice, TextField } from '../../components/form-controls';
import controls from '../../components/form-controls.module.css';
import { Icon } from '../../components/icon';
import { ApiError, api, mutate } from '../../lib/api';
import { formatUtcDateTime } from '../../lib/format';
import { cleanUserMessage } from '../../lib/user-errors';
import { CONNECTION_FILE_LIMIT, importConnectionBundleFiles } from '../targets/connection-file';
import type {
  ConnectionPolicy,
  DiscoveredMonitoring,
  DiscoveryResult,
  InspectionRenewalResult,
  PrometheusAuthMode,
} from '../targets/connection-types';
import { isDnsLabel, isDnsSubdomain, isValidBearerToken, validateEndpointUrl, validatePemCertificate } from '../targets/registration-validation';
import { credentialTransportEligibility, SECURE_TRANSPORT_REJECTION_MESSAGE } from '../targets/transport-eligibility';
import type { Target } from '../targets/types';
import { ApprovalRequest, GetAccessGuide, ManifestStep } from './access-help';
import {
  accountFromToken, DEFAULT_ACCOUNT, parseAccount, prometheusManifest, readManifest, renewalManifest, type AccessAccount,
} from './access-manifest';
import { isLocalAddress } from './cluster-address';
import { saveProjectMeta, type Project, type ServerProject } from './project-store';
import { ServicePicker, serviceFieldId, type ServiceErrors } from './service-picker';
import { automaticMonitoring, buildSelectableServices, inBatches, markRegistered, type SelectableService } from './service-selection';
import styles from './cluster-onboarding-wizard.module.css';

type WizardStep = 'connect' | 'services' | 'ready';

type BatchResult = {
  namespace: string;
  created: Target[];
  skipped: string[];
};

/** A request the server or cluster refused. Problems with one input live beside that input instead. */
type Failure = { title: string; message: string; code?: string; account?: AccessAccount };

const STEPS: { id: WizardStep; label: string }[] = [
  { id: 'connect', label: 'Connect cluster' },
  { id: 'services', label: 'Choose services' },
];

const FILE_BUTTON = 'wizard-choose-file';
const ACKNOWLEDGE = 'wizard-read-only';
const FAILURE = 'wizard-failure';
const READY_LINKS = 3;

function sameOrigin(left: string | undefined, right: string): boolean {
  try { return Boolean(left) && new URL(left!).origin === new URL(right).origin; } catch { return false; }
}

function liveUsageText(state: string): string {
  if (state === 'READY') return 'Live CPU and memory available.';
  if (state === 'FORBIDDEN') return 'Live CPU and memory unavailable: Loadpilot is not allowed to read them.';
  if (state === 'NOT_FOUND') return 'Live CPU and memory unavailable: Metrics Server is not installed.';
  return 'Live CPU and memory unavailable: Metrics Server did not respond.';
}

function PemField({ id, label, rows, value, error, disabled, onChange }: {
  id: string; label: string; rows: number; value: string; error?: string; disabled?: boolean; onChange: (value: string) => void;
}) {
  return (
    <div className={styles.textareaField}>
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        rows={rows}
        value={value}
        disabled={disabled}
        placeholder="-----BEGIN CERTIFICATE-----"
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={event => onChange(event.target.value)}
      />
      {error && <span className={controls.error} id={`${id}-error`}>{error}</span>}
    </div>
  );
}

export function ClusterOnboardingWizard({
  initialProject,
  projects = [],
  policy,
  resumeNamespace,
  addressStep,
  onStep,
  onClose,
  onComplete,
}: {
  initialProject?: Project | null;
  projects?: Project[];
  /** What this server accepts, or null until it is known. */
  policy: ConnectionPolicy | null;
  /** Reopen Choose services for a cluster that is already connected. */
  resumeNamespace?: string | null;
  /** The step in the page address, so the browser's Back and Forward buttons work. */
  addressStep: 'connect' | 'services';
  onStep?: (step: 'connect' | 'services', namespace: string) => void;
  onClose: () => void;
  onComplete: (namespace: string) => void;
}) {
  const [step, setStep] = useState<WizardStep>(resumeNamespace ? 'services' : 'connect');
  const [browserSecure, setBrowserSecure] = useState(true);

  // Step 1 inputs
  const [namespace, setNamespace] = useState(initialProject?.namespace ?? resumeNamespace ?? '');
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
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideAddress, setGuideAddress] = useState('');
  const [dragging, setDragging] = useState(false);
  const [expectedServiceAccount, setExpectedServiceAccount] = useState<string | null>(null);
  const [expectedServiceAccountUid, setExpectedServiceAccountUid] = useState<string | null>(null);
  const [bundleTokenExpiresAt, setBundleTokenExpiresAt] = useState<string | null>(null);

  // Step 2 connection, discovery and selection state
  const [connectedProject, setConnectedProject] = useState<ServerProject | null>(null);
  const [discovery, setDiscovery] = useState<DiscoveryResult | null>(null);
  const [applyingProm, setApplyingProm] = useState(false);
  const [selectable, setSelectable] = useState<SelectableService[]>([]);
  const [serviceFilter, setServiceFilter] = useState('');
  const [serviceErrors, setServiceErrors] = useState<ServiceErrors>({});
  const [batchResult, setBatchResult] = useState<BatchResult | null>(null);

  const [busy, setBusy] = useState(Boolean(resumeNamespace));
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<Failure | null>(null);
  const [focusTarget, setFocusTarget] = useState<{ id: string } | null>(resumeNamespace ? null : { id: 'cluster-wizard-title' });
  const fileRef = useRef<HTMLInputElement>(null);
  // Connecting also writes this step to the address, so only the value the page opened with counts.
  const resumeOnOpen = useRef(resumeNamespace);

  useEffect(() => {
    setBrowserSecure(window.isSecureContext);
  }, []);

  // Focus moves after render, so newly shown fields, errors and step headings can receive it.
  useEffect(() => {
    if (focusTarget) document.getElementById(focusTarget.id)?.focus();
  }, [focusTarget]);

  // The address says this cluster is connected; the server decides whether it still is.
  useEffect(() => {
    const ns = resumeOnOpen.current;
    resumeOnOpen.current = null;
    if (!ns) return;
    void (async () => {
      try {
        const project = await api<ServerProject>(`/api/projects/${encodeURIComponent(ns)}`);
        if (project.hasClusterConnection) {
          setConnectedProject(project);
          await runDiscovery(project);
          return;
        }
      } catch { /* Not connected any more: start from the first step. */ }
      setStep('connect');
      setBusy(false);
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once, when the wizard opens
  }, []);

  // Browser Back and Forward change only the address, so follow it.
  const shownAddressStep = useRef(addressStep);
  useEffect(() => {
    if (shownAddressStep.current === addressStep) return;
    shownAddressStep.current = addressStep;
    if (addressStep === 'connect' && step !== 'connect') {
      setFailure(null);
      setStep('connect');
      setFocusTarget({ id: 'cluster-wizard-title' });
    } else if (addressStep === 'services' && step === 'connect' && connectedProject) {
      setFailure(null);
      setStep('services');
      setFocusTarget({ id: 'wizard-services-title' });
    }
  }, [addressStep, step, connectedProject]);

  // The sticky bar grows with its messages; controls above it must scroll clear of its real height.
  const bodyRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const barShown = step === 'services' && (Boolean(discovery) || !busy);
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const observer = new ResizeObserver(() => bodyRef.current?.style.setProperty('--action-bar', `${bar.offsetHeight}px`));
    observer.observe(bar);
    return () => observer.disconnect();
  }, [barShown]);

  const registered = knownProject(connectedProject?.namespace ?? '')?.services;
  useEffect(() => {
    if (registered?.length) setSelectable(items => markRegistered(items, registered));
  }, [registered]);

  const transport = credentialTransportEligibility(browserSecure, policy?.secureTransport);
  const canWrite = transport.canWriteCredentials && (policy?.encryptionAvailable ?? true);
  const locked = !canWrite || busy;
  const stepIndex = step === 'ready' ? STEPS.length : STEPS.findIndex(item => item.id === step);
  const kubeOrigin = unapprovedOrigin(kubeUrl);
  const promOrigin = unapprovedOrigin(promUrl);

  /** The project may already exist even when the wizard was opened without one. */
  function knownProject(ns: string): Project | undefined {
    return initialProject?.namespace === ns ? initialProject : projects.find(item => item.namespace === ns);
  }

  /** The server refuses origins an operator has not approved, so say so before the user submits. */
  function unapprovedOrigin(url: string): string | null {
    if (!policy?.allowedOrigins || !url.trim()) return null;
    const check = validateEndpointUrl(url.trim(), { requireTls: true, allowedOrigins: policy.allowedOrigins });
    return check.valid && check.allowed === false ? check.origin ?? null : null;
  }

  function clearError(id: string) {
    setFieldErrors(({ [id]: _removed, ...rest }) => rest);
  }

  function fail(next: Failure) {
    setFailure(next);
    setFocusTarget({ id: FAILURE });
  }

  function openDetails(focusId: string) {
    setDetailsOpen(true);
    setFocusTarget({ id: focusId });
  }

  function forgetImportedIdentity() {
    setExpectedServiceAccount(null);
    setExpectedServiceAccountUid(null);
    setBundleTokenExpiresAt(null);
  }

  function setImportedMonitoring(ns: string, url: string, nextUrl: string, nextMode: PrometheusAuthMode, ca: string, token: string) {
    const previous = knownProject(ns);
    // A file without monitoring must not drop what this same cluster already uses.
    const keep = !nextUrl && Boolean(previous?.prometheusUrl) && sameOrigin(previous?.clusterUrl, url);
    setPromUrl(keep ? previous!.prometheusUrl! : nextUrl);
    setPromAuthMode(keep ? previous!.prometheusAuthMode : nextMode);
    setPromCa(keep ? previous!.prometheusCa ?? '' : ca);
    setPromToken(token);
  }

  async function importFiles(selected: File[]) {
    if (!selected.length) return;
    const reject = (message: string) => {
      setFieldErrors({ [FILE_BUTTON]: message });
      setFocusTarget({ id: FILE_BUTTON });
    };
    const oversized = selected.find(file => file.size > CONNECTION_FILE_LIMIT);
    if (oversized) return reject(`“${oversized.name}” is too large to be a connection file (max 32 KiB).`);
    try {
      const files = await Promise.all(selected.map(async file => ({ name: file.name, text: await file.text() })));
      const imported = importConnectionBundleFiles(files);
      const worker = imported.kind === 'worker-inspection-v1';
      const ns = 'system' in imported ? imported.system.namespace : imported.namespace;
      if (initialProject && ns && ns !== initialProject.namespace) {
        return reject(`This file is for namespace “${ns}”, but this project uses “${initialProject.namespace}”.`);
      }
      if (!initialProject && ns) setNamespace(ns);
      setKubeUrl(imported.connection.kubernetesUrl);
      setKubeCa(imported.connection.kubernetesCa);
      setKubeToken(imported.connection.kubernetesToken);
      setImportedMonitoring(ns, imported.connection.kubernetesUrl, imported.connection.prometheusUrl, imported.prometheusAuthMode,
        worker ? '' : imported.connection.prometheusCa, worker ? '' : imported.connection.prometheusToken);
      setExpectedServiceAccount(worker ? imported.serviceAccount : null);
      setExpectedServiceAccountUid(worker ? imported.serviceAccountUid : null);
      setBundleTokenExpiresAt(worker ? imported.tokenExpiresAt : null);
      setBundleNotice(`Loaded access for ${ns}${worker ? ` using ${imported.serviceAccount}` : ''}. Confirm it is read-only, then connect.`);
      setFieldErrors({});
      setFailure(null);
      setGuideOpen(false);
      setFocusTarget({ id: ACKNOWLEDGE });
    } catch (reason) {
      reject(reason instanceof Error ? reason.message : 'This is not a Loadpilot connection file.');
    }
  }

  function onFileInput(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = '';
    void importFiles(selected);
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    if (!locked) void importFiles(Array.from(event.dataTransfer.files));
  }

  /** `keepChoices` holds on to ticks and typed workloads when the same cluster is scanned again. */
  async function runDiscovery(project: ServerProject, keepChoices = false) {
    setStep('services');
    setBusy(true);
    setFailure(null);
    setServiceErrors({});
    setDiscovery(null);
    if (!keepChoices) { setSelectable([]); setServiceFilter(''); }
    setFocusTarget({ id: 'wizard-services-title' });
    try {
      const result = await api<DiscoveryResult>(`/api/projects/${encodeURIComponent(project.namespace)}/discover-services`);
      setDiscovery(result);
      const found = buildSelectableServices(result.services, result.deployments, knownProject(project.namespace)?.services ?? []);
      setSelectable(previous => found.map(item => {
        const before = previous.find(row => row.key === item.key);
        if (!before || item.alreadyRegistered) return item;
        return { ...item, selected: before.selected, ...(item.matched ? {} : { deployment: before.deployment, container: before.container }) };
      }));
      const monitoring = project.prometheusUrl ? null : automaticMonitoring(result.monitoring);
      if (monitoring && canWrite) await connectMonitoring(project, monitoring);
    } catch (reason) {
      fail({
        title: 'Services not loaded',
        message: reason instanceof Error ? cleanUserMessage(reason.message) : 'The cluster could not be scanned. Scan again.',
      });
    } finally {
      setBusy(false);
    }
  }

  /** Every problem at once, in page order. */
  function connectErrors(ns: string): [string, string][] {
    const errors: [string, string][] = [];
    const known = connectedProject?.namespace === ns ? connectedProject : knownProject(ns);
    if (!kubeUrl.trim() && !kubeToken.trim()) errors.push([FILE_BUTTON, 'Choose a connection file. If you don’t have one, open “No file?” below.']);
    if (!ns) errors.push(['wizard-namespace', 'Enter the namespace your application runs in.']);
    else if (!isDnsLabel(ns)) errors.push(['wizard-namespace', 'Use lowercase letters, digits and hyphens, for example order-lab.']);
    if (kubeUrl.trim() || kubeToken.trim()) {
      const url = validateEndpointUrl(kubeUrl.trim(), { requireTls: true, rootPathOnly: true });
      if (!url.valid) errors.push(['wizard-kube-url', url.error ?? 'Enter the cluster address, starting with https://.']);
      if (!(known?.hasClusterConnection && !kubeToken.trim()) && !isValidBearerToken(kubeToken.trim())) {
        errors.push(['wizard-kube-token', kubeToken.trim() ? 'This is not a valid token. Paste the whole token on one line.' : 'Paste the ServiceAccount token.']);
      }
    }
    const kubeCaCheck = kubeCa.trim() ? validatePemCertificate(kubeCa) : null;
    if (kubeCaCheck && !kubeCaCheck.valid) errors.push(['wizard-kube-ca', kubeCaCheck.error ?? 'Paste a PEM certificate.']);
    if (promUrl.trim()) {
      const url = validateEndpointUrl(promUrl.trim(), { requireTls: true });
      if (!url.valid) errors.push(['wizard-prom-url', url.error ?? 'Enter an address starting with https://.']);
    } else if (promAuthMode === 'SHARED_KUBERNETES') {
      errors.push(['wizard-prom-url', 'Enter the Prometheus proxy address, or choose Independent endpoint.']);
    }
    const promCaCheck = promCa.trim() ? validatePemCertificate(promCa) : null;
    if (promCaCheck && !promCaCheck.valid) errors.push(['wizard-prom-ca', promCaCheck.error ?? 'Paste a PEM certificate.']);
    if (!readOnlyAck) errors.push([ACKNOWLEDGE, 'Confirm that this access is read-only.']);
    return errors;
  }

  async function submitConnect(event: FormEvent) {
    event.preventDefault();
    if (locked) return;
    const ns = namespace.trim().toLowerCase();
    const errors = connectErrors(ns);
    setFailure(null);
    setFieldErrors(Object.fromEntries(errors));
    if (errors.length > 0) {
      if (errors.some(([id]) => /^wizard-(kube|prom)-/.test(id))) setDetailsOpen(true);
      setFocusTarget({ id: errors[0][0] });
      return;
    }

    setBusy(true);
    try {
      // Saving the connection creates the project, so a refused connection leaves nothing behind.
      let saved = await mutate<ServerProject>(`/api/projects/${encodeURIComponent(ns)}/connection`, 'PUT', {
        revision: (connectedProject?.namespace === ns ? connectedProject : knownProject(ns))?.connectionRevision ?? 0,
        kubernetesUrl: validateEndpointUrl(kubeUrl, { requireTls: true }).origin ?? kubeUrl.trim(),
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
      setKubeToken('');
      setPromToken('');
      forgetImportedIdentity();
      let renameError = '';
      const name = projectName.trim();
      if (name && name !== saved.name) {
        try {
          // Only the name changes: the other values are the server's own.
          const renamed = await mutate<ServerProject>(`/api/projects/${encodeURIComponent(ns)}`, 'PUT', {
            name, defaultBaseUrl: saved.defaultBaseUrl ?? '', productionLocked: saved.productionLocked,
          });
          saved = { ...saved, name: renamed.name };
        } catch (reason) {
          renameError = reason instanceof Error ? cleanUserMessage(reason.message) : 'Edit the project to try again.';
        }
      }
      setConnectedProject(saved);
      saveProjectMeta({ namespace: ns, name: saved.name, clusterUrl: saved.kubernetesUrl });
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
      onStep?.('services', ns);
      await runDiscovery(saved);
      if (renameError) setFailure({ title: 'Connected, but the display name was not saved', message: renameError });
    } catch (reason) {
      if (reason instanceof ApiError && reason.code === 'SECURE_TRANSPORT_REQUIRED') {
        setKubeToken('');
        setPromToken('');
        setReadOnlyAck(false);
        fail({ title: 'Cluster not connected', message: SECURE_TRANSPORT_REJECTION_MESSAGE });
      } else {
        fail({
          title: 'Cluster not connected',
          message: reason instanceof Error ? cleanUserMessage(reason.message) : 'Loadpilot could not reach the cluster. Try again.',
          code: reason instanceof ApiError ? reason.code : undefined,
          account: accountFromToken(kubeToken) ?? { namespace: ns, name: expectedServiceAccount ?? DEFAULT_ACCOUNT },
        });
      }
    } finally {
      setBusy(false);
    }
  }

  async function checkRenewal(project: ServerProject) {
    setBusy(true);
    setFailure(null);
    try {
      const outcome = await mutate<InspectionRenewalResult>(
        `/api/projects/${encodeURIComponent(project.namespace)}/connection/verify`, 'POST', {});
      const updated = await api<ServerProject>(`/api/projects/${encodeURIComponent(project.namespace)}`);
      setConnectedProject(updated);
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
      if (outcome.autoRenewable) setFocusTarget({ id: 'wizard-services-title' });
      else fail({ title: 'Renewal is still not allowed', message: 'Apply the file below, then check again.' });
    } catch (reason) {
      fail({ title: 'Access not checked', message: reason instanceof Error ? cleanUserMessage(reason.message) : 'Try again.' });
    } finally {
      setBusy(false);
    }
  }

  async function connectMonitoring(project: ServerProject, item: DiscoveredMonitoring) {
    setApplyingProm(true);
    try {
      const updated = await mutate<ServerProject>(
        `/api/projects/${encodeURIComponent(project.namespace)}/connection`,
        'PUT',
        {
          revision: project.connectionRevision,
          kubernetesUrl: project.kubernetesUrl,
          kubernetesCa: project.kubernetesCa ?? '',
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
      setPromCa('');
      setPromAuthMode('SHARED_KUBERNETES');
      window.dispatchEvent(new Event('loadpilot:projects-changed'));
      return true;
    } catch (reason) {
      fail({ title: 'Prometheus not connected', message: reason instanceof Error ? cleanUserMessage(reason.message) : 'Try again.' });
      return false;
    } finally {
      setApplyingProm(false);
    }
  }

  async function chooseMonitoring(project: ServerProject, item: DiscoveredMonitoring) {
    setFailure(null);
    // The chosen row loses its button, so focus needs a new home.
    if (await connectMonitoring(project, item)) setFocusTarget({ id: 'wizard-services-title' });
  }

  async function registerSelectedServices() {
    const ns = (connectedProject?.namespace ?? namespace).trim().toLowerCase();
    const chosen = selectable.filter(item => item.selected && !item.alreadyRegistered);
    const errors: ServiceErrors = {};
    for (const item of chosen) {
      const deployment = isDnsSubdomain(item.deployment.trim()) ? undefined : 'Choose the Deployment behind this service.';
      const container = isDnsLabel(item.container.trim()) ? undefined : 'Choose the application container.';
      if (deployment || container) errors[item.key] = { deployment, container };
    }
    setServiceErrors(errors);
    setFailure(null);
    const incomplete = chosen.filter(item => errors[item.key]);
    if (incomplete.length > 0) {
      const [first] = incomplete;
      setServiceFilter('');
      setFailure({
        title: incomplete.length === 1
          ? `${first.name} needs ${[errors[first.key].deployment && 'a Deployment', errors[first.key].container && 'a container'].filter(Boolean).join(' and ')}`
          : `${incomplete.length} services need more details`,
        message: `Complete ${incomplete.length === 1 ? 'it' : 'them'} above, or untick ${incomplete.length === 1 ? 'it' : 'them'}.`,
      });
      setFocusTarget({ id: serviceFieldId(first.key, errors[first.key].deployment ? 'deployment' : 'container') });
      return;
    }

    setBusy(true);
    let total: BatchResult = batchResult ?? { namespace: ns, created: [], skipped: [] };
    const added = new Set<string>();
    try {
      for (const batch of inBatches(chosen)) {
        const result = await mutate<BatchResult>(`/api/projects/${encodeURIComponent(ns)}/services/batch`, 'POST', {
          services: batch.map(item => ({
            name: item.name.trim(),
            baseUrl: item.baseUrl.trim(),
            deployment: item.deployment.trim(),
            container: item.container.trim(),
            ...(item.serviceName ? { monitoringServiceName: item.serviceName } : {}),
            ...(item.serviceUid ? { monitoringServiceUid: item.serviceUid } : {}),
          })),
        });
        total = { namespace: ns, created: [...total.created, ...result.created], skipped: [...total.skipped, ...result.skipped] };
        batch.forEach(item => added.add(item.key));
      }
      setBatchResult(total);
      setStep('ready');
      setFocusTarget({ id: 'wizard-ready-title' });
      onComplete(ns);
    } catch (reason) {
      setBatchResult(total);
      setSelectable(items => items.map(item => (added.has(item.key) ? { ...item, alreadyRegistered: true, selected: false } : item)));
      const message = reason instanceof Error ? cleanUserMessage(reason.message) : 'Try again.';
      fail(added.size > 0
        ? { title: `Added ${added.size} of ${chosen.length} services`, message: `The rest were not added. ${message}` }
        : { title: 'Services not added', message });
    } finally {
      if (added.size > 0) {
        window.dispatchEvent(new Event('loadpilot:targets-changed'));
        window.dispatchEvent(new Event('loadpilot:projects-changed'));
      }
      setBusy(false);
    }
  }

  function backToConnect() {
    setFailure(null);
    setStep('connect');
    onStep?.('connect', connectedProject?.namespace ?? namespace);
    setFocusTarget({ id: FILE_BUTTON });
  }

  function failureHelp(item: Failure): ReactNode {
    const ns = namespace.trim().toLowerCase();
    if (item.code === 'INSPECTION_PERMISSION_DENIED' && item.account) {
      return (
        <>
          <p>Allow <code>{item.account.name}</code> to read workloads in <code>{ns}</code>, then connect again. If you don&apos;t manage this cluster, send the file to someone who does.</p>
          <ManifestStep filename={`loadpilot-read-${ns}.yaml`} yaml={readManifest(ns, item.account)} />
        </>
      );
    }
    if (item.code === 'INSPECTION_AUTHENTICATION_FAILED' || item.code === 'INSPECTION_IDENTITY_MISMATCH') {
      return <p>Create a new token or connection file, then try again.</p>;
    }
    const origin = validateEndpointUrl(kubeUrl, { requireTls: true }).origin;
    if ((item.code === 'INSPECTION_SCOPE_DENIED' || item.code === 'DESTINATION_DENIED') && origin) {
      return <ApprovalRequest origin={origin} />;
    }
    if (item.code === 'INSPECTION_UNREACHABLE') {
      return isLocalAddress(kubeUrl)
        ? <p>This address is a tunnel to your computer. Check that the SSH tunnel is still running, then connect again.</p>
        : <p>Check that <code>{origin}</code> accepts connections from the Loadpilot server. A private cluster needs a firewall rule that allows that server, or a tunnel.</p>;
    }
    if (item.code === 'INSPECTION_TLS_FAILED') {
      return (
        <>
          <p>The certificate must be issued for the host in <code>{origin}</code> and signed by the cluster&apos;s CA. Create a new connection file, or check the CA certificate.</p>
          <div><Button variant="secondary" onClick={() => openDetails('wizard-kube-ca')}>Check CA certificate</Button></div>
        </>
      );
    }
    if (item.code === 'INSPECTION_INVALID_RESPONSE') {
      return <p>Loadpilot needs Kubernetes 1.28 or newer. Run <code>kubectl version</code> to check, and make sure <code>{origin}</code> is the Kubernetes API and not a dashboard or proxy.</p>;
    }
    return null;
  }

  const failureNotice = failure && (
    <div id={FAILURE} tabIndex={-1} className={styles.focusTarget}>
      <Notice title={failure.title} tone="error">
        <p>{failure.message}</p>
        {failureHelp(failure)}
      </Notice>
    </div>
  );

  const problems = Object.keys(fieldErrors).length;
  const namespaceField = (
    <TextField
      id="wizard-namespace"
      label="Kubernetes namespace *"
      required
      disabled={Boolean(initialProject) || locked}
      maxLength={63}
      value={namespace}
      placeholder="e.g. order-lab"
      error={fieldErrors['wizard-namespace']}
      onChange={event => { setNamespace(event.target.value); clearError('wizard-namespace'); }}
    />
  );
  const selectedCount = selectable.filter(item => item.selected && !item.alreadyRegistered).length;
  const available = selectable.filter(item => !item.alreadyRegistered).length;
  const account = parseAccount(connectedProject?.inspectionAccountName);
  const listFailed = Boolean(discovery && discovery.status.state !== 'READY');
  const created = batchResult?.created ?? [];

  return (
    <section className={styles.wizard} aria-labelledby="cluster-wizard-title">
      <div className={styles.header}>
        <div className={styles.headerTitle}>
          <h2 id="cluster-wizard-title" tabIndex={-1}>Connect Kubernetes cluster</h2>
          <p>Connect a namespace once. All its services share the same read-only access.</p>
        </div>
        <Button variant="secondary" disabled={busy} onClick={onClose}>Close</Button>
      </div>

      <ol className={styles.stepper} aria-label="Onboarding steps">
        {STEPS.map((item, idx) => {
          const state = idx < stepIndex ? 'done' : idx === stepIndex ? 'current' : 'upcoming';
          return (
            <li key={item.id} className={styles.stepItem} data-state={state} aria-current={state === 'current' ? 'step' : undefined}>
              <span className={styles.stepIndex} aria-hidden="true">
                {state === 'done' ? <Icon name="check" width={11} height={11} /> : idx + 1}
              </span>
              <span>{item.label}{state === 'done' && <span className={styles.srOnly}> (done)</span>}</span>
            </li>
          );
        })}
      </ol>

      <div className={styles.body} ref={bodyRef}>
        {step === 'connect' && (
          <form onSubmit={event => void submitConnect(event)} noValidate aria-busy={busy} className={styles.formBody}>
            {failureNotice}
            {!transport.canWriteCredentials && (
              <Notice title="This page is not using a secure connection" tone="error">
                <p>Loadpilot can&apos;t save cluster access here. Open its HTTPS address, or ask your administrator for it.</p>
                <details className={styles.help}>
                  <summary>Details for administrators</summary>
                  <p>{transport.warningMessage}</p>
                </details>
              </Notice>
            )}
            {policy && !policy.encryptionAvailable && (
              <Notice title="Loadpilot can't store cluster access yet" tone="error">Ask your administrator to configure the connection encryption key.</Notice>
            )}
            {bundleNotice && <Notice title="Connection file loaded">{bundleNotice}</Notice>}
            {kubeOrigin && !detailsOpen && !guideOpen && failure?.code !== 'INSPECTION_SCOPE_DENIED' && (
              <Notice title="This cluster address is not approved yet" tone="warning">
                <ApprovalRequest origin={kubeOrigin} />
              </Notice>
            )}

            <div
              className={styles.importBox}
              data-dragging={dragging || undefined}
              onDragOver={event => { event.preventDefault(); if (!locked) setDragging(true); }}
              onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
              onDrop={onDrop}
            >
              <input ref={fileRef} id="wizard-bundle-files" type="file" multiple hidden onChange={onFileInput} />
              <Button
                id={FILE_BUTTON}
                variant="secondary"
                disabled={locked}
                aria-describedby={fieldErrors[FILE_BUTTON] ? `${FILE_BUTTON}-error` : undefined}
                onClick={() => fileRef.current?.click()}
              >
                <Icon name="upload" width={14} height={14} />{bundleNotice ? 'Choose another file' : 'Choose connection file'}
              </Button>
              <span className={`${controls.hint} ${styles.dropHint}`}>or drop it here</span>
              {fieldErrors[FILE_BUTTON] && <span id={`${FILE_BUTTON}-error`} className={controls.error}>{fieldErrors[FILE_BUTTON]}</span>}
            </div>
            <details className={styles.help} open={guideOpen} onToggle={event => setGuideOpen(event.currentTarget.open)}>
              <summary>No file? Create one with kubectl</summary>
              {guideOpen && (
                <GetAccessGuide
                  namespace={namespace}
                  namespaceField={namespaceField}
                  address={guideAddress}
                  allowedOrigins={policy?.allowedOrigins}
                  disabled={locked}
                  onAddress={setGuideAddress}
                  onChooseFile={() => fileRef.current?.click()}
                />
              )}
            </details>

            <div className={styles.grid2}>
              {!guideOpen && namespaceField}
              <TextField
                id="wizard-project-name"
                label="Project display name (optional)"
                disabled={locked}
                maxLength={80}
                value={projectName}
                placeholder="e.g. Order Lab"
                onChange={event => setProjectName(event.target.value)}
              />
            </div>

            <details className={styles.details} open={detailsOpen} onToggle={event => setDetailsOpen(event.currentTarget.open)}>
              <summary>Enter details manually</summary>
              <div className={styles.detailsBody}>
                <div className={styles.grid2}>
                  <TextField
                    id="wizard-kube-url"
                    label="Kubernetes API URL *"
                    type="url"
                    required
                    disabled={locked}
                    value={kubeUrl}
                    placeholder="https://cluster.example.com:6443"
                    hint={kubeOrigin ? `Not approved yet. Ask your Loadpilot administrator to approve ${kubeOrigin}.` : undefined}
                    error={fieldErrors['wizard-kube-url']}
                    onChange={event => {
                      setKubeUrl(event.target.value);
                      forgetImportedIdentity();
                      clearError('wizard-kube-url');
                      clearError(FILE_BUTTON);
                    }}
                  />
                  <TextField
                    id="wizard-kube-token"
                    label={initialProject?.hasClusterConnection
                      ? 'ServiceAccount token (leave blank to keep the saved one)'
                      : 'ServiceAccount token *'}
                    type="password"
                    autoComplete="off"
                    disabled={locked}
                    value={kubeToken}
                    error={fieldErrors['wizard-kube-token']}
                    onChange={event => {
                      setKubeToken(event.target.value);
                      forgetImportedIdentity();
                      clearError('wizard-kube-token');
                      clearError(FILE_BUTTON);
                    }}
                  />
                </div>

                <PemField
                  id="wizard-kube-ca"
                  label="Kubernetes CA certificate (PEM)"
                  rows={3}
                  value={kubeCa}
                  disabled={locked}
                  error={fieldErrors['wizard-kube-ca']}
                  onChange={value => { setKubeCa(value); clearError('wizard-kube-ca'); }}
                />

                <div>
                  <span className={styles.fieldLabel}>Prometheus access</span>
                  <div className={styles.modeGroup} role="group" aria-label="Prometheus access">
                    {([
                      ['INDEPENDENT', 'Independent endpoint'],
                      ['SHARED_KUBERNETES', 'Through Kubernetes (auto-renews)'],
                    ] as const).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        className={styles.modeBtn}
                        aria-pressed={promAuthMode === value}
                        disabled={locked}
                        onClick={() => { setPromAuthMode(value); clearError('wizard-prom-url'); }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className={styles.grid2}>
                  <TextField
                    id="wizard-prom-url"
                    label={promAuthMode === 'SHARED_KUBERNETES'
                      ? 'Prometheus Kubernetes proxy URL (https)'
                      : 'Prometheus URL (optional, https)'}
                    type="url"
                    disabled={locked}
                    value={promUrl}
                    placeholder={promAuthMode === 'SHARED_KUBERNETES'
                      ? 'https://…/api/v1/namespaces/monitoring/services/prometheus:9090/proxy'
                      : 'https://prometheus.example.com'}
                    hint={promOrigin ? `Not approved yet. Ask your Loadpilot administrator to approve ${promOrigin}.` : undefined}
                    error={fieldErrors['wizard-prom-url']}
                    onChange={event => { setPromUrl(event.target.value); clearError('wizard-prom-url'); }}
                  />
                  {promAuthMode === 'INDEPENDENT' && (
                    <TextField
                      id="wizard-prom-token"
                      label="Prometheus bearer token (optional)"
                      type="password"
                      autoComplete="off"
                      disabled={locked}
                      value={promToken}
                      onChange={event => setPromToken(event.target.value)}
                    />
                  )}
                </div>

                {promAuthMode === 'INDEPENDENT' && (
                  <PemField
                    id="wizard-prom-ca"
                    label="Prometheus CA certificate (PEM, optional)"
                    rows={2}
                    value={promCa}
                    disabled={locked}
                    error={fieldErrors['wizard-prom-ca']}
                    onChange={value => { setPromCa(value); clearError('wizard-prom-ca'); }}
                  />
                )}
              </div>
            </details>

            <div className={styles.acknowledge}>
              <label className={styles.checkRow}>
                <input
                  id={ACKNOWLEDGE}
                  type="checkbox"
                  checked={readOnlyAck}
                  disabled={locked}
                  aria-invalid={fieldErrors[ACKNOWLEDGE] ? true : undefined}
                  aria-describedby={fieldErrors[ACKNOWLEDGE] ? `${ACKNOWLEDGE}-error` : undefined}
                  onChange={event => { setReadOnlyAck(event.target.checked); clearError(ACKNOWLEDGE); }}
                />
                <span>
                  <strong>This access is read-only</strong>
                  <small>It cannot read Secrets, change workloads, or act as cluster admin.</small>
                </span>
              </label>
              {fieldErrors[ACKNOWLEDGE] && <span id={`${ACKNOWLEDGE}-error`} className={controls.error}>{fieldErrors[ACKNOWLEDGE]}</span>}
            </div>

            <div className={styles.actions}>
              <Button type="submit" busy={busy} disabled={!canWrite}>{busy ? 'Checking access…' : 'Connect cluster'}</Button>
              <span className={controls.error} role="status">{problems > 1 ? `${problems} things to fix above` : ''}</span>
            </div>
          </form>
        )}

        {step === 'services' && (
          <>
            <h3 id="wizard-services-title" tabIndex={-1} className={styles.stepTitle}>
              Services in {connectedProject?.namespace ?? namespace}
            </h3>
            {busy && !discovery && <p className={styles.plainText} role="status">Connected. Finding services…</p>}

            {connectedProject && discovery && (
              <>
                <p className={styles.connectedLine} role="status">
                  <StatusBadge tone="success">Connected</StatusBadge>
                  <span>
                    {applyingProm ? 'Connecting Prometheus…' : connectedProject.prometheusUrl ? 'Prometheus connected.' : 'Prometheus not connected.'}
                    {discovery.podMetrics && ` ${liveUsageText(discovery.podMetrics.state)}`}
                  </span>
                </p>
                <MonitoringChoices
                  found={discovery.monitoring ?? []}
                  project={connectedProject}
                  account={account}
                  disabled={!canWrite || busy || applyingProm}
                  onConnect={item => void chooseMonitoring(connectedProject, item)}
                />

                {!connectedProject.inspectionAutoRenewable && (
                  <Notice
                    tone="warning"
                    title={connectedProject.kubernetesTokenExpiresAt
                      ? `Access expires ${formatUtcDateTime(connectedProject.kubernetesTokenExpiresAt)}`
                      : 'Access will expire'}
                  >
                    <p>Loadpilot isn&apos;t allowed to renew it. Allow renewal, or connect again after it expires.</p>
                    {account && (
                      <details className={styles.help}>
                        <summary>Allow automatic renewal</summary>
                        <div className={styles.detailsBody}>
                          <ManifestStep filename={`loadpilot-renew-${account.namespace}.yaml`} yaml={renewalManifest(account)} />
                          <div>
                            <Button variant="secondary" disabled={busy || applyingProm} onClick={() => void checkRenewal(connectedProject)}>Check renewal</Button>
                          </div>
                        </div>
                      </details>
                    )}
                  </Notice>
                )}

                {listFailed ? (
                  <Notice title={`Loadpilot can't list services in ${connectedProject.namespace}`} tone="warning">
                    {discovery.status.state === 'FORBIDDEN' && account ? (
                      <>
                        <p>Allow <code>{account.name}</code> to list them, then scan again.</p>
                        <ManifestStep filename={`loadpilot-read-${connectedProject.namespace}.yaml`} yaml={readManifest(connectedProject.namespace, account)} />
                      </>
                    ) : <p>{cleanUserMessage(discovery.status.message)}</p>}
                  </Notice>
                ) : selectable.length === 0 && (
                  <Notice title="No services found">No TCP services exist in this namespace yet.</Notice>
                )}

                {selectable.length > 0 && (
                  <ServicePicker
                    items={selectable}
                    deployments={discovery.deployments}
                    errors={serviceErrors}
                    filter={serviceFilter}
                    disabled={busy}
                    onFilter={setServiceFilter}
                    onChange={items => { setSelectable(items); setServiceErrors({}); }}
                  />
                )}
              </>
            )}

            {barShown && (
              <div ref={barRef} className={`${styles.actions} ${styles.stickyActions}`}>
                {failureNotice}
                {discovery && !listFailed && (
                  <Button busy={busy} disabled={applyingProm} onClick={() => void registerSelectedServices()}>
                    {selectedCount > 0 ? `Add ${selectedCount} ${selectedCount === 1 ? 'service' : 'services'}` : 'Finish without adding services'}
                  </Button>
                )}
                {connectedProject && (
                  <Button
                    variant={discovery && !listFailed ? 'secondary' : 'primary'}
                    disabled={busy || applyingProm}
                    onClick={() => void runDiscovery(connectedProject, true)}
                  >
                    <Icon name="refresh" width={13} height={13} />Scan again
                  </Button>
                )}
                <Button variant="secondary" disabled={busy || applyingProm} onClick={backToConnect}>Back</Button>
                {available > 0 && <span className={styles.count} role="status">{selectedCount} of {available} selected</span>}
              </div>
            )}
          </>
        )}

        {step === 'ready' && connectedProject && (
          <>
            <h3 id="wizard-ready-title" tabIndex={-1} aria-describedby="wizard-ready-summary" className={styles.stepTitle}>Cluster connected</h3>
            <p id="wizard-ready-summary" className={styles.plainText}>
              {created.length > 0
                ? `Added ${created.length} ${created.length === 1 ? 'service' : 'services'}.`
                : 'No services were added.'}
              {connectedProject.inspectionAutoRenewable && ' Access renews automatically.'}
              {batchResult && batchResult.skipped.length > 0 && ` Already present, skipped: ${batchResult.skipped.join(', ')}.`}
            </p>
            {!connectedProject.inspectionAutoRenewable && (
              <Notice
                tone="warning"
                title={connectedProject.kubernetesTokenExpiresAt
                  ? `Access expires ${formatUtcDateTime(connectedProject.kubernetesTokenExpiresAt)}`
                  : 'Access will expire'}
              >
                <p>Allow Loadpilot to renew it so monitoring keeps working.</p>
                <div>
                  <Link className={`${controls.button} ${controls.secondary}`} href={`/projects/?wizard=1&mode=renew&project=${encodeURIComponent(connectedProject.namespace)}`}>Enable auto-renewal</Link>
                </div>
              </Notice>
            )}
            <div className={styles.actions}>
              {created.slice(0, READY_LINKS).map((service, index) => (
                <Link
                  key={service.id}
                  href={`/targets/detail/?id=${service.id}&check=1`}
                  className={`${controls.button} ${index > 0 ? controls.secondary : ''}`}
                >
                  Open {service.name} metrics
                </Link>
              ))}
              {created.length > READY_LINKS && (
                <Link href="/targets/" className={`${controls.button} ${controls.secondary}`}>View all services</Link>
              )}
              <Button variant={created.length > 0 ? 'secondary' : 'primary'} onClick={onClose}>Done</Button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}

/** Only a Prometheus that answered can be connected. The others show what is missing. */
function MonitoringChoices({ found, project, account, disabled, onConnect }: {
  found: DiscoveredMonitoring[];
  project: ServerProject;
  account: AccessAccount | null;
  disabled: boolean;
  onConnect: (item: DiscoveredMonitoring) => void;
}) {
  const current = project.prometheusUrl;
  const others = found.filter(item => item.proxyUrl !== current);
  // An independently configured Prometheus has its own credentials and is changed in the project's settings.
  if (others.length === 0 || (current && project.prometheusAuthMode !== 'SHARED_KUBERNETES')) return null;
  const rows = found.map(item => {
    const name = `${item.serviceName}:${item.port}`;
    const inUse = item.proxyUrl === current;
    const yaml = item.status === 'FORBIDDEN' && account ? prometheusManifest(item.proxyUrl, account) : null;
    return (
      <li key={item.proxyUrl} className={styles.monitoringItem}>
        <div>
          <strong>Prometheus · {name}</strong>
          <small>
            {inUse ? 'In use'
              : item.status === 'READY' ? 'Ready to connect'
                : item.status === 'FORBIDDEN' ? 'Loadpilot is not allowed to read it'
                  : 'Did not respond. Check that it is running, then scan again.'}
          </small>
        </div>
        {!inUse && item.status === 'READY' && (
          <Button variant="secondary" aria-label={`Connect ${name}`} disabled={disabled} onClick={() => onConnect(item)}>Connect</Button>
        )}
        {!inUse && yaml && (
          <details className={styles.help}>
            <summary>Allow access to {name}</summary>
            <div className={styles.detailsBody}>
              <ManifestStep filename="loadpilot-prometheus.yaml" yaml={yaml} />
              <p>Then choose Scan again.</p>
            </div>
          </details>
        )}
      </li>
    );
  });
  const list = <ul className={styles.monitoringList}>{rows}</ul>;
  return current ? (
    <details className={styles.help}>
      <summary>Change Prometheus</summary>
      {list}
    </details>
  ) : list;
}
