import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyUnifiedConnectionStatus } from '../apps/web/src/features/targets/readiness-diagnostics.ts';

const NOW = Date.parse('2026-12-21T10:00:00Z');

function check(state, source = 'probe', httpStatus = 200) {
  return { state, message: state, checkedAt: '2026-12-21T09:59:55Z', source, httpStatus };
}

function baseConnection(overrides = {}) {
  return {
    revision: 2,
    version: 3,
    prometheusVersion: 1,
    prometheusAuthMode: 'INDEPENDENT',
    kubernetesUrl: 'https://127.0.0.1:16443',
    kubernetesCa: '',
    hasKubernetesToken: true,
    prometheusUrl: 'https://127.0.0.1:19090',
    prometheusCa: '',
    hasPrometheusToken: true,
    updatedAt: '2026-12-21T09:50:00Z',
    inherited: true,
    kubernetesTokenExpiresAt: '2026-12-21T11:00:00Z',
    kubernetesTokenExpiringSoon: false,
    prometheusTokenExpiresAt: '2026-12-21T12:00:00Z',
    prometheusTokenExpiringSoon: false,
    inspectionAccountName: 'system:serviceaccount:lp-acceptance:loadpilot-reader',
    inspectionAccountUid: 'uid-1',
    inspectionAutoRenewable: true,
    inspectionRenewalStatus: 'READY',
    inspectionRenewalMessage: null,
    worker: {
      revision: 1,
      version: 2,
      url: 'https://127.0.0.1:26443',
      ca: '',
      namespace: 'loadpilot-runners',
      legacy: false,
      inherited: true,
      tokenExpiresAt: '2026-12-21T11:30:00Z',
      tokenExpiringSoon: false,
    },
    ...overrides,
  };
}

function baseSnapshot(overrides = {}) {
  return {
    targetId: '00000000-0000-0000-0000-000000000001',
    targetRevision: 1,
    connectionRevision: 2,
    collectedAt: '2026-12-21T09:59:55Z',
    api: check('READY', 'Registered API', 200),
    kubernetes: check('READY', 'Kubernetes', 200),
    metrics: check('READY', 'Kubernetes PodMetrics', 200),
    prometheus: check('READY', 'Prometheus', 200),
    workload: null,
    pods: [],
    telemetry: { state: 'READY', collectedAt: '2026-12-21T09:59:55Z', source: 'Prometheus cAdvisor', diskBytes: 100, networkRxBytesPerSec: 10, networkTxBytesPerSec: 10 },
    ...overrides,
  };
}

test('F03/F04: returns Connected for healthy auto-renewing connection including worker-only DESTINATION_DENIED API route', () => {
  const result = classifyUnifiedConnectionStatus(
    baseConnection(),
    baseSnapshot({ api: check('DESTINATION_DENIED', 'Registered API', null) }),
    { nowMs: NOW },
  );
  assert.equal(result.status, 'CONNECTED');
  assert.equal(result.label, 'Connected');
  assert.equal(result.needsMigration, false);
  assert.equal(result.inherited, true);
  assert.equal(result.capabilities.find(c => c.id === 'api')?.label, 'Worker-only route');
});

test('F03: returns Renewing calmly during background inspection token rotation without requiring action', () => {
  const result = classifyUnifiedConnectionStatus(
    baseConnection({ inspectionRenewalStatus: 'RENEWING' }),
    baseSnapshot(),
    { nowMs: NOW },
  );
  assert.equal(result.status, 'RENEWING');
  assert.equal(result.label, 'Renewing');
  assert.equal(result.tone, 'info');
  assert.equal(result.primaryAction, undefined);
});

test('F04: returns Partially available when independent Prometheus token expires while Kubernetes remains healthy', () => {
  const result = classifyUnifiedConnectionStatus(
    baseConnection({ prometheusTokenExpiresAt: '2026-12-21T09:00:00Z', prometheusTokenExpiringSoon: true }),
    baseSnapshot({ prometheus: check('TOKEN_EXPIRED', 'Prometheus', 401) }),
    { nowMs: NOW },
  );
  assert.equal(result.status, 'PARTIALLY_AVAILABLE');
  assert.equal(result.label, 'Partially available');
  assert.equal(result.capabilities.find(c => c.id === 'kubernetes')?.tone, 'success');
  assert.equal(result.capabilities.find(c => c.id === 'prometheus')?.tone, 'danger');
  assert.equal(result.primaryAction?.label, 'Update Prometheus token');
});

test('F04: returns Reconnecting during transient unreachable cluster while existing credentials remain valid', () => {
  const result = classifyUnifiedConnectionStatus(
    baseConnection({ inspectionRenewalStatus: 'RECONNECTING' }),
    baseSnapshot({ kubernetes: check('OFFLINE', 'Kubernetes', null), metrics: check('UNAVAILABLE', 'Kubernetes PodMetrics', null) }),
    { nowMs: NOW },
  );
  assert.equal(result.status, 'RECONNECTING');
  assert.equal(result.label, 'Reconnecting');
  assert.equal(result.primaryAction, undefined);
});

test('F04: returns Action required with targeted inspection recovery when inspection token is revoked or expired', () => {
  const result = classifyUnifiedConnectionStatus(
    baseConnection({ kubernetesTokenExpiresAt: '2026-12-21T09:00:00Z', inspectionRenewalStatus: 'ACTION_REQUIRED' }),
    baseSnapshot({ kubernetes: check('TOKEN_EXPIRED', 'Kubernetes', 401) }),
    { nowMs: NOW },
  );
  assert.equal(result.status, 'ACTION_REQUIRED');
  assert.equal(result.label, 'Action required');
  assert.equal(result.primaryAction?.kind, 'edit-connection');
});

test('F02: surfaces one-time migration CTA for valid legacy manual inspection credentials', () => {
  const result = classifyUnifiedConnectionStatus(
    baseConnection({ inspectionAutoRenewable: false, inspectionRenewalStatus: 'NOT_ENROLLED' }),
    baseSnapshot(),
    { nowMs: NOW },
  );
  assert.equal(result.status, 'CONNECTED');
  assert.equal(result.needsMigration, true);
  assert.equal(result.primaryAction?.kind, 'verify-inspection');
});

test('F04: isolates expired worker credential while keeping Kubernetes and Prometheus monitoring healthy', () => {
  const result = classifyUnifiedConnectionStatus(
    baseConnection({
      worker: {
        revision: 1, version: 2, url: 'https://127.0.0.1:26443', ca: '', namespace: 'loadpilot-runners',
        legacy: false, inherited: true, tokenExpiresAt: '2026-12-21T08:00:00Z', tokenExpiringSoon: true,
      },
    }),
    baseSnapshot(),
    { nowMs: NOW },
  );
  assert.equal(result.status, 'PARTIALLY_AVAILABLE');
  assert.equal(result.capabilities.find(c => c.id === 'kubernetes')?.tone, 'success');
  assert.equal(result.capabilities.find(c => c.id === 'prometheus')?.tone, 'success');
  assert.equal(result.capabilities.find(c => c.id === 'worker')?.tone, 'danger');
  assert.equal(result.primaryAction?.kind, 'renew-worker');
});
