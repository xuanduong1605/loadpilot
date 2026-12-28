import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanUserMessage } from '../apps/web/src/lib/user-errors.ts';

test('cleanUserMessage removes internal codes, hashes, exception classes, raw timestamps, and Gemini branding', () => {
  assert.equal(
    cleanUserMessage(
      'Worker runtime verification failed before producing a signed receipt. (VERIFICATION_FAILED)',
    ),
    'The worker check failed. Check the worker connection, then try again.',
  );

  assert.equal(
    cleanUserMessage(
      'Signed runtime probe receipt expired at 2026-12-20T08:44:24.605278Z UTC. Profile hash: 3e1243fc0fe703b3.',
    ),
    'The worker check expired at 20 Dec 2026, 08:44:24 UTC. Check the worker again.',
  );

  assert.equal(
    cleanUserMessage('java.net.ConnectException: Connection refused on target'),
    'Connection refused on target',
  );

  assert.equal(
    cleanUserMessage('Google Gemini took too long to reply. Ask Gemini again later.'),
    'AI took too long to reply. Ask AI again later.',
  );

  assert.equal(
    cleanUserMessage('Set CONNECTION_MASTER_KEY before saving tokens for run 5b113d6d-786b-47a0-a59f-1e6d1b6e41e6.'),
    'Set server configuration before saving tokens.',
  );

  assert.equal(cleanUserMessage('', 'Fallback message.'), 'Fallback message.');
});

test('server messages use the words of the interface', () => {
  assert.equal(cleanUserMessage('This target already has an active or unresolved run.'),
    'This service already has a run that is active or not confirmed as finished.');
  assert.equal(cleanUserMessage('Zero requests were observed in the measurement window.'), 'No requests were measured.');
  assert.equal(cleanUserMessage('Ask the platform operator to renew the inspection token.'), 'Ask your administrator to renew the cluster token.');
});

test('an unknown server message keeps its facts', () => {
  assert.equal(cleanUserMessage('Pod checkout-1 restarted 3 times.'), 'Pod checkout-1 restarted 3 times.');
});

test('internal checks become one clear action, and a success stays a success', () => {
  assert.equal(cleanUserMessage('Worker UID conflict; retain recovery protection.'),
    'Loadpilot cannot confirm the state of the worker. Check the worker in the cluster before you start another run.');
  assert.equal(cleanUserMessage('Uploaded receipt failed validation.'), 'The worker check can no longer be used. Check the worker again.');
  assert.equal(cleanUserMessage('Stored execution endpoint is invalid.'),
    'The worker connection does not match this snapshot. Check the worker connection, then create a new snapshot.');
  assert.equal(cleanUserMessage('Inspection ServiceAccount identity and read-only permissions verified.'), 'The cluster token works and is read-only.');
});

test('restoration messages never claim more than the server confirmed', () => {
  assert.equal(cleanUserMessage('Original controlled fields patch accepted.'), 'The original CPU and replicas are set.');
  assert.match(cleanUserMessage('Cluster unreachable; exclusive recovery lock retained.'), /blocked until the original settings are restored/);
});

test('messages built around a number or a name keep it and drop the jargon', () => {
  const cases = {
    'HTTP 401 from Kubernetes apps/v1 and core/v1.': 'The token was rejected. Enter a new token.',
    'HTTP 401 from Registered API.': 'The service answered with HTTP 401.',
    'Observed capacity interval [40, 50) narrowed within precision step 10.': 'The limit is between 40 and 50 iter/s.',
    'Trial budget exhausted (12/12 trials).': 'The search used all 12 runs.',
    'Reconciled 1200 HTTP requests in post-warm-up window (60 s).': '1200 requests were measured in 60 s after warm-up.',
    'SLO failed (1 of 3 conditions violated): p95': '1 of 3 SLO limits were not met.',
    'Script content hash differs (abc vs def).': 'The runs use different scripts.',
  };
  for (const [raw, plain] of Object.entries(cases)) assert.equal(cleanUserMessage(raw), plain);
  assert.match(cleanUserMessage('Inspection bearer token for demo expired at 2026-12-25T07:47:00Z UTC. Refresh the read-only inspection credential separately from the worker credential.'), /^The cluster token expired at [^Z]*2026[^Z]* UTC\. Enter a new token\.$/);
});
