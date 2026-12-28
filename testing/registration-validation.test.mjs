import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isDnsLabel,
  isDnsSubdomain,
  isValidBearerToken,
  validateEndpointUrl,
  validatePemCertificate,
} from '../apps/web/src/features/targets/registration-validation.ts';

test('validates Kubernetes DNS-1123 labels and deployment subdomains', () => {
  assert.equal(isDnsLabel('catalog-api'), true);
  assert.equal(isDnsLabel('a'), true);
  assert.equal(isDnsLabel('Catalog'), false);
  assert.equal(isDnsLabel('-bad'), false);
  assert.equal(isDnsLabel('bad-'), false);
  assert.equal(isDnsLabel('a'.repeat(64)), false);

  assert.equal(isDnsSubdomain('catalog.service-v2'), true);
  assert.equal(isDnsSubdomain('catalog..service'), false);
  assert.equal(isDnsSubdomain('Catalog.service'), false);
});

test('validates endpoint URLs, TLS, root-path constraint, and allowedOrigins', () => {
  const okApi = validateEndpointUrl('http://127.0.0.1:18080/health', {
    requireTls: false,
    allowedOrigins: ['http://127.0.0.1:18080'],
  });
  assert.equal(okApi.valid, true);
  assert.equal(okApi.allowed, true);
  assert.equal(okApi.origin, 'http://127.0.0.1:18080');

  const denied = validateEndpointUrl('https://unrelated.example.invalid/health', {
    requireTls: false,
    allowedOrigins: ['http://127.0.0.1:18080'],
  });
  assert.equal(denied.valid, true);
  assert.equal(denied.allowed, false);
  assert.match(denied.warning ?? '', /not an approved address/);

  assert.equal(
    validateEndpointUrl('http://127.0.0.1:16443', { requireTls: true, rootPathOnly: true }).valid,
    false,
  );
  assert.equal(
    validateEndpointUrl('https://127.0.0.1:16443/api', { requireTls: true, rootPathOnly: true }).valid,
    false,
  );
  assert.equal(
    validateEndpointUrl('https://user:pass@127.0.0.1:16443', { requireTls: true, rootPathOnly: true }).valid,
    false,
  );
  assert.equal(
    validateEndpointUrl('https://127.0.0.1:16443', { requireTls: true, rootPathOnly: true }).valid,
    true,
  );
});

test('validates PEM certificates and rejects private keys or kubeconfigs', () => {
  assert.equal(validatePemCertificate('').valid, true);
  assert.equal(
    validatePemCertificate('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----').valid,
    true,
  );
  assert.equal(
    validatePemCertificate('-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----').valid,
    false,
  );
  assert.equal(validatePemCertificate('apiVersion: v1\nkind: Config').valid, false);
});

test('validates bearer token character set', () => {
  assert.equal(isValidBearerToken('eyJhbGciOiJSUzI1NiJ9.abc-123_~+/='), true);
  assert.equal(isValidBearerToken('bad token with spaces'), false);
  assert.equal(isValidBearerToken(''), false);
});
