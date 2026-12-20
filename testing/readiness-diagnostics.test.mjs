import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyTargetReadiness } from '../apps/web/src/features/targets/readiness-diagnostics.ts';

const NOW = Date.parse('2026-12-20T03:08:20Z');

function check(state, source = 'probe', httpStatus = null) {
  return { state, message: state, checkedAt: '2026-12-20T03:08:19Z', source, httpStatus };
}

test('classifies backend DESTINATION_DENIED on worker-only private target separately from genuine outages', () => {
  const connection = {
    revision: 5,
    kubernetesUrl: 'https://127.0.0.1:6443',
    kubernetesCa: '',
    hasKubernetesToken: true,
    prometheusUrl: '',
    prometheusCa: '',
    hasPrometheusToken: false,
    updatedAt: '2026-12-20T03:08:17Z',
    kubernetesTokenExpiresAt: '2026-12-20T04:08:17Z',
    kubernetesTokenExpiringSoon: false,
    worker: {
      revision: 3, version: 115, url: 'https://127.0.0.1:6443', ca: '',
      namespace: 'loadpilot-runners', legacy: false,
      tokenExpiresAt: '2026-12-20T04:15:00Z', tokenExpiringSoon: false,
    },
  };
  const snapshot = {
    targetId: 'c64a7be3-bdce-42b1-b560-09636b47cfd1',
    targetRevision: 9,
    connectionRevision: 5,
    collectedAt: '2026-12-20T03:08:19Z',
    api: check('DESTINATION_DENIED', 'Registered API'),
    kubernetes: check('READY', 'Kubernetes', 200),
    metrics: check('READY', 'Kubernetes PodMetrics', 200),
    prometheus: check('NOT_CONFIGURED', 'Prometheus'),
    workload: null,
    pods: [],
  };

  const result = classifyTargetReadiness(connection, snapshot, NOW);
  assert.equal(result.backendDestinationPolicyDenied, true);
  assert.deepEqual(result.expiredInspectionScopes, []);
  assert.equal(result.workerCredential.state, 'VALID');
  assert.deepEqual(result.otherProblems, []);
});

test('separates Prometheus TOKEN_EXPIRED from healthy Kubernetes inspection and healthy worker credential', () => {
  const connection = {
    revision: 14,
    kubernetesUrl: 'https://127.0.0.1:6443',
    kubernetesCa: '',
    hasKubernetesToken: true,
    prometheusUrl: 'http://127.0.0.1:9090',
    prometheusCa: '',
    hasPrometheusToken: true,
    updatedAt: '2026-12-20T03:08:12Z',
    kubernetesTokenExpiresAt: '2026-12-20T04:08:12Z',
    kubernetesTokenExpiringSoon: false,
    prometheusTokenExpiresAt: '2026-12-19T17:18:57Z',
    prometheusTokenExpiringSoon: true,
    worker: {
      revision: 10, version: 112, url: 'https://127.0.0.1:6443', ca: '',
      namespace: 'loadpilot-runners', legacy: false,
      tokenExpiresAt: '2026-12-20T04:10:00Z', tokenExpiringSoon: false,
    },
  };
  const snapshot = {
    targetId: 'd79ea490-f6b5-48ac-8c7c-b0b6b6ba4d86',
    targetRevision: 15,
    connectionRevision: 14,
    collectedAt: '2026-12-20T03:08:15Z',
    api: check('READY', 'Registered API', 200),
    kubernetes: check('READY', 'Kubernetes', 200),
    metrics: check('READY', 'Kubernetes PodMetrics', 200),
    prometheus: check('TOKEN_EXPIRED', 'Prometheus readiness', 401),
    workload: null,
    pods: [],
  };

  const result = classifyTargetReadiness(connection, snapshot, NOW);
  assert.equal(result.backendDestinationPolicyDenied, false);
  assert.equal(result.kubernetesInspection.state, 'VALID');
  assert.equal(result.prometheusInspection.state, 'EXPIRED');
  assert.deepEqual(result.expiredInspectionScopes, ['Prometheus']);
  assert.equal(result.workerCredential.state, 'VALID');
  assert.deepEqual(result.otherProblems, []);
});

test('separates expired worker token from valid inspection tokens and keeps offline reachability in otherProblems', () => {
  const connection = {
    revision: 15,
    kubernetesUrl: 'https://127.0.0.1:6443',
    kubernetesCa: '',
    hasKubernetesToken: true,
    prometheusUrl: '',
    prometheusCa: '',
    hasPrometheusToken: false,
    updatedAt: '2026-12-20T03:08:12Z',
    kubernetesTokenExpiresAt: '2026-12-20T04:08:12Z',
    kubernetesTokenExpiringSoon: false,
    worker: {
      revision: 10, version: 112, url: 'https://127.0.0.1:6443', ca: '',
      namespace: 'loadpilot-runners', legacy: false,
      tokenExpiresAt: '2026-12-20T02:00:00Z', tokenExpiringSoon: true,
    },
  };
  const snapshot = {
    targetId: 'd79ea490-f6b5-48ac-8c7c-b0b6b6ba4d86',
    targetRevision: 15,
    connectionRevision: 15,
    collectedAt: '2026-12-20T03:08:15Z',
    api: check('READY', 'Registered API', 200),
    kubernetes: check('OFFLINE', 'Kubernetes'),
    metrics: check('UNAVAILABLE', 'Kubernetes PodMetrics'),
    prometheus: check('NOT_CONFIGURED', 'Prometheus'),
    workload: null,
    pods: [],
  };

  const result = classifyTargetReadiness(connection, snapshot, NOW);
  assert.equal(result.workerCredential.state, 'EXPIRED');
  assert.deepEqual(result.expiredInspectionScopes, []);
  assert.deepEqual(result.otherProblems, [
    { name: 'Kubernetes', state: 'OFFLINE' },
    { name: 'Metrics', state: 'UNAVAILABLE' },
  ]);
});
