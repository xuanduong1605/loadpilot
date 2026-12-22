import assert from 'node:assert/strict';
import test from 'node:test';
import {
  axisTicks, formatClock, latencyLimitState, limitState, mergeSamples, newestSample, runProgress,
} from '../apps/web/src/features/experiments/live-view.ts';

const at = seconds => new Date(Date.UTC(2026, 11, 22, 8, 0, seconds)).toISOString();
const sample = (seconds, p95 = 100) => ({ windowFrom: at(seconds - 10), windowUntil: at(seconds), requestCount: 10, requestsPerSecond: 1, p95LatencyMs: p95, errorRatio: 0 });

test('a stored sample never hides a newer live one', () => {
  assert.equal(newestSample(sample(60, 1840), sample(20, 140)).p95LatencyMs, 1840);
  assert.equal(newestSample(sample(20, 140), sample(60, 1840)).p95LatencyMs, 1840);
  assert.equal(newestSample(undefined, sample(20, 140)).p95LatencyMs, 140);
  assert.equal(newestSample(undefined, null, { ...sample(1), windowUntil: 'bad' }), undefined);
});

test('stored and live samples merge in time order without duplicates', () => {
  const merged = mergeSamples([sample(30), sample(35)], [sample(20), sample(35, 200), sample(25)]);
  assert.deepEqual(merged.map(item => item.windowUntil), [at(20), at(25), at(30), at(35)]);
  assert.equal(merged.at(-1).p95LatencyMs, 200);
});

test('live p95 is only judged against another percentile where the comparison is certain', () => {
  assert.equal(latencyLimitState(251, 'P95', 250), 'over');
  assert.equal(latencyLimitState(250, 'P95', 250), 'within');
  assert.equal(latencyLimitState(251, 'P99', 250), 'over');
  assert.equal(latencyLimitState(100, 'P99', 250), null);
  assert.equal(latencyLimitState(251, 'P90', 250), null);
  assert.equal(latencyLimitState(100, 'P90', 250), 'within');
  assert.equal(latencyLimitState(null, 'P95', 250), null);
  assert.equal(limitState(0, 0), 'within');
  assert.equal(limitState(0.02, 0.01), 'over');
  assert.equal(limitState(0.02, undefined), null);
});

test('run progress separates waiting, warm-up, measurement, finishing and stopping', () => {
  const progress = (seconds, extra = {}) => runProgress({ status: 'RUNNING', startedAt: at(0), warmupSeconds: 60, measurementSeconds: 300, now: Date.parse(at(seconds)), ...extra });
  assert.equal(progress(10, { startedAt: null }).phase, 'waiting');
  assert.deepEqual(progress(59), { phase: 'warmup', elapsedSeconds: 59, totalSeconds: 360, remainingSeconds: 301 });
  assert.equal(progress(60).phase, 'measuring');
  assert.deepEqual(progress(400), { phase: 'finishing', elapsedSeconds: 400, totalSeconds: 360, remainingSeconds: 0 });
  assert.equal(progress(100, { status: 'STOPPING' }).phase, 'stopping');
  assert.deepEqual(progress(100, { measurementSeconds: null }), { phase: 'measuring', elapsedSeconds: 100, totalSeconds: null, remainingSeconds: null });
  assert.equal(formatClock(134), '2:14');
  assert.equal(formatClock(3661), '1:01:01');
});

test('chart axis stays close to the data', () => {
  assert.deepEqual(axisTicks(50), [0, 20, 40, 60]);
  assert.deepEqual(axisTicks(1), [0, 0.5, 1, 1.5]);
  for (const value of [0, 0.004, 3, 250, 498, 1840, 99999]) {
    const ticks = axisTicks(value);
    assert.ok(ticks.length >= 3 && ticks.length <= 5, `${value}: ${ticks}`);
    assert.ok(ticks.at(-1) >= value, `${value}: ${ticks}`);
  }
});
