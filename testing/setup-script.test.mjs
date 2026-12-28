// Runs the real setup command against a stand-in kubectl. No cluster is contacted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ACCESS_FILE, setupManifest, setupScript } from '../apps/web/src/features/projects/access-manifest.ts';
import { importConnectionBundleFiles } from '../apps/web/src/features/targets/connection-file.ts';

const PEM = '-----BEGIN CERTIFICATE-----\nQUJD\n-----END CERTIFICATE-----\n';
const ORIGIN = 'https://cluster.example.com:6443';
const FAKE = `const fs = require('fs'), path = require('path');
const args = process.argv.slice(2), dir = __dirname;
fs.appendFileSync(path.join(dir, 'calls.txt'), JSON.stringify(args) + '\\n');
if (args[0] === process.env.FAIL_ON) { console.error('refused'); process.exit(1); }
if (args[0] === 'apply') fs.writeFileSync(path.join(dir, 'applied.yaml'), fs.readFileSync(0));
if (args[0] === 'create') console.log('head.body.sign');
if (args[0] === 'config') process.stdout.write(process.env.CA_DATA ?? '');`;

const windows = process.platform === 'win32';
const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
const shells = [
  ['posix', windows ? gitBash : 'bash', script => ['-c', script]],
  ['powershell', 'powershell.exe', script => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]],
].filter(([shell, program]) => (shell === 'powershell' ? windows : !windows || fs.existsSync(program)));

function run([shell, program, args], env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loadpilot-setup-'));
  try {
    fs.writeFileSync(path.join(dir, 'fake.cjs'), FAKE);
    fs.writeFileSync(path.join(dir, 'kubectl'), `#!/bin/sh\nexec node "$(dirname "$0")/fake.cjs" "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'kubectl.cmd'), '@node "%~dp0fake.cjs" %*\r\n');
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH');
    // PowerShell takes its read-only $HOME from HOMEDRIVE and HOMEPATH.
    const drive = path.parse(dir).root.slice(0, 2);
    const result = spawnSync(program, args(setupScript('shop', ORIGIN, shell)), {
      encoding: 'utf8', cwd: dir,
      env: { ...process.env, [pathKey]: `${dir}${path.delimiter}${process.env[pathKey]}`, HOME: dir, USERPROFILE: dir,
        ...(windows ? { HOMEDRIVE: drive, HOMEPATH: dir.slice(2) } : {}), CA_DATA: Buffer.from(PEM).toString('base64'), ...env },
    });
    const read = name => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8') : null);
    return { result, file: read(ACCESS_FILE), applied: read('applied.yaml'), calls: read('calls.txt') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

for (const shell of shells) {
  test(`${shell[0]} command applies the access and writes a file Loadpilot accepts`, () => {
    const { result, file, applied, calls } = run(shell);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(applied.replaceAll('\r\n', '\n').trim(), setupManifest('shop').trim());
    assert.match(calls, /\["create","token","loadpilot-inspector","-n","shop","--duration=1h"\]/);
    assert.match(calls, /"jsonpath=\{\.clusters\[0\]\.cluster\.certificate-authority-data\}"|"-o","jsonpath=/);
    assert.ok(!result.stdout.includes('head.body.sign'), 'The token was printed');
    assert.deepEqual(importConnectionBundleFiles([{ name: ACCESS_FILE, text: file }]), {
      kind: 'access-v1', namespace: 'shop', prometheusAuthMode: 'INDEPENDENT',
      connection: { kubernetesUrl: ORIGIN, kubernetesToken: 'head.body.sign', kubernetesCa: PEM.trim(), prometheusUrl: '', prometheusCa: '', prometheusToken: '' },
    });
  });
  test(`${shell[0]} command stops without a file when kubectl is refused`, () => {
    for (const step of ['apply', 'create']) {
      const { file, calls } = run(shell, { FAIL_ON: step });
      assert.equal(file, null, step);
      if (step === 'apply') assert.doesNotMatch(calls, /"create"/);
    }
  });
}

test('a cluster with a public certificate needs no CA', () => {
  const file = { format: 'loadpilot-access-v1', namespace: 'shop', kubernetesUrl: ORIGIN, kubernetesToken: 'a.b.c', kubernetesCaData: '' };
  const load = value => importConnectionBundleFiles([{ name: ACCESS_FILE, text: JSON.stringify(value) }]);
  assert.equal(load(file).connection.kubernetesCa, '');
  for (const bad of [{ ...file, kubernetesToken: '' }, { ...file, extra: '1' }, { ...file, kubernetesUrl: 'http://a.example.com' }, { ...file, kubernetesCaData: '%%' }, { ...file, namespace: 'A B' }]) {
    assert.throws(() => load(bad), /incomplete/);
  }
  assert.throws(() => load({ ...file, kubernetesCaData: Buffer.from('-----BEGIN PRIVATE KEY-----').toString('base64') }), /Private keys are not accepted/);
});
test('names and addresses that could change the command are rejected', () => {
  assert.throws(() => setupScript('shop; id', ORIGIN, 'posix'));
  assert.throws(() => setupScript('shop', "https://a';id;'.example.com", 'posix'));
  assert.throws(() => setupScript('shop', 'https://$(id).example.com', 'powershell'));
});
