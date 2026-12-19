import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatElapsedSince,
  isVerificationActive,
  isVerifiedForSnapshotProfile,
  shouldAutoTriggerVerification,
  verificationStatusPresentation,
} from '../apps/web/src/features/experiments/runtime-verification.ts';

const baseStatus = {
  snapshotId: 'snap-1',
  enrolled: true,
  workerId: 'worker-one',
  workerDisplayName: 'K3s Verifier',
  workerOnline: true,
  workerLastSeenAt: '2026-12-19T10:00:00Z',
  profileSha256: 'a'.repeat(64),
  request: null,
};

test('shouldAutoTriggerVerification triggers once for enrolled missing/expired receipts and avoids failure loops', () => {
  assert.equal(shouldAutoTriggerVerification('RUNTIME_EVIDENCE_MISSING', 'MISSING', baseStatus, null), true);
  assert.equal(shouldAutoTriggerVerification('RUNTIME_EVIDENCE_MISSING', 'EXPIRED', baseStatus, null), true);
  assert.equal(shouldAutoTriggerVerification('RUNTIME_EVIDENCE_MISSING', 'VALIDITY_TOO_SHORT', baseStatus, null), true);

  // Never re-triggers for the same snapshot/profile key.
  assert.equal(
    shouldAutoTriggerVerification('RUNTIME_EVIDENCE_MISSING', 'MISSING', baseStatus, `snap-1:${'a'.repeat(64)}`),
    false,
  );

  // Never auto-triggers when unenrolled, when trust config is invalid, or when a lease is already active.
  assert.equal(
    shouldAutoTriggerVerification('RUNTIME_EVIDENCE_MISSING', 'MISSING', { ...baseStatus, enrolled: false }, null),
    false,
  );
  assert.equal(
    shouldAutoTriggerVerification('RUNTIME_EVIDENCE_MISSING', 'TRUST_CONFIG_INVALID', baseStatus, null),
    false,
  );
  assert.equal(
    shouldAutoTriggerVerification('RUNTIME_EVIDENCE_MISSING', 'MISSING', {
      ...baseStatus,
      request: {
        id: 'req-1', workerId: 'worker-one', runnerNamespace: 'loadpilot-worker',
        snapshotId: 'snap-1', targetId: 't-1', profileSha256: 'a'.repeat(64),
        status: 'VERIFYING', attemptNumber: 1, triggerSource: 'AUTO_REVIEW',
        createdAt: '2026-12-19T10:00:00Z', claimedAt: '2026-12-19T10:00:05Z',
        leaseExpiresAt: '2026-12-19T10:15:05Z', completedAt: null,
      },
    }, null),
    false,
  );

  // Does not auto-loop after FAILED; operator must click Retry.
  assert.equal(
    shouldAutoTriggerVerification('RUNTIME_EVIDENCE_MISSING', 'MISSING', {
      ...baseStatus,
      request: {
        id: 'req-2', workerId: 'worker-one', runnerNamespace: 'loadpilot-worker',
        snapshotId: 'snap-1', targetId: 't-1', profileSha256: 'a'.repeat(64),
        status: 'FAILED', attemptNumber: 1, triggerSource: 'AUTO_REVIEW',
        createdAt: '2026-12-19T10:00:00Z', claimedAt: null,
        leaseExpiresAt: null, completedAt: '2026-12-19T10:01:00Z',
        resultCode: 'VERIFICATION_FAILED',
      },
    }, null),
    false,
  );
});

test('isVerifiedForSnapshotProfile enforces exact profile match and presentation helpers stay accurate', () => {
  const succeeded = {
    id: 'req-3', workerId: 'worker-one', runnerNamespace: 'loadpilot-worker',
    snapshotId: 'snap-1', targetId: 't-1', profileSha256: 'a'.repeat(64),
    status: 'SUCCEEDED', attemptNumber: 1, triggerSource: 'AUTO_REVIEW',
    createdAt: '2026-12-19T10:00:00Z', claimedAt: '2026-12-19T10:00:05Z',
    leaseExpiresAt: '2026-12-19T10:15:05Z', completedAt: '2026-12-19T10:01:30Z',
  };
  assert.equal(isVerifiedForSnapshotProfile(succeeded, 'snap-1', 'a'.repeat(64)), true);
  assert.equal(isVerifiedForSnapshotProfile(succeeded, 'snap-1', 'b'.repeat(64)), false);
  assert.equal(isVerificationActive(succeeded), false);
  assert.deepEqual(verificationStatusPresentation(succeeded, true), { label: 'Ready to start', tone: 'success' });
  assert.deepEqual(verificationStatusPresentation({ ...succeeded, status: 'QUEUED' }, false), { label: 'Queued', tone: 'info' });
  assert.deepEqual(verificationStatusPresentation({ ...succeeded, status: 'VERIFYING' }, false), { label: 'Verifying', tone: 'info' });
  assert.deepEqual(verificationStatusPresentation({ ...succeeded, status: 'EXPIRED' }, false), { label: 'Expired', tone: 'warning' });
  assert.deepEqual(verificationStatusPresentation({ ...succeeded, status: 'FAILED' }, false), { label: 'Verification failed', tone: 'danger' });
  assert.equal(formatElapsedSince('2026-12-19T10:00:00Z', Date.parse('2026-12-19T10:02:09Z')), '2:09');
});
