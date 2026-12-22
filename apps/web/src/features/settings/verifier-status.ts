// Same window the backend uses to treat a worker as online (RuntimeVerificationService.WORKER_ONLINE_WINDOW).
const ONLINE_WINDOW_MS = 3 * 60_000;

export type VerifierState = 'online' | 'offline' | 'never' | 'disabled';

export function verifierState(worker: { enabled: boolean; lastSeenAt: string | null }, now: number): VerifierState {
  if (!worker.enabled) return 'disabled';
  if (!worker.lastSeenAt) return 'never';
  return now - Date.parse(worker.lastSeenAt) < ONLINE_WINDOW_MS ? 'online' : 'offline';
}

export function formatAge(iso: string, now: number): string {
  const minutes = Math.floor(Math.max(0, now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return 'less than a minute ago';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

/** Mirrors EndpointPolicy: the exact scheme and authority must be on the connection-check allowlist. */
export function isAllowlisted(baseUrl: string, allowedOrigins: string[]): boolean {
  const origin = /^https?:\/\/[^/?#]+/.exec(baseUrl.trim())?.[0];
  return origin !== undefined && allowedOrigins.includes(origin);
}

export type EnrollmentField =
  | 'workerId' | 'displayName' | 'runnerNamespace' | 'projectNamespace'
  | 'issuerKeyId' | 'verifierSha256' | 'publicKeySpkiB64';

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NAMESPACE_ERROR = 'Use lowercase letters, numbers and hyphens, up to 63 characters.';

/** Mirrors RuntimeVerifierStore.validateScopeAndKey so mistakes surface beside the field. */
export function validateEnrollment(values: Record<EnrollmentField, string>): Partial<Record<EnrollmentField, string>> {
  const errors: Partial<Record<EnrollmentField, string>> = {};
  const displayName = values.displayName.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(values.workerId.trim())) {
    errors.workerId = 'Start with a letter or number, then use letters, numbers, _ or -, up to 64 characters.';
  }
  if (!displayName || displayName.length > 120) errors.displayName = 'Enter a name up to 120 characters.';
  if (!DNS_LABEL.test(values.runnerNamespace.trim())) errors.runnerNamespace = NAMESPACE_ERROR;
  if (!DNS_LABEL.test(values.projectNamespace.trim())) errors.projectNamespace = NAMESPACE_ERROR;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(values.issuerKeyId.trim())) {
    errors.issuerKeyId = 'Use letters, numbers, _ or -, up to 64 characters.';
  }
  if (!/^[a-f0-9]{64}$/i.test(values.verifierSha256.trim())) errors.verifierSha256 = 'Enter all 64 hex characters of the checksum.';
  if (!/^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=?$/.test(values.publicKeySpkiB64.trim())) {
    errors.publicKeySpkiB64 = 'Paste the Base64 key only, without PEM header lines. It starts with MCowBQYDK2VwAyEA.';
  }
  return errors;
}
