import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatConditionLabel,
  formatConditionSource,
  formatGeneratorHealth,
  formatVerdictSummary,
} from '../apps/web/src/features/experiments/slo-format.ts';

test('formatConditionLabel strips HTTP enum parenthetical into human detail', () => {
  const result = formatConditionLabel('HTTP error ratio (HTTP_200_399_WITHOUT_TRANSPORT_ERROR)');
  assert.equal(result.label, 'HTTP error ratio');
  assert.equal(result.detail, 'HTTP 200–399, no transport error');
});

test('formatConditionLabel leaves clean labels untouched', () => {
  assert.deepEqual(formatConditionLabel('P95 latency'), { label: 'P95 latency' });
  assert.deepEqual(formatConditionLabel('Target container CPU usage'), { label: 'Target container CPU usage' });
});

test('formatConditionSource removes internal aggregation enums and Deployment UUIDs', () => {
  const raw = 'Kubernetes PodMetrics (MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW; 10 valid samples across 22s/25s, uid=eea9f62a-ed32-408c-bca5-b5ec0ee55071, pods=1)';
  const result = formatConditionSource(raw);
  assert.equal(result.primary, 'Kubernetes PodMetrics');
  assert.equal(result.detail, 'Peak across 1 pod · 10 samples (22s/25s)');
  assert.doesNotMatch(`${result.primary} ${result.detail}`, /MAXIMUM_OF_POD|eea9f62a/);
});

test('formatConditionSource handles multi-pod Kubernetes PodMetrics and k6 completed log', () => {
  const multiPod = formatConditionSource('Kubernetes PodMetrics (MAXIMUM_OF_POD_SUM_OVER_MEASUREMENT_WINDOW; 12 valid samples across 25s/25s, uid=11111111-1111-4111-8111-111111111111, pods=3)');
  assert.equal(multiPod.detail, 'Peak across 3 pods · 12 samples (25s/25s)');

  const k6 = formatConditionSource('k6 JSON / completed Pod log (post-warm-up)');
  assert.equal(k6.primary, 'k6 completed log');
  assert.equal(k6.detail, 'Post-warm-up');
  assert.deepEqual(formatConditionSource('k6 summary (post-warm-up)'), { primary: 'k6 summary', detail: 'Post-warm-up' });
});

test('formatVerdictSummary normalizes over-precise 4-decimal numbers to match table formatting', () => {
  const raw = 'SLO failed (1 of 5 conditions violated): P95 latency observed 53.7408 ms > threshold 1.0000 ms.';
  assert.equal(
    formatVerdictSummary(raw),
    'SLO failed (1 of 5 conditions violated): P95 latency observed 53.74 ms > threshold 1 ms.',
  );
});

const generator = {
  state: 'HEALTHY', maxCpuMillicores: 120, cpuLimitMillicores: 500, maxMemoryMiB: 128, memoryLimitMiB: 512,
  readings: 6, peakAllocatedVUs: 10, maximumVUs: 50, vuLimitReached: false, reason: 'Peak CPU 24% and memory 25%.',
};

test('formatGeneratorHealth never presents missing or unknown readings as healthy', () => {
  assert.deepEqual(formatGeneratorHealth(undefined), { label: 'Not measured' });
  const unknown = formatGeneratorHealth({ ...generator, state: 'UNKNOWN', maxCpuMillicores: null, maxMemoryMiB: null, reason: 'Only 1 reading.' });
  assert.deepEqual(unknown, { label: 'Unknown', detail: 'Only 1 reading.' });
});

test('formatGeneratorHealth shows peak shares and the virtual user limit', () => {
  assert.deepEqual(formatGeneratorHealth(generator), { label: 'Healthy', detail: 'Peak CPU 24%, memory 25% of its limits.' });
  const limited = formatGeneratorHealth({ ...generator, state: 'OVERLOADED', maxCpuMillicores: 490, vuLimitReached: true });
  assert.equal(limited.label, 'Overloaded');
  assert.match(limited.detail, /CPU 98%.*All 50 virtual users/);
});
