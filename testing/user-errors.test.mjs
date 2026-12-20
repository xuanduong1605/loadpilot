import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanUserMessage } from '../apps/web/src/lib/user-errors.ts';

test('cleanUserMessage removes internal codes, hashes, exception classes, raw timestamps, and Gemini branding', () => {
  assert.equal(
    cleanUserMessage(
      'Worker runtime verification failed before producing a signed receipt. (VERIFICATION_FAILED)',
    ),
    'Worker runtime verification failed before producing a signed receipt.',
  );

  assert.equal(
    cleanUserMessage(
      'Signed runtime probe receipt expired at 2026-12-20T08:44:24.605278Z UTC. Profile hash: 3e1243fc0fe703b3.',
    ),
    'Signed runtime probe receipt expired at 20 Dec 2026, 08:44:24 UTC.',
  );

  assert.equal(
    cleanUserMessage('java.net.ConnectException: Connection refused on target'),
    'Connection refused on target',
  );

  assert.equal(
    cleanUserMessage('Google Gemini took too long to reply. Ask Gemini again later.'),
    'AI Assistant took too long to reply. Ask the AI assistant again later.',
  );

  assert.equal(
    cleanUserMessage('Set CONNECTION_MASTER_KEY before saving tokens for run 5b113d6d-786b-47a0-a59f-1e6d1b6e41e6.'),
    'Set server configuration before saving tokens.',
  );

  assert.equal(cleanUserMessage('', 'Fallback message.'), 'Fallback message.');
});
