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
  throw new Error('Chrome/Chromium binary not found. Set CHROME_PATH to run run-monitor-live-flow.mjs.');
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
const RUN = '0000000a-0000-4000-8000-00000000000a';
const SNAPSHOT = '1000000a-0000-4000-8000-00000000000a';
const ADAPTIVE = '4000000a-0000-4000-8000-00000000000a';
const iso = ms => new Date(ms).toISOString();

// One scene at a time: what the platform reports for the same run.
const base = { status: 'RUNNING', unit: 'HTTP_REQUESTS_PER_SECOND', percentile: 'P95', startedAgo: 134, p95: 140, errors: 0.0004, rps: 49.6, cpu: 312, metricsDown: false, worker: 'RUNNING' };
let scene = { ...base };
const OPTIMIZATION = '5000000a-0000-4000-8000-00000000000a';
let stopPosts = 0;
let optimizationStops = 0;
let optimizationRetries = 0;
let optimization = { status: 'ACTIVE', phase: 'MEASURING', restore: 'PENDING' };
let adaptiveStops = 0;
const identity = { runId: RUN, attemptId: 'attempt', shardId: 'shard', jobUid: 'job' };
const partial = (until, p95, errorRatio) => ({ windowFrom: iso(until - 10_000), windowUntil: iso(until), requestsPerSecond: 49.9, p95LatencyMs: p95, errorRatio, requestCount: 499 });
const history = () => {
  const started = Date.now() - scene.startedAgo * 1000;
  const samples = [];
  for (let at = started + 10_000; at < Date.now() - 6000; at += 5000) {
    const late = (at - started) / (scene.startedAgo * 1000);
    const wave = Math.sin(at / 9000);
    samples.push({ ...partial(at, scene.p95 > 250 ? 140 + late ** 2 * (scene.p95 - 140) : scene.p95 + wave * 8, scene.errors * late), requestsPerSecond: 49.6 + (scene.rps - 49.6) * late + wave * 0.5 });
  }
  return samples;
};

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const p = u.pathname;
  const now = Date.now();
  const sendJson = (obj, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  const live = !['QUEUED', 'SUBMITTING'].includes(scene.status);
  const run = { id: RUN, status: scene.status, revision: 4, targetId: 'target', snapshotId: SNAPSHOT, attemptId: 'attempt', shardId: 'shard', workerName: 'loadpilot-run-fixture',
    workerUid: live ? 'job' : null, workerState: live ? scene.worker : null, verdict: 'UNEVALUATED', deadlineAt: iso(now + 600_000), operations: [] };

  if (p === '/api/access/session') return sendJson({ username: 'admin', idleTimeoutSeconds: 3600 });
  if (p === '/api/access/csrf') return sendJson({ headerName: 'X-CSRF-TOKEN', parameterName: '_csrf', token: 'fixture' });
  if (p === '/api/reports') return sendJson([]);
  if (p === '/api/experiments/snapshots/' + SNAPSHOT) return sendJson({ id: SNAPSHOT, inputs: {
    mode: 'SINGLE_RUN', loadUnit: scene.unit, measurementRate: 50, measurementSeconds: 300,
    target: { name: 'Catalog API', environment: 'STAGING', namespace: 'shop-staging', deployment: 'catalog', container: 'app', baseUrl: 'http://catalog.test' },
    scenario: { script: { name: 'Browse catalog', version: 3 } }, settings: { warmupSeconds: 60 },
    sloPolicy: { latencyPercentile: scene.percentile, latencyThresholdMs: 250, maximumErrorRatio: 0.01 } } });
  if (p === '/api/experiments/adaptive/' + ADAPTIVE + '/stop') { adaptiveStops++; return sendJson({ message: 'not expected' }, 500); }
  if (p === '/api/experiments/adaptive/' + ADAPTIVE) return sendJson({
    summary: { id: ADAPTIVE, snapshotId: SNAPSHOT, targetId: 'target', status: 'ACTIVE', algorithmVersion: 'adaptive-bracket-v1', conclusion: 'CONTINUE', highestValidPassRate: 5,
      lowestValidFailRate: null, nextProposedRate: 10, stopReason: null, usedTrials: 1, elapsedSeconds: 30, createdBy: 'fixture', createdAt: iso(now), updatedAt: iso(now) },
    config: { minimumRate: 1, maximumRate: 20, precisionStep: 1, repetitions: 1, maximumTrials: 6, totalBudgetSeconds: 300, trialDurationSeconds: 40, maxInsufficientRetriesPerLoad: 1 },
    trials: [], replayVerified: true });
  if (p.startsWith('/api/experiments/optimizations/' + OPTIMIZATION)) {
    if (p.endsWith('/stop')) { optimizationStops++; optimization = { ...optimization, status: 'CANCELLED', phase: 'RESTORING' }; }
    if (p.endsWith('/restore')) { optimizationRetries++; optimization = { ...optimization, phase: 'RESTORING', restore: 'RUNNING' }; }
    const { status, phase, restore } = optimization;
    return sendJson({
      summary: { id: OPTIMIZATION, snapshotId: SNAPSHOT, targetId: 'target', workloadSessionId: 'workload', status, algorithmVersion: 'fixture', conclusion: status === 'ACTIVE' ? 'CONTINUE' : 'CANCELLED',
        bestCandidateIndex: null, bestAllocatedCpuMillicores: null, recommendedReplicas: null, recommendedCpuMillicores: null, stopReason: status === 'ACTIVE' ? null : 'Stopped by a person.',
        restorationState: restore, createdBy: 'fixture', createdAt: iso(now), updatedAt: iso(now), phase, finishedAt: phase === 'FINISHED' ? iso(now) : null, method: 'SEARCH' },
      progress: { matchingResults: 2, timeBudgetSeconds: 7200, trialSeconds: 60, setup: status === 'ACTIVE' ? { replicas: 1, cpuMillicores: 750 } : null, setupReason: null, waitingReason: null, waitingSince: null },
      trials: [{ candidateIndex: 1, trialIndex: 1, runId: RUN, outcome: 'PASS' }, { candidateIndex: 1, trialIndex: 2, runId: RUN, outcome: 'FAIL' }, { candidateIndex: 1, trialIndex: 3, runId: RUN, outcome: 'PASS' },
        { candidateIndex: 2, trialIndex: 1, runId: RUN, outcome: 'PASS' }, { candidateIndex: 2, trialIndex: 2, runId: null, outcome: null }],
      policy: { minCpuMillicores: 250, maxCpuMillicores: 1000, cpuStepMillicores: 250, minReplicas: 1, maxReplicas: 3, replicaStep: 1, requiredLoadRate: 50, maximumCandidates: 6 },
      candidates: [{ candidateIndex: 1, spec: { replicas: 2, cpuMillicores: 500 }, testedLoadRate: 50, rolloutSucceeded: true, verdict: 'PASS', measuredP95LatencyMs: 182.4, measuredErrorRatio: 0.001, evidenceId: RUN, selectionReason: 'Original', note: null }], rankedFeasible: [],
      workloadSession: { id: 'workload', workloadUid: 'uid', scope: { namespace: 'shop-staging', deployment: 'catalog', container: 'app' }, originalFields: { replicas: 2, cpuRequestMillicores: 500 },
        appliedFields: { replicas: 1, cpuRequestMillicores: 750 }, originalMemoryRequest: null, originalMemoryLimit: null, mutationState: 'APPLIED', restorationState: restore, conflictReason: null } });
  }
  const own = '/api/experiments/runs/' + RUN;
  if (p === own) return sendJson(run);
  if (p === own + '/stop') { stopPosts++; scene = { ...scene, status: 'STOPPING' }; return sendJson({ ...run, status: 'STOPPING' }); }
  if (p === own + '/monitor') return sendJson({ enabled: true, reconcilingAutomatically: scene.status === 'RECOVERY_REQUIRED', monitor: { runId: RUN, outcome: 'WAITING', finished: scene.status === 'COMPLETED', cleanupVerified: false,
    lastVerifiedWorkerState: live ? 'RUNNING' : null, lastVerifiedWorkerAt: live ? iso(now) : null, observationUnavailable: scene.status === 'RECOVERY_REQUIRED' } });
  if (p === own + '/start-workflow') return sendJson({ runId: RUN, reason: 'PENDING' });
  if (p === own + '/live-history') return sendJson({ runId: RUN, firstRunningAt: live ? iso(now - scene.startedAgo * 1000) : null, samples: live ? history() : [] });
  // The saved sample is deliberately older and healthier than the live reading.
  if (p === own + '/result') return sendJson({ runId: RUN, status: scene.status, verdict: 'UNEVALUATED', resultState: 'WAITING', result: null, failureReason: scene.failureReason, partialHttp: live ? partial(now - 6000, 141.7, 0.0003) : null });
  if (p === own + '/verdict' && scene.named) return sendJson({ runId: RUN, executionStatus: scene.status, outcome: 'PASS', algorithmVersion: 'slo-eval-v2', sha256: null, evaluatedAt: iso(now), grafanaUrl: null,
    evidence: { source: 'k6 summary (post-warm-up)', scope: 'POST_WARMUP', warmupExcluded: true, requestedLoadRate: 50, requestedLoadUnit: 'iterations/s', achievedLoadRate: 50, totalRequests: 18000, failedRequests: 7, coverageRatio: 1, freshnessSeconds: 0, generatorSaturated: false,
      endpoints: [{ name: 'GET /products/{id}', requests: 12000, failed: 2, p50LatencyMs: 21.4, p95LatencyMs: 88.25, p99LatencyMs: 140.1, maximumLatencyMs: 312 }, { name: 'Other requests', requests: 6000, failed: 5, p50LatencyMs: null, p95LatencyMs: null, p99LatencyMs: null, maximumLatencyMs: null }] },
    evaluation: { outcome: 'PASS', totalThroughputRps: 50, successfulThroughputRps: 49.9, errorRatio: 0.0004, selectedLatencyPercentile: 'P95', selectedLatencyMs: 90, summary: 'All conditions passed.', conditions: [],
      validity: { valid: true, reasons: [], sampleCount: 18000, coverageRatio: 1, freshnessSeconds: 0, generatorSaturated: false, achievedToRequestedRatio: 1 } } });
  if (p === own + '/verdict') return sendJson({ runId: RUN, executionStatus: scene.status, outcome: 'UNEVALUATED', evidence: null, evaluation: null });
  if (p === own + '/metrics') {
    if (scene.metricsDown) return sendJson({ code: 'UNAVAILABLE', message: 'Service temporarily unavailable.' }, 503);
    return sendJson({ runId: RUN, runRevision: 4, status: scene.status, verdict: 'UNEVALUATED', pollAfterSeconds: 5, requestedLoadUnit: scene.unit, requestedMeasurementRate: 50,
      resources: live ? { state: 'READY', message: '', source: 'Kubernetes PodMetrics', collectedAt: iso(now), oldestSampleAt: iso(now), newestSampleAt: iso(now), cpuMillicores: scene.cpu, memoryBytes: 268435456,
        namespace: 'shop-staging', deployment: 'catalog', container: 'app', pods: [{ cpuRequestMillicores: 250 }, { cpuRequestMillicores: 250 }] }
        : { state: 'WAITING', message: 'Waiting for a running worker.', source: 'Kubernetes PodMetrics', collectedAt: iso(now), oldestSampleAt: null, cpuMillicores: null, memoryBytes: null, pods: [] },
      http: live ? { state: 'READY', message: '', requestsPerSecond: scene.rps, p95LatencyMs: scene.p95, errorRatio: scene.errors, requestCount: Math.round(scene.rps * 10), collectedAt: iso(now), windowFrom: iso(now - 11_000), windowUntil: iso(now - 1000), identity }
        : { state: 'UNAVAILABLE', message: 'Waiting for a running worker.', requestsPerSecond: null, p95LatencyMs: null, errorRatio: null, collectedAt: iso(now), windowFrom: null, windowUntil: null, identity: null } });
  }
  if (p.startsWith('/api/')) return sendJson({ items: [], total: 0 });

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

assert.ok(fs.existsSync(path.join(OUT_DIR, 'experiments/monitor/index.html')), 'Run npm --prefix apps/web run build first.');
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const debugPort = 9400 + Math.floor(Math.random() * 400);
const userDataDir = path.join(process.env.TEMP || '/tmp', `loadpilot-run-live-${Date.now()}`);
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
  const shot = async (name, full = false) => {
    if (!SHOTS) return;
    await delay(250);
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from((await send('Page.captureScreenshot', { captureBeyondViewport: full })).data, 'base64'));
  };
  const text = () => evalExpr("document.querySelector('#main-content')?.innerText ?? ''");
  const has = (pattern, label = String(pattern), timeout) => waitFor(async () => pattern.test(await text()), label, timeout);
  const tiles = () => evalExpr("[...document.querySelectorAll('#main-content dl[aria-label^=Test] > div')].map(tile => tile.innerText.replace(/\\s+/g, ' '))");
  const open = async (next, query = `run=${RUN}`) => {
    scene = { ...base, ...next };
    await send('Page.navigate', { url: 'about:blank' });
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/experiments/monitor/?${query}` });
  };
  const button = name => `[...document.querySelectorAll('#main-content button')].find(item => item.innerText.trim() === '${name}')`;
  const active = () => evalExpr('document.activeElement?.innerText?.trim() ?? ""');
  const key = async name => { for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: name, code: name }); };

  await size(1440, 1300);

  // 1. Healthy run: named as a run, with a clock, stored history and quiet limits.
  await open({});
  await has(/Within limit/);
  await has(/Measuring/);
  let page = await text();
  assert.doesNotMatch(page, /Result of|Cleanup pending|Unevaluated|Over limit/);
  assert.match(page, /2:1\d of 6:00\s*· about 3:4\d left/);
  assert.match((await tiles())[3], /62.4% of 500 mCPU requested/);
  assert.match(await evalExpr("document.querySelector('#main-content svg[role=img]').getAttribute('aria-label')"), /exceeded in 0 of 2\d samples/);
  await shot('healthy');

  // 2. Over the limit: an older, healthier saved sample must not hide the live reading, and later polls must keep moving.
  await open({ p95: 1840.42, errors: 0.087, rps: 31 });
  await has(/1,840\.42/);
  let [latency, , errors] = await tiles();
  assert.match(latency, /Over limit 1,840\.42/);
  assert.match(errors, /Over limit 8\.7%/);
  assert.match(await evalExpr("[...document.querySelectorAll('#main-content [role=status]')].map(item => item.textContent).join('|')"), /Live latency and error rate over the SLO limit/);
  await evalExpr(`${button('Reload')}.click()`);
  scene.p95 = 1999;
  await has(/1,999/, 'reading after reload', 8000);
  await shot('over-limit');
  await evalExpr(`document.querySelector('[aria-label="Switch to light mode"]').click()`);
  await shot('over-limit-light');
  await evalExpr(`document.querySelector('[aria-label="Switch to dark mode"]').click()`);

  // 3. A failed poll keeps the evidence, dates it, stops claiming "Live", then recovers.
  scene.metricsDown = true;
  await has(/Live updates interrupted/, 'interrupted', 9000);
  page = await text();
  assert.match(page, /Reconnecting/);
  assert.match(page, /Values below are from/);
  [latency] = await tiles();
  assert.match(latency, /1,999/);
  assert.doesNotMatch(latency, /Over limit|Within limit/);
  assert.equal(await evalExpr("document.querySelectorAll('#main-content svg[role=img]').length"), 4);
  await shot('poll-failed');
  scene.metricsDown = false;
  await waitFor(async () => !/interrupted/.test(await text()), 'recovered', 9000);

  // 4. A p99 SLO still shows live p95, without claiming the p99 limit is met. Iterations are not compared with requests.
  await open({ percentile: 'P99', unit: 'ITERATIONS_PER_SECOND', startedAgo: 30 });
  await has(/Warming up/);
  await has(/SLO uses p99 ≤ 250 ms, checked after the run/);
  [latency] = await tiles();
  assert.match(latency, /p95 Latency 140ms/i);
  assert.doesNotMatch(latency, /limit/i);
  assert.match((await tiles())[1], /Load is set as 50 iter\/s, not req\/s/);
  await shot('p99-warmup');

  // 5. Queued and reconnecting.
  await open({ status: 'QUEUED' });
  await has(/Waiting for the worker/);
  assert.match(await text(), /Planned 6:00/);
  await shot('queued');
  await open({ status: 'RECOVERY_REQUIRED', worker: 'UNREACHABLE' });
  await has(/Worker status is not confirmed/);
  assert.doesNotMatch(await text(), /Recovery required/);
  await shot('reconnecting');

  // A finished run is named as a result, drops the live parts, and really retries a failed read.
  await open({ status: 'COMPLETED', metricsDown: true });
  await has(/Live updates interrupted/);
  page = await text();
  assert.match(page, /Result of/);
  assert.doesNotMatch(page, /Live readings|Measuring|Stop run|Within limit/);
  await shot('finished');
  scene.metricsDown = false;
  await waitFor(async () => !/interrupted/.test(await text()), 'finished run recovered', 9000);

  await open({ status: 'FAILED', failureReason: 'No request was sent. Check that the Secret loadpilot-account-1 exists.' });
  await has(/The run could not start\s+No request was sent\. Check that the Secret loadpilot-account-1 exists\./);

  // Named requests are listed on their own; the rest has counts but no made-up percentiles.
  await open({ status: 'COMPLETED', named: true });
  await has(/GET \/products\/\{id\}/);
  const rows = await evalExpr("[...document.querySelectorAll('table[aria-label=\"Results by request\"] tbody tr')].map(row => [...row.cells].map(cell => cell.textContent.trim()).join('|'))");
  assert.deepEqual(rows, ['GET /products/{id}|12,000|2|21.4 ms|88.25 ms|140.1 ms|312 ms', 'Other requests|6,000|5|—|—|—|—']);
  await evalExpr(`document.querySelector('table[aria-label="Results by request"]').scrollIntoView({ block: 'center' })`);
  await shot('results-by-request');

  // 6. Stopping: focus goes to the safe choice, Escape returns it, and only a confirmed stop is sent.
  await open({});
  await has(/Within limit/);
  await evalExpr(`(() => { const stop = ${button('Stop run')}; stop.focus(); stop.click(); })()`);
  await waitFor(async () => await active() === 'Keep running', 'focus on Keep running');
  await shot('stop-confirm');
  await key('Escape');
  await waitFor(async () => await active() === 'Stop run', 'focus back on Stop run');
  assert.equal(stopPosts, 0);
  await evalExpr(`${button('Stop run')}.click()`);
  await waitFor(() => evalExpr(`Boolean(${button('Confirm stop')})`), 'confirmation');
  await evalExpr(`${button('Confirm stop')}.click()`);
  await has(/Waiting for the worker to stop/);
  assert.equal(stopPosts, 1);
  assert.equal(await evalExpr(`${button('Stopping…')}.disabled`), true);

  await open({}, `adaptive=${ADAPTIVE}`);
  await has(/Stop adaptive session/);
  await evalExpr(`${button('Stop adaptive session')}.click()`);
  await has(/Stop this adaptive session\?/);
  assert.equal(adaptiveStops, 0);
  await shot('adaptive-confirm');

  // Optimization: asks first, then keeps watching until the platform reports the restore.
  await open({}, `optimization=${OPTIMIZATION}`);
  await waitFor(() => evalExpr(`Boolean(${button('Stop & restore')})`), 'optimization loaded');
  await has(/Testing setup 2: 1× 750 mCPU, test 2\./);
  await has(/1 of up to 6 setups finished/);
  assert.match(await text(), /Pass, Fail, Pass/);
  await shot('optimization-progress');
  await evalExpr(`(() => { const stop = ${button('Stop & restore')}; stop.focus(); stop.click(); })()`);
  await waitFor(async () => await active() === 'Keep running', 'focus on Keep running');
  assert.match(await text(), /running test is stopped and the original settings \(2× 500 mCPU\) are restored/);
  await shot('optimization-confirm');
  await key('Escape');
  await waitFor(async () => await active() === 'Stop & restore', 'focus back on Stop & restore');
  assert.equal(optimizationStops, 0);
  await evalExpr(`${button('Stop & restore')}.click()`);
  await waitFor(() => evalExpr(`Boolean(${button('Confirm stop')})`), 'optimization confirmation');
  await evalExpr(`${button('Confirm stop')}.click()`);
  await has(/Original settings not confirmed yet/);
  assert.equal(optimizationStops, 1);
  assert.match(await text(), /Restore: Pending/i);
  await shot('optimization-restoring');
  // Someone else changed the service: the page says so, and a person can ask to check again.
  optimization = { ...optimization, phase: 'FINISHED', restore: 'DRIFT_DETECTED' };
  await has(/The original settings were not restored/, 'drift notice', 8000);
  await shot('optimization-drift');
  await evalExpr(`${button('Check again')}.click()`);
  await has(/Original settings not confirmed yet/);
  assert.equal(optimizationRetries, 1);
  optimization = { ...optimization, phase: 'FINISHED', restore: 'RESTORED' };
  await has(/Restore: Restored/i, 'restore outcome', 8000);
  assert.doesNotMatch(await text(), /not confirmed yet/);

  // 7. Phone: no sideways scroll, and chart text keeps its size.
  await size(390, 844, true);
  await open({ p95: 1840.42, errors: 0.087, rps: 31 });
  await has(/1,840\.42/);
  assert.equal(await evalExpr('document.documentElement.scrollWidth > innerWidth'), false);
  const chart = await waitFor(() => evalExpr("(() => { const svg = document.querySelector('#main-content svg[role=img]'); const scale = svg.getBoundingClientRect().width / svg.viewBox.baseVal.width; return Math.abs(scale - 1) < 0.02; })()"), 'chart at natural size');
  assert.ok(chart);
  await shot('phone');
  await evalExpr("document.querySelector('#main-content svg[role=img]').scrollIntoView({ block: 'center' })");
  await shot('phone-chart');

  assert.deepEqual(exceptions, [], `Unexpected page exceptions: ${exceptions.join('\n')}`);
  console.log('PASS: run-monitor-live-flow verified (live values over saved ones, limits, timeline, failed polls, p99, stop focus, phone).');
  ws.close();
} finally {
  chrome.kill();
  server.close();
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
}
