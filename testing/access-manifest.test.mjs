import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  accountFromToken, changeManifest, parseAccount, prometheusManifest, readManifest, renewalManifest, setupManifest,
} from '../apps/web/src/features/projects/access-manifest.ts';

const account = { namespace: 'shop', name: 'reader' };

test('setup grants read verbs plus renewal of its own token only', () => {
  const yaml = setupManifest('shop');
  const verbs = [...yaml.matchAll(/verbs: \[(.*)\]/g)].map(match => match[1]);
  assert.deepEqual(verbs, ['"get", "list"', '"get", "list"', '"get", "list"', '"create"']);
  assert.match(yaml, /resources: \["serviceaccounts\/token"\]\n    resourceNames: \["loadpilot-inspector"\]\n    verbs: \["create"\]/);
  assert.doesNotMatch(yaml, /secrets|ClusterRole|\*/i);
  assert.equal(yaml.split('\n---\n').length, 5);
});
test('repair manifests target the connected account', () => {
  assert.match(readManifest('shop', { namespace: 'ops', name: 'reader' }), /name: reader\n    namespace: ops/);
  assert.match(renewalManifest(account), /resourceNames: \["reader"\]/);
});
test('the change account can only read and patch one Deployment and list autoscalers', () => {
  const yaml = changeManifest('shop', 'catalog');
  assert.match(yaml, /resources: \["deployments"\]\n    resourceNames: \["catalog"\]\n    verbs: \["get", "patch"\]/);
  assert.deepEqual([...yaml.matchAll(/verbs: \[(.*)\]/g)].map(match => match[1]), ['"get", "patch"', '"list"']);
  assert.match(yaml, /name: loadpilot-changer/);
  assert.throws(() => changeManifest('shop', 'a"]'));
});
test('Prometheus access is limited to the discovered Service and port', () => {
  const base = 'https://127.0.0.1:16443/api/v1/namespaces/shop/services/';
  assert.match(prometheusManifest(`${base}prometheus:9090/proxy`, account), /resourceNames: \["prometheus:9090"\]\n    verbs: \["get"\]/);
  assert.match(prometheusManifest(`${base}https:prometheus:9090/proxy`, account), /\["https:prometheus:9090", "prometheus:9090"\]/);
  assert.equal(prometheusManifest('https://prometheus.example.com', account), null);
});
test('names that could change the YAML or command are rejected', () => {
  assert.throws(() => setupManifest('shop\nkind: x'));
  assert.throws(() => readManifest('shop', { namespace: 'shop', name: 'a"]' }));
  assert.equal(parseAccount('system:serviceaccount:shop:a b'), null);
});
test('reads the account from a ServiceAccount token without trusting malformed ones', () => {
  const body = Buffer.from(JSON.stringify({ sub: 'system:serviceaccount:shop:reader' })).toString('base64url');
  assert.deepEqual(accountFromToken(`x.${body}.y`), account);
  assert.equal(accountFromToken('opaque'), null);
});
