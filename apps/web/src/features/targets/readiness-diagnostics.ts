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
