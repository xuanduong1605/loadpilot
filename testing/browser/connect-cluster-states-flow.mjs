// Failure and edge states of the Connect cluster wizard against a fixture API. No cluster is contacted.
// Set SCREENSHOT_DIR to keep a picture of each state.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const OUT = path.resolve('apps/web/out');
const SHOTS = process.env.SCREENSHOT_DIR;
const CLUSTER = 'https://127.0.0.1:16443';
const MIME = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.txt': 'text/plain', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.ico': 'image/x-icon' };
const chromePath = [process.env.CHROME_PATH, 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].find(item => item && fs.existsSync(item));
assert.ok(chromePath, 'Chrome not found. Set CHROME_PATH.');
assert.ok(fs.existsSync(path.join(OUT, 'projects/index.html')), 'Run npm --prefix apps/web run build first.');

const service = (name, port = 8080, portName = 'http', selector = { app: name }) => ({ serviceName: name, serviceUid: `uid-${name}`, namespace: 'shop', port, portName, scheme: 'http', url: `http://${name}.shop.svc.cluster.local:${port}`, type: 'ClusterIP', selector });
const deployment = (name, containers = ['app']) => ({ name, containers, labels: { app: name } });
const prometheus = (name, status) => ({ serviceName: name, namespace: 'shop', port: 9090, scheme: 'http', proxyUrl: `${CLUSTER}/api/v1/namespaces/shop/services/${name}:9090/proxy`, authMode: 'SHARED_KUBERNETES', status, message: status });
const manyServices = Array.from({ length: 60 }, (_, index) => `service-${String(index).padStart(2, '0')}`);

let state;
const reset = extra => {
  state = {
    connected: false, renewable: true, policyReads: 0, refusal: null, denied: false, secure: true, listState: 'READY', prometheusUrl: '', batches: [], projectWrites: 0, scans: 0,
    services: [service('cart'), service('orders')], deployments: [deployment('cart'), deployment('orders', ['istio-proxy', 'api'])],
    monitoring: [], podMetrics: 'READY', failBatch: 0, ...extra,
  };
};
const project = () => ({
  namespace: 'shop', name: 'shop', defaultBaseUrl: '', productionLocked: false, revision: 1, updatedAt: '2026-12-22T10:00:00Z',
  hasClusterConnection: state.connected, connectionRevision: state.connected ? 1 : 0, kubernetesUrl: CLUSTER, kubernetesCa: '',
  prometheusUrl: state.prometheusUrl, prometheusCa: '', prometheusAuthMode: 'SHARED_KUBERNETES', hasPrometheusToken: false,
  inspectionAccountName: 'system:serviceaccount:shop:reader', inspectionAutoRenewable: state.renewable,
  kubernetesTokenExpiresAt: '2026-12-22T11:00:00Z', inspectionRenewalStatus: state.renewable ? 'READY' : 'PERMISSION_DENIED', worker: null,
});

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/api/integrations/config') state.policyReads++;
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : null;
  const json = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  const check = value => ({ state: value, message: `HTTP result ${value}`, checkedAt: '2026-12-22T10:00:00Z', source: 'Kubernetes', httpStatus: 200 });
  if (pathname === '/api/access/session') return json({ username: 'admin', role: 'OPERATOR', idleTimeoutSeconds: 3600 });
  if (pathname === '/api/access/csrf') return json({ headerName: 'X-CSRF-TOKEN', token: 'csrf' });
  if (pathname === '/api/integrations/config') return json({ encryptionAvailable: true, secureTransport: state.secure, allowedOrigins: [CLUSTER] });
  if (pathname === '/api/projects') return json({ items: state.connected ? [project()] : [] });
  if (pathname === '/api/projects/shop' && req.method === 'PUT') { state.projectWrites++; return json(project()); }
  if (pathname === '/api/projects/shop') return state.connected ? json(project()) : json({ code: 'PROJECT_NOT_FOUND', message: 'Not found' }, 404);
  if (pathname === '/api/projects/shop/connection') {
    if (state.refusal) return json({ code: state.refusal, message: 'Refused.' }, 422);
    if (state.denied) return json({ code: 'INSPECTION_PERMISSION_DENIED', message: 'The inspection ServiceAccount lacks Kubernetes permission to get deployments in namespace shop.' }, 422);
    state.connected = true;
    state.prometheusUrl = body.prometheusUrl;
    return json(project());
  }
  if (pathname === '/api/projects/shop/connection/verify') {
    return json({ state: state.renewable ? 'READY' : 'RENEWAL_PERMISSION_DENIED', renewalStatus: '', message: '', renewed: false, inherited: false, autoRenewable: state.renewable, accountName: 'system:serviceaccount:shop:reader' });
  }
  if (pathname === '/api/projects/shop/discover-services') {
    state.scans++;
    const listed = state.listState === 'READY';
    return json({ collectedAt: '2026-12-22T10:00:00Z', namespace: 'shop', status: check(state.listState), podMetrics: check(state.podMetrics), monitoring: state.monitoring, services: listed ? state.services : [], deployments: listed ? state.deployments : [] });
  }
  if (pathname === '/api/projects/shop/services/batch') {
    state.batches.push(body.services);
    if (state.failBatch === state.batches.length) return json({ code: 'UNAVAILABLE', message: 'Database unavailable.' }, 503);
    return json({ namespace: 'shop', skipped: [], created: body.services.map((item, index) => ({ ...item, id: `11111111-1111-4111-8111-${String(state.batches.length * 100 + index).padStart(12, '0')}`, namespace: 'shop', environment: 'STAGING' })) });
  }
  if (pathname.startsWith('/api/')) return json({ items: [], total: 0 });
  let file = path.join(OUT, decodeURIComponent(pathname));
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
reset();
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const debugPort = 9100 + Math.floor(Math.random() * 300);
const profile = path.join(path.resolve('apps/web/.next'), `chrome-connect-states-${Date.now()}`);
const chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-sandbox', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });

