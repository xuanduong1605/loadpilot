import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const OUT_DIR = path.resolve('apps/web/out');

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Chrome/Chromium binary not found. Set CHROME_PATH to run script-editor-flow.mjs.');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};

const SCENARIO_ID = 'f6e9d607-386b-4248-a748-64dc9476d4dd';
const LONG_URL_LINE = '  const response = http.get("http://192.0.2.2:8081/actuator/health/readiness", { timeout: 2000, redirects: 0 });';
const APPROVED = {
  scenarioId: SCENARIO_ID,
  name: 'Catalog health check',
  version: 1,
  source: `import http from 'k6/http';\nimport { check } from 'k6';\n\nexport default function () {\n${LONG_URL_LINE}\n  check(response, { 'ok': (r) => r.status === 200 });\n}\n`,
  sha256: '1'.repeat(64),
  createdBy: 'admin',
  createdAt: '2026-12-20T00:00:00Z',
  approved: true,
};
const TARGET = {
  id: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'Catalog', baseUrl: 'http://192.0.2.2:8081', environment: 'DEVELOPMENT',
  namespace: 'order-lab', deployment: 'catalog', container: 'catalog', credentialRef: null, monitoringRef: null,
  revision: 1, createdAt: '2026-12-19T00:00:00Z', updatedAt: '2026-12-19T00:00:00Z', archivedAt: null,
};
let approved = true;
let executionFindings = [];
let renamed = '';
const posts = [];

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const sendJson = (obj, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.method === 'POST') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    posts.push({ path: u.pathname, body: raw ? JSON.parse(raw) : null });
  }

  if (u.pathname === '/api/access/session') return sendJson({ username: 'admin', idleTimeoutSeconds: 3600 });
  if (u.pathname === '/api/projects') {
    return sendJson({
      activeProjectId: 'proj-1',
      projects: [{ id: 'proj-1', slug: 'order-lab-dev', name: 'order-lab-dev', createdAt: '2026-12-19T00:00:00Z' }],
    });
  }
  if (u.pathname.endsWith('/name') && req.method === 'PUT') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    renamed = JSON.parse(raw).name;
    return sendJson({ scenarioId: SCENARIO_ID, name: renamed });
  }
  if (u.pathname.endsWith('/validation')) {
    return sendJson({ id: 'r1', version: 1, sha256: APPROVED.sha256, syntaxValid: true, policyAccepted: true, policyVersion: 'static-review-v1', parserVersion: '8.19.0',
      runtimeCheckRequired: true, findings: [], execution: { targetId: TARGET.id, targetName: TARGET.name, accepted: !executionFindings.length, findings: executionFindings } });
  }
  if (u.pathname === '/api/assistant/script-draft') {
    return sendJson({ source: 'server draft', method: null, expectedStatus: null, errors: [], steps: [{ path: '/products', method: 'GET', expectedStatus: 200 }] });
  }
  if (u.pathname === '/api/assistant/capabilities') return sendJson({ enabled: true, providerAvailable: true });
  if (u.pathname.startsWith(`/api/scenarios/${SCENARIO_ID}`) || (u.pathname === '/api/scenarios' && req.method === 'POST')) {
    const last = posts.at(-1);
    return sendJson(req.method === 'POST' ? { ...APPROVED, version: 2, approved: false, source: last.body.source } : { ...APPROVED, approved });
  }
  if (u.pathname === `/api/integrations/targets/${TARGET.id}/connection`) return sendJson({ worker: { namespace: 'loadpilot-runners' } });
  if (u.pathname === '/api/targets') return sendJson({ items: [TARGET], total: 1, offset: 0, limit: 50 });
  if (u.pathname.startsWith('/api/')) return sendJson({ items: [], total: 0 });

  let filePath = path.join(OUT_DIR, decodeURIComponent(u.pathname));
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html');
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

assert.ok(fs.existsSync(path.join(OUT_DIR, 'scenarios/editor/index.html')), 'Run npm --prefix apps/web run build first.');
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const debugPort = 9000 + Math.floor(Math.random() * 400);
const userDataDir = path.join(process.env.TEMP || '/tmp', `loadpilot-editor-${Date.now()}`);
const chrome = spawn(findChrome(), [
  '--headless=new',
  '--disable-gpu',
  '--no-sandbox',
  `--remote-debugging-port=${debugPort}`,
  `--user-data-dir=${userDataDir}`,
  'about:blank',
], { stdio: 'ignore' });

async function getWsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      if (r.ok) {
        const list = await r.json();
        const page = list.find(t => t.type === 'page');
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {}
    await delay(100);
  }
  throw new Error('Timed out waiting for Chrome DevTools Protocol.');
}

