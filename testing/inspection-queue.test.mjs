import test from 'node:test';
import assert from 'node:assert/strict';
import { InspectionQueue } from '../apps/web/src/features/targets/inspection-queue.ts';

test('InspectionQueue defers task start past synchronous token registration and bounds concurrency', async () => {
  const queue = new InspectionQueue(2);
  const tokens = new Map();
  let completedFirst = false;

  // Regression for the ConnectionChecks synchronous-closure bug:
  // even when caller sets token AFTER calling enqueue(), task must see its own token.
  const token = { id: 'svc-1' };
  const p = queue.enqueue('svc-1:1', async () => {
    assert.equal(tokens.get('svc-1'), token);
    completedFirst = true;
  });
  tokens.set('svc-1', token);
  await p;
  assert.equal(completedFirst, true);

  // Verify bounded concurrency = 2 and FIFO completion even if one task rejects.
  let active = 0;
  let peakActive = 0;
  const started = [];
  const tasks = [1, 2, 3, 4].map(n => queue.enqueue(`k-${n}`, async () => {
    active += 1;
    peakActive = Math.max(peakActive, active);
    started.push(n);
    await new Promise(resolve => setTimeout(resolve, 15));
    active -= 1;
    if (n === 2) throw new Error('simulated transient error');
  }));

  await Promise.all(tasks);
  assert.equal(peakActive, 2);
  assert.deepEqual(started, [1, 2, 3, 4]);
  assert.equal(active, 0);
});
