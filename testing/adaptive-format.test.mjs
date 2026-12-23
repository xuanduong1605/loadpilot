import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mixedLoads, sweepTrialRange } from '../apps/web/src/features/experiments/adaptive-format.ts';

const trial = (requestedRate, outcome) => ({ requestedRate, outcome });

test('mixedLoads lists only loads with both a pass and a fail', () => {
  assert.equal(mixedLoads([]), null);
  assert.equal(mixedLoads([trial(10, 'PASS'), trial(10, 'INSUFFICIENT_DATA'), trial(20, 'FAIL')]), null);
  assert.equal(
    mixedLoads([trial(20, 'FAIL'), trial(20, 'PASS'), trial(20, 'FAIL'), trial(5, 'PASS'), trial(5, 'FAIL')]),
    '5 iter/s (1 pass, 1 fail), 20 iter/s (1 pass, 2 fail)',
  );
});

test('sweepTrialRange counts the last level even when the step does not reach it', () => {
  assert.deepEqual(sweepTrialRange(10, 55, 10, 2), { least: 12, most: 18 });
  assert.deepEqual(sweepTrialRange(5, 50, 5, 1), { least: 10, most: 10 });
  assert.deepEqual(sweepTrialRange(10, 10, 5, 2), { least: 2, most: 3 });
});
