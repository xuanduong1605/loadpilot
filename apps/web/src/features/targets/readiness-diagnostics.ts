import type { ConnectionView, Inspection } from './connection-types';

export type CredentialExpiryState = 'NOT_CONFIGURED' | 'EXPIRED' | 'EXPIRING_SOON' | 'VALID' | 'UNKNOWN';

export interface CredentialStatus {
  state: CredentialExpiryState;
  expiresAt: string | null;
}

export interface TargetReadinessClassification {
  workerCredential: CredentialStatus;
  kubernetesInspection: CredentialStatus;
  prometheusInspection: CredentialStatus;
  backendDestinationPolicyDenied: boolean;
  expiredInspectionScopes: ('Kubernetes' | 'Prometheus')[];
  otherProblems: { name: string; state: string }[];
}

export type UnifiedStatusCode =
  | 'CONNECTED'
  | 'RENEWING'
  | 'PARTIALLY_AVAILABLE'
  | 'RECONNECTING'
  | 'ACTION_REQUIRED';

export type RecoveryActionKind =
  | 'renew-inspection'
  | 'verify-inspection'
  | 'edit-connection'
  | 'renew-worker'
  | 'edit-worker'
  | 'open-wizard';

export interface RecoveryAction {
  kind: RecoveryActionKind;
  label: string;
}

export interface CapabilityDiagnostic {
  id: 'kubernetes' | 'metrics' | 'prometheus' | 'api' | 'worker';
  name: string;
  label: string;
  tone: 'success' | 'info' | 'warning' | 'danger' | 'neutral';
  detail: string;
  expiresAt?: string | null;
  autoRenewable?: boolean;
  authMode?: string;
  recoveryAction?: RecoveryAction;
}

export interface UnifiedConnectionSummary {
  status: UnifiedStatusCode;
  label: 'Connected' | 'Renewing' | 'Partially available' | 'Reconnecting' | 'Action required';
  tone: 'success' | 'info' | 'warning' | 'danger';
  summary: string;
  inherited: boolean;
  needsMigration: boolean;
  capabilities: CapabilityDiagnostic[];
  primaryAction?: RecoveryAction;
}

function classifyJwtExpiry(
  configured: boolean,
  expiresAt: string | null | undefined,
  expiringSoon: boolean | null | undefined,
  liveExpired: boolean,
  nowMs: number,
): CredentialStatus {
  if (!configured) return { state: 'NOT_CONFIGURED', expiresAt: null };
  const normalized = expiresAt ?? null;
  if (liveExpired) return { state: 'EXPIRED', expiresAt: normalized };
  if (normalized) {
    const parsed = Date.parse(normalized);
    if (Number.isFinite(parsed)) {
      if (parsed <= nowMs) return { state: 'EXPIRED', expiresAt: normalized };
      if (expiringSoon || parsed <= nowMs + 900_000) return { state: 'EXPIRING_SOON', expiresAt: normalized };
      return { state: 'VALID', expiresAt: normalized };
    }
  }
  return { state: 'UNKNOWN', expiresAt: normalized };
}

/**
 * Separates four independent target readiness dimensions so operators get scoped recovery
 * guidance instead of conflating platform-host policy, inspection tokens, and worker execution:
 * 1. Worker execution credential expiry (independent k6 Job runner SA token)
 * 2. Read-only inspection credential expiry (Kubernetes PodMetrics vs Prometheus)
 * 3. Backend destination policy (DESTINATION_DENIED on worker-only private targets)
 * 4. Genuine inspection endpoint reachability / permission issues
 */
