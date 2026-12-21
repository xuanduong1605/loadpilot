import test from 'node:test';
import assert from 'node:assert/strict';
import { changedScriptLines, compactUtcOptionTime, evaluateRows, identityRows, policyRows, snapshotExportFilename } from '../apps/web/src/features/experiments/snapshot-comparison.ts';
import { returnPath } from '../apps/web/src/lib/return-path.ts';

const snapshot = {
  inputs: {
    target: { id: 'catalog', name: 'Catalog', baseUrl: 'https://old.example.test', revision: 7 },
    scenario: { script: { scenarioId: 'script', name: 'Catalog', version: 7, sha256: 'a'.repeat(64) } },
    settings: {}, executionBounds: { requestTimeoutMs: 2000 }, sloPolicy: {},
  },
};
function changes(other) {
  return evaluateRows([...identityRows, ...policyRows], [snapshot, other]).filter(row => row.changed).map(row => row.label);
}

test('same display names cannot hide changed routes, revisions or script content', () => {
  const other = structuredClone(snapshot);
  assert.deepEqual(changes(other), []);
  Object.assign(other.inputs.target, { baseUrl: 'https://new.example.test', revision: 8 });
  Object.assign(other.inputs.scenario.script, { version: 8, sha256: 'b'.repeat(64) });
  assert.deepEqual(changes(other), ['Endpoint', 'Target revision', 'Script version', 'Script SHA-256']);
});

test('execution and resource policy changes count independently', () => {
  const other = structuredClone(snapshot);
  other.inputs.executionBounds.requestTimeoutMs++;
  assert.deepEqual(changes(other), ['Request timeout (ms)']);
  other.inputs.executionBounds.requestTimeoutMs--;
  other.inputs.sloPolicy.resourceConditions = [{ metric: 'CPU_USAGE_MILLICORES', threshold: 250 }];
  assert.deepEqual(changes(other), ['Resource SLOs']);
});

test('script comparison shows the exact changed span including added lines', () => {
  assert.equal(changedScriptLines('a\nb\nc', 'a\nx\ny\nc'), '- 2  b\n+ 2  x\n+ 3  y');
  assert.equal(changedScriptLines('a', 'a\nb'), '+ 2  b');
  assert.equal(changedScriptLines('a', 'a'), 'Same script content');
});

test('sign-in preserves run and review query strings and rejects external redirects', () => {
  for (const path of ['/experiments/monitor/?run=abc&view=evidence', '/experiments/review/?snapshot=abc&repeat=true']) {
    assert.equal(returnPath(path), path);
  }
  assert.equal(returnPath('//example.test/'), '/');
});

test('snapshot export filename and compact UTC picker timestamp are human-readable', () => {
  assert.equal(
    snapshotExportFilename({
      id: '11111111-1111-4111-8111-111111111111',
      sha256: 'a'.repeat(64),
      createdAt: '2026-12-21T07:45:23Z',
      inputs: {
        target: { id: 't1', name: 'Order Lab - Catalog', revision: 9, baseUrl: 'http://example', environment: 'DEVELOPMENT', namespace: 'ns', deployment: 'dep', container: 'c' },
        scenario: { script: { scenarioId: 's1', name: 'Demo 54f002c — AI Check', version: 2, sha256: 'b'.repeat(64) } },
        loadUnit: 'ITERATIONS_PER_SECOND',
        settings: {},
      },
    }, 'candidate'),
    'loadpilot-candidate-order-lab-catalog-demo-54f002c-ai-check-v2.json',
  );
  assert.equal(compactUtcOptionTime('2026-12-21T07:45:23Z'), '21 Dec 07:45 UTC');
});
