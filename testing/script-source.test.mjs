import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import { diffLines, isValidPath, mentionedPaths, renderScript, renderLoginScript, testAccountCommand, usesTestAccount, renderVaryingScript, scriptOrigins } from '../apps/web/src/features/scenarios/script-source.ts';

test('finds paths in a description the way the server does', () => {
  assert.deepEqual(mentionedPaths('GET /products and check for HTTP 200.'), ['/products']);
  assert.deepEqual(mentionedPaths('HEAD /ready, then GET:/items/a:b; /ready again. 2xx/3xx'), ['/ready', '/items/a:b']);
  assert.deepEqual(mentionedPaths('Check the service'), []);
});

test('rejects paths the server would reject', () => {
  for (const path of ['products', '//other', '/a?b=1', '/a#b', '/a/../b', '/a b']) assert.equal(isValidPath(path), false, path);
  assert.equal(isValidPath('/'), true);
});

test('generated scripts pass the execution policy', { skip: !hasValidator() }, () => {
  const { validateExecution } = createRequire(import.meta.url)('../apps/platform/validator/execution.cjs');
  const targetUrl = 'http://192.0.2.2:8081/base';
  const source = renderScript(targetUrl, [
    { method: 'GET', path: '/products', expectedStatus: 200 },
    { method: 'HEAD', path: '/ready', expectedStatus: null },
  ], 2000);
  assert.match(source, /http\.get\("http:\/\/192\.0\.2\.2:8081\/products", \{ timeout: 2000, redirects: 0, tags: \{ name: "GET \/products" \} \}\)/);
  assert.deepEqual(validateExecution({ source, targetUrl, requestTimeoutMs: 2000 }).findings, []);
  assert.deepEqual(scriptOrigins(source), ['http://192.0.2.2:8081']);
});

test('diff keeps shared lines and marks the rest', () => {
  assert.deepEqual(diffLines('a\nb\nc\n', 'a\nx\nc\n').map(line => `${line.kind}:${line.text}`), ['same:a', 'remove:b', 'add:x', 'same:c']);
  assert.ok(diffLines('a\n', 'a\n').every(line => line.kind === 'same'));
});

function hasValidator() {
  try { createRequire(import.meta.url).resolve('../apps/platform/validator/node_modules/acorn'); return true; } catch { return false; }
}

test('the login template passes the execution policy and holds no account', { skip: !hasValidator() }, () => {
  const { validateExecution } = createRequire(import.meta.url)('../apps/platform/validator/execution.cjs');
  const { validate } = createRequire(import.meta.url)('../apps/platform/validator/validate.cjs');
  const source = renderLoginScript('http://192.0.2.2:8081/shop', 2000);
  assert.deepEqual(validateExecution({ source, targetUrl: 'http://192.0.2.2:8081/shop', requestTimeoutMs: 2000 }).findings, []);
  assert.deepEqual(validate(source).findings, []);
  assert.equal(usesTestAccount(source), true);
  assert.equal(usesTestAccount(renderVaryingScript('http://192.0.2.2:8081/shop', 2000)), false);
  assert.equal(testAccountCommand('t1', 'runners'), 'kubectl -n runners create secret generic loadpilot-account-t1 --from-env-file=account.env');
});

test('the varying path template passes the execution policy and names its service', () => {
  const { validateExecution } = createRequire(import.meta.url)('../apps/platform/validator/execution.cjs');
  const source = renderVaryingScript('http://192.0.2.2:8081/shop', 2000);
  assert.deepEqual(validateExecution({ source, targetUrl: 'http://192.0.2.2:8081/shop', requestTimeoutMs: 2000 }).findings, []);
  assert.equal(validateExecution({ source, targetUrl: 'http://192.0.2.3:8081/', requestTimeoutMs: 2000 }).policyAccepted, false);
  assert.deepEqual(scriptOrigins(source), ['http://192.0.2.2:8081']);
});
