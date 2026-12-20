const UTC_DATE_TIME = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  dateStyle: 'medium',
  timeStyle: 'medium',
});

function formatIsoUtc(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return `${UTC_DATE_TIME.format(new Date(parsed))} UTC`;
}

const ISO_TIMESTAMP_PATTERN = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})(?:\s+UTC)?\b/g;
const PAREN_ENUM_CODE_PATTERN = /\s*\([A-Z][A-Z0-9_]{2,}\)/g;
const INLINE_ENUM_CODE_PATTERN = /\b(?:VERIFICATION_FAILED|DESTINATION_DENIED|TOKEN_EXPIRED|PROFILE_MISMATCH|RECEIPT_DIGEST_MISMATCH|RECEIPT_VALIDATION|CLUSTER_ADMISSION|ACTIVE_EGRESS_POLICY|RUNTIME_STATE_CHANGED|RUNTIME_UNAVAILABLE|VALIDITY_TOO_SHORT|RECEIPT_EXPIRED|SIGNATURE_INVALID|POLICY_MISMATCH|TRUST_CONFIG_INVALID|LEASE_EXPIRED|HTTP_TIMEOUT|SECURE_TRANSPORT_REQUIRED|INVALID_SCRIPT_POLICY|INVALID_WORKER_BINDING|WORKER_CONNECTION_NOT_READY|RUNTIME_EVIDENCE_MISSING|MODE_MISMATCH|MUTATION_GRANT_REQUIRED|MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW)\b/g;
const JAVA_EXCEPTION_PREFIX_PATTERN = /\b(?:[a-z_][\w$]*\.){2,}[A-Z][\w$]*(?:Exception|Error|Problem|Violation)\s*:\s*/g;
const SIMPLE_CLASS_PREFIX_PATTERN = /\b[A-Z][A-Za-z0-9]+(?:Exception|Error)\s*:\s*/g;
const ENV_VAR_PATTERN = /\b(?:EXECUTION_RUNTIME_EVIDENCE_[A-Z0-9_]+|CONNECTION_MASTER_KEY|CONNECTION_ALLOWED_ORIGINS|GEMINI_[A-Z0-9_]+)\b/g;
const UUID_INLINE_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HASH_SEGMENT_PATTERN = /\s*(?:Profile(?:\s+hash)?|SHA-?256|Receipt(?:\s+hash)?|Digest)\s*[:#]?\s*[a-f0-9]{12,64}\.?/gi;

const CODE_LABELS: Record<string, string> = {
  VERIFICATION_FAILED: 'verification failed',
  DESTINATION_DENIED: 'blocked by host policy',
  TOKEN_EXPIRED: 'token expired',
  PROFILE_MISMATCH: 'configuration changed',
  RECEIPT_DIGEST_MISMATCH: 'verification receipt mismatch',
  RECEIPT_VALIDATION: 'receipt validation',
  CLUSTER_ADMISSION: 'cluster readiness check',
  ACTIVE_EGRESS_POLICY: 'another verification check is active',
  RUNTIME_STATE_CHANGED: 'cluster state changed',
  RUNTIME_UNAVAILABLE: 'cluster check unavailable',
  VALIDITY_TOO_SHORT: 'verification expires before the run finishes',
  RECEIPT_EXPIRED: 'verification expired',
  SIGNATURE_INVALID: 'verification signature mismatch',
  POLICY_MISMATCH: 'cluster settings changed',
  TRUST_CONFIG_INVALID: 'verification trust settings need attention',
  LEASE_EXPIRED: 'verification timed out',
  HTTP_TIMEOUT: 'request timeout limit',
  SECURE_TRANSPORT_REQUIRED: 'a secure HTTPS connection is required',
  INVALID_SCRIPT_POLICY: 'script violates experiment limits',
  INVALID_WORKER_BINDING: 'worker configuration needs attention',
  WORKER_CONNECTION_NOT_READY: 'worker connection needs attention',
  RUNTIME_EVIDENCE_MISSING: 'worker verification is required',
  MODE_MISMATCH: 'experiment mode mismatch',
  MUTATION_GRANT_REQUIRED: 'cluster tuning permission is required',
  MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW: 'peak pod usage over the measurement window',
};

/**
 * Formats backend or runtime messages for end users by removing internal codes,
 * exception class names, raw hashes/UUIDs, raw nanosecond timestamps, env vars,
 * and third-party AI provider brand names.
 */
export function cleanUserMessage(raw: string | null | undefined, fallback = ''): string {
  if (!raw || !raw.trim()) return fallback;
  let text = raw.trim();

  // Remove internal Java/exception class prefixes.
  text = text.replace(JAVA_EXCEPTION_PREFIX_PATTERN, '');
  text = text.replace(SIMPLE_CLASS_PREFIX_PATTERN, '');

  // Strip parenthesized ALL_CAPS error codes like "(VERIFICATION_FAILED)".
  text = text.replace(PAREN_ENUM_CODE_PATTERN, '');

  // Remove inline profile/SHA hash fragments.
  text = text.replace(HASH_SEGMENT_PATTERN, '');

  // Replace raw ISO-8601 timestamps (including nanosecond precision) with readable UTC dates.
  text = text.replace(ISO_TIMESTAMP_PATTERN, match => {
    const cleaned = match.replace(/\s+UTC$/, '');
    return formatIsoUtc(cleaned);
  });

  // Replace known internal enum tokens with plain phrases.
  text = text.replace(INLINE_ENUM_CODE_PATTERN, token => CODE_LABELS[token] ?? token.toLowerCase().replaceAll('_', ' '));

  // Replace leaked server env vars with neutral phrasing.
  text = text.replace(ENV_VAR_PATTERN, 'server configuration');

  // Remove inline raw UUIDs from prose messages (e.g., "for run <uuid>").
  text = text.replace(/\s*(?:\b(?:for|on|of|in)\s+)?\(?\b(?:id|run|snapshot|target|worker|request)\s*[:#]?\s*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\)?/gi, '');
  text = text.replace(UUID_INLINE_PATTERN, '');

  // Keep AI branding strictly as our AI assistant.
  text = text.replace(/\bGoogle\s+Gemini\b/gi, 'AI Assistant');
  text = text.replace(/\bGemini\b/gi, 'the AI assistant');

  // Clean up duplicated punctuation / whitespace after stripping.
  text = text
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/\.{2,}/g, '.')
    .replace(/\(\s*\)/g, '')
    .trim();

  // Ensure sentence starts with a capital letter if stripping left lowercase.
  if (text && /^[a-z]/.test(text)) {
    text = text.charAt(0).toUpperCase() + text.slice(1);
  }

  return text || fallback;
}
