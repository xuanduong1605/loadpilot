import assert from 'node:assert/strict';
import test from 'node:test';
import {
  credentialTransportEligibility,
  SECURE_TRANSPORT_REJECTION_MESSAGE,
} from '../apps/web/src/features/targets/transport-eligibility.ts';

test('LP-08: requires both browser secure context and backend secureTransport for credential writes', () => {
  // Real HTTPS or direct loopback API -> eligible
  const direct = credentialTransportEligibility(true, true);
  assert.equal(direct.canWriteCredentials, true);
  assert.equal(direct.browserSecure, true);
  assert.equal(direct.apiSecure, true);
  assert.equal(direct.warningTitle, '');

  // SSH local forward to HTTP reverse proxy (browser is loopback/secure, backend sees proxied HTTP) -> blocked
  const proxiedHttp = credentialTransportEligibility(true, false);
  assert.equal(proxiedHttp.canWriteCredentials, false);
  assert.equal(proxiedHttp.browserSecure, true);
  assert.equal(proxiedHttp.apiSecure, false);
  assert.match(proxiedHttp.warningTitle, /Secure API transport required/i);
  assert.match(proxiedHttp.warningMessage, /127\.0\.0\.1:8080/);

  // Remote plaintext HTTP -> blocked
  const plainHttp = credentialTransportEligibility(false, false);
  assert.equal(plainHttp.canWriteCredentials, false);
  assert.equal(plainHttp.browserSecure, false);
  assert.match(plainHttp.warningTitle, /secure connection/i);

  assert.match(SECURE_TRANSPORT_REJECTION_MESSAGE, /127\.0\.0\.1:8080/);
});
