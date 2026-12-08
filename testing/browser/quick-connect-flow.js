// Isolated native backend/Nginx/TLS fixture only; never production.
async (page) => {
  const base = 'http://127.0.0.1:4173';
  const assert = (value, message) => { if (!value) throw new Error(message); };
  const allowedStorageKeys = ['loadpilot:compact-layout', 'loadpilot:theme', 'loadpilot:projects', 'loadpilot:experiment-names'];
  const failures = [], writes = [], checks = [];
  const record = response => {
    const path = new URL(response.url()).pathname;
    if (!path.startsWith('/api/') && response.status() >= 400) failures.push(path);
    if (response.request().method() === 'POST' && path === '/api/integrations/systems') writes.push(response.status());
    if (path.endsWith('/status') && path.startsWith('/api/integrations/targets/')) checks.push(path);
  };
  const name = `Quick connection ${Date.now()}`;
  const bundle = { format: 'loadpilot-connection-v1', system: { name, environment: 'STAGING', baseUrl: 'http://127.0.0.1:18080/health', namespace: 'fixture', deployment: 'fixture-api', container: 'api' },
    connection: { kubernetesUrl: 'https://127.0.0.1:18443', kubernetesCa: '', kubernetesToken: 'fixture-readonly-token' } };
  const file = value => ({ name: 'system.loadpilot.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });
  const open = async () => {
    await page.goto(`${base}/targets/detail/?new=1`);
    await page.getByRole('heading', { name: 'Add service', level: 1 }).waitFor();
  };
  const openBundleTab = async () => {
    const btn = page.getByRole('button', { name: /Connect cluster|Override/, exact: true });
    if (await btn.count()) await btn.click();
    await page.getByRole('tab', { name: 'Import bundle JSON', exact: true }).click();
  };
  const pasteBundle = async value => {
    await page.getByLabel(/Or paste bundle JSON/).fill(JSON.stringify(value));
    await page.getByRole('button', { name: 'Apply JSON', exact: true }).click();
  };
  const list = async () => page.evaluate(async () => (await (await fetch('/api/targets?limit=100')).json()).items);
  const acknowledge = () => page.getByRole('checkbox', { name: /Read-only inspection scope/ }).check();
  const connect = () => page.getByRole('button', { name: 'Connect & add service', exact: true }).click();
  page.on('response', record);
  try {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`${base}/targets/detail/?new=1`);
    await page.getByRole('button', { name: /Sign in|Add service|Connect & add service/, exact: true }).waitFor();
    if (page.url().includes('/login/')) {
      await page.getByLabel('Username', { exact: true }).fill('admin');
      await page.getByLabel('Password', { exact: true }).fill('integration-test-password-123');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.waitForURL(`${base}/targets/detail/?new=1`);
    }
    bundle.connection.kubernetesCa = await page.evaluate(async () => {
      const systems = await (await fetch('/api/targets?limit=100')).json();
      const fixture = systems.items.find(system => system.name.startsWith('TLS fixture system ') && system.baseUrl === 'http://127.0.0.1:18080/health');
      if (!fixture) throw new Error('Seed the isolated TLS fixture first');
      return (await (await fetch(`/api/integrations/targets/${fixture.id}/connection`)).json()).kubernetesCa;
    });
    assert(!(await page.locator('#cluster-prom-url').isVisible()), 'Monitoring was expanded initially');
    await openBundleTab();
    await pasteBundle({ apiVersion: 'v1', users: [{ name: 'admin-kubeconfig' }] });
    await page.getByRole('alert').filter({ hasText: 'kubeconfigs are not supported' }).waitFor();
    assert(writes.length === 0, 'Invalid bundle caused a write');
    await pasteBundle({ ...bundle, connection: { ...bundle.connection, kubernetesUrl: 'https://unrelated.example.invalid' } });
    await page.getByText(/Imported bundle into the fields below/).waitFor();
    assert(await page.locator('#service-name').inputValue() === name, 'Import did not fill service name');
    await acknowledge(); await connect();
    await page.getByRole('alert').filter({ hasText: 'not allowed' }).waitFor();
    assert(!(await list()).some(target => target.name === name), 'Rejected connection left a partial service');
    await page.locator('#cluster-kube-url').fill('https://127.0.0.1:18443');
    await connect(); await page.waitForURL('**/targets/detail/?id=*&check=1');
    const id = new URL(page.url()).searchParams.get('id');
    await page.getByRole('rowheader', { name: /fixture-pod/ }).waitFor();
    assert(checks.filter(path => path.includes(id)).length === 1, 'Initial inspection did not run exactly once');
    assert(writes.join(',') === '403,201', 'Expected one failed save and one atomic save');
    assert((await list()).filter(target => target.name === name).length === 1, 'Retry created duplicates');
    assert(await page.getByRole('rowheader', { name: /unrelated-pod/ }).count() === 0, 'Unrelated Pod included');
    await page.getByRole('navigation', { name: 'Application' }).getByRole('link', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Edit connection', exact: true }).click();
    assert(await page.getByLabel('Read-only Kubernetes token', { exact: true }).inputValue() === '', 'Saved token returned to browser');
    const renew = page.getByLabel('Import connection file (optional)', { exact: true });
    await renew.setInputFiles(file({ ...bundle, system: { ...bundle.system, deployment: 'other-api' } }));
    await page.getByRole('alert').filter({ hasText: 'different workload' }).waitFor();
    assert(await page.getByLabel('Read-only Kubernetes token', { exact: true }).inputValue() === '', 'Wrong-workload import changed token');
    await renew.setInputFiles(file(bundle));
    await page.getByRole('checkbox', { name: /These credentials are scoped/ }).check();
    await page.getByRole('button', { name: 'Save connection', exact: true }).click();
    await page.waitForURL(`**/targets/detail/?id=${id}&check=1`);
    await open(); await openBundleTab(); await pasteBundle(bundle); await acknowledge(); await connect();
    await page.getByRole('alert').filter({ hasText: 'already exists' }).waitFor();
    assert((await list()).filter(target => target.name === name).length === 1, 'Duplicate attempt changed services');
    await openBundleTab();
    await pasteBundle({ ...bundle, system: { ...bundle.system, name: name + ' invalid token' }, connection: { ...bundle.connection, kubernetesToken: 'invalid-fixture-token' } });
    await acknowledge(); await connect(); await page.waitForURL('**/targets/detail/?id=*&check=1');
    await page.getByText('HTTP 401 from Kubernetes apps/v1 and core/v1.', { exact: true }).waitFor();
    assert(await page.evaluate(async () => (await fetch('/api/access/session')).status) === 200, 'Upstream401 revoked browser session');
    await open();
    assert(await page.locator('#cluster-kube-token').count() === 0, 'Details-only requires credentials');
    await page.locator('#service-project').selectOption('__new__');
    await page.locator('#service-new-namespace').fill('fixture');
    await page.locator('#service-name').fill(name + ' details only');
    await page.locator('#service-url').fill('https://fixture.example.invalid');
    await page.locator('#service-deployment').fill('fixture-api');
    await page.locator('#service-container').fill('api');
    await page.getByRole('button', { name: 'Add service', exact: true }).click();
    await page.waitForURL('**/targets/detail/?id=*');
    await page.getByRole('navigation', { name: 'Application' }).getByRole('link', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: /Set up connection|Override for service/, exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 }); await open();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile overflow');
    await page.locator('#service-project').selectOption('__new__');
    await page.locator('#service-new-namespace').fill('Not Valid');
    await page.getByRole('button', { name: 'Add service', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: /namespace/i }).waitFor();
    assert(await page.evaluate((allowed) => sessionStorage.length === 0 && Object.keys(localStorage).every(key => allowed.includes(key)), allowedStorageKeys), 'Connection or session stored in browser storage');
    assert(failures.length === 0, `Static failures: ${failures.join(',')}`);
    return { result: 'PASS', writes, automaticInspection: true, rollback: true, import: true, renewal: true, duplicate: true, upstream401: true, metadataOnly: true, mobile: true, staticFailures: failures };
  } finally { page.off('response', record); }
}
