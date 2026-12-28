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
  throw new Error('Chrome/Chromium binary not found. Set CHROME_PATH to run connect-once-metrics-flow.mjs.');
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

const TARGET_ID = '11111111-1111-4111-8111-111111111111';
const FUTURE_EXPIRY = new Date(Date.now() + 2 * 3_600_000).toISOString();
const PAST_EXPIRY = new Date(Date.now() - 24 * 3_600_000).toISOString();
const state = {
  connected: false,
  renewalStatus: 'READY',
  autoRenewable: true,
  promExpired: false,
  targets: [],
  registeredBatchCalls: 0,
  queryRangesRequested: [],
  lastConnectionPayload: null,
  connectionPayloads: [],
  lockedProject: false,
  projectPayload: null,
  prometheusUrl: '',
};

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const sendJson = (obj, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (u.pathname === '/api/access/session') return sendJson({ username: 'admin', idleTimeoutSeconds: 3600 });
  if (u.pathname === '/api/access/csrf') return sendJson({ headerName: 'X-CSRF-TOKEN', token: 'test-csrf' });
  if (u.pathname === '/api/integrations/config') {
    return sendJson({
      encryptionAvailable: true,
      secureTransport: true,
      allowedOrigins: ['https://127.0.0.1:16443', 'https://127.0.0.1:19090'],
      workerTokenAutoRenewal: true,
      workerTokenRenewBeforeSeconds: 1800,
      workerTokenDurationSeconds: 3600,
      inspectionTokenAutoRenewal: true,
      inspectionTokenRenewBeforeSeconds: 1800,
      inspectionTokenDurationSeconds: 3600,
    });
  }
  if (u.pathname === '/api/projects' && req.method === 'GET') {
    return sendJson({
      items: state.connected || state.lockedProject ? [{
        namespace: 'lp-acceptance',
        name: 'Acceptance Lab',
        defaultBaseUrl: '',
        productionLocked: state.lockedProject,
        revision: 1,
        updatedAt: '2026-12-21T10:00:00Z',
        hasClusterConnection: state.connected,
        connectionRevision: state.connected ? 1 : 0,
        connectionVersion: 2,
        prometheusVersion: 1,
        prometheusAuthMode: 'SHARED_KUBERNETES',
        kubernetesUrl: 'https://127.0.0.1:16443',
        kubernetesCa: '',
        prometheusUrl: !state.connected ? '' : 'https://127.0.0.1:16443/api/v1/namespaces/lp-acceptance/services/prometheus:9090/proxy',
        prometheusCa: '',
        hasPrometheusToken: true,
        inspectionAccountName: 'system:serviceaccount:lp-acceptance:loadpilot-reader',
        inspectionAccountUid: 'uid-1',
        inspectionAutoRenewable: state.autoRenewable,
        kubernetesTokenExpiresAt: FUTURE_EXPIRY,
        kubernetesTokenExpiringSoon: false,
        inspectionRenewalStatus: state.renewalStatus,
        worker: null,
      }] : [],
    });
  }
  if (u.pathname === '/api/projects/lp-acceptance' && req.method === 'PUT') {
    const body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', () => { state.projectPayload = JSON.parse(Buffer.concat(body).toString('utf8')); });
    return sendJson({
      namespace: 'lp-acceptance',
      name: 'Acceptance Lab',
      defaultBaseUrl: '',
      productionLocked: false,
      revision: 1,
      updatedAt: '2026-12-21T10:00:00Z',
      hasClusterConnection: state.connected,
      connectionRevision: state.connected ? 1 : 0,
      kubernetesUrl: '',
      prometheusUrl: '',
      hasPrometheusToken: false,
      worker: null,
    });
  }
  if (u.pathname === '/api/projects/lp-acceptance/connection' && req.method === 'PUT') {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try { state.lastConnectionPayload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      state.connectionPayloads.push(state.lastConnectionPayload);
      state.prometheusUrl = state.lastConnectionPayload.prometheusUrl;
      state.connected = true;
      sendJson({
        namespace: 'lp-acceptance',
        name: 'Acceptance Lab',
        defaultBaseUrl: '',
        productionLocked: false,
        revision: 1,
        updatedAt: '2026-12-21T10:00:00Z',
        hasClusterConnection: true,
        connectionRevision: 1,
        connectionVersion: 1,
        prometheusVersion: 1,
        prometheusAuthMode: 'SHARED_KUBERNETES',
        kubernetesUrl: 'https://127.0.0.1:16443',
        kubernetesCa: '',
        prometheusUrl: state.prometheusUrl,
        prometheusCa: '',
        hasPrometheusToken: true,
        inspectionAccountName: 'system:serviceaccount:lp-acceptance:loadpilot-inspector',
        inspectionAccountUid: 'uid-1',
        inspectionAutoRenewable: true,
        kubernetesTokenExpiresAt: FUTURE_EXPIRY,
        kubernetesTokenExpiringSoon: false,
        inspectionRenewalStatus: 'READY',
        worker: null,
      });
    });
    return;
  }
  if (u.pathname === '/api/projects/lp-acceptance/discover-services' && req.method === 'GET') {
    return sendJson({
      collectedAt: '2026-12-21T10:00:02Z',
      namespace: 'lp-acceptance',
      status: { state: 'READY', message: 'Discovered 2 service endpoints in lp-acceptance.', checkedAt: '2026-12-21T10:00:02Z', source: 'Kubernetes', httpStatus: 200 },
      podMetrics: { state: 'READY', message: 'Kubernetes PodMetrics API is available.', checkedAt: '2026-12-21T10:00:02Z', source: 'Kubernetes PodMetrics', httpStatus: 200 },
      monitoring: [{
        serviceName: 'prometheus',
        namespace: 'lp-acceptance',
        port: 9090,
        scheme: 'http',
        proxyUrl: 'https://127.0.0.1:16443/api/v1/namespaces/lp-acceptance/services/prometheus:9090/proxy',
        authMode: 'SHARED_KUBERNETES',
        status: 'READY',
        message: 'Prometheus ready via Kubernetes API Service proxy.',
      }],
      services: [
        { serviceName: 'catalog', serviceUid: 'svc-uid-catalog', namespace: 'lp-acceptance', port: 8080, portName: 'http', scheme: 'http', url: 'http://catalog.lp-acceptance.svc.cluster.local:8080', type: 'ClusterIP', selector: { app: 'catalog' } },
        { serviceName: 'orders', serviceUid: 'svc-uid-orders', namespace: 'lp-acceptance', port: 8080, portName: 'http', scheme: 'http', url: 'http://orders.lp-acceptance.svc.cluster.local:8080', type: 'ClusterIP', selector: { app: 'orders' } },
        { serviceName: 'legacy', namespace: 'lp-acceptance', port: 80, portName: '', scheme: 'http', url: 'http://legacy.lp-acceptance.svc.cluster.local', type: 'ClusterIP', selector: {} },
      ],
      deployments: [
        { name: 'catalog', containers: ['app'], labels: { app: 'catalog' } },
        { name: 'orders', containers: ['app'], labels: { app: 'orders' } },
      ],
    });
  }
  if (u.pathname === '/api/projects/lp-acceptance/services/batch' && req.method === 'POST') {
    state.registeredBatchCalls++;
    state.targets = [
      { id: TARGET_ID, name: 'catalog', baseUrl: 'http://catalog.lp-acceptance.svc.cluster.local:8080', environment: 'STAGING', namespace: 'lp-acceptance', deployment: 'catalog', container: 'app', credentialRef: null, monitoringRef: null, revision: 1, createdAt: '2026-12-21T10:00:03Z', updatedAt: '2026-12-21T10:00:03Z', archivedAt: null },
      { id: '22222222-2222-4222-8222-222222222222', name: 'orders', baseUrl: 'http://orders.lp-acceptance.svc.cluster.local:8080', environment: 'STAGING', namespace: 'lp-acceptance', deployment: 'orders', container: 'app', credentialRef: null, monitoringRef: null, revision: 1, createdAt: '2026-12-21T10:00:03Z', updatedAt: '2026-12-21T10:00:03Z', archivedAt: null },
    ];
    return sendJson({ namespace: 'lp-acceptance', created: state.targets, skipped: [] });
  }
  if (u.pathname === '/api/targets') return sendJson({ items: state.targets, total: state.targets.length, offset: 0, limit: 50 });
  if (u.pathname === `/api/targets/${TARGET_ID}`) {
    return sendJson(state.targets[0] ?? { id: TARGET_ID, name: 'catalog', baseUrl: 'http://catalog.lp-acceptance.svc.cluster.local:8080', environment: 'STAGING', namespace: 'lp-acceptance', deployment: 'catalog', container: 'app', credentialRef: null, monitoringRef: null, revision: 1, createdAt: '2026-12-21T10:00:03Z', updatedAt: '2026-12-21T10:00:03Z', archivedAt: null });
  }
  if (u.pathname === `/api/integrations/targets/${TARGET_ID}/connection`) {
    return sendJson({
      revision: 1,
      version: 2,
      prometheusVersion: 1,
      prometheusAuthMode: state.promExpired ? 'INDEPENDENT' : 'SHARED_KUBERNETES',
      kubernetesUrl: 'https://127.0.0.1:16443',
      kubernetesCa: '',
      hasKubernetesToken: true,
      prometheusUrl: 'https://127.0.0.1:19090',
      prometheusCa: '',
      hasPrometheusToken: true,
      updatedAt: '2026-12-21T10:00:00Z',
      inherited: true,
      kubernetesTokenExpiresAt: FUTURE_EXPIRY,
      kubernetesTokenExpiringSoon: false,
      prometheusTokenExpiresAt: state.promExpired ? PAST_EXPIRY : FUTURE_EXPIRY,
      prometheusTokenExpiringSoon: state.promExpired,
      inspectionAccountName: 'system:serviceaccount:lp-acceptance:loadpilot-reader',
      inspectionAccountUid: 'uid-1',
      inspectionAutoRenewable: state.autoRenewable,
      inspectionRenewalStatus: state.renewalStatus,
      worker: null,
    });
  }
  if (u.pathname === `/api/integrations/targets/${TARGET_ID}/status`) {
    const nowIso = new Date().toISOString();
    return sendJson({
      targetId: TARGET_ID,
      targetRevision: 1,
      connectionRevision: 1,
      collectedAt: nowIso,
      api: { state: 'DESTINATION_DENIED', message: 'Host policy denied.', checkedAt: nowIso, source: 'Registered API', httpStatus: null },
      kubernetes: { state: 'READY', message: 'Workload inspected.', checkedAt: nowIso, source: 'Kubernetes', httpStatus: 200 },
      metrics: { state: 'READY', message: 'Fresh samples.', checkedAt: nowIso, source: 'Kubernetes PodMetrics', httpStatus: 200 },
      prometheus: state.promExpired
        ? { state: 'TOKEN_EXPIRED', message: 'Prometheus token expired.', checkedAt: nowIso, source: 'Prometheus', httpStatus: 401 }
        : { state: 'READY', message: 'Prometheus ready.', checkedAt: nowIso, source: 'Prometheus', httpStatus: 200 },
      workload: { uid: 'uid-1', generation: 1, observedGeneration: 1, desiredReplicas: 2, readyReplicas: 2, availableReplicas: 2, updatedReplicas: 2 },
      pods: [{ name: 'catalog-pod-1', phase: 'Running', ready: true, restarts: 0, cpuRequestMillicores: 100, cpuLimitMillicores: 500, memoryRequestBytes: 67108864, memoryLimitBytes: 134217728, usage: { state: 'READY', timestamp: nowIso, window: '30s', cpuMillicores: 125, memoryBytes: 33554432 } }],
      telemetry: { state: 'READY', collectedAt: nowIso, source: 'Prometheus cAdvisor', diskBytes: 134217728, networkRxBytesPerSec: 10240, networkTxBytesPerSec: 0 },
    });
  }
  if (u.pathname === `/api/integrations/targets/${TARGET_ID}/metrics/catalog`) {
    const podFilter = u.searchParams.get('pod') || null;
    const nowIso = new Date().toISOString();
    return sendJson({
      targetId: TARGET_ID,
      namespace: 'lp-acceptance',
      deployment: 'catalog',
      container: 'app',
      selectedPod: podFilter,
      collectedAt: nowIso,
      connectionRevision: 1,
      credentialVersion: 2,
      pods: ['catalog-pod-1', 'catalog-pod-2'],
      serviceBinding: {
        status: 'VERIFIED',
        reasonCode: 'OK',
        serviceName: 'catalog',
        serviceUid: 'svc-uid-catalog',
        persisted: true,
        message: 'Verified persisted Kubernetes Service lp-acceptance/catalog.',
        candidates: [{ serviceName: 'catalog', serviceUid: 'svc-uid-catalog', selector: { app: 'catalog' } }],
      },
      capabilities: [
        { id: 'filesystem', name: 'Container filesystem', status: 'NO_DATA', reasonCode: 'CADVISOR_METRICS_MISSING', reason: 'cAdvisor series container_fs_usage_bytes is absent.', scope: 'CONTAINER' },
        { id: 'network_receive', name: 'Pod network receive', status: 'AVAILABLE', reasonCode: 'OK', reason: 'Live network receive rate.', scope: 'POD', lastSampleAt: nowIso },
        { id: 'network_transmit', name: 'Pod network transmit', status: 'NO_DATA', reasonCode: 'CADVISOR_METRICS_MISSING', reason: 'cAdvisor network transmit absent.', scope: 'POD' },
        { id: 'application_metrics', name: 'Application metrics', status: 'AVAILABLE', reasonCode: 'OK', reason: 'Live Service-scoped application metrics.', scope: 'SERVICE', lastSampleAt: nowIso },
      ],
      sources: [
        { id: 'kubernetes_api', name: 'Kubernetes API', status: 'AVAILABLE', reason: 'Ready', lastSampleAt: nowIso, reasonCode: 'OK' },
        { id: 'pod_metrics', name: 'Kubernetes PodMetrics', status: 'AVAILABLE', reason: 'Ready', lastSampleAt: nowIso, reasonCode: 'OK' },
        { id: 'prometheus', name: 'Prometheus', status: 'AVAILABLE', reason: 'Ready', lastSampleAt: nowIso, reasonCode: 'OK' },
      ],
      metrics: [
        { id: 'k8s:cpu_usage_millicores', name: 'container_cpu_usage_millicores', displayName: 'CPU usage', category: 'CONTAINER', source: 'KUBERNETES_POD_METRICS', sourceLabel: 'Kubernetes PodMetrics', metricType: 'GAUGE', unit: 'mCPU', scope: 'CONTAINER', scopeDetail: 'lp-acceptance/catalog (app)', latestValue: 125, lastSampleAt: nowIso, status: 'AVAILABLE', queryableHistory: true, reasonCode: 'OK' },
        { id: 'prom:app_queue_depth', name: 'app_queue_depth', displayName: 'App queue depth', category: 'APPLICATION', source: 'PROMETHEUS_APPLICATION', sourceLabel: 'Prometheus', metricType: 'GAUGE', unit: 'items', scope: 'POD', scopeDetail: 'Pods in lp-acceptance/catalog', latestValue: 0, lastSampleAt: nowIso, status: 'AVAILABLE', queryableHistory: true, reasonCode: 'OK' },
        {
          id: 'prom:http_server_requests_seconds_count',
          name: 'http_server_requests_seconds_count',
          displayName: 'Http server requests seconds count rate',
          category: 'APPLICATION',
          source: 'PROMETHEUS_APPLICATION',
          sourceLabel: 'Prometheus',
          metricType: 'COUNTER',
          unit: '/s',
          scope: 'SERVICE',
          scopeDetail: 'Service (lp-acceptance/catalog)',
          serviceBinding: 'lp-acceptance/catalog',
          latestValue: podFilter ? null : 14.5,
          lastSampleAt: podFilter ? null : nowIso,
          status: podFilter ? 'SCOPE_UNAVAILABLE' : 'AVAILABLE',
          reasonCode: podFilter ? 'SERVICE_SCOPE_ONLY' : 'OK',
          statusReason: podFilter ? `Scraped at Service scope (lp-acceptance/catalog) without a pod label; cannot be filtered to Pod ${podFilter}.` : null,
          queryableHistory: true,
        },
        { id: 'prom:container_fs_usage_bytes', name: 'container_fs_usage_bytes', displayName: 'Disk usage', category: 'CONTAINER', source: 'PROMETHEUS_CADVISOR', sourceLabel: 'Prometheus (cAdvisor)', metricType: 'GAUGE', unit: 'MiB', scope: 'CONTAINER', scopeDetail: 'lp-acceptance/catalog (app)', latestValue: null, lastSampleAt: null, status: 'NO_DATA', reasonCode: 'CADVISOR_METRICS_MISSING', statusReason: 'cAdvisor series container_fs_usage_bytes is absent.', enableGuidance: 'Enable kubelet /metrics/cadvisor scraping in Prometheus.', queryableHistory: true },
        { id: 'prom:container_network_receive_bytes_total', name: 'container_network_receive_bytes_total', displayName: 'Network receive rate', category: 'POD', source: 'PROMETHEUS_CADVISOR', sourceLabel: 'Prometheus (cAdvisor)', metricType: 'COUNTER', unit: 'KiB/s', scope: 'POD', scopeDetail: 'Pod-level network', latestValue: 10, lastSampleAt: nowIso, status: 'AVAILABLE', queryableHistory: true, reasonCode: 'OK' },
        { id: 'k6:http_latency_p95_ms', name: 'k6_http_req_duration_p95_ms', displayName: 'HTTP p95 latency', category: 'APPLICATION', source: 'K6_RESULTS', sourceLabel: 'k6 Results', metricType: 'SUMMARY', unit: 'ms', scope: 'RUN', scopeDetail: 'Latest run (catalog)', latestValue: 53.13, lastSampleAt: nowIso, status: 'AVAILABLE', queryableHistory: false, reasonCode: 'OK' },
        { id: 'k6:http_error_rate_pct', name: 'k6_http_req_failed_pct', displayName: 'HTTP error rate', category: 'APPLICATION', source: 'K6_RESULTS', sourceLabel: 'k6 Results', metricType: 'GAUGE', unit: '%', scope: 'RUN', scopeDetail: 'Latest run (catalog)', latestValue: 0, lastSampleAt: nowIso, status: 'AVAILABLE', queryableHistory: false, reasonCode: 'OK' },
      ],
      truncated: false,
      warnings: [],
    });
  }
  if (u.pathname === `/api/integrations/targets/${TARGET_ID}/metrics/query`) {
    const metricId = u.searchParams.get('metricId') || 'k8s:cpu_usage_millicores';
    const range = u.searchParams.get('range') || '15m';
    const podFilter = u.searchParams.get('pod') || null;
    state.queryRangesRequested.push(`${metricId}:${range}${podFilter ? ':' + podFilter : ''}`);
    const nowMs = Date.now();
    if (metricId === 'prom:http_server_requests_seconds_count' && podFilter) {
      return sendJson({
        targetId: TARGET_ID,
        metricId,
        metricName: 'http_server_requests_seconds_count',
        displayName: 'Http server requests seconds count rate',
        unit: '/s',
        source: 'PROMETHEUS_APPLICATION',
        sourceLabel: 'Prometheus',
        scope: 'SERVICE',
        scopeDetail: 'Service (lp-acceptance/catalog)',
        serviceBinding: 'lp-acceptance/catalog',
        range,
        stepSeconds: range === '1h' ? 60 : 15,
        start: new Date(nowMs - 900_000).toISOString(),
        end: new Date(nowMs).toISOString(),
        collectedAt: new Date(nowMs).toISOString(),
        status: 'SCOPE_UNAVAILABLE',
        reasonCode: 'SERVICE_SCOPE_ONLY',
        statusReason: `Metric is scraped at Service scope (lp-acceptance/catalog) and cannot be filtered to Pod ${podFilter}.`,
        truncated: false,
        warnings: [],
        points: [],
      });
    }
    return sendJson({
      targetId: TARGET_ID,
      metricId,
      metricName: metricId.replace(/^prom:|^k8s:/, ''),
      displayName: metricId === 'prom:app_queue_depth' ? 'App queue depth' : 'CPU usage',
      unit: metricId === 'prom:app_queue_depth' ? 'items' : 'mCPU',
      source: 'PROMETHEUS_APPLICATION',
      sourceLabel: 'Prometheus',
      scope: metricId === 'prom:http_server_requests_seconds_count' ? 'SERVICE' : 'POD',
      scopeDetail: metricId === 'prom:http_server_requests_seconds_count' ? 'Service (lp-acceptance/catalog)' : 'Pods in lp-acceptance/catalog',
      range,
      stepSeconds: range === '1h' ? 60 : 15,
      start: new Date(nowMs - 900_000).toISOString(),
      end: new Date(nowMs).toISOString(),
      collectedAt: new Date(nowMs).toISOString(),
      status: 'AVAILABLE',
      reasonCode: 'OK',
      truncated: false,
      warnings: [],
      points: [
        { timestamp: new Date(nowMs - 600_000).toISOString(), value: 0 },
        { timestamp: new Date(nowMs - 300_000).toISOString(), value: 4 },
        { timestamp: new Date(nowMs).toISOString(), value: 7 },
      ],
    });
  }
  if (u.pathname.startsWith('/api/')) return sendJson({ items: [], total: 0 });

  let filePath = path.join(OUT_DIR, decodeURIComponent(u.pathname));
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) filePath = path.join(filePath, 'index.html');
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

