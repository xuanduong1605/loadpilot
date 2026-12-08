import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendObservation, resourceSummary, validUsage } from '../apps/web/src/features/targets/resources.ts';

const captured = '2026-11-02T00:00:00.000Z';
const sample = (overrides = {}) => ({ state: 'READY', timestamp: captured, window: '30s', cpuMillicores: 125, memoryBytes: 33554432, ...overrides });
const pod = (usage = sample(), overrides = {}) => ({ name: 'fixture-pod', ready: true, restarts: 2, usage, ...overrides });
const snapshot = (pods = [pod()], overrides = {}) => ({ collectedAt: captured, kubernetes: { state: 'READY' }, metrics: { state: 'READY' }, pods, ...overrides });
test('sums compatible selected-container units and preserves zero as a real measurement', () => {
  const summary = resourceSummary(snapshot([pod(), pod(sample({ cpuMillicores: 0, memoryBytes: 0 }), { name: 'second', ready: false, restarts: 0 })]));
  assert.equal(summary.cpuMillicores, 125); assert.equal(summary.memoryBytes, 33554432);
  assert.equal(summary.readyPods, 1); assert.equal(summary.totalPods, 2); assert.equal(summary.restarts, 2);
  const zero = resourceSummary(snapshot([pod(sample({ cpuMillicores: 0, memoryBytes: 0 }))]));
  assert.equal(zero.cpuMillicores, 0); assert.equal(zero.memoryBytes, 0);
});
test('a missing, stale, invalid or zero-window sample makes totals unavailable, never a partial sum or fake zero', () => {
  for (const usage of [sample({ state: 'MISSING' }), sample({ state: 'STALE' }), sample({ cpuMillicores: null }),
    sample({ memoryBytes: -1 }), sample({ cpuMillicores: Infinity }), sample({ window: '0s' }), sample({ window: '' }),
    sample({ timestamp: '2026-11-01T23:57:00Z' }), sample({ timestamp: '2026-11-02T00:00:06Z' }), sample({ timestamp: 'invalid' })]) {
    assert.equal(validUsage(usage, captured), false);
    const result = resourceSummary(snapshot([pod(), pod(usage, { name: 'second' })]));
    assert.equal(result.cpuMillicores, null); assert.equal(result.memoryBytes, null); assert.equal(result.totalPods, 2);
  }
});
test('empty, denied and incomplete responses keep absence separate from observed workload counters', () => {
  const empty = resourceSummary(snapshot([]));
  assert.equal(empty.cpuMillicores, null); assert.equal(empty.memoryBytes, null); assert.equal(empty.totalPods, 0);
  const denied = resourceSummary(snapshot([pod()], { kubernetes: { state: 'FORBIDDEN' } }));
  assert.equal(denied.totalPods, null); assert.equal(denied.cpuMillicores, null); assert.equal(denied.restarts, null);
  assert.equal(resourceSummary(snapshot([pod()], { metrics: { state: 'INCOMPLETE' } })).cpuMillicores, null);
  assert.equal(resourceSummary(snapshot([pod(sample(), { restarts: null })])).restarts, null);
});
test('history is bounded and ordered, replaces duplicate instants and retains invalid points as gaps', () => {
  let history = [];
  for (let index = 0; index < 45; index++) {
    const time = new Date(Date.parse(captured) + index * 1000).toISOString();
    history = appendObservation(history, snapshot([pod(sample({ timestamp: time }))], { collectedAt: time }));
  }
  assert.equal(history.length, 40);
  const latest = history.at(-1).collectedAt;
  history = appendObservation(history, snapshot([pod(sample({ timestamp: latest, state: 'INVALID' }))], { collectedAt: latest }));
  assert.equal(history.length, 40); assert.equal(history.at(-1).cpuMillicores, null);
  assert.strictEqual(appendObservation(history, snapshot()), history);
  assert.strictEqual(appendObservation(history, snapshot([], { collectedAt: 'invalid' })), history);
  const equalInstant = latest.replace('.000Z', '+00:00');
  assert.equal(appendObservation(history, snapshot([], { collectedAt: equalInstant })).length, 40);
});
