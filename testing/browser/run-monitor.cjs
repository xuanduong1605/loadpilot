// Run with Node and playwright-core against the local static build. All API calls are intercepted.
const { chromium } = require(process.env.PLAYWRIGHT_CORE_PATH || 'playwright-core');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const root = path.resolve(__dirname, '../../apps/web/out');
const base = 'https://loadpilot.example.test';
const runId = '00000006-0000-4000-8000-000000000006';
const snapshotId = '00000004-0000-4000-8000-000000000004';
const target = { id: '00000001-0000-4000-8000-000000000001', name: 'Catalog', environment: 'STAGING',
  namespace: 'fixture', deployment: 'catalog', container: 'app', revision: 7, baseUrl: 'https://old.example.test' };
const snapshot = { id: snapshotId, sha256: 'b'.repeat(64), createdAt: new Date().toISOString(),
  inputs: { target, draftId: '00000003-0000-4000-8000-000000000003', mode: 'SINGLE_RUN',
    scenario: { script: { name: 'Catalog', version: 7, sha256: 'a'.repeat(64), source: 'export default function() {}' } },
    loadUnit: 'iterations/s', measurementRate: 3, measurementSeconds: 30,
    settings: { minimumRate: 3, maximumRate: 3, durationSeconds: 40, warmupSeconds: 10, p95LatencyMs: 250, maximumErrorRatio: 0.005 },
    sloPolicy: { latencyPercentile: 'P99', latencyThresholdMs: 5, maximumErrorRatio: 0.005,
      resourceConditions: [{ metric: 'CPU_USAGE_MILLICORES', threshold: 1000 }] } } };

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    const errors = [];
    const warnings = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', msg => { if (msg.type() === 'warning' && msg.text().includes('preload')) warnings.push(msg.text()); });
    let status = 'RECOVERY_REQUIRED';
    let reviewMode = 'DRIFT';
    let startDetail = null;
    let staleReadyChecks = 0;
    let startPostCount = 0;
    let autoVerifyPosts = 0;
    let autoVerifyPolls = 0;
    const chatId = '00000008-0000-4000-8000-000000000008';
    await page.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== base) return route.abort();
      const p = url.pathname;
      if (!p.startsWith('/api/')) {
        if (request.method() !== 'GET') return route.abort();
        const file = path.resolve(root, '.' + decodeURIComponent(p) + (p.endsWith('/') ? 'index.html' : ''));
        if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return route.abort();
        return route.fulfill({ path: file });
      }
      const send = (json, status = 200) => route.fulfill({ status, json });
      const now = new Date().toISOString();
      const validUntil = new Date(Date.now() + 60_000).toISOString();
      const budgetDeadline = new Date(Date.now() + 180_000).toISOString();
      const gap = status === 'RECOVERY_REQUIRED';
      const evaluating = status === 'COMPLETED';
      const verdict = evaluating ? 'EVALUATING' : 'UNEVALUATED';
      const identity = { runId, attemptId: 'attempt', shardId: 'shard', jobUid: 'job' };
      if (p === '/api/access/session') return send({ username: 'fixture', idleTimeoutSeconds: 3600 });
      if (p === '/api/assistant/capabilities') return send({ providerAvailable: true, providerName: 'Google Gemini', storedInPlatform: true, analysisFields: [] });
      if (p === '/api/assistant/conversations') return send({ items: [{ id: chatId, title: 'Assistant outcomes', turnCount: 4, updatedAt: now }], hasMore: false });
      if (p === '/api/assistant/conversations/' + chatId) return send({
        summary: { id: chatId, title: 'Assistant outcomes', turnCount: 4, updatedAt: now },
        turns: [
          { number: 1, requestId: '00000008-0000-4000-8000-000000000011', text: 'How do I approve a script?', task: 'ASK', recordId: null, createdAt: now,
            reply: { text: 'Save and approve the exact hash.', links: [], suggestion: null, providerUnavailable: false, responseSource: 'BUILT_IN_ONLY' } },
          { number: 2, requestId: '00000008-0000-4000-8000-000000000012', text: 'Isolate per-check p99?', task: 'ASK', recordId: null, createdAt: now,
            reply: { text: 'Built-in aggregate note.', links: [], suggestion: 'Run separately approved matched scripts under the same SLO.', providerUnavailable: false, responseSource: 'GEMINI' } },
          { number: 3, requestId: '00000008-0000-4000-8000-000000000013', text: 'Optimize p99 with same SLO?', task: 'ASK', recordId: null, createdAt: now,
            reply: { text: 'Built-in guidance remains intact.', links: [], suggestion: null, providerUnavailable: true, providerIssue: 'TIMEOUT', responseSource: 'FALLBACK_AFTER_PROVIDER_ISSUE' } },
          { number: 4, requestId: '00000008-0000-4000-8000-000000000014', text: 'Explain matched p99 delta', task: 'REPORT', recordId: '00000008-0000-4000-8000-000000000012', createdAt: now,
            reply: { text: 'This reply uses the selected saved report.', links: [], suggestion: null, providerUnavailable: true, providerIssue: 'TOKEN_LIMIT', responseSource: 'FALLBACK_AFTER_PROVIDER_ISSUE' } },
        ],
      });
      if (p === '/api/experiments/runs' && request.method() === 'POST') {
        startPostCount++;
        return send({ code: 'EXECUTION_UNAVAILABLE', reason: 'RUNTIME_EVIDENCE_MISSING', detail: 'RUNTIME_STATE_CHANGED', message: 'Cluster runtime state changed.' }, 503);
      }
      if (p === '/api/assistant/script-draft' && request.method() === 'POST') return send({
        source: "import http from 'k6/http';\nexport default function () { http.get('https://old.example.test/ready'); }\n",
        method: 'GET', expectedStatus: 200, errors: [],
        steps: [{ method: 'GET', path: '/ready', expectedStatus: 200 }],
      });
      if (p === '/api/targets') return send({ items: [target], total: 1, offset: 0, limit: 20 });
      if (p === '/api/targets/' + target.id) return send({ ...target, revision: 8, baseUrl: 'https://new.example.test' });
      if (p === '/api/integrations/config') return send({ secureTransport: false, encryptionAvailable: true, allowedOrigins: [] });
      if (p.endsWith('/connection')) return send({ worker: { url: 'https://worker.example.test', namespace: 'runners', version: 1, revision: 1 } });
      if (reviewMode === 'AUTO_VERIFY' && p.endsWith('/runtime-verification') && request.method() === 'GET') {
        autoVerifyPolls++;
        if (autoVerifyPosts === 0) {
          return send({
            snapshotId, enrolled: true, workerId: 'worker-one', workerDisplayName: 'K3s Verifier',
            workerOnline: true, workerLastSeenAt: now, profileSha256: 'c'.repeat(64), request: null,
          });
        }
        const st = autoVerifyPolls >= 3 ? 'SUCCEEDED' : 'VERIFYING';
        return send({
          snapshotId, enrolled: true, workerId: 'worker-one', workerDisplayName: 'K3s Verifier',
          workerOnline: true, workerLastSeenAt: now, profileSha256: 'c'.repeat(64),
          request: {
            id: '00000009-0000-4000-8000-000000000009', workerId: 'worker-one', runnerNamespace: 'loadpilot-worker',
            snapshotId, targetId: target.id, profileSha256: 'c'.repeat(64), status: st,
            attemptNumber: 1, triggerSource: 'AUTO_REVIEW', createdAt: now, claimedAt: now,
            leaseExpiresAt: budgetDeadline, completedAt: st === 'SUCCEEDED' ? now : null,
            receiptValidUntil: st === 'SUCCEEDED' ? budgetDeadline : null, receiptVerifiedNodes: st === 'SUCCEEDED' ? 1 : null,
          },
        });
      }
      if (reviewMode === 'AUTO_VERIFY' && p.endsWith('/runtime-verification') && request.method() === 'POST') {
        autoVerifyPosts++;
        return send({
          snapshotId, enrolled: true, workerId: 'worker-one', workerDisplayName: 'K3s Verifier',
          workerOnline: true, workerLastSeenAt: now, profileSha256: 'c'.repeat(64),
          request: {
            id: '00000009-0000-4000-8000-000000000009', workerId: 'worker-one', runnerNamespace: 'loadpilot-worker',
            snapshotId, targetId: target.id, profileSha256: 'c'.repeat(64), status: 'VERIFYING',
            attemptNumber: 1, triggerSource: 'AUTO_REVIEW', createdAt: now, claimedAt: now,
            leaseExpiresAt: budgetDeadline, completedAt: null,
          },
        });
      }
      if (reviewMode === 'AUTO_VERIFY' && p.endsWith('/start-readiness')) {
        if (autoVerifyPolls >= 3) {
          return send({
            gate: 'READY', message: 'The request can be queued for runtime checks.', existingRunId: null,
            runtimeProfileSha256: 'c'.repeat(64), runtimeEvidenceValidUntil: budgetDeadline,
            runtimeRunBudgetDeadline: validUntil, runtimeEvidenceVerifiedNodes: 1,
          });
        }
        return send({
          gate: 'RUNTIME_EVIDENCE_MISSING', message: 'Signed runtime probe receipt expired.',
          existingRunId: null, runtimeProfileSha256: 'c'.repeat(64),
          runtimeEvidenceFailureKind: 'EXPIRED', runtimeRunBudgetDeadline: budgetDeadline,
        });
      }
      if (reviewMode === 'STALE_READY_DRIFT' && p.endsWith('/start-readiness')) {
        staleReadyChecks++;
        if (staleReadyChecks === 1) {
          return send({
            gate: 'READY', message: 'The request can be queued for runtime checks.', existingRunId: null,
            runtimeProfileSha256: 'c'.repeat(64), runtimeEvidenceValidUntil: validUntil, runtimeRunBudgetDeadline: budgetDeadline,
            runtimeEvidenceVerifiedNodes: 2,
          });
        }
        return send({
          gate: 'RUNTIME_EVIDENCE_MISSING',
          message: 'Cluster runtime state changed since the signed probe receipt was issued.',
          existingRunId: null,
          runtimeProfileSha256: 'c'.repeat(64),
          runtimeEvidenceValidUntil: validUntil,
          runtimeRunBudgetDeadline: budgetDeadline,
          runtimeEvidenceFailureKind: 'RUNTIME_STATE_CHANGED',
          runtimeEvidenceVerifiedNodes: 2,
        });
      }
      if (reviewMode === 'RENEWAL' && p.endsWith('/start-readiness')) return send({
        gate: 'WORKER_CONNECTION_NOT_READY',
        message: 'The saved worker token expired at 2026-12-16T08:00:00Z UTC. Renew it in service worker settings.',
        workerTokenExpiresAt: '2026-12-16T08:00:00Z',
      });
      if (reviewMode === 'SHORT_VALIDITY' && p.endsWith('/start-readiness')) return send({
        gate: 'RUNTIME_EVIDENCE_MISSING',
        message: 'Signed runtime probe receipt is still valid until ' + validUntil + ', before run budget deadline.',
        existingRunId: null,
        runtimeProfileSha256: 'c'.repeat(64),
        runtimeEvidenceValidUntil: validUntil,
        runtimeRunBudgetDeadline: budgetDeadline,
        runtimeEvidenceFailureKind: 'VALIDITY_TOO_SHORT',
      });
      if (p.endsWith('/start-readiness')) return send({ message: 'Changed route', code: 'DRAFT_INVALID' }, 409);
      if (p.endsWith('/resource-readiness')) return send({
        state: 'STALE', checkedAt: now, sampleAt: now,
        source: 'Kubernetes PodMetrics', namespace: 'fixture', deployment: 'catalog', container: 'app',
        reason: 'Latest resource sample is older than the 120 s freshness bound.',
      });
      if (p === '/api/experiments/adaptive/0000000a-0000-4000-8000-00000000000a') return send({
        summary: {
          id: '0000000a-0000-4000-8000-00000000000a', snapshotId, targetId: target.id, status: 'COMPLETED',
          algorithmVersion: 'adaptive-bracket-v1', conclusion: 'ALL_PASS_LOWER_BOUND',
          highestValidPassRate: 5, lowestValidFailRate: null, nextProposedRate: null,
          stopReason: 'All tested loads passed.', usedTrials: 1, elapsedSeconds: 30,
          createdBy: 'fixture', createdAt: now, updatedAt: now,
        },
        config: {
          minimumRate: 1, maximumRate: 5, precisionStep: 1, repetitions: 1,
          maximumTrials: 6, totalBudgetSeconds: 300, trialDurationSeconds: 40, maxInsufficientRetriesPerLoad: 1,
        },
        trials: [{ trialIndex: 1, requestedRate: 5, achievedRate: 5, outcome: 'PASS', evidenceId: null, elapsedSeconds: 30, generatorSaturated: false, note: null }],
        replayVerified: true, trialRunIds: { '1': runId },
      });
      if (p.endsWith('/snapshots/' + snapshotId)) return send(snapshot);
      if (p.endsWith('/start-workflow')) return send({ runId, state: 'FAILED', reason: 'START_REJECTED', detail: startDetail });
      if (p.endsWith('/runs/' + runId)) return send({ ...identity, id: runId, snapshotId, targetId: target.id,
        revision: 4, workerName: 'fixture-worker', workerUid: startDetail ? null : 'job', workerState: gap ? 'UNREACHABLE' : 'TERMINATED',
        status, verdict, activationRelease: 'a'.repeat(40), operations: [], deadlineAt: now });
      if (p.endsWith('/monitor')) return send({ enabled: true, reconcilingAutomatically: true, monitor: {
        runId, finished: status === 'CANCELLED' || status === 'FAILED', cleanupVerified: status === 'CANCELLED',
        outcome: startDetail ? 'NO_WORKER' : 'WAITING', observationUnavailable: gap,
        lastObservationReason: gap ? 'Stable read required' : null, lastObservedAt: now, nextAt: now } });
      if (p.endsWith('/metrics')) return send({ runId, status, verdict, runRevision: 4, pollAfterSeconds: 5,
        http: { identity, state: gap ? 'READY' : 'RUN_ENDED', collectedAt: now, windowUntil: now, requestCount: 42 },
        resources: { state: 'UNAVAILABLE', collectedAt: now, namespace: 'fixture', deployment: 'catalog', container: 'app', source: 'Kubernetes PodMetrics', pods: [] } });
      if (p.endsWith('/result')) return send({ runId, status, verdict, resultState: 'NOT_COLLECTED' });
      if (p.endsWith('/verdict')) return send({ runId, executionStatus: status, outcome: verdict });
      if (p === '/api/reports') return send([
        { id: '00000007-0000-4000-8000-000000000007', runId, createdAt: now, executionStatus: 'COMPLETED', sloVerdict: 'FAIL', captureState: 'FINAL' },
        { id: snapshotId, runId, createdAt: now, executionStatus: status, sloVerdict: verdict, captureState: 'INTERIM' },
      ]);
      return send({ items: [], total: 0 });
    });
    const open = async () => page.goto(base + '/experiments/monitor/?run=' + runId, { waitUntil: 'networkidle' });
    await open();
    await page.getByText('Waiting for the first verified worker state').first().waitFor();
    assert.match(await page.locator('body').innerText(), /42 requests/);
    await page.waitForTimeout(3500);
    const css = await page.evaluate(() => ({
      preloaded: document.querySelectorAll('link[rel=preload][as=style]').length,
      active: document.styleSheets.length,
      fetched: performance.getEntriesByType('resource').filter(e => e.name.includes('.css')).length,
    }));
    console.log({ css, preloadWarnings: warnings.length });
    status = 'COMPLETED';
    await open();
    await page.getByText(/collecting the measurement window/).first().waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /No recoverable worker evidence/);
    assert.match(await page.locator('body').innerText(), /Interim HTML/);
    await page.getByText(/Final/).first().waitFor();
    await page.getByText(/Interim/).first().waitFor();
    status = 'FAILED';
    startDetail = 'ACTIVE_EGRESS_POLICY';
    await open();
    await page.getByText(/active probe or egress policy in worker namespace/i).first().waitFor();
    await page.getByText(/Check readiness & retry run/).first().waitFor();
    startDetail = null;
    status = 'CANCELLED';
    await page.setViewportSize({ width: 390, height: 844 });
    await open();
    await page.getByText(/Unavailable — run cancelled/).first().waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /Awaiting p99|Complete or stop/);
    await page.goto(base + '/experiments/review/?snapshot=' + snapshotId, { waitUntil: 'networkidle' });
    await page.getByText('Clone and review current inputs').waitFor();
    const review = await page.locator('body').innerText();
    assert.match(review, /old\.example\.test/);
    assert.match(review, /new\.example\.test/);
    assert.match(review, /Status:\s*Stale/);
    assert.match(review, /fixture \/ catalog \(app\)/);
    reviewMode = 'SHORT_VALIDITY';
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByText('Signed runtime evidence has too little validity remaining').first().waitFor();
    assert.match(await page.locator('body').innerText(), /Run budget deadline:/);
    reviewMode = 'RENEWAL';
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByText('Target resource metrics need attention for resource SLO').first().waitFor();
    const renewalText = await page.locator('body').innerText();
    assert.match(renewalText, /Windowed CPU\/memory SLO evaluation requires fresh target-cluster PodMetrics samples/);
    assert.doesNotMatch(renewalText, /Insufficient data\.Recheck resources/);
    assert.doesNotMatch(renewalText, /Worker token expires:/);
    await page.getByText('Use a secure connection').first().waitFor();
    assert.match(renewalText, /http:\/\/127\.0\.0\.1:8080/);
    assert.equal(await page.locator('#edit-worker-token').isDisabled(), true);
    assert.equal(await page.locator('#worker-execution-token').count(), 0);

    // Stale Ready -> cluster drifts before Start is clicked -> UI refreshes readiness and shows typed block without POSTing /api/experiments/runs.
    reviewMode = 'STALE_READY_DRIFT';
    staleReadyChecks = 0;
    startPostCount = 0;
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByText('Ready to start').first().waitFor();
    await page.locator('input[type="checkbox"]').check();
    await page.getByRole('button', { name: /Start experiment/i }).click();
    await page.getByText('Cluster runtime state changed since signing').first().waitFor();
    assert.equal(staleReadyChecks, 2);
    assert.equal(startPostCount, 0);

    // Automatic runtime verification: expired receipt -> enrolled worker auto-requested -> Verifying -> Ready to start (0 auto-starts).
    reviewMode = 'AUTO_VERIFY';
    autoVerifyPosts = 0;
    autoVerifyPolls = 0;
    startPostCount = 0;
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByText(/Automatic signed runtime verification · Verifying/).first().waitFor();
    await page.getByText('Ready to start').first().waitFor({ timeout: 8000 });
    assert.equal(autoVerifyPosts, 1);
    assert.equal(startPostCount, 0);

    // Adaptive monitor: renders backend maximumTrials (never undefined).
    await page.goto(base + '/experiments/monitor/?adaptive=0000000a-0000-4000-8000-00000000000a', { waitUntil: 'networkidle' });
    await page.getByText(/max 6 trials/).first().waitFor();
    const adaptiveText = await page.locator('body').innerText();
    assert.match(adaptiveText, /1 \/ 6/);
    assert.doesNotMatch(adaptiveText, /undefined/);

    // Assistant outcomes UI: distinguish Built-in guidance, Gemini, Gemini timed out, and Response token limit with Retry.
    await page.goto(base + '/assistant/?chat=' + chatId, { waitUntil: 'networkidle' });
    await page.getByText('Built-in guidance').first().waitFor();
    await page.getByText('Gemini', { exact: true }).first().waitFor();
    await page.getByText('Gemini timed out').first().waitFor();
    await page.getByText('Response token limit').first().waitFor();
    assert.equal(await page.getByRole('button', { name: 'Retry' }).count(), 2);

    // Desktop (1280px) Compare & Export: open Assistant side panel -> Shift+Tab -> Escape closes panel and returns focus to toggle.
    await page.setViewportSize({ width: 1280, height: 840 });
    await page.goto(base + '/comparisons/', { waitUntil: 'networkidle' });
    await page.locator('#assistant-dock-toggle').click();
    await page.locator('#assistant-dock-panel').waitFor();
    await page.waitForTimeout(100);
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    const desktopDockState = await page.evaluate(() => ({
      panelCount: document.querySelectorAll('#assistant-dock-panel').length,
      activeId: document.activeElement?.id ?? '',
    }));
    assert.deepEqual(desktopDockState, { panelCount: 0, activeId: 'assistant-dock-toggle' });

    // Desktop nested menu: Escape closes Saved threads dropdown first, then second Escape closes the panel.
    await page.locator('#assistant-dock-toggle').click();
    await page.locator('#assistant-dock-panel').waitFor();
    await page.getByRole('button', { name: 'Saved threads' }).click();
    await page.getByRole('menu', { name: 'Saved threads' }).waitFor();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(50);
    assert.equal(await page.getByRole('menu', { name: 'Saved threads' }).count(), 0);
    assert.equal(await page.locator('#assistant-dock-panel').count(), 1);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    assert.equal(await page.locator('#assistant-dock-panel').count(), 0);
    assert.equal(await page.evaluate(() => document.activeElement?.id ?? ''), 'assistant-dock-toggle');

    await page.setViewportSize({ width: 390, height: 844 });

    // Narrow-viewport script editor: Draft with AI -> Use in editor closes overlay drawer, removes inert, focuses #scenario-name.
    await page.goto(base + '/scenarios/editor/', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Draft with AI/i }).click();
    await page.locator('#script-draft-goal').fill('GET /ready expecting 200');
    await page.getByRole('button', { name: /Preview script/i }).click();
    await page.getByRole('button', { name: /Use in editor/i }).click();
    await page.waitForTimeout(150);
    const scriptState = await page.evaluate(() => ({
      mainInert: document.getElementById('main-content')?.hasAttribute('inert') ?? false,
      activeId: document.activeElement?.id ?? '',
      dialogCount: document.querySelectorAll('[role="dialog"]').length,
    }));
    assert.deepEqual(scriptState, { mainInert: false, activeId: 'scenario-name', dialogCount: 0 });
    assert.deepEqual(errors, []);
    console.log('PASS startup gap, active-probe rejection, interim/final reports, short-validity deadline, cancelled monitor, stale route review, insecure proxy, and script drawer apply-focus');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
