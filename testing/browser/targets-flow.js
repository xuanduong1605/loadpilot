// Run with the Playwright browser_run_code_unsafe tool against the isolated stack.
async (page) => {
  const base = 'http://127.0.0.1:4173';
  const name = `Browser service ${Date.now()}`;
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const failures = [];
  const record = response => { if (!new URL(response.url()).pathname.startsWith('/api/') && response.status() >= 400) failures.push(response.url()); };
  page.on('response', record);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}/targets/detail/?new=1`);
    await page.getByRole('button', { name: /Sign in|Add service|Connect & add service/, exact: true }).waitFor();
    if (page.url().includes('/login/')) {
      await page.getByLabel('Username', { exact: true }).fill('admin');
      await page.getByLabel('Password', { exact: true }).fill('integration-test-password-123');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.waitForURL(`${base}/targets/detail/?new=1`);
    }
    await page.locator('#service-project').selectOption('__new__');
    await page.locator('#service-new-namespace').fill('fixture');
    await page.locator('#service-name').fill(name);
    await page.locator('#service-url').fill('https://fixture.example.invalid');
    await page.locator('#service-deployment').fill('fixture-api');
    await page.locator('#service-container').fill('api');
    await page.getByRole('button', { name: 'Add service', exact: true }).click();
    await page.waitForURL('**/targets/detail/?id=*');
    const url = page.url();
    const id = new URL(url).searchParams.get('id');
    await page.getByRole('heading', { name, exact: true }).waitFor();
    await page.reload();
    await page.getByRole('heading', { name, exact: true }).waitFor();
    await page.getByRole('navigation', { name: 'Service', exact: true }).getByRole('link', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Edit service', exact: true }).click();
    await page.locator('#target-name').fill(`${name} edited`);
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await page.getByRole('heading', { name: `${name} edited`, exact: true }).waitFor();
    await page.getByRole('button', { name: 'Edit service', exact: true }).click();
    await page.locator('#target-name').fill(`${name} draft`);
    const update = await page.evaluate(async id => {
      const target = await (await fetch(`/api/targets/${id}`)).json();
      const csrf = await (await fetch('/api/access/csrf')).json();
      return (await fetch(`/api/targets/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', [csrf.headerName]: csrf.token }, body: JSON.stringify({ ...target, name: `${target.name} concurrent` }) })).status;
    }, id);
    assert(update === 200, 'Concurrent update setup failed');
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: 'changed' }).waitFor();
    assert(await page.locator('#target-name').inputValue() === `${name} draft`, 'Conflict discarded the draft');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.reload();
    await page.getByRole('navigation', { name: 'Service', exact: true }).getByRole('link', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Archive service', exact: true }).click();
    await page.getByRole('button', { name: `Archive ${name} edited concurrent`, exact: true }).click();
    await page.getByText('Archived', { exact: true }).waitFor();
    await page.getByRole('link', { name: 'Services', exact: true }).first().click();
    await page.getByRole('heading', { name: /^Services/, level: 1 }).waitFor();
    assert(await page.getByRole('link', { name: `${name} edited concurrent`, exact: true }).count() === 0, 'Archived service in active list');
    await page.getByLabel(/Show archived/).check();
    await page.getByRole('link', { name: `${name} edited concurrent`, exact: true }).waitFor();
    await page.goto(`${base}/targets/detail/?id=invalid`);
    await page.getByText('Service not found', { exact: true }).waitFor();
    await page.goto(`${base}/targets/detail/?new=1`);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#service-project').selectOption('__new__');
    await page.locator('#service-new-namespace').fill('Not Valid');
    await page.locator('#service-name').fill('Invalid namespace');
    await page.locator('#service-url').fill('https://fixture.example.invalid');
    await page.locator('#service-deployment').fill('fixture-api');
    await page.locator('#service-container').fill('api');
    await page.getByRole('button', { name: 'Add service', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: /namespace/i }).waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile form overflow');
    assert(failures.length === 0, `Static failures: ${failures.join(', ')}`);
    return { passed: true, id, url, checks: ['register', 'bookmarked reload', 'edit', 'stale edit preserves draft', 'archive', 'archived filter', 'missing ID', 'mobile form', 'namespace validation', 'static route data'] };
  } finally { page.off('response', record); }
}