let ws;
try {
  let target;
  for (let i = 0; i < 80 && !target; i++) {
    try { target = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find(item => item.type === 'page'); } catch { /* starting */ }
    if (!target) await delay(100);
  }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
  let nextId = 0;
  const pending = new Map();
  const exceptions = [];
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id) { pending.get(message.id)(message); pending.delete(message.id); }
    else if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
  });
  const send = (method, params = {}) => new Promise(resolve => { pending.set(++nextId, resolve); ws.send(JSON.stringify({ id: nextId, method, params })); });
  const evaluate = async expression => {
    const { result } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(`${result.exceptionDetails.exception?.description} in ${expression}`);
    return result.result.value;
  };
  const until = async (expression, label = expression) => {
    for (let i = 0; i < 80; i++) { if (await evaluate(expression)) return; await delay(80); }
    throw new Error(`Timed out: ${label}\n${await evaluate('document.body.innerText.slice(0, 1500)')}`);
  };
  const text = value => until(`document.body?.innerText.includes(${JSON.stringify(value)})`, value);
  const absent = async value => assert.equal(await evaluate(`document.body?.innerText.includes(${JSON.stringify(value)})`), false, `Unexpected text: ${value}`);
  const click = label => evaluate(`(() => { const all = [...document.querySelectorAll('button, summary')].filter(b => b.checkVisibility()); const b = all.find(b => (b.getAttribute('aria-label') ?? b.textContent).trim() === ${JSON.stringify(label)}); if (!b) throw new Error('No control'); b.focus(); b.click(); })()`);
  const focused = id => until(`document.activeElement?.id === ${JSON.stringify(id)}`, `focus on ${id}`);
  const setValue = (id, value) => evaluate(`(() => { const e = document.getElementById(${JSON.stringify(id)}); const proto = e.tagName === 'SELECT' ? HTMLSelectElement : HTMLInputElement; Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(e, ${JSON.stringify(value)}); e.dispatchEvent(new Event(e.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); })()`);
  const tick = name => evaluate(`[...document.querySelectorAll('li label')].find(l => l.querySelector('strong')?.textContent === ${JSON.stringify(name)}).querySelector('input').click()`);
  const open = async (url = '/projects/?wizard=1') => { await send('Page.navigate', { url: 'about:blank' }); await send('Page.navigate', { url: base + url }); };
  const token = `x.${Buffer.from(JSON.stringify({ sub: 'system:serviceaccount:shop:reader' })).toString('base64url')}.y`;
  const file = kubernetesUrl => JSON.stringify({ format: 'loadpilot-connection-v1', system: { name: 'cart', environment: 'STAGING', baseUrl: 'http://127.0.0.1:18080/', namespace: 'shop', deployment: 'cart', container: 'app' }, connection: { kubernetesUrl, kubernetesToken: token } });
  const drop = url => evaluate(`(() => { const data = new DataTransfer(); data.items.add(new File([${JSON.stringify(file(url))}], 'system.loadpilot.json')); const zone = document.getElementById('wizard-choose-file').parentElement; zone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data })); zone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data })); })()`);
  const shot = async name => {
    if (!SHOTS) return;
    await delay(150);
    const { result } = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(result.data, 'base64'));
  };
  const press = async (shift = false) => {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: shift ? 8 : 0 });
    await delay(30);
  };
  /** Tabs through the page and reports focused controls hidden behind the page header or the sticky bar. */
  const hiddenWhileTabbing = async (count, shift) => {
    const hidden = [];
    for (let i = 0; i < count; i++) {
      await press(shift);
      const name = await evaluate(`(() => {
        const e = document.activeElement; if (!e.closest('[aria-labelledby="cluster-wizard-title"]')) return null;
        const r = e.getBoundingClientRect(); const y = r.height > 200 ? (${Boolean(shift)} ? r.bottom - 8 : r.top + 8) : null;
        const points = y === null ? [r.top + 2, r.bottom - 2] : [y];
        const covered = points.some(p => { const at = document.elementFromPoint(r.left + Math.min(8, r.width / 2), p); return !at || !(e.contains(at) || at.contains(e) || e.labels?.[0]?.contains(at)); });
        return covered ? (e.getAttribute('aria-label') ?? e.textContent ?? e.id).slice(0, 60) + ' ' + Math.round(r.top) + '-' + Math.round(r.bottom) : null; })()`);
      if (name) hidden.push(name);
    }
    return hidden;
  };
  const fits = async name => assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false, `${name} overflows sideways`);
  const connect = async () => {
    await open();
    await text('Choose connection file');
    await drop(CLUSTER);
    await text('Loaded access for shop');
    await evaluate(`document.getElementById('wizard-read-only').click()`);
    await delay(60);
    await click('Connect cluster');
  };
  const viewport = (width, height, mobile = false) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await viewport(1440, 900);

  // Every problem is marked on its own field, and focus goes to the first.
  await open();
  await text('Choose connection file');
  await delay(200);
  await click('Connect cluster');
  await focused('wizard-choose-file');
  assert.equal(await evaluate(`document.getElementById('wizard-namespace').getAttribute('aria-invalid')`), 'true');
  assert.equal(await evaluate(`document.getElementById('wizard-read-only').getAttribute('aria-invalid')`), 'true');
  await shot('errors');

  await text('3 things to fix above');

  // The guide checks the address before anything is created, then gives one command.
  await click('No file? Create one with kubectl');
  await text('Check the cluster address');
  assert.equal(await evaluate(`document.querySelectorAll('#wizard-namespace').length`), 1);
  assert.equal(state.policyReads, 1, 'Connection settings were read more than once');

  // Typing is judged and announced once, after a pause, in one short sentence.
  await evaluate(`(() => { const field = document.getElementById('wizard-guide-address'); field.focus(); window.announced = []; window.typingErrors = 0;
    const status = field.closest('li').querySelector(':scope > [role=status]');
    new MutationObserver(() => announced.push(status.textContent)).observe(status, { childList: true, characterData: true, subtree: true });
    new MutationObserver(() => { if (document.getElementById('wizard-guide-address-error')) typingErrors++; }).observe(field.closest('li'), { childList: true, subtree: true }); })()`);
  for (const letter of 'https://slow.example.com') await send('Input.insertText', { text: letter });
  await text('Add to CONNECTION_ALLOWED_ORIGINS: https://slow.example.com\n');
  assert.deepEqual(await evaluate('[announced, typingErrors]'), [['Address not approved yet. A request for your administrator is below.'], 0]);
  await setValue('wizard-guide-address', 'https://API.other.example.com:443');
  await text('Add to CONNECTION_ALLOWED_ORIGINS: https://api.other.example.com\n');
  await absent('kubectl create token');
  await setValue('wizard-namespace', 'shop');
  await click('macOS or Linux');
  await text('"kubernetesUrl":"https://api.other.example.com"');
  await click('Windows PowerShell');
  await text("kubernetesUrl = 'https://api.other.example.com'");
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('pre')].filter(p => p.checkVisibility()).map(p => p.tabIndex >= 0 === p.scrollHeight > p.clientHeight + 1)`), [true, true, true], 'Tab stops on text that does not scroll');
  await shot('access-steps');
  await setValue('wizard-guide-address', 'https://127.0.0.1:51234');
  await text('-R 127.0.0.1:16443:127.0.0.1:51234');
  await text('Loadpilot is allowed to connect to https://127.0.0.1:16443.');
  await shot('access-tunnel');
  await setValue('wizard-guide-address', "https://a';id;'.example.com");
  await until(`!document.body.innerText.includes('kubectl create token')`, 'command withdrawn');
  await evaluate(`(() => { const data = new DataTransfer(); data.items.add(new File([JSON.stringify({ format: 'loadpilot-access-v1', namespace: 'shop', kubernetesUrl: ${JSON.stringify(CLUSTER)}, kubernetesToken: ${JSON.stringify(token)}, kubernetesCaData: '' })], 'loadpilot-access.json')); document.getElementById('wizard-choose-file').parentElement.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data })); })()`);
  await text('Loaded access for shop');
  await focused('wizard-read-only');

  // Manual entry still marks its own fields.
  await open();
  await text('Choose connection file');
  await setValue('wizard-namespace', 'shop');
  await click('Enter details manually');
  await setValue('wizard-kube-url', 'https://other.example.com:6443');
  await text('Ask your Loadpilot administrator to approve https://other.example.com:6443.');
  await click('Connect cluster');
  await focused('wizard-kube-token');

  // A dropped file with an unapproved address warns before connecting.
  await open();
  await text('Choose connection file');
  await delay(200);
  await drop('https://other.example.com:6443');
  await text('This cluster address is not approved yet');
  await shot('unapproved');

  // A refused connection explains the fix, keeps the input and leaves no project.
  reset({ denied: true });
  await connect();
  await focused('wizard-failure');
  await text('Allow reader to read workloads in shop');
  await text('kubectl apply -f loadpilot-read-shop.yaml');
  assert.equal(state.projectWrites, 0, 'A refused connection wrote a project');
  assert.equal(await evaluate(`document.getElementById('wizard-namespace').value`), 'shop');
  await shot('denied');

  // Other refusals each give a next step.
  for (const [refusal, help] of [
    ['INSPECTION_SCOPE_DENIED', 'Add to CONNECTION_ALLOWED_ADDRESSES: 127.0.0.1'],
    ['INSPECTION_UNREACHABLE', 'Check that the SSH tunnel is still running'],
    ['INSPECTION_INVALID_RESPONSE', 'Loadpilot needs Kubernetes 1.28 or newer'],
    ['INSPECTION_TLS_FAILED', 'signed by the cluster'],
  ]) {
    reset({ refusal });
    await connect();
    await focused('wizard-failure');
    await text(help);
  }
  await click('Check CA certificate');
  await focused('wizard-kube-ca');

  // Discovered workloads are chosen from lists; mistakes are marked beside the button and on the field.
  reset();
  await connect();
  await text('Add 1 service');
  await focused('wizard-services-title');
  await delay(300);
  assert.equal(state.scans, 1, 'Connecting scanned the cluster more than once');
  await tick('orders');
  await text('Container for orders');
  await until(`document.getElementById('wizard-container-orders-8080')?.options.length === 3`, 'container choices');
  await click('Add 2 services');
  await text('orders needs a container');
  await focused('wizard-container-orders-8080');
  await shot('service-error');
  await setValue('wizard-container-orders-8080', 'api');

  // The browser's own Back and Forward move between the steps.
  await evaluate('history.back()');
  await text('Choose another file');
  await focused('cluster-wizard-title');
  await evaluate('history.forward()');
  await text('Services in shop');
  await focused('wizard-services-title');

  // Scanning again keeps the choices; refreshing the page returns to this step.
  await click('Scan again');
  await text('Add 2 services');
  assert.equal(await evaluate(`document.getElementById('wizard-container-orders-8080').value`), 'api');
  await send('Page.reload');
  await text('Services in shop');
  await text('Add 1 service');
  await click('Add 1 service');
  await text('Open cart metrics');
  await focused('wizard-ready-title');
  assert.match(await evaluate(`document.getElementById(document.activeElement.getAttribute('aria-describedby')).textContent`), /Added 1 service\./);
  await shot('ready');
  await click('Done');
  await focused('projects-connect-cluster');

  // Only a Prometheus that answered can be connected, and the choice can be changed.
  reset({ renewable: false, podMetrics: 'NOT_FOUND', monitoring: [prometheus('prometheus', 'FORBIDDEN'), prometheus('long-term', 'READY'), prometheus('short', 'READY')] });
  await connect();
  await text('Prometheus not connected. Live CPU and memory unavailable: Metrics Server is not installed.');
  await text('Access expires');
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('button[aria-label^="Connect "]')].map(b => b.getAttribute('aria-label'))`), ['Connect long-term:9090', 'Connect short:9090']);
  await click('Allow access to prometheus:9090');
  await shot('prometheus');
  await click('Connect long-term:9090');
  await text('Prometheus connected.');
  await focused('wizard-services-title');
  await click('Change Prometheus');
  await click('Connect short:9090');
  await until(`!document.querySelector('button[aria-label="Connect short:9090"]')`, 'Prometheus changed');
  assert.ok(state.prometheusUrl.endsWith('/services/short:9090/proxy'));

  // Renewal opens its own screen with one rule and one check.
  await open('/projects/');
  await text('Enable auto-renewal');
  await click('Enable auto-renewal');
  await focused('renewal-title');
  await send('Page.reload');
  await text('One permission is missing');
  await text('kubectl apply -f loadpilot-renew-shop.yaml');
  await absent('Connect cluster');
  await shot('renewal');
  state.renewable = true;
  await click('Check again');
  await text('Automatic renewal is on');
  await click('Done');
  await focused('projects-connect-cluster');
  await click('Connect cluster');
  await focused('cluster-wizard-title');
  await click('Close');
  await focused('projects-connect-cluster');

  // Services that cannot be listed: the fix is shown and scanning again is the only step forward.
  reset({ listState: 'FORBIDDEN' });
  await connect();
  await text("Loadpilot can't list services in shop");
  await absent('Finish without adding services');
  await shot('list-failed');

  // Long lists: filter, clear, an always visible action, and batches the server accepts.
  reset({ services: manyServices.map(name => service(name)), deployments: manyServices.map(name => deployment(name)), failBatch: 2 });
  await connect();
  await text('Add 60 services');
  assert.equal(await evaluate(`(() => { const r = [...document.querySelectorAll('button')].find(b => b.textContent === 'Add 60 services').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`), true, 'Add is off-screen');
  await shot('many');
  await click('Add 60 services');
  await text('Added 50 of 60 services');
  await click('Add 10 services');
  await text('Added 60 services.');
  assert.deepEqual(state.batches.map(batch => batch.length), [50, 10, 10]);
  await text('View all services');
  reset({ services: manyServices.map(name => service(name)), deployments: manyServices.map(name => deployment(name)) });
  await connect();
  await text('Add 60 services');
  await click('Clear');
  await evaluate(`(() => { const e = document.querySelector('input[aria-label="Filter services"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, 'service-07'); e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await until(`document.querySelectorAll('li label').length === 1`, 'filtered list');
  await click('Select matched');
  await text('Add 1 service');
  await text('1 of 60 selected');

  // An insecure page explains itself and accepts no credentials.
  reset({ secure: false });
  await open();
  await text('This page is not using a secure connection');
  assert.equal(await evaluate(`['wizard-choose-file', 'wizard-namespace', 'wizard-read-only'].every(id => document.getElementById(id).disabled)`), true);

  // Narrow screens, light theme.
  await evaluate(`localStorage.setItem('loadpilot:theme', 'light')`);
  await viewport(390, 844, true);
  reset();
  await open();
  await text('Choose connection file');
  await setValue('wizard-namespace', 'shop');
  await click('No file? Create one with kubectl');
  await text('Check the cluster address');
  await setValue('wizard-guide-address', 'https://other.example.com');
  await delay(150);
  await fits('Access steps');
  await shot('mobile-access');
  reset({ renewable: false, monitoring: [prometheus('prometheus', 'FORBIDDEN'), prometheus('long-term', 'READY'), prometheus('short', 'READY')] });
  await connect();
  await text('Add 1 service');
  await fits('Choose services');
  await shot('mobile-services');

  // Tabbing never puts focus behind the header or the sticky bar, down to a small phone.
  for (const [width, height] of [[390, 844], [320, 700]]) {
    await viewport(width, height, true);
    reset({ renewable: false, monitoring: [prometheus('prometheus', 'FORBIDDEN'), prometheus('long-term', 'READY'), prometheus('short', 'READY')],
      services: manyServices.slice(0, 12).map(name => service(name)), deployments: manyServices.slice(0, 12).map(name => deployment(name)) });
    await connect();
    await text('Add 12 services');
    await fits(`Services at ${width}`);
    await evaluate(`[...document.querySelectorAll('[aria-labelledby="cluster-wizard-title"] details')].forEach(d => { d.open = true; })`);
    await delay(150);
    await evaluate(`document.getElementById('wizard-services-title').focus()`);
    assert.deepEqual(await hiddenWhileTabbing(34, false), [], `Hidden while tabbing at ${width}`);
    assert.deepEqual(await hiddenWhileTabbing(34, true), [], `Hidden while tabbing back at ${width}`);
  }

  assert.deepEqual(exceptions, []);
  assert.equal(await evaluate(`JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage), location.href]).includes(${JSON.stringify(token)})`), false, 'Token persisted in the browser');
  console.log('PASS: field errors, setup guide, tunnel, unapproved address, refusal help, Back and Forward, focus, tabbing, workload choices, resume, Prometheus choice, renewal, long lists, insecure page, mobile.');
} finally {
  try { ws?.close(); } catch { /* closed */ }
  chrome.kill();
  server.close();
  await delay(200);
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
