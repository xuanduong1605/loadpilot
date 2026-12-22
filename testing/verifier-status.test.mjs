import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import {
  formatAge,
  isAllowlisted,
  validateEnrollment,
  verifierState,
} from '../apps/web/src/features/settings/verifier-status.ts';

const NOW = Date.parse('2026-12-22T10:00:00Z');
const seen = seconds => new Date(NOW - seconds * 1000).toISOString();

test('verifierState separates configuration from liveness at the 3 minute backend window', () => {
  assert.equal(verifierState({ enabled: true, lastSeenAt: seen(179) }, NOW), 'online');
  assert.equal(verifierState({ enabled: true, lastSeenAt: seen(180) }, NOW), 'offline');
  assert.equal(verifierState({ enabled: true, lastSeenAt: null }, NOW), 'never');
  assert.equal(verifierState({ enabled: false, lastSeenAt: seen(1) }, NOW), 'disabled');
});

test('formatAge covers minutes, hours, days and a server clock slightly ahead', () => {
  assert.equal(formatAge(seen(-20), NOW), 'less than a minute ago');
  assert.equal(formatAge(seen(300), NOW), '5 min ago');
  assert.equal(formatAge(seen(3 * 3600), NOW), '3 h ago');
  assert.equal(formatAge(seen(72 * 3600), NOW), '3 days ago');
});

test('isAllowlisted compares the exact scheme, host and port', () => {
  const allowed = ['http://127.0.0.1:18081', 'https://api.example'];
  assert.equal(isAllowlisted('http://127.0.0.1:18081/v1', allowed), true);
  assert.equal(isAllowlisted('https://127.0.0.1:18081', allowed), false);
  assert.equal(isAllowlisted('http://127.0.0.1:18082', allowed), false);
  assert.equal(isAllowlisted('https://api.example:443', allowed), false);
  assert.equal(isAllowlisted('not a url', allowed), false);
});

test('validateEnrollment accepts a real Ed25519 SPKI key and names each bad field', () => {
  const key = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const good = {
    workerId: 'worker-one', displayName: 'Verifier', runnerNamespace: 'loadpilot-worker', projectNamespace: 'demo',
    issuerKeyId: 'worker-one-runtime-v1', verifierSha256: 'A'.repeat(64), publicKeySpkiB64: ` ${key} `,
  };
  assert.deepEqual(validateEnrollment(good), {});
  assert.deepEqual(
    Object.keys(validateEnrollment({
      workerId: '-x', displayName: ' ', runnerNamespace: 'Upper', projectNamespace: '',
      issuerKeyId: 'a b', verifierSha256: 'abc', publicKeySpkiB64: `-----BEGIN PUBLIC KEY-----${key}`,
    })).sort(),
    Object.keys(good).sort(),
  );
});
