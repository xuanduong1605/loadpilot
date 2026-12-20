export type RuntimeVerificationRequestStatus =
  | 'QUEUED'
  | 'VERIFYING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'INTERRUPTED'
  | 'EXPIRED';

export interface RuntimeVerificationRequest {
  id: string;
  workerId: string;
  runnerNamespace: string;
  snapshotId: string;
  targetId: string;
  profileSha256: string;
  status: RuntimeVerificationRequestStatus;
  attemptNumber: number;
  triggerSource: string;
  createdAt: string;
  claimedAt: string | null;
  leaseExpiresAt: string | null;
  completedAt: string | null;
  resultCode?: string | null;
  resultPhase?: string | null;
  resultDetail?: string | null;
  receiptValidUntil?: string | null;
  receiptVerifiedNodes?: number | null;
}

export interface SnapshotRuntimeVerificationStatus {
  snapshotId: string;
  enrolled: boolean;
  workerId: string | null;
  workerDisplayName: string | null;
  workerOnline: boolean;
  workerLastSeenAt: string | null;
  profileSha256: string | null;
  request?: RuntimeVerificationRequest | null;
  ineligibleReason?: string | null;
}

const AUTO_TRIGGER_FAILURE_KINDS = new Set([
  'MISSING',
  'EXPIRED',
  'VALIDITY_TOO_SHORT',
  'POLICY_MISMATCH',
  'RUNTIME_STATE_CHANGED',
]);

/** Returns true when the review page should automatically enqueue verification without waiting for a click. */
export function shouldAutoTriggerVerification(
  gate: string | undefined,
  failureKind: string | null | undefined,
  status: SnapshotRuntimeVerificationStatus | null | undefined,
  alreadyAutoTriggeredKey: string | null,
): boolean {
  if (gate !== 'RUNTIME_EVIDENCE_MISSING') return false;
  if (!status || !status.enrolled || !status.profileSha256) return false;
  if (failureKind && !AUTO_TRIGGER_FAILURE_KINDS.has(failureKind)) return false;
  const triggerKey = `${status.snapshotId}:${status.profileSha256}`;
  if (alreadyAutoTriggeredKey === triggerKey) return false;
  const req = status.request;
  if (!req) return true;
  if (req.profileSha256 !== status.profileSha256) return true;
  if (req.status === 'QUEUED' || req.status === 'VERIFYING') return false;
  // Do not auto-loop after a recent failure/interruption for the same profile; let operator click Retry.
  if (req.status === 'FAILED' || req.status === 'INTERRUPTED') return false;
  // Previous receipt succeeded earlier or expired -> auto-request fresh verification.
  return true;
}

export function isVerificationActive(request: RuntimeVerificationRequest | null | undefined): boolean {
  return request?.status === 'QUEUED' || request?.status === 'VERIFYING';
}

export function isVerifiedForSnapshotProfile(
  request: RuntimeVerificationRequest | null | undefined,
  snapshotId: string,
  expectedProfileSha256: string | null | undefined,
): boolean {
  if (!request || request.status !== 'SUCCEEDED') return false;
  if (request.snapshotId !== snapshotId && expectedProfileSha256 && request.profileSha256 !== expectedProfileSha256) {
    return false;
  }
  if (expectedProfileSha256 && request.profileSha256 !== expectedProfileSha256) return false;
  return true;
}

export function verificationStatusPresentation(
  request: RuntimeVerificationRequest | null | undefined,
  readinessReady: boolean,
): { label: string; tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger' } {
  if (readinessReady) return { label: 'Ready to start', tone: 'success' };
  if (!request) return { label: 'Not requested', tone: 'neutral' };
  switch (request.status) {
    case 'QUEUED':
      return { label: 'Queued', tone: 'info' };
    case 'VERIFYING':
      return { label: 'Verifying', tone: 'info' };
    case 'SUCCEEDED':
      return { label: 'Receipt uploaded', tone: 'success' };
    case 'EXPIRED':
      return { label: 'Expired', tone: 'warning' };
    case 'INTERRUPTED':
    case 'FAILED':
    default:
      return { label: 'Verification failed', tone: 'danger' };
  }
}

export function formatElapsedSince(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return '0:00';
  const startMs = Date.parse(iso);
  if (!Number.isFinite(startMs)) return '0:00';
  const totalSeconds = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export interface VerificationFailureDiagnosis {
  phaseLabel: string | null;
  summary: string;
  guidance: string;
  code: string | null;
}

function formatPhaseLabel(phase: string | null | undefined): string | null {
  if (!phase || !phase.trim()) return null;
  const normalized = phase.trim().toUpperCase();
  const known: Record<string, string> = {
    CLUSTER_ADMISSION: 'Cluster admission',
    RECEIPT_VALIDATION: 'Receipt validation',
    PREPARE: 'Probe preparation',
    CANARY: 'Canary reachability',
    TARGET_REACHABILITY: 'Target reachability',
    PROBE_EXECUTION: 'Runtime probes',
    CAPTURE: 'Evidence capture',
    SIGN: 'Receipt signing',
    PUBLISH: 'Receipt publication',
    CLEANUP: 'Probe cleanup',
  };
  if (known[normalized]) return known[normalized];
  return normalized
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export function verificationFailureDiagnosis(
  request: RuntimeVerificationRequest | null | undefined,
  workerOnline: boolean,
): VerificationFailureDiagnosis | null {
  if (!request || !['FAILED', 'INTERRUPTED', 'EXPIRED'].includes(request.status)) {
    return null;
  }
  const code = request.resultCode?.trim() || null;
  const phaseLabel = formatPhaseLabel(request.resultPhase);
  const rawDetail = request.resultDetail?.trim() || '';
  const summary = rawDetail || (
    request.status === 'EXPIRED'
      ? 'Verification lease expired before the worker reported a signed receipt.'
      : request.status === 'INTERRUPTED'
        ? 'Automatic verification was interrupted before completing all probes.'
        : 'Automatic verification did not produce a valid signed receipt.'
  );

  let guidance: string;
  if (!workerOnline) {
    guidance = 'The enrolled verifier worker has not polled recently. Check worker reachability, the verifier service/timer on the worker host, and HTTPS connectivity to LoadPilot, then retry.';
  } else if (request.status === 'EXPIRED' || code === 'LEASE_EXPIRED') {
    guidance = 'Confirm the verifier worker finished cleanup in the worker namespace and has low-latency cluster API access, then retry automatic verification.';
  } else if (code === 'ACTIVE_EGRESS_POLICY' || code === 'RUNTIME_STATE_CHANGED' || request.resultPhase === 'CLUSTER_ADMISSION') {
    guidance = 'Wait for any active probe NetworkPolicy cleanup in the worker namespace, confirm cluster nodes and CNI state are stable, and retry.';
  } else if (code === 'SIGNATURE_INVALID' || code === 'PROFILE_MISMATCH' || code === 'RECEIPT_DIGEST_MISMATCH' || request.resultPhase === 'RECEIPT_VALIDATION') {
    guidance = 'Confirm the enrolled worker public key matches the worker signing key and that the target/runtime policy did not change mid-verification, then retry.';
  } else {
    guidance = 'Verify worker cluster reachability, private target route availability from the worker cluster, and verifier logs on the worker host. Read-only inspection tokens expire separately and do not block worker verification.';
  }

  return {
    phaseLabel,
    summary,
    guidance,
    code: code && !summary.includes(`(${code})`) ? code : null,
  };
}