async function waitFor(fn, label, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(100);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

try {
  const ws = new WebSocket(await getWsUrl());
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const exceptions = [];
  const preloadWarnings = [];
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    } else if (msg.method === 'Log.entryAdded' && /was preloaded using link preload/i.test(msg.params.entry.text)) {
      preloadWarnings.push(msg.params.entry.text);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalExpr = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');

  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const dialogs = [];
  let acceptDialog = false;
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.method !== 'Page.javascriptDialogOpening') return;
    dialogs.push(msg.params);
    void send('Page.handleJavaScriptDialog', { accept: acceptDialog });
  });
  const shot = async name => {
    if (!process.env.SHOT_DIR) return;
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(process.env.SHOT_DIR, name), Buffer.from(data, 'base64'));
  };
  const text = () => evalExpr("document.body?.innerText ?? ''");
  const button = label => `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
  const click = async label => {
    await waitFor(() => evalExpr(`Boolean(${button(label)} && !${button(label)}.disabled)`), `enabled button ${label}`);
    await evalExpr(`${button(label)}.click()`);
  };
  const rect = expr => evalExpr(`(() => { const r = ${expr}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const realClick = async expr => {
    const at = await rect(expr);
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
  };
  const ctrlS = async () => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 's', code: 'KeyS', windowsVirtualKeyCode: 83, modifiers: 2 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 's', code: 'KeyS', windowsVirtualKeyCode: 83, modifiers: 2 });
  };
  const typeInEditor = async value => {
    await realClick("document.querySelector('.cm-content')");
    await send('Input.insertText', { text: value });
  };
  const base = `http://127.0.0.1:${port}`;
  const editorUrl = `${base}/scenarios/editor/?id=${SCENARIO_ID}`;

  // 1. The header names the service once, and long request lines stay in view.
  await send('Page.navigate', { url: `${base}/scenarios/` });
  await waitFor(() => evalExpr("document.querySelector('h1')?.textContent === 'Scripts'"), 'script library');
  await send('Page.navigate', { url: editorUrl });
  await waitFor(async () => (await text()).includes('Version 1'), 'version in the header');
  assert.doesNotMatch(await text(), /edited |sends requests to/i, 'header stays short');
  await click('Info');
  await waitFor(async () => /Sends requests to\s+Catalog/.test(await text()), 'service named in the Info panel');
  await click('Info');
  assert.equal((await text()).split(APPROVED.name).length - 1, 1, 'the script name appears once');
  assert.ok(await evalExpr("(() => { const s = document.querySelector('.cm-scroller'); return s.scrollWidth <= s.clientWidth; })()"), 'code wraps');

  // 2. Check on an approved script says what happened, against the service the script requests.
  await click('Check');
  await waitFor(async () => (await text()).includes('execution rules passed for Catalog'), 'visible result on an approved script');
  assert.equal(posts.at(-1).body.targetId, TARGET.id);
  await shot('editor-check.png');

  // Rename changes the title only; Escape leaves it alone.
  await evalExpr("document.querySelector('[aria-label=\"Rename script\"]').click()");
  await waitFor(() => evalExpr("document.activeElement?.getAttribute('aria-label') === 'Script name'"), 'rename field focused');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await waitFor(() => evalExpr("document.activeElement?.getAttribute('aria-label') === 'Rename script'"), 'focus returns after Escape');
  await evalExpr("document.activeElement.click()");
  await waitFor(() => evalExpr("document.activeElement?.getAttribute('aria-label') === 'Script name'"), 'rename field focused again');
  await send('Input.insertText', { text: 'Catalog readiness' });
  await shot('editor-rename.png');
  await click('Rename');
  await waitFor(() => evalExpr("document.querySelector('h1').textContent === 'Catalog readiness'"), 'new title');
  assert.equal(renamed, 'Catalog readiness');
  assert.ok((await text()).includes('Approved'), 'rename keeps the approval');

  // Approved source is drawn as typed, without ligatures or editor filler.
  assert.equal(await evalExpr("getComputedStyle(document.querySelector('.cm-content')).fontVariantLigatures"), 'none');
  assert.doesNotMatch(await text(), /JavaScript \(k6\)|Outdent|65,536/);

  // 3. One highlighted control: the open Draft panel does not light up the Assistant button.
  await click('Draft with AI');
  await waitFor(() => evalExpr("Boolean(document.querySelector('#script-draft-goal'))"), 'draft panel');
  assert.equal(await evalExpr("document.querySelectorAll('[aria-pressed=\"true\"]:not([aria-label=\"Script editor tools\"] *)').length"), 0);

  // 4. The panel's own example works as typed, without entering the path twice.
  await evalExpr("document.querySelector('#script-draft-goal').focus()");
  await send('Input.insertText', { text: await evalExpr("document.querySelector('#script-draft-goal').placeholder") });
  await click('Draft');
  await waitFor(() => evalExpr("document.querySelector('[aria-label=\"Request 1 path\"]')?.value === '/products'"), 'editable request row');
  assert.deepEqual(posts.at(-1).body.paths, ['/products']);
  assert.ok(await evalExpr("document.querySelectorAll('[data-kind=\"remove\"]').length > 0 && document.querySelectorAll('[data-kind=\"add\"]').length > 0"), 'diff against the editor');
  await shot('editor-draft.png');
  await evalExpr("document.querySelector('[aria-label=\"Request 1 expected status, blank for any 2xx or 3xx\"]').select()");
  await evalExpr("document.querySelector('[aria-label=\"Request 1 expected status, blank for any 2xx or 3xx\"]').focus()");
  await send('Input.insertText', { text: '204' });
  await click('Replace whole script');
  await waitFor(() => evalExpr("document.querySelector('.cm-content').textContent.includes('r.status === 204')"), 'edited row reaches the editor');
  assert.ok(await evalExpr("document.querySelector('.cm-content').textContent.includes('http://192.0.2.2:8081/products')"));

  // 5. Unsaved edits: a link and Back both ask first, and declining keeps the work.
  await realClick("document.querySelector('nav[aria-label=\"Breadcrumb\"] a')");
  await waitFor(() => dialogs.length === 1, 'link asks before leaving');
  await evalExpr('history.back()');
  await waitFor(() => dialogs.length === 2, 'Back asks before leaving');
  assert.ok(await evalExpr("location.pathname === '/scenarios/editor/' && document.querySelector('.cm-content').textContent.includes('204')"), 'edits kept');

  // 6. Ctrl+S saves, and leaving no longer asks.
  await ctrlS();
  await waitFor(() => posts.at(-1).path.endsWith('/versions'), 'Ctrl+S saves');
  assert.match(posts.at(-1).body.source, /r\.status === 204/);
  await waitFor(async () => (await text()).includes('Version 2'), 'saved version');

  // 7. A script the worker would refuse cannot be approved.
  executionFindings = [{ code: 'EXECUTION_CAPABILITY', message: 'Environment access is unsupported.', line: 5, column: 24 }];
  await click('Check & approve');
  await waitFor(async () => (await text()).includes('cannot run against Catalog'), 'execution failure');
  assert.equal(await evalExpr(`Boolean(${button('Approve script')})`), false);
  await shot('editor-failed.png');
  await realClick("document.querySelector('nav[aria-label=\"Breadcrumb\"] a')");
  await waitFor(() => evalExpr("location.pathname === '/scenarios/'"), 'leaves without asking');
  assert.equal(dialogs.length, 2);

  // 8. Starter templates request the real service, not an environment variable.
  await send('Page.navigate', { url: `${base}/scenarios/editor/` });
  await waitFor(async () => (await text()).includes('template for Catalog'), 'templates name the service');
  await shot('editor-new.png');
  await click('GET health check');
  await waitFor(() => evalExpr("document.querySelector('.cm-content').textContent.includes('http://192.0.2.2:8081/health')"), 'literal service URL');
  assert.equal(await evalExpr("document.querySelector('.cm-content').textContent.includes('__ENV')"), false);
  await ctrlS();
  await waitFor(() => posts.at(-1).path === '/api/scenarios', 'Ctrl+S saves a new script');
  await send('Page.navigate', { url: 'about:blank' });
  await send('Page.navigate', { url: `${base}/scenarios/editor/` });
  await waitFor(async () => (await text()).includes('GET a different product each time'), 'varying path template');
  await click('GET a different product each time');
  await waitFor(() => evalExpr("document.querySelector('.cm-content').textContent.includes('http://192.0.2.2:8081/products/${id}')"), 'varying URL starts with the service');
  await shot('editor-varying.png');
  await send('Page.navigate', { url: 'about:blank' });
  await send('Page.navigate', { url: `${base}/scenarios/editor/` });
  await waitFor(async () => (await text()).includes('Log in, then GET orders'), 'login template');
  assert.equal((await text()).includes('create secret'), false);
  await click('Log in, then GET orders');
  await waitFor(async () => (await text()).includes(`kubectl -n loadpilot-runners create secret generic loadpilot-account-${TARGET.id} --from-env-file=account.env`), 'command for the test account');
  await shot('editor-login.png');

  // The panel was left open on desktop; a phone must still land on the editor.
  acceptDialog = true;
  await evalExpr("sessionStorage.setItem('loadpilot:assistant-dock:open', '1')");
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await send('Page.navigate', { url: editorUrl });
  await waitFor(async () => (await text()).includes('Version 1') && await evalExpr("document.querySelector('.cm-content') !== null"), 'phone layout');
  assert.equal(await evalExpr("Boolean(document.querySelector('#assistant-dock-panel'))"), false, 'assistant stays closed on phone load');
  assert.ok(await evalExpr('document.documentElement.scrollWidth <= 390'), 'no sideways scroll on a phone');
  await shot('editor-phone.png');

  assert.deepEqual(exceptions, [], `Unexpected page exceptions: ${exceptions.join('\n')}`);
  console.log('PASS: script-editor-flow verified (short header, service in Info, visible Check result, one-box draft with diff, leave guard, Ctrl+S, literal templates, phone).');
  ws.close();
} finally {
  chrome.kill();
  server.close();
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
}
