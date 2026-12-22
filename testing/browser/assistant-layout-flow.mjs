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
  throw new Error('Chrome/Chromium binary not found. Set CHROME_PATH to run assistant-layout-flow.mjs.');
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

const SHOTS = process.env.SCREENSHOT_DIR;
const run = (id, verdict) => ({ id, targetName: 'catalog', displayName: 'Health check', scriptName: null, status: 'COMPLETED', listedAt: '2026-12-20T00:00:00Z', verdict });

let offline = false;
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
  if (u.pathname === '/api/assistant/capabilities') return sendJson({ enabled: true, providerAvailable: !offline });
  if (u.pathname === '/api/assistant/conversations') {
    return sendJson({ items: [{ id: 'f6e9d607-386b-4248-a748-64dc9476d4dd', title: 'Order Lab - Catalog bounded VPS test · Insufficient data · 20 Dec 00:00 UTC', turnCount: 1, updatedAt: '2026-12-20T00:00:00Z' },
      { id: 'f6e9d607-386b-4248-a748-64dc9476d4de', title: 'How do I approve a script?', turnCount: 1, updatedAt: '2026-12-19T00:00:00Z' }], hasMore: false });
  }
  if (u.pathname === '/api/experiments/library') return sendJson({ items: [run('r1', 'PASS'), run('r2', 'INSUFFICIENT_DATA')], hasMore: false });
  if (u.pathname.startsWith('/api/assistant/conversations/')) return; // Never answers, so the Stop state stays on screen.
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

