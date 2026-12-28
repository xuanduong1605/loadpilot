import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  importConnectionBundleFiles,
  readConnectionFile,
  readWorkerInspectionBundle,
} from '../apps/web/src/features/targets/connection-file.ts';

const file = () => ({ format: 'loadpilot-connection-v1', system: { name: 'Fixture', baseUrl: 'http://127.0.0.1:18080/health',
  environment: 'STAGING', namespace: 'fixture', deployment: 'fixture-api', container: 'api' },
  connection: { kubernetesUrl: 'https://localhost:16443', kubernetesToken: 'fixture-token' } });
test('imports a versioned data file including PowerShell BOM, without inventing monitoring or backend references', () => {
  const imported = readConnectionFile('\uFEFF' + JSON.stringify(file()));
  assert.equal(imported.system.namespace, 'fixture');
  assert.equal(imported.system.credentialRef, '');
  assert.equal(imported.connection.prometheusUrl, '');
  assert.equal(imported.connection.kubernetesToken, 'fixture-token');
});
test('rejects kubeconfig, unknown formats, executable-looking fields and unexpected backend references', () => {
  for (const value of [{ apiVersion: 'v1', users: [{ user: { 'client-key-data': 'fixture-key' } }] },
    { ...file(), format: 'unknown' }, { ...file(), exec: { command: 'anything' } },
    { ...file(), system: { ...file().system, credentialRef: 'other-system' } },
    { ...file(), connection: { ...file().connection, insecureSkipTlsVerify: true } }]) {
    assert.throws(() => readConnectionFile(JSON.stringify(value)), /connection file/);
  }
});
test('rejects malformed, missing, mistyped, oversized and prototype-looking fields without echoing secrets', () => {
  const values = ['not-json-secret-value', 'null', '[]', JSON.stringify({ ...file(), system: null }),
    JSON.stringify({ ...file(), connection: { kubernetesUrl: 'https://localhost' } }),
    JSON.stringify({ ...file(), system: { ...file().system, environment: 'UNKNOWN' } }),
    JSON.stringify({ ...file(), connection: { ...file().connection, kubernetesToken: 123 } }),
    JSON.stringify({ ...file(), connection: { ...file().connection, kubernetesToken: 'x'.repeat(8193) } }),
    JSON.stringify(file()).replace('"name":', '"__proto__":"value","name":'), 'x'.repeat(32769)];
  for (const value of values) {
    assert.throws(() => readConnectionFile(value), error => error instanceof Error && !error.message.includes('secret-value'));
  }
});
test('rejects embedded URL credentials, non-TLS Kubernetes, unsupported workload names and malformed tokens before preview', () => {
  for (const value of [
    { ...file(), system: { ...file().system, baseUrl: 'https://admin:secret@example.invalid' } },
    { ...file(), system: { ...file().system, namespace: 'INVALID' } },
    { ...file(), connection: { ...file().connection, kubernetesUrl: 'http://localhost:16443' } },
    { ...file(), connection: { ...file().connection, kubernetesUrl: 'https://localhost/other' } },
    { ...file(), connection: { ...file().connection, kubernetesToken: 'token with spaces' } }
  ]) assert.throws(() => readConnectionFile(JSON.stringify(value)), /connection file/);
});
test('rejects private keys or malformed CA PEM blocks in connection bundles', () => {
  for (const badCa of ['-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----', 'not-a-pem-cert']) {
    assert.throws(
      () => readConnectionFile(JSON.stringify({ ...file(), connection: { ...file().connection, kubernetesCa: badCa } })),
      /only CA certificates in PEM format/,
    );
  }
});

const SAMPLE_CA = '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\n-----END CERTIFICATE-----\n';
const workerMeta = (overrides = {}) => ({
  schemaVersion: 1,
  namespace: 'order-lab-dev',
  serviceAccount: 'loadpilot-inspector',
  serviceAccountUid: '11111111-2222-3333-4444-555555555555',
  kubernetesUrl: 'https://target.example:6443',
  kubernetesCaFile: 'inspection-ca.pem',
  kubernetesTokenFile: 'inspection-token',
  tokenExpiresAt: '2026-12-21T12:00:00Z',
  renewalMode: 'SERVICE_ACCOUNT_TOKEN_REQUEST',
  podMetricsStatus: 'available',
  prometheusUrl: 'https://target.example:6443/api/v1/namespaces/order-lab-dev/services/order-lab-prometheus:9090/proxy',
  prometheusCredentialMode: 'SHARED_KUBERNETES',
  prometheusStatus: 'available',
  ...overrides,
});

