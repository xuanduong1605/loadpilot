const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const BEARER_TOKEN = /^[A-Za-z0-9._~+/=\-]+$/;
const CERT_CHAIN = /^(?:-----BEGIN CERTIFICATE-----\s*[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----\s*)+$/;

export type EndpointValidation = {
  empty?: boolean;
  valid: boolean;
  origin?: string;
  allowed?: boolean;
  error?: string;
  warning?: string;
};

export function isDnsLabel(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 63 && DNS_LABEL.test(trimmed);
}

export function isDnsSubdomain(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 253) return false;
  return trimmed.split('.').every(part => part.length <= 63 && DNS_LABEL.test(part));
}

export function isValidBearerToken(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 8192 && BEARER_TOKEN.test(trimmed);
}

export function validatePemCertificate(value: string): { valid: boolean; error?: string } {
  const stripped = value.trim();
  if (!stripped) return { valid: true };
  if (/PRIVATE KEY/i.test(stripped)) {
    return { valid: false, error: 'Private keys are not allowed. Paste only the public CA certificate PEM.' };
  }
  if (/^\s*apiVersion:/m.test(stripped) || /\bkubeconfig\b/i.test(stripped)) {
    return { valid: false, error: 'Kubeconfig files are not accepted. Paste only PEM X.509 certificates.' };
  }
  if (!CERT_CHAIN.test(stripped)) {
    return { valid: false, error: 'Enter one or more valid -----BEGIN CERTIFICATE----- PEM blocks.' };
  }
  return { valid: true };
}

export function validateEndpointUrl(
  value: string,
  opts: { requireTls: boolean; rootPathOnly?: boolean; allowedOrigins?: string[] },
): EndpointValidation {
  const trimmed = value.trim();
  if (!trimmed) return { empty: true, valid: false };
  if (trimmed.length > 2048) {
    return { valid: false, error: 'URL must be 2048 characters or shorter.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: `Enter a valid ${opts.requireTls ? 'https://' : 'http:// or https://'} URL.` };
  }
  const allowedProtocol = opts.requireTls
    ? parsed.protocol === 'https:'
    : parsed.protocol === 'http:' || parsed.protocol === 'https:';
  if (!allowedProtocol) {
    return {
      valid: false,
      error: opts.requireTls ? 'HTTPS is required for this endpoint.' : 'Use http:// or https://.',
    };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Do not include credentials in the URL.' };
  }
  if (parsed.search || parsed.hash) {
    return { valid: false, error: 'Query strings and fragments are not allowed in endpoint URLs.' };
  }
  if (parsed.port === '0') {
    return { valid: false, error: 'Port 0 is not valid.' };
  }
  if (opts.rootPathOnly && parsed.pathname !== '/') {
    return { valid: false, error: 'Kubernetes API URL must be a cluster origin without a path.' };
  }
  const origin = `${parsed.protocol}//${parsed.host}`;
  if (opts.allowedOrigins) {
    const allowed = opts.allowedOrigins.includes(origin);
    if (!allowed) {
      return {
        valid: true,
        origin,
        allowed: false,
        warning: `Origin ${origin} is not in the server's allowedOrigins list.`,
      };
    }
    return { valid: true, origin, allowed: true };
  }
  return { valid: true, origin };
}
