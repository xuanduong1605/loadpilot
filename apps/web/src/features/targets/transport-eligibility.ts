export type TransportEligibility = {
  browserSecure: boolean;
  apiSecure: boolean;
  canWriteCredentials: boolean;
  warningTitle: string;
  warningMessage: string;
};

export const SECURE_TRANSPORT_REJECTION_MESSAGE =
  'This page is not using a secure connection. Open Loadpilot over HTTPS, or at http://127.0.0.1:8080 through your tunnel, then enter the tokens again.';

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
      warningMessage: 'Open Loadpilot over HTTPS before entering tokens.',
    };
  }
  if (!apiSecure) {
    return {
      browserSecure,
      apiSecure,
      canWriteCredentials,
      warningTitle: 'Use a secure connection',
      warningMessage:
        'Loadpilot received this over HTTP. Open it over HTTPS, or at http://127.0.0.1:8080, to save tokens.',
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