export function classifyTargetReadiness(
  connection: ConnectionView | undefined,
  snapshot: Inspection | undefined,
  nowMs = Date.now(),
): TargetReadinessClassification {
  const workerCredential = classifyJwtExpiry(
    Boolean(connection?.worker),
    connection?.worker?.tokenExpiresAt,
    connection?.worker?.tokenExpiringSoon,
    false,
    nowMs,
  );

  const kubeLiveExpired = snapshot?.kubernetes.state === 'TOKEN_EXPIRED' || snapshot?.metrics.state === 'TOKEN_EXPIRED';
  const promLiveExpired = snapshot?.prometheus.state === 'TOKEN_EXPIRED';

  const kubernetesInspection = classifyJwtExpiry(
    Boolean(connection?.hasKubernetesToken),
    connection?.kubernetesTokenExpiresAt,
    connection?.kubernetesTokenExpiringSoon,
    kubeLiveExpired,
    nowMs,
  );

  const prometheusInspection = classifyJwtExpiry(
    Boolean(connection?.prometheusUrl || connection?.hasPrometheusToken),
    connection?.prometheusTokenExpiresAt,
    connection?.prometheusTokenExpiringSoon,
    promLiveExpired,
    nowMs,
  );

  const backendDestinationPolicyDenied = snapshot?.api.state === 'DESTINATION_DENIED';

  const expiredInspectionScopes: ('Kubernetes' | 'Prometheus')[] = [];
  if (kubernetesInspection.state === 'EXPIRED') expiredInspectionScopes.push('Kubernetes');
  if (prometheusInspection.state === 'EXPIRED') expiredInspectionScopes.push('Prometheus');

  const otherProblems: { name: string; state: string }[] = [];
  if (snapshot) {
    const checks: [string, { state: string } | undefined][] = [
      ['API', snapshot.api],
      ['Kubernetes', snapshot.kubernetes],
      ['Metrics', snapshot.metrics],
      ['Monitoring', snapshot.prometheus],
    ];
    for (const [name, item] of checks) {
      if (!item) continue;
      if (item.state === 'READY' || item.state === 'NOT_CONFIGURED') continue;
      if (name === 'API' && item.state === 'DESTINATION_DENIED') continue;
      if ((name === 'Kubernetes' || name === 'Metrics') && kubeLiveExpired && (item.state === 'TOKEN_EXPIRED' || item.state === 'UNAVAILABLE')) continue;
      if (name === 'Monitoring' && promLiveExpired && item.state === 'TOKEN_EXPIRED') continue;
      otherProblems.push({ name, state: item.state });
    }
  }

  return {
    workerCredential,
    kubernetesInspection,
    prometheusInspection,
    backendDestinationPolicyDenied,
    expiredInspectionScopes,
    otherProblems,
  };
}

const TRANSIENT_STATES = new Set(['OFFLINE', 'TIMEOUT', 'BUSY', 'HTTP_ERROR']);
const HARD_AUTH_STATES = new Set([
  'TOKEN_EXPIRED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'TLS_ERROR',
  'DESTINATION_DENIED',
  'CONNECTION_UNAVAILABLE',
  'CONTAINER_NOT_FOUND',
  'REDIRECT_BLOCKED',
]);

/**
 * Computes one unified, user-understandable connection status (Connected, Renewing,
 * Partially available, Reconnecting, Action required) along with independent per-capability
 * diagnostics and targeted recovery actions (Section 3B, F03, F04).
 */