assert.ok(fs.existsSync(path.join(OUT_DIR, 'assistant/index.html')), 'Run npm --prefix apps/web run build first.');
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const debugPort = 9400 + Math.floor(Math.random() * 400);
const userDataDir = path.join(process.env.TEMP || '/tmp', `loadpilot-assistant-${Date.now()}`);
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
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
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

  const size = (width, height, mobile = false) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  const open = async pathname => {
    await send('Page.navigate', { url: `http://127.0.0.1:${port}${pathname}` });
    await waitFor(() => evalExpr(`location.pathname === '${pathname}' && Boolean(document.querySelector('#workspace-navigation'))`), pathname);
  };
  const go = async (label, pathname) => {
    await evalExpr(`document.querySelector('#workspace-navigation a[aria-label="${label}"]').click()`);
    await waitFor(() => evalExpr(`location.pathname === '${pathname}'`), pathname);
  };
  const sidebar = expected => waitFor(() => evalExpr(`document.querySelector('[aria-controls="workspace-navigation"]').getAttribute('aria-expanded') === '${expected}'`), `sidebar expanded=${expected}`);
  const toggle = () => evalExpr(`document.querySelector('[aria-controls="workspace-navigation"]').click()`);
  const composer = () => evalExpr(`(() => {
    const box = document.querySelector('#assistant-message').getBoundingClientRect();
    const button = document.querySelector('form[aria-label="Write a message"] button:last-of-type');
    const b = button.getBoundingClientRect();
    return { name: button.getAttribute('aria-label'), disabled: button.disabled, size: [b.width, b.height], text: box.height, beside: b.left >= box.right, bottomGap: Math.abs(b.bottom - box.bottom) };
  })()`);
  const shot = async name => {
    if (!SHOTS) return;
    await delay(250);
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
  };
  const ready = () => waitFor(() => evalExpr(`Boolean(document.querySelector('#assistant-message')) && document.body.innerText.includes('Analyze a recent run')`), 'Assistant');

  // 1. Choosing Assistant collapses the sidebar; leaving restores it.
  await size(1440, 900);
  await open('/scenarios/');
  await sidebar(true);
  await go('Assistant', '/assistant/');
  await ready();
  await sidebar(false);
  // Analysis threads show their result in full under the service; the status line stays away while all is well.
  assert.deepEqual(await evalExpr(`[...document.querySelectorAll('#assistant-history li a > span')].map(title => [...title.children].map(line => line.textContent))`),
    [['Order Lab - Catalog bounded VPS test', 'Insufficient data · 20 Dec 00:00 UTC'], ['How do I approve a script?']]);
  assert.equal(await evalExpr(`(() => { const line = document.querySelector('#assistant-history small'); return line.scrollWidth <= line.clientWidth; })()`), true, 'Result cut off');
  assert.equal(await evalExpr(`/assistant (ready|offline)/i.test(document.querySelector('#assistant-history').innerText)`), false);
  await shot('desktop');

  // 2. It can be reopened there, and that choice does not leak to other pages.
  await toggle();
  await sidebar(true);
  await go('Scripts', '/scenarios/');
  await sidebar(true);
  await toggle();
  await sidebar(false);
  await go('Assistant', '/assistant/');
  await ready();
  await sidebar(false);
  await go('Scripts', '/scenarios/');
  await sidebar(false);
  await open('/assistant/');
  await ready();
  await sidebar(false);

  // 3. Send sits on the message's own row and stays at its end as the message grows.
  const empty = await composer();
  assert.deepEqual([empty.name, empty.disabled, empty.size, empty.beside], ['Send message', true, [36, 36], true]);
  assert.ok(empty.text <= 40 && empty.bottomGap < 4, JSON.stringify(empty));
  await evalExpr(`document.querySelector('#assistant-message').focus()`);
  await send('Input.insertText', { text: 'Why did latency rise?\nCompare it with the previous run.\nList the slow requests.' });
  await waitFor(async () => !(await composer()).disabled, 'Send enabled');
  const typed = await composer();
  assert.ok(typed.text > empty.text * 1.8 && typed.bottomGap < 4, JSON.stringify(typed));
  await shot('desktop-typed');
  await evalExpr(`document.querySelector('[aria-label="Switch to light mode"]').click()`);
  await shot('desktop-light');
  await evalExpr(`document.querySelector('#assistant-message').focus()`);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await waitFor(async () => (await composer()).name === 'Stop generating response', 'Stop');
  assert.deepEqual((await composer()).size, [36, 36]);
  await shot('desktop-busy');

  offline = true;
  await open('/assistant/');
  await waitFor(() => evalExpr(`document.querySelector('#assistant-history').innerText.includes('Assistant offline')`), 'offline line');
  await shot('desktop-offline');
  offline = false;

  // The side panel lists threads the same way.
  await open('/scenarios/');
  await evalExpr(`document.querySelector('#assistant-dock-toggle').click()`);
  await waitFor(() => evalExpr(`Boolean(document.querySelector('button[aria-label="Saved threads"]'))`), 'side panel');
  await evalExpr(`document.querySelector('button[aria-label="Saved threads"]').click()`);
  await waitFor(() => evalExpr(`Boolean(document.querySelector('[role=menu][aria-label="Saved threads"] small'))`), 'side panel threads');
  assert.equal(await evalExpr(`(() => { const line = document.querySelector('[role=menu][aria-label="Saved threads"] small'); return line.scrollWidth <= line.clientWidth; })()`), true, 'Side panel result cut off');
  await shot('side-panel');
  await evalExpr(`document.querySelector('#assistant-dock-toggle').click()`);

  // 4. Phone: the menu drawer closes on choosing Assistant, and Send is a full touch target.
  await size(390, 844, true);
  await open('/scenarios/');
  await toggle();
  await sidebar(true);
  await go('Assistant', '/assistant/');
  await ready();
  await sidebar(false);
  assert.deepEqual((await composer()).size, [44, 44]);
  assert.equal(await evalExpr('document.documentElement.scrollWidth > innerWidth'), false);
  await shot('phone');
  await toggle();
  await sidebar(true);
  await shot('phone-menu');
  await evalExpr(`document.querySelector('#workspace-navigation').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sidebar(false);

  assert.deepEqual(exceptions, [], `Unexpected page exceptions: ${exceptions.join('\n')}`);
  console.log('PASS: assistant-layout-flow verified (sidebar collapse, restore and phone drawer; Send beside the message, growth and Stop).');
  ws.close();
} finally {
  chrome.kill();
  server.close();
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
}
