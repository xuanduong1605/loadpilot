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
  throw new Error('Chrome/Chromium binary not found. Set CHROME_PATH to run script-handoff-flow.mjs.');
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
const V1_APPROVED = {
  scenarioId: SCENARIO_ID,
  name: 'Catalog readiness handoff',
  version: 1,
  source: "import http from 'k6/http';\nexport default function () { http.get(__ENV.TARGET_URL + '/health'); }\n",
  sha256: '1'.repeat(64),
  createdBy: 'admin',
  createdAt: '2026-12-20T00:00:00Z',
  approved: true,
};
const V2_APPROVED = {
  scenarioId: SCENARIO_ID,
  name: 'Catalog readiness handoff',
  version: 2,
  source: "import http from 'k6/http';\nexport default function () { http.get(__ENV.TARGET_URL + '/ready'); }\n",
  sha256: '2'.repeat(64),
  createdBy: 'admin',
  createdAt: '2026-12-20T01:00:00Z',
  approved: true,
};

let latestMode = 'v1';

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const sendJson = (obj, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (u.pathname === '/api/access/session') return sendJson({ username: 'admin', idleTimeoutSeconds: 3600 });
  if (u.pathname === '/api/projects') {
    return sendJson({
      activeProjectId: 'proj-1',
      projects: [{ id: 'proj-1', slug: 'order-lab-dev', name: 'order-lab-dev', createdAt: '2026-12-19T00:00:00Z' }],
    });
  }
  if (u.pathname === `/api/scenarios/${SCENARIO_ID}`) {
    return sendJson(latestMode === 'v2' ? V2_APPROVED : V1_APPROVED);
  }
  if (u.pathname === `/api/scenarios/${SCENARIO_ID}/latest-approved`) {
    return sendJson(latestMode === 'v2' ? V2_APPROVED : V1_APPROVED);
  }
  if (u.pathname === `/api/scenarios/${SCENARIO_ID}/versions/1`) return sendJson(V1_APPROVED);
  if (u.pathname === `/api/scenarios/${SCENARIO_ID}/versions/2`) return sendJson(V2_APPROVED);
  if (u.pathname === '/api/scenarios') {
    const latestVersion = latestMode === 'v2' ? 2 : 1;
    return sendJson({
      items: [{ id: SCENARIO_ID, name: V1_APPROVED.name, latestVersion }],
      total: 1,
    });
  }
  if (u.pathname === '/api/targets') return sendJson({ items: [], total: 0 });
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
const debugPort = 9400 + Math.floor(Math.random() * 400);
const userDataDir = path.join(process.env.TEMP || '/tmp', `loadpilot-handoff-${Date.now()}`);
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

  // 1. Open approved script editor, verify zero render loop and zero unused CSS preload warnings.
  const editorUrl = `http://127.0.0.1:${port}/scenarios/editor/?id=${SCENARIO_ID}`;
  await send('Page.navigate', { url: editorUrl });
  const linkRect = await waitFor(() => evalExpr(`(() => {
    const a = document.querySelector('a[href*="/experiments/new/?scenario="]');
    if (!a) return null;
    const r = a.getBoundingClientRect();
    return r.width > 0 ? { href: a.getAttribute('href'), x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
  })()`), 'Use in experiment link');
  assert.equal(linkRect.href, `/experiments/new/?scenario=${SCENARIO_ID}&version=1`);

  const rebinds = await evalExpr(`new Promise(res => {
    let count = 0;
    const orig = window.addEventListener;
    window.addEventListener = (...args) => { if (args[0] === 'keydown') count++; return orig.apply(window, args); };
    setTimeout(() => { window.addEventListener = orig; res(count); }, 500);
  })`);
  assert.ok(rebinds <= 2, `Expected no render loop on script editor, observed ${rebinds} keydown rebinds in 500ms`);

  // Wait >3.5s after initial load to catch any unused CSS preload warnings from Chrome.
  await delay(3500);
  assert.deepEqual(preloadWarnings, [], `Unexpected unused CSS preload warnings: ${preloadWarnings.join('; ')}`);

  // 2. Pointer click navigates client-side to /experiments/new/?scenario=...&version=1 and preselects Pinned v1.
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: linkRect.x, y: linkRect.y });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: linkRect.x, y: linkRect.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: linkRect.x, y: linkRect.y, button: 'left', clickCount: 1 });

  await waitFor(() => evalExpr(`location.pathname === '/experiments/new/' && document.body.innerText.includes('Version 1')`),
    'pointer-click navigation to Pinned v1');
  const afterPointer = await evalExpr(`({ search: location.search, text: document.body.innerText })`);
  assert.equal(afterPointer.search, `?scenario=${SCENARIO_ID}&version=1`);
  assert.match(afterPointer.text, /Catalog readiness handoff\s+Version 1/);
  assert.doesNotMatch(afterPointer.text, /Not approved/);

  // 3. Browser Back returns cleanly to the script editor.
  await evalExpr(`history.back()`);
  await waitFor(() => evalExpr(`location.pathname === '/scenarios/editor/' && document.querySelector('a[href*="/experiments/new/?scenario="]') !== null`),
    'Back navigation to script editor');

  // 4. Keyboard Enter activation on Use in experiment also navigates cleanly.
  await evalExpr(`document.querySelector('a[href*="/experiments/new/?scenario="]').focus()`);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await waitFor(() => evalExpr(`location.pathname === '/experiments/new/' && document.body.innerText.includes('Version 1')`),
    'keyboard Enter navigation to Pinned v1');

  // 5. Pinned version differs from latest approved version (viewing v1 while latest approved is v2).
  latestMode = 'v2';
  const pinnedEditorUrl = `http://127.0.0.1:${port}/scenarios/editor/?id=${SCENARIO_ID}&version=1`;
  await send('Page.navigate', { url: pinnedEditorUrl });
  const pinnedLink = await waitFor(() => evalExpr(`(() => {
    const a = document.querySelector('a[href*="/experiments/new/?scenario="]');
    if (!a) return null;
    const r = a.getBoundingClientRect();
    return r.width > 0 ? { href: a.getAttribute('href'), x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
  })()`), 'pinned v1 Use in experiment link');
  assert.equal(pinnedLink.href, `/experiments/new/?scenario=${SCENARIO_ID}&version=1`);

  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pinnedLink.x, y: pinnedLink.y });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pinnedLink.x, y: pinnedLink.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pinnedLink.x, y: pinnedLink.y, button: 'left', clickCount: 1 });

  await waitFor(() => evalExpr(`location.pathname === '/experiments/new/' && document.body.innerText.includes('Version 1') && document.body.innerText.includes('Use version 2')`),
    'pinned v1 with Latest approved v2 shown');

  await evalExpr(`history.back()`);
  await waitFor(() => evalExpr(`location.pathname === '/scenarios/editor/' && location.search.includes('version=1')`),
    'Back navigation to pinned v1 editor');

  assert.deepEqual(exceptions, [], `Unexpected page exceptions: ${exceptions.join('\n')}`);
  console.log('PASS: script-handoff-flow verified (0 render loops, 0 unused CSS preload warnings, pointer + Enter + pinned version diff + Back navigation).');
  ws.close();
} finally {
  chrome.kill();
  server.close();
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
}
