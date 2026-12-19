export type TransportEligibility = {
  browserSecure: boolean;
  apiSecure: boolean;
  canWriteCredentials: boolean;
  warningTitle: string;
  warningMessage: string;
};

export const SECURE_TRANSPORT_REJECTION_MESSAGE =
  'The proxy did not provide a secure connection. Open Loadpilot on the configured HTTPS site or use a direct loopback connection through the operator tunnel (http://127.0.0.1:8080), then re-enter credentials there.';

/**
 * Combines browser secure-context status with backend API transport eligibility (`policy.secureTransport`).
 * Both must be true before accepting or submitting cluster/monitoring/worker credentials.
 */
export function credentialTransportEligibility(
  browserSecure: boolean,
  policySecureTransport: boolean | undefined,
): TransportEligibility {
  const apiSecure = policySecureTransport !== false;
  const canWriteCredentials = browserSecure && apiSecure;
  if (!browserSecure) {
    return {
      browserSecure,
      apiSecure,
      canWriteCredentials,
      warningTitle: 'Use a secure connection',
      warningMessage: 'Open Loadpilot over HTTPS or direct loopback before entering credentials.',
    };
  }
  if (!apiSecure) {
    return {
      browserSecure,
      apiSecure,
      canWriteCredentials,
      warningTitle: 'Secure API transport required to save credentials',
      warningMessage:
        'Your browser origin is loopback or HTTPS, but the backend received this request through an HTTP reverse proxy. Open Loadpilot on the configured HTTPS site or use the direct loopback API tunnel (http://127.0.0.1:8080) to save or rotate tokens.',
    };
  }
  return {
    browserSecure,
    apiSecure,
    canWriteCredentials,
    warningTitle: '',
    warningMessage: '',
  };
}
