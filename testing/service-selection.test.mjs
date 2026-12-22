import { test } from 'node:test';
import assert from 'node:assert/strict';
import { automaticMonitoring, buildSelectableServices, inBatches, markRegistered } from '../apps/web/src/features/projects/service-selection.ts';

const service = (serviceName, extra = {}) => ({
  serviceName, namespace: 'shop', port: 8080, portName: 'http', scheme: 'http', type: 'ClusterIP',
  url: `http://${serviceName}.shop.svc.cluster.local:8080`, selector: { app: serviceName }, ...extra,
});
const deployment = (name, containers = ['app'], labels = { app: name }) => ({ name, containers, labels });

test('pre-selects services whose selector identifies one Deployment and container', () => {
  const [item] = buildSelectableServices([service('catalog')], [deployment('catalog-v2', ['app'], { app: 'catalog' })], []);
  assert.deepEqual([item.selected, item.matched, item.deployment, item.container], [true, true, 'catalog-v2', 'app']);
});
test('never guesses a workload from a similar name', () => {
  const [item] = buildSelectableServices([service('order', { selector: {} })], [deployment('order-worker')], []);
  assert.deepEqual([item.selected, item.matched, item.deployment, item.container], [false, false, '', '']);
});
test('leaves a service owned by several Deployments for the user to resolve', () => {
  const [item] = buildSelectableServices([service('web', { selector: { tier: 'web' } })],
    [deployment('blue', ['app'], { tier: 'web' }), deployment('green', ['app'], { tier: 'web' })], []);
  assert.equal(item.selected, false);
  assert.equal(item.deployment, '');
});
test('does not pick an arbitrary container beside a sidecar', () => {
  const [unclear, named] = buildSelectableServices([service('cart'), service('payment')],
    [deployment('cart', ['istio-proxy', 'app']), deployment('payment', ['istio-proxy', 'payment'])], []);
  assert.deepEqual([unclear.selected, unclear.deployment, unclear.container], [false, 'cart', '']);
  assert.deepEqual([named.selected, named.container], [true, 'payment']);
});
test('selects one endpoint per workload and skips metrics ports and Prometheus', () => {
  const items = buildSelectableServices([
    service('catalog', { port: 9100, portName: 'metrics' }), service('catalog'), service('catalog', { port: 8081, portName: 'admin' }),
    service('prometheus', { port: 9090, portName: 'web' }),
  ], [deployment('catalog'), deployment('prometheus')], []);
  assert.deepEqual(items.filter(item => item.selected).map(item => item.key), ['catalog:8080']);
  assert.equal(items.length, 4);
});
test('marks registered services and never pre-selects them', () => {
  const items = buildSelectableServices([service('catalog'), service('orders')], [deployment('catalog'), deployment('orders')],
    [{ name: 'Catalog', deployment: 'other', container: 'app' }, { name: 'renamed', deployment: 'orders', container: 'app' }]);
  assert.deepEqual(items.map(item => [item.alreadyRegistered, item.selected]), [[true, false], [true, false]]);
});
test('connects monitoring automatically only when exactly one endpoint responds', () => {
  const found = (serviceName, status) => ({ serviceName, namespace: 'shop', port: 9090, scheme: 'http', proxyUrl: serviceName, authMode: 'SHARED_KUBERNETES', status, message: '' });
  assert.equal(automaticMonitoring(undefined), null);
  assert.equal(automaticMonitoring([found('a', 'FORBIDDEN')]), null);
  assert.equal(automaticMonitoring([found('a', 'READY'), found('b', 'READY')]), null);
  assert.equal(automaticMonitoring([found('a', 'READY'), found('b', 'FORBIDDEN')])?.serviceName, 'a');
});
test('gives extra ports of one Service their own name and keeps the plain name for the recommended port', () => {
  const items = buildSelectableServices([service('payment', { port: 7100, portName: 'metrics' }), service('payment')], [deployment('payment')], []);
  assert.deepEqual(items.map(item => [item.name, item.recommended]), [['payment-7100', false], ['payment', true]]);
});
test('marks services registered later without touching other choices', () => {
  const items = buildSelectableServices([service('cart'), service('orders')], [deployment('cart'), deployment('orders')], []);
  const marked = markRegistered(items, [{ name: 'cart', deployment: 'cart', container: 'app' }]);
  assert.deepEqual(marked.map(item => [item.alreadyRegistered, item.selected]), [[true, false], [false, true]]);
});
test('splits a large selection into batches the server accepts', () => {
  assert.deepEqual(inBatches(Array.from({ length: 120 }, (_, i) => i)).map(batch => batch.length), [50, 50, 20]);
  assert.deepEqual(inBatches([]), []);
});