test('imports bootstrap-inspection.py 3-file bundle with shared Kubernetes Prometheus proxy and trims token newline', () => {
  const imported = importConnectionBundleFiles([
    { name: 'connection.json', text: JSON.stringify(workerMeta()) },
    { name: 'inspection-ca.pem', text: SAMPLE_CA },
    { name: 'inspection-token', text: 'eyJhbGciOiJSUzI1NiJ9.eyJleHAiOjE5MDAwMDAwMDB9.sig\n' },
  ]);
  assert.equal(imported.kind, 'worker-inspection-v1');
  assert.equal(imported.namespace, 'order-lab-dev');
  assert.equal(imported.serviceAccount, 'loadpilot-inspector');
  assert.equal(imported.serviceAccountUid, '11111111-2222-3333-4444-555555555555');
  assert.equal(imported.prometheusAuthMode, 'SHARED_KUBERNETES');
  assert.equal(imported.connection.kubernetesUrl, 'https://target.example:6443');
  assert.equal(imported.connection.kubernetesToken, 'eyJhbGciOiJSUzI1NiJ9.eyJleHAiOjE5MDAwMDAwMDB9.sig');
  assert.equal(imported.connection.prometheusUrl, 'https://target.example:6443/api/v1/namespaces/order-lab-dev/services/order-lab-prometheus:9090/proxy');
  assert.equal(imported.connection.prometheusToken, '');
});

test('imports bootstrap-inspection.py bundle without Prometheus (null url & credential mode) and named proxy ports', () => {
  const k8sOnly = readWorkerInspectionBundle([
    { name: 'connection.json', text: JSON.stringify(workerMeta({ prometheusUrl: null, prometheusCredentialMode: null, prometheusStatus: 'unconfigured' })) },
    { name: 'inspection-ca.pem', text: SAMPLE_CA },
    { name: 'inspection-token', text: 'valid.jwt.token\n' },
  ]);
  assert.equal(k8sOnly.prometheusAuthMode, 'INDEPENDENT');
  assert.equal(k8sOnly.connection.prometheusUrl, '');

  const namedPort = readWorkerInspectionBundle([
    { name: 'connection.json', text: JSON.stringify(workerMeta({ prometheusUrl: 'https://target.example:6443/api/v1/namespaces/order-lab-dev/services/monitoring:web/proxy' })) },
    { name: 'inspection-ca.pem', text: SAMPLE_CA },
    { name: 'inspection-token', text: 'valid.jwt.token\n' },
  ]);
  assert.equal(namedPort.prometheusAuthMode, 'SHARED_KUBERNETES');
});

test('rejects incomplete, path-traversal, cross-origin, private-key, or tampered bootstrap-inspection.py bundles', () => {
  // Missing sibling files produces actionable message
  assert.throws(
    () => importConnectionBundleFiles([{ name: 'connection.json', text: JSON.stringify(workerMeta()) }]),
    /Select connection\.json together with inspection-ca\.pem and inspection-token/,
  );
  // Path traversal in relative filenames
  assert.throws(
    () => readWorkerInspectionBundle([
      { name: 'connection.json', text: JSON.stringify(workerMeta({ kubernetesTokenFile: '../secret' })) },
      { name: 'inspection-ca.pem', text: SAMPLE_CA },
      { name: 'inspection-token', text: 'valid.jwt.token' },
    ]),
    /three connection files together/,
  );
  // Cross-origin shared Prometheus proxy
  assert.throws(
    () => readWorkerInspectionBundle([
      { name: 'connection.json', text: JSON.stringify(workerMeta({ prometheusUrl: 'https://other.example:6443/api/v1/namespaces/order-lab-dev/services/prom:9090/proxy' })) },
      { name: 'inspection-ca.pem', text: SAMPLE_CA },
      { name: 'inspection-token', text: 'valid.jwt.token' },
    ]),
    /must start with the Kubernetes URL/,
  );
  // Traversal dot-dot in service segment
  assert.throws(
    () => readWorkerInspectionBundle([
      { name: 'connection.json', text: JSON.stringify(workerMeta({ prometheusUrl: 'https://target.example:6443/api/v1/namespaces/order-lab-dev/services/..:9090/proxy' })) },
      { name: 'inspection-ca.pem', text: SAMPLE_CA },
      { name: 'inspection-token', text: 'valid.jwt.token' },
    ]),
    /must start with the Kubernetes URL/,
  );
  // Private key inside CA file
  assert.throws(
    () => readWorkerInspectionBundle([
      { name: 'connection.json', text: JSON.stringify(workerMeta()) },
      { name: 'inspection-ca.pem', text: '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----' },
      { name: 'inspection-token', text: 'valid.jwt.token' },
    ]),
    /only CA certificates in PEM format/,
  );
});