export function classifyUnifiedConnectionStatus(
  connection: ConnectionView | undefined,
  snapshot: Inspection | undefined,
  options?: {
    nowMs?: number;
    checkBusy?: boolean;
    renewingNow?: boolean;
    workerAuthFailed?: boolean;
  },
): UnifiedConnectionSummary {
  const nowMs = options?.nowMs ?? Date.now();
  const readiness = classifyTargetReadiness(connection, snapshot, nowMs);
  const inherited = Boolean(connection?.inherited);
  const configured = Boolean(connection && connection.revision > 0 && connection.hasKubernetesToken);
  const renewalStatus = connection?.inspectionRenewalStatus ?? 'NOT_ENROLLED';
  const autoRenewable = Boolean(connection?.inspectionAutoRenewable);
  const needsMigration = configured && !autoRenewable && renewalStatus !== 'RENEWING';

  if (!configured) {
    const action: RecoveryAction = { kind: 'open-wizard', label: 'Connect cluster' };
    return {
      status: 'ACTION_REQUIRED',
      label: 'Action required',
      tone: 'danger',
      summary: 'Connect the cluster to see metrics.',
      inherited: false,
      needsMigration: false,
      primaryAction: action,
      capabilities: [
        {
          id: 'kubernetes',
          name: 'Kubernetes',
          label: 'Not configured',
          tone: 'danger',
          detail: 'No cluster token is saved.',
          recoveryAction: action,
        },
      ],
    };
  }

  const capabilities: CapabilityDiagnostic[] = [];

  // 1. Kubernetes inspection capability
  const kubeState = snapshot?.kubernetes.state;
  const kubeExpired = readiness.kubernetesInspection.state === 'EXPIRED' || kubeState === 'TOKEN_EXPIRED';
  const kubeTransient = Boolean(
    renewalStatus === 'RECONNECTING'
    || (kubeState && TRANSIENT_STATES.has(kubeState))
    || options?.checkBusy,
  );
  const kubeRenewing = Boolean(options?.renewingNow || renewalStatus === 'RENEWING');
  const kubeHardFailure = Boolean(
    kubeExpired
    || renewalStatus === 'ACTION_REQUIRED'
    || (kubeState && HARD_AUTH_STATES.has(kubeState)),
  );
  const kubeRenewalPermissionMissing = renewalStatus === 'PERMISSION_DENIED';

  let kubeDiag: CapabilityDiagnostic;
  if (kubeHardFailure) {
    kubeDiag = {
      id: 'kubernetes',
      name: 'Kubernetes',
      label: kubeExpired ? 'Token expired' : 'Action required',
      tone: 'danger',
      detail: kubeExpired
        ? 'The cluster token expired. Add a new one to see metrics.'
        : (connection?.inspectionRenewalMessage || snapshot?.kubernetes.message || 'Kubernetes refused the connection.'),
      expiresAt: connection?.kubernetesTokenExpiresAt,
      autoRenewable,
      recoveryAction: { kind: 'edit-connection', label: 'Update cluster token' },
    };
  } else if (kubeRenewing) {
    kubeDiag = {
      id: 'kubernetes',
      name: 'Kubernetes',
      label: 'Renewing',
      tone: 'info',
      detail: 'The cluster token is being renewed.',
      expiresAt: connection?.kubernetesTokenExpiresAt,
      autoRenewable: true,
    };
  } else if (kubeTransient && kubeState !== 'READY') {
    kubeDiag = {
      id: 'kubernetes',
      name: 'Kubernetes',
      label: 'Reconnecting',
      tone: 'warning',
      detail: connection?.inspectionRenewalMessage || 'Kubernetes cannot be reached. Loadpilot will keep trying.',
      expiresAt: connection?.kubernetesTokenExpiresAt,
      autoRenewable,
    };
  } else if (kubeRenewalPermissionMissing) {
    kubeDiag = {
      id: 'kubernetes',
      name: 'Kubernetes',
      label: 'Cannot renew token',
      tone: 'warning',
      detail: connection?.inspectionRenewalMessage
        || 'The account needs permission to create its own tokens (serviceaccounts/token create).',
      expiresAt: connection?.kubernetesTokenExpiresAt,
      autoRenewable: false,
      recoveryAction: { kind: 'verify-inspection', label: 'Check permission' },
    };
  } else {
    kubeDiag = {
      id: 'kubernetes',
      name: 'Kubernetes',
      label: 'Ready',
      tone: 'success',
      detail: autoRenewable
        ? 'The token renews automatically.'
        : 'The token does not renew automatically.',
      expiresAt: connection?.kubernetesTokenExpiresAt,
      autoRenewable,
      recoveryAction: autoRenewable ? undefined : { kind: 'verify-inspection', label: 'Turn on automatic renewal' },
    };
  }
  capabilities.push(kubeDiag);

  // 2. PodMetrics capability
  const metricsState = snapshot?.metrics.state;
  const metricsMissing = Boolean(metricsState && metricsState !== 'READY' && metricsState !== 'NOT_COLLECTED');
  capabilities.push({
    id: 'metrics',
    name: 'CPU and memory',
    label: !snapshot ? 'Pending' : metricsState === 'READY' ? 'Ready' : metricsState === 'INCOMPLETE' ? 'Partial' : 'Unavailable',
    tone: !snapshot ? 'neutral' : metricsState === 'READY' ? 'success' : metricsState === 'INCOMPLETE' ? 'warning' : 'danger',
    detail: !snapshot
      ? 'Not checked yet.'
      : metricsState === 'READY'
        ? 'Samples are current.'
        : (snapshot.metrics.message || 'Kubernetes Metrics Server returned no samples.'),
  });

  // 3. Prometheus monitoring capability
  const promConfigured = Boolean(connection?.prometheusUrl);
  const promAuthMode = connection?.prometheusAuthMode ?? 'INDEPENDENT';
  const promState = snapshot?.prometheus.state;
  const promExpired = readiness.prometheusInspection.state === 'EXPIRED' || promState === 'TOKEN_EXPIRED';
  const promDegraded = promConfigured && (
    promExpired
    || (promState && promState !== 'READY' && promState !== 'NOT_CONFIGURED' && promState !== 'NOT_COLLECTED')
  );
  const promNoCadvisor = promConfigured && promState === 'READY' && snapshot?.telemetry?.state === 'NO_DATA';

  if (!promConfigured) {
    capabilities.push({
      id: 'prometheus',
      name: 'Prometheus',
      label: 'Not set up',
      tone: 'neutral',
      detail: 'Adds disk, network and application metrics.',
      authMode: promAuthMode,
      recoveryAction: { kind: 'edit-connection', label: 'Set up Prometheus' },
    });
  } else if (promExpired) {
    capabilities.push({
      id: 'prometheus',
      name: 'Prometheus',
      label: 'Token expired',
      tone: 'danger',
      detail: promAuthMode === 'SHARED_KUBERNETES'
        ? 'The cluster token expired.'
        : 'The Prometheus token expired.',
      expiresAt: connection?.prometheusTokenExpiresAt,
      authMode: promAuthMode,
      recoveryAction: promAuthMode === 'SHARED_KUBERNETES'
        ? { kind: 'renew-inspection', label: 'Renew cluster token' }
        : { kind: 'edit-connection', label: 'Update Prometheus token' },
    });
  } else if (promDegraded) {
    const promTransient = Boolean(promState && TRANSIENT_STATES.has(promState));
    capabilities.push({
      id: 'prometheus',
      name: 'Prometheus',
      label: promTransient ? 'Reconnecting' : 'Unavailable',
      tone: promTransient ? 'warning' : 'danger',
      detail: snapshot?.prometheus.message || 'Prometheus cannot be reached.',
      expiresAt: connection?.prometheusTokenExpiresAt,
      authMode: promAuthMode,
      recoveryAction: promTransient ? undefined : { kind: 'edit-connection', label: 'Edit Prometheus settings' },
    });
  } else if (promNoCadvisor) {
    capabilities.push({
      id: 'prometheus',
      name: 'Prometheus',
      label: 'Partial',
      tone: 'warning',
      detail: 'Disk and network metrics (cAdvisor) are missing for these pods.',
      expiresAt: connection?.prometheusTokenExpiresAt,
      authMode: promAuthMode,
    });
  } else {
    capabilities.push({
      id: 'prometheus',
      name: 'Prometheus',
      label: 'Ready',
      tone: 'success',
      detail: promAuthMode === 'SHARED_KUBERNETES'
        ? 'Uses the cluster token.'
        : 'Uses its own token.',
      expiresAt: connection?.prometheusTokenExpiresAt,
      authMode: promAuthMode,
    });
  }

  // 4. Platform API probe capability (DESTINATION_DENIED on private worker-only targets is informational!)
  const apiState = snapshot?.api.state;
  if (readiness.backendDestinationPolicyDenied) {
    capabilities.push({
      id: 'api',
      name: 'Service URL',
      label: 'Cluster only',
      tone: 'info',
      detail: 'Only workers in the cluster can reach this URL. Load tests still work.',
    });
  } else if (snapshot && apiState !== 'NOT_COLLECTED') {
    const apiOk = apiState === 'READY';
    capabilities.push({
      id: 'api',
      name: 'Service URL',
      label: apiOk ? 'Ready' : apiState && TRANSIENT_STATES.has(apiState) ? 'Unreachable' : 'Not responding',
      tone: apiOk ? 'success' : 'warning',
      detail: apiOk ? 'The service responded.' : (snapshot.api.message || 'The service did not respond.'),
    });
  }

  // 5. Independent k6 worker execution capability
  const worker = connection?.worker;
  const workerExpired = readiness.workerCredential.state === 'EXPIRED' || Boolean(options?.workerAuthFailed);
  if (worker) {
    capabilities.push({
      id: 'worker',
      name: 'Worker',
      label: workerExpired ? 'Token expired' : worker.legacy ? 'New token needed' : 'Ready',
      tone: workerExpired ? 'danger' : worker.legacy ? 'warning' : 'success',
      detail: workerExpired
        ? 'Runs cannot start until the worker token is renewed.'
        : worker.legacy
          ? 'Replace the old worker token.'
          : `Runs start in the ${worker.namespace ?? 'worker'} namespace.`,
      expiresAt: worker.tokenExpiresAt,
      recoveryAction: workerExpired
        ? { kind: worker.legacy ? 'edit-worker' : 'renew-worker', label: worker.legacy ? 'Update worker token' : 'Renew worker token' }
        : undefined,
    });
  }

  // Compute overall unified status cleanly
  if (kubeHardFailure) {
    return {
      status: 'ACTION_REQUIRED',
      label: 'Action required',
      tone: 'danger',
      summary: kubeDiag.detail,
      inherited,
      needsMigration,
      capabilities,
      primaryAction: kubeDiag.recoveryAction,
    };
  }
  if (kubeRenewing) {
    return {
      status: 'RENEWING',
      label: 'Renewing',
      tone: 'info',
      summary: 'The cluster token is being renewed.',
      inherited,
      needsMigration: false,
      capabilities,
    };
  }
  if (kubeTransient && kubeState !== 'READY') {
    return {
      status: 'RECONNECTING',
      label: 'Reconnecting',
      tone: 'warning',
      summary: kubeDiag.detail,
      inherited,
      needsMigration,
      capabilities,
    };
  }
  if (kubeRenewalPermissionMissing || metricsMissing || promDegraded || promNoCadvisor || workerExpired) {
    const partialReason = promExpired
      ? 'The Prometheus token expired. CPU and memory metrics still work.'
      : workerExpired
        ? 'The worker token expired. Runs cannot start until it is renewed.'
        : kubeRenewalPermissionMissing
          ? 'The cluster token cannot renew automatically.'
          : metricsMissing
            ? 'CPU and memory metrics are missing.'
            : promDegraded
              ? 'Prometheus cannot be reached. CPU and memory metrics still work.'
              : 'Disk and network metrics are missing.';
    const firstRecovery = capabilities.find(c => c.tone === 'danger' && c.recoveryAction)?.recoveryAction
      ?? capabilities.find(c => c.tone === 'warning' && c.recoveryAction)?.recoveryAction;
    return {
      status: 'PARTIALLY_AVAILABLE',
      label: 'Partially available',
      tone: 'warning',
      summary: partialReason,
      inherited,
      needsMigration,
      capabilities,
      primaryAction: firstRecovery,
    };
  }

  return {
    status: 'CONNECTED',
    label: 'Connected',
    tone: 'success',
    summary: 'Connected.',
    inherited,
    needsMigration,
    capabilities,
    primaryAction: needsMigration ? { kind: 'verify-inspection', label: 'Turn on automatic renewal' } : undefined,
  };
}
