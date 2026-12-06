// Browser E2E: the first-run wizard of an unconfigured instance. Drives the
// real form (token, database, administrator, site options) and then signs in.
// Requires a server started without a database and the setup token in
// SETUP_TOKEN (see scripts/e2e/stage5-setup.sh).
import { BASE, openBrowser, check, checkEq, summary, step, until } from './lib.mjs';

const token = process.env.SETUP_TOKEN;
if (!token) {
  console.error('SETUP_TOKEN is not set');
  process.exit(2);
}

const s = await openBrowser({ login: false });
const { page } = s;
// The wrong-token check deliberately provokes a 401
s.expectApiFailure(/api 401 POST \/api\/v1\/setup\/verify/);
s.expectApiFailure(/api 422 POST \/api\/v1\/setup$/);

await step('token step', async () => {
  checkEq('wizard is shown', await s.goto('/setup'), 200);
  await page.locator('[data-testid=setup-token]').waitFor();
  await page.fill('input[name=setupToken]', 'wrong-token-value');
  await page.locator('[data-testid=setup-token] button[type=submit]').click();
  check('a wrong token is rejected', await until(async () => (await page.locator('body').innerText()).match(/invalid|wrong|token/i) !== null));
  await page.fill('input[name=setupToken]', token);
  await page.locator('[data-testid=setup-token] button[type=submit]').click();
  await page.locator('[data-testid=setup-database]').waitFor({ timeout: 20000 });
  check('correct token advances to the database step', true);
});

await step('database step', async () => {
  // SQLite is the default choice; keep the suggested path.
  // DB_TYPE=postgres|mysql selects the matching radio and fills host / port /
  // database / user / password (same fields as scripts/e2e/docker-check.mjs).
  const dbType = process.env.DB_TYPE ?? 'sqlite';
  if (dbType !== 'sqlite') {
    const label = dbType === 'postgres' ? 'PostgreSQL' : 'MySQL';
    const radio = page.locator('[data-testid=setup-database] [data-slot=radio]', { hasText: label }).first();
    await radio.locator('label').first().click();
    const fields = page.locator('[data-testid=setup-database] input:not([type=radio])');
    await fields.first().waitFor({ timeout: 20000 });
    check(`${label} form selected`, (await fields.count()) >= 5, `${await fields.count()} fields`);
    await fields.nth(0).fill(process.env.DB_HOST ?? dbType);
    await fields.nth(1).fill(process.env.DB_PORT ?? (dbType === 'postgres' ? '5432' : '3306'));
    await fields.nth(2).fill(process.env.DB_NAME ?? 'lightgit');
    await fields.nth(3).fill(process.env.DB_USER ?? 'lightgit');
    await fields.nth(4).fill(process.env.DB_PASSWORD ?? 'lightgit');
  }
  await page.locator('[data-testid=db-test-result]').waitFor({ timeout: 30000 }).catch(() => {});
  await page.locator('[data-testid=db-connect]').click();
  await page.locator('[data-testid=setup-admin]').waitFor({ timeout: 60000 });
  check('database configured and migrated', true);
});

const fillAdmin = async (username) => {
  await page.locator('[data-testid=setup-admin] input[name=username]').fill(username);
  await page.locator('[data-testid=setup-admin] input[name=email]').fill(`${username}@example.com`);
  const pw = page.locator('[data-testid=setup-admin] input[type=password]');
  await pw.nth(0).fill('Passw0rd!123');
  await pw.nth(1).fill('Passw0rd!123');
  await page.locator('[data-testid=setup-admin] button[type=submit]').click();
};

await step('administrator step', async () => {
  const user = page.locator('[data-testid=setup-admin] input[name=username]');
  const pw = page.locator('[data-testid=setup-admin] input[type=password]');
  const next = page.locator('[data-testid=setup-admin] button[type=submit]');
  await user.fill('admin');
  await page.locator('[data-testid=setup-admin] input[name=email]').fill('admin@example.com');
  await pw.nth(0).fill('Passw0rd!123');
  await pw.nth(1).fill('Passw0rd!123');
  await next.click();
  // "admin" is reserved: the wizard must stay here and explain why
  check('a reserved administrator name is refused', await until(async () => /reserved/i.test(await page.locator('body').innerText())));
  checkEq('still on the administrator step', await page.locator('[data-testid=setup-admin]').count(), 1);
  await user.fill('siteadmin');
  await page.locator('[data-testid=setup-admin] input[name=email]').fill('siteadmin@example.com');
  await next.click();
  await page.locator('[data-testid=setup-site]').waitFor({ timeout: 30000 });
  check('administrator accepted', true);
});

await step('site step', async () => {
  await page.locator('[data-testid=setup-site] input[name=appName]').fill('LightGit Test');
  await page.locator('[data-testid=setup-finish]').click();
  await page.locator('[data-testid=setup-done]').waitFor({ timeout: 60000 });
  check('setup finished', true);
});

await step('the new administrator is signed in', async () => {
  // Finishing the wizard signs the administrator in, so /login redirects away
  const status = await s.goto('/login');
  check('login page is served or redirects', status === 200 || status === 307, String(status));
  await page.waitForTimeout(500);
  const path = new URL(page.url()).pathname;
  if (path.startsWith('/login')) {
    await page.fill('input[name=username]', 'siteadmin');
    await page.fill('input[name=password]', 'Passw0rd!123');
    await page.click('[data-testid=login-submit]');
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 30000 });
  }
  await s.goto('/');
  check('dashboard greets the administrator', (await page.locator('body').innerText()).includes('siteadmin'));
  await s.goto('/admin');
  check('the new account is an administrator', (await page.locator('[data-testid=admin-layout]').count()) === 1);
  await s.goto('/new');
  check('repositories can be created', (await page.locator('[data-testid=create-repo]').count()) === 1);
  // The wizard redirects to the dashboard once the instance is configured
  await page.goto(`${BASE}/setup`, { waitUntil: 'load' });
  await page.waitForURL((u) => u.pathname === '/', { timeout: 20000 });
  check('the wizard redirects to the dashboard when setup is done', new URL(page.url()).pathname === '/');
  check('no setup API is left exposed', (await (await fetch(`${BASE}/api/v1/setup`)).json()).required === false);
});

const problems = s.takeProblems();
check('no page errors or console errors', problems.length === 0, [...new Set(problems)].slice(0, 5).join(' ; '));
await s.shot('setup-final');
await s.close();
process.exit(summary());