assert.ok(fs.existsSync(path.join(OUT_DIR, 'projects/index.html')), 'Run npm --prefix apps/web run build first.');
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const debugPort = 9500 + Math.floor(Math.random() * 400);
const userDataDir = path.join(path.resolve('apps/web/.next'), `chrome-connect-once-${Date.now()}`);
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
      const targets = await r.json();
      const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await delay(100);
  }
  throw new Error('Chrome CDP endpoint did not start in time.');
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.consoleErrors = [];
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message));
          else p.resolve(msg.result);
        }
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        this.consoleErrors.push(msg.params.args.map(a => a.value ?? a.description ?? '').join(' '));
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.consoleErrors.push(msg.params.exceptionDetails?.text || 'Uncaught exception');
      }
    });
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text);
    return res.result?.value;
  }
  async waitForText(text, timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = await this.eval(`Boolean(document.body && document.body.innerText.includes(${JSON.stringify(text)}))`);
      if (found) return;
      await delay(100);
    }
    const sample = await this.eval('document.body ? document.body.innerText.slice(0, 600) : "(no body)"');
    throw new Error(`Timed out waiting for text "${text}". Page text: ${sample}`);
  }
}

try {
  const wsUrl = await getWsUrl();
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const cdp = new CDP(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });

  // Setup-helper file for a project that already exists with a production lock: connect must keep the lock,
  // connect the only responding Prometheus by itself, and leave the unidentified service unticked.
  // Before anything is connected, both entry points lead to the wizard.
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
  await cdp.waitForText('Connect cluster');
  assert.equal(await cdp.eval(`Boolean(document.querySelector('nav[aria-label="Quick actions"] a[href="/projects/?wizard=1"]'))`), true);
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/targets/detail/?new=1` });
  await cdp.waitForText('Connect the cluster first');
  assert.equal(await cdp.eval(`Boolean(document.querySelector('form a[href="/projects/?wizard=1"]')) && !document.querySelector('form input[type="password"]')`), true);
  state.lockedProject = true;
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/projects/?wizard=1` });
  await cdp.waitForText('Choose connection file');
  await cdp.eval(`(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([JSON.stringify({
      format: 'loadpilot-connection-v1',
      system: { name: 'catalog', environment: 'STAGING', baseUrl: 'http://127.0.0.1:18080/', namespace: 'lp-acceptance', deployment: 'catalog', container: 'app' },
      connection: { kubernetesUrl: 'https://127.0.0.1:16443', kubernetesToken: 'eyJhbGciOiJSUzI1NiJ9.helper.sig' },
    })], 'system.loadpilot.json'));
    const input = document.getElementById('wizard-bundle-files');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.waitForText('Loaded access for lp-acceptance');
  assert.equal(await cdp.eval(`document.getElementById('wizard-kube-url').closest('details').open`), false, 'Manual fields should stay collapsed after a file is chosen');
  await cdp.eval(`document.querySelector('form input[type="checkbox"]').click()`);
  await delay(100);
  await cdp.eval(`document.querySelector('form button[type="submit"]').click()`);
  await cdp.waitForText('Prometheus connected.');
  await cdp.waitForText('Add 2 services');
  assert.equal(state.projectPayload, null, 'Connecting rewrote the name or production lock of an existing project');
  assert.equal(state.connectionPayloads.length, 2, 'Expected one connection save and one monitoring save');
  assert.ok(state.connectionPayloads[1].prometheusUrl.endsWith('/services/prometheus:9090/proxy'));
  assert.equal(state.connectionPayloads[1].kubernetesToken, '', 'Token resent when connecting monitoring');
  const unmatched = await cdp.eval(`(() => {
    const boxes = [...document.querySelectorAll('input[type="checkbox"]')].map(box => box.checked);
    return { count: document.querySelectorAll('[id^="wizard-deployment-"]').length, boxes };
  })()`);
  assert.deepEqual(unmatched, { count: 0, boxes: [true, true, false] });
  if (process.env.SCREENSHOT_DIR) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(process.env.SCREENSHOT_DIR, 'services.png'), Buffer.from(shot.data, 'base64'));
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await delay(150);
  assert.equal(await cdp.eval('document.documentElement.scrollWidth > window.innerWidth'), false, 'Choose services overflows on mobile');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
  state.lockedProject = false;
  state.connected = false;

  // F01: Connect once by importing a 3-file scripts/bootstrap-inspection.py bundle on /projects/?wizard=1
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/projects/?wizard=1` });
  await cdp.waitForText('Connect Kubernetes cluster');

  await cdp.eval(`(() => {
    const dt = new DataTransfer();
    const meta = {
      schemaVersion: 1,
      namespace: 'lp-acceptance',
      serviceAccount: 'loadpilot-inspector',
      serviceAccountUid: 'uid-1',
      kubernetesUrl: 'https://127.0.0.1:16443',
      kubernetesCaFile: 'inspection-ca.pem',
      kubernetesTokenFile: 'inspection-token',
      tokenExpiresAt: ${JSON.stringify(FUTURE_EXPIRY)},
      renewalMode: 'SERVICE_ACCOUNT_TOKEN_REQUEST',
      podMetricsStatus: 'available',
      prometheusUrl: 'https://127.0.0.1:16443/api/v1/namespaces/lp-acceptance/services/prometheus:9090/proxy',
      prometheusCredentialMode: 'SHARED_KUBERNETES',
      prometheusStatus: 'available',
    };
    dt.items.add(new File([JSON.stringify(meta)], 'connection.json', { type: 'application/json' }));
    dt.items.add(new File(['-----BEGIN CERTIFICATE-----\\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\\n-----END CERTIFICATE-----\\n'], 'inspection-ca.pem'));
    dt.items.add(new File(['eyJhbGciOiJSUzI1NiJ9.eyJleHAiOjE5MDAwMDAwMDB9.sig\\n'], 'inspection-token'));
    const fileInput = document.getElementById('wizard-bundle-files');
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.waitForText('Loaded access for lp-acceptance using loadpilot-inspector');

  await cdp.eval(`(() => {
    const el = document.getElementById('wizard-project-name');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, 'Renamed Lab');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('input[type="checkbox"]').click();
  })()`);
  await delay(100);
  if (process.env.SCREENSHOT_DIR) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(process.env.SCREENSHOT_DIR, 'connect.png'), Buffer.from(shot.data, 'base64'));
  }
  await cdp.eval(`document.querySelector('form button[type="submit"]').click()`);
  await cdp.waitForText('Add 2 services');
  assert.deepEqual(state.projectPayload, { name: 'Renamed Lab', defaultBaseUrl: '', productionLocked: false });
  assert.equal(state.lastConnectionPayload?.expectedServiceAccount, 'loadpilot-inspector');
  assert.equal(state.lastConnectionPayload?.expectedServiceAccountUid, 'uid-1');
  assert.equal(state.lastConnectionPayload?.prometheusAuthMode, 'SHARED_KUBERNETES');
  assert.equal(state.lastConnectionPayload?.kubernetesToken, 'eyJhbGciOiJSUzI1NiJ9.eyJleHAiOjE5MDAwMDAwMDB9.sig');

  await cdp.eval(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Add 2 services')).click()`);
  await cdp.waitForText('Cluster connected');
  assert.equal(state.registeredBatchCalls, 1, 'Expected batch service registration to execute once');

  // F03 + F05: Navigate to catalog service Metrics dashboard, verify unified status, master-detail workspace, Service scope & headroom
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/targets/detail/?id=${TARGET_ID}&check=1` });
  await cdp.waitForText('Metrics');
  await cdp.waitForText('Connection details');
  await cdp.waitForText('Connected');
  await cdp.waitForText('1 metric has no data');
  await cdp.eval(`[...document.querySelectorAll('summary')].find(s => s.textContent.includes('has no data')).click()`);
  await cdp.waitForText('Not collected');
  await cdp.waitForText('App queue depth');
  await cdp.waitForText('New experiment');
  await cdp.waitForText('0%');
  await cdp.waitForText('Last run');

  // Verify semantic buttons (no role="listitem" on <button>) and detail pane sits beside list in viewport
  const layoutCheck = await cdp.eval(`(() => {
    const badBtnRole = document.querySelectorAll('button[role="listitem"]').length;
    const master = document.querySelector('[aria-label="Metrics"]')?.getBoundingClientRect();
    const detail = document.querySelector('[aria-label="Selected metric"]')?.getBoundingClientRect();
    return { badBtnRole, sideBySide: Boolean(master && detail && detail.left >= master.right - 2) };
  })()`);
  assert.equal(layoutCheck.badBtnRole, 0, 'Buttons must not override native role with role="listitem"');
  assert.equal(layoutCheck.sideBySide, true, 'Expected master-detail side-by-side layout at 1440px');

  // Verify Service-scoped metric shows scope-unavailable notice when filtered to one Pod and recovers via Show all pods
  await cdp.eval(`(() => {
    const sel = document.querySelector('select[aria-label="Filter metrics by pod"]');
    sel.value = 'catalog-pod-1';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.waitForText('All pods only');
  await cdp.eval(`(() => {
    const btn = Array.from(document.querySelectorAll('[aria-label="Metrics"] li button'))
      .find(b => b.textContent.includes('Http server requests seconds count rate'));
    btn.click();
  })()`);
  await cdp.waitForText('http_server_requests_seconds_count');
  await cdp.waitForText('Show all pods');
  await cdp.eval(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Show all pods')).click()`);
  await cdp.waitForText('14.5 /s');

  // Verify genuine zero gauge renders as "0 items" (NOT Unavailable) and search syncs chart + historical range 1h works
  await cdp.eval(`(() => {
    const input = document.querySelector('input[type="search"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'queue');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await delay(150);
  const queueCardText = await cdp.eval(`(() => {
    const btn = Array.from(document.querySelectorAll('[aria-label="Metrics"] li button'))
      .find(b => b.textContent.includes('App queue depth'));
    btn.click();
    return btn.innerText;
  })()`);
  assert.ok(queueCardText.includes('0 items'), `Expected real zero value "0 items" on App queue depth row, got: ${queueCardText}`);
  assert.ok(!queueCardText.includes('Unavailable'), `Real zero must not render as Unavailable: ${queueCardText}`);
  await delay(200);
  await cdp.eval(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === '1h').click()`);
  await delay(300);
  assert.ok(state.queryRangesRequested.includes('prom:app_queue_depth:1h'), `Expected 1h historical query, saw: ${state.queryRangesRequested.join(', ')}`);

  // F03: Verify Renewing state displays calmly while keeping metrics visible
  state.renewalStatus = 'RENEWING';
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/targets/detail/?id=${TARGET_ID}` });
  await cdp.waitForText('Renewing');
  await cdp.waitForText('CPU usage');

  // F04: Verify Partially available when independent Prometheus expires while Kubernetes metrics remain live
  state.renewalStatus = 'READY';
  state.promExpired = true;
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/targets/detail/?id=${TARGET_ID}&check=1` });
  await cdp.waitForText('Partially available');
  await cdp.waitForText('Update Prometheus token');
  await cdp.waitForText('catalog-pod-1');

  // Verify zero token persistence in browser storage & mobile responsiveness
  const storageClean = await cdp.eval(`(() => {
    const all = JSON.stringify({ local: Object.entries(localStorage), session: Object.entries(sessionStorage) });
    return !all.includes('eyJhbGciOiJSUzI1NiJ9');
  })()`);
  assert.equal(storageClean, true, 'Bearer token leaked into browser storage');

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await delay(150);
  const mobileOverflow = await cdp.eval('document.documentElement.scrollWidth > window.innerWidth');
  assert.equal(mobileOverflow, false, 'Detected horizontal overflow at 390x844 mobile viewport');
  assert.equal(cdp.consoleErrors.length, 0, `Unexpected browser console errors: ${cdp.consoleErrors.join('; ')}`);

  console.log('PASS: F01 connect-once wizard + batch inheritance, F03 renewing UX, F04 partially available diagnostics, F05 dynamic metric search/zero-fidelity/1h chart, zero storage leaks, zero mobile overflow, zero console errors.');
  ws.close();
} finally {
  try { chrome.kill(); } catch {}
  try { server.close(); } catch {}
  await delay(150);
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
}
