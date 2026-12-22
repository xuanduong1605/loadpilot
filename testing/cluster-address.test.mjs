import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalRequest, clusterAddress, isLocalAddress } from '../apps/web/src/features/projects/cluster-address.ts';
import { validateEndpointUrl } from '../apps/web/src/features/targets/registration-validation.ts';

const read = (url, allowed) => clusterAddress(validateEndpointUrl(url, { requireTls: true, rootPathOnly: true }), allowed);

test('managed cluster addresses match their approved origin however they are written', () => {
  const allowed = ['https://abc.gr7.eks.example.com', 'https://dns.azmk8s.example.com'];
  assert.deepEqual(read('https://ABC.gr7.eks.example.com', allowed), { kind: 'ready', origin: allowed[0], approved: true, tunnel: null });
  assert.equal(read('https://dns.azmk8s.example.com:443/', allowed).approved, true);
  assert.equal(read('https://other.example.com', allowed).approved, false);
  assert.equal(read('https://other.example.com').approved, null);
});
test('a cluster on this computer gets a tunnel, reusing an approved port', () => {
  const kind = read('https://127.0.0.1:51234', ['https://127.0.0.1:16443', 'https://other.example.com']);
  assert.equal(kind.origin, 'https://127.0.0.1:16443');
  assert.equal(kind.approved, true);
  assert.match(kind.tunnel, /-R 127\.0\.0\.1:16443:127\.0\.0\.1:51234 user@loadpilot-server$/);
  assert.match(read('https://127.0.0.1:6443', ['https://127.0.0.1:16443', 'https://127.0.0.1:6443']).tunnel, /-R 127\.0\.0\.1:6443:127\.0\.0\.1:6443 /);
  assert.equal(read('https://kubernetes.docker.internal:6443', []).approved, false);
  for (const url of ['https://localhost:1', 'https://0.0.0.0:1', 'https://[::1]:1']) assert.equal(isLocalAddress(url), true, url);
  for (const url of ['https://10.0.0.4:6443', 'https://localhost.example.com', 'nonsense']) assert.equal(isLocalAddress(url), false, url);
});
test('addresses that are not a plain origin never reach a command', () => {
  assert.equal(read('').kind, 'empty');
  for (const url of ['http://a.example.com', 'https://a.example.com/k8s/clusters/c-1', "https://a';id;'.example.com", 'https://$(id).example.com', 'https://a`id`.example.com']) {
    assert.equal(read(url).kind, 'invalid', url);
  }
});
test('the approval request names the origin and the addresses behind it', () => {
  assert.match(approvalRequest('https://api.example.com:6443'), /ORIGINS: https:\/\/api\.example\.com:6443\n.*ADDRESSES: every IP address that api\.example\.com resolves to/);
  assert.match(approvalRequest('https://10.0.0.4:6443'), /ADDRESSES: 10\.0\.0\.4\n/);
  assert.match(approvalRequest('https://[fd00::1]:6443'), /ADDRESSES: fd00::1\n/);
});
