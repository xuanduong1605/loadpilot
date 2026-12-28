import assert from 'node:assert/strict';
import test from 'node:test';

import { formatUtcDateTime, formatUtcWindowRange, humanize } from '../apps/web/src/lib/format.ts';

test('formatUtcDateTime renders explicit UTC timestamps and respects fallbacks', () => {
  assert.equal(formatUtcDateTime(null), '—');
  assert.equal(formatUtcDateTime(undefined, 'Not set'), 'Not set');
  assert.equal(formatUtcDateTime('not-a-date', 'Fallback'), 'Fallback');

  const formatted = formatUtcDateTime('2026-12-14T09:20:00Z');
  assert.match(formatted, /14 Dec 2026/);
  assert.match(formatted, /09:20:00 UTC$/);
});

test('formatUtcWindowRange renders same-day and cross-day UTC windows with duration', () => {
  const sameDay = formatUtcWindowRange('2026-12-14T09:20:00Z', '2026-12-14T09:20:40Z');
  assert.equal(sameDay, '14 Dec, 09:20:00 to 09:20:40 UTC (40 s)');

  const crossDay = formatUtcWindowRange('2026-12-14T23:59:30Z', '2026-12-15T00:00:30Z');
  assert.equal(crossDay, '14 Dec 23:59:30 to 15 Dec 00:00:30 UTC (60 s)');

  assert.equal(formatUtcWindowRange('bad', 'end'), 'bad to end');
});

test('internal status codes are shown in plain words', () => {
  assert.equal(humanize('RECOVERY_REQUIRED'), 'Needs attention');
  assert.equal(humanize('UNEVALUATED'), 'Not checked');
  assert.equal(humanize('INSUFFICIENT_DATA'), 'Insufficient data');
  assert.equal(humanize('COMPLETED'), 'Completed');
});
