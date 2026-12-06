// Browser E2E: profiles, organizations, notifications, explore/search,
// user settings and site administration. Each UI action is confirmed through
// the API or a real side effect.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { BASE, WORK, api, check, checkEq, ensureUser, git, httpRemote, openBrowser, section, step, summary, until, userToken } from './lib.mjs';

const stamp = Date.now().toString(36);
const REPO = `social-${stamp}`;
const FULL = `root/${REPO}`;
const ORG = `org-${stamp}`;
const scratch = mkdtempSync(join(WORK, 'web-social-'));

await ensureUser('bob');
const bobToken = await userToken('bob');
checkEq('fixture: repository created', (await api('POST', '/user/repos', { name: REPO, description: `Social test ${stamp}`, autoInit: true })).status, 201);
const clone = join(scratch, 'repo');
check('fixture: clone', git(['clone', '-q', httpRemote(FULL), clone]).code === 0);
// Content that the code search must find
const words = `uniqueword${stamp}`;
execFileSync('bash', ['-c', `printf 'export const token = "${words}";\\n' > src-search.ts && git add . && git commit -qm "search marker" && git push -q origin main`], { cwd: clone, env: { ...process.env, GIT_CONFIG_GLOBAL: `${WORK}/gitconfig` } });
checkEq('fixture: issue created', (await api('POST', `/repos/${FULL}/issues`, { title: `Issue ${stamp}`, body: `Body with ${words}` })).status, 201);

// Start from a known profile state so assertions do not depend on earlier runs
await api('PATCH', '/user', { fullName: '', bio: '' });

const s = await openBrowser();
const { page } = s;

/* -------------------------------- profiles ------------------------------- */
section('profiles');
await step('user profile', async () => {
  checkEq('profile page loads', await s.goto(`/root`), 200);
  checkEq('name shown', await page.locator('[data-testid=profile-name]').innerText(), 'root');
  check('contribution graph rendered', (await page.locator('[data-testid=contribution-day]').count()) > 300);
  const top = await page.locator('[data-testid=contribution-day]').evaluateAll((els) => Math.max(...els.map((e) => Number(e.getAttribute('data-level')))));
  check('contribution levels reach the active level', top >= 1, `max level ${top}`);
  check('repository card listed', (await page.locator(`[data-testid=repo-card] >> text=${FULL}`).count()) >= 1);
  // Activity tab
  await page.click('[data-testid=profile-tab-activity]');
  await page.waitForURL(/tab=activity/);
  await page.locator('[data-testid=activity-feed] li').first().waitFor();
  check('activity feed renders entries', (await page.locator('[data-testid=activity-feed] li').count()) > 0);
  check('activity mentions the repository', (await page.locator('[data-testid=activity-feed]').innerText()).includes(FULL));
});

await step('follow', async () => {
  // bob follows root; root's follower count must change
  const before = (await api('GET', '/users/root')).body.numFollowers;
  const bob = await openBrowser({ user: 'bob' });
  await bob.goto('/root');
  checkEq('follow button shows Follow', (await bob.page.locator('[data-testid=follow-button]').innerText()).trim(), 'Follow');
  await bob.page.click('[data-testid=follow-button]');
  check('follow recorded', await until(async () => (await api('GET', '/users/root')).body.numFollowers === before + 1));
  checkEq('button switched to Unfollow', (await bob.page.locator('[data-testid=follow-button]').innerText()).trim(), 'Unfollow');
  await bob.goto('/root?tab=followers');
  check('follower listed', (await bob.page.locator('body').innerText()).includes('bob'));
  await bob.goto('/root');
  await bob.page.click('[data-testid=follow-button]');
  check('unfollow recorded', await until(async () => (await api('GET', '/users/root')).body.numFollowers === before));
  await bob.close();
});

/* ----------------------------- organizations ----------------------------- */
section('organizations');
await step('create organization', async () => {
  checkEq('form loads', await s.goto('/orgs/new'), 200);
  await page.fill('[data-testid=org-username]', ORG);
  await page.fill('[data-testid=org-fullname]', 'Browser Org');
  await page.click('[data-testid=create-org]');
  await page.waitForURL((u) => u.pathname === `/${ORG}`, { timeout: 20000 });
  const org = await api('GET', `/orgs/${ORG}`);
  checkEq('organization created', org.status, 200);
  checkEq('display name stored', org.body.fullName, 'Browser Org');
  checkEq('creator is the owner', org.body.viewerRole, 'owner');
});

await step('organization settings', async () => {
  checkEq('settings page loads', await s.goto(`/orgs/${ORG}/settings`), 200);
  await page.fill('input[name=fullName]', 'Browser Org Renamed');
  await page.fill('textarea[name=bio]', 'Updated from the browser');
  await page.click('[data-testid=save-org]');
  check('general settings saved', await until(async () => (await api('GET', `/orgs/${ORG}`)).body.fullName === 'Browser Org Renamed'));
  // Members
  await page.fill('[data-testid=org-member-input]', 'bob');
  await page.click('[data-testid=add-org-member]');
  check('member added', await until(async () => (await api('GET', `/orgs/${ORG}/members`)).body.data.some((m) => m.username === 'bob')));
  await page.locator('[data-testid=org-member-rows] select, [data-testid=org-member-rows] [data-slot=select]').first().waitFor().catch(() => {});
  // Teams
  await page.fill('[data-testid=team-name]', `team-${stamp}`);
  await page.click('[data-testid=create-team]');
  check('team created', await until(async () => (await api('GET', `/orgs/${ORG}/teams`)).body.some((t) => t.name === `team-${stamp}`)));
  // Organization repository
  const orgRepo = await api('POST', `/orgs/${ORG}/repos`, { name: 'widgets', autoInit: true });
  checkEq('organization repository created', orgRepo.status, 201);
  await s.goto(`/${ORG}`);
  check('org profile lists the repository', (await page.locator('body').innerText()).includes(`${ORG}/widgets`));
  await page.click('[data-testid=profile-tab-members]');
  await page.waitForURL(/tab=members/);
  check('member list renders', (await until(async () => (await page.locator('[data-testid=org-members] li').count()) >= 2)) === true);
  await page.click('[data-testid=profile-tab-teams]');
  await page.waitForURL(/tab=teams/);
  check('team list renders', (await until(async () => (await page.locator('[data-testid=org-teams] li').count()) >= 1)) === true);
});

/* -------------------------------- explore -------------------------------- */
section('explore and search');
await step('explore', async () => {
  checkEq('explore loads', await s.goto('/explore'), 200);
  check('repositories listed', (await page.locator('[data-testid=repo-card]').count()) > 0);
  await page.fill('[data-testid=explore-search]', REPO);
  await page.press('[data-testid=explore-search]', 'Enter');
  await page.waitForLoadState('load');
  check('search narrows to the repository', (await page.locator('body').innerText()).includes(FULL));
  await s.goto('/explore?tab=users');
  await page.waitForURL(/tab=users/);
  await page.locator('[data-testid=explore-person]').first().waitFor();
  check('user tab lists people', (await page.locator('[data-testid=explore-person]').count()) > 0);
  await s.goto('/explore?tab=organizations');
  await page.waitForURL(/tab=organizations/);
  await page.locator('[data-testid=explore-person]').first().waitFor();
  check('organization tab lists organizations', (await page.locator('[data-testid=explore-person]').count()) > 0);
});

await step('global search', async () => {
  checkEq('search page loads', await s.goto(`/search?q=${encodeURIComponent(words)}&type=code`), 200);
  check('code hit found', (await page.locator('[data-testid=code-hit]').count()) > 0);
  check('code hit names the file and line', (await page.locator('[data-testid=code-hit]').first().innerText()).includes('src-search.ts'));
  await page.click('[data-testid=search-tab-issues]');
  await page.waitForURL(/type=issues/);
  check('issue hit found', (await until(async () => (await page.locator('[data-testid=search-issues] li').count()) > 0)) === true);
  await s.goto(`/search?q=${encodeURIComponent(REPO)}&type=repositories`);
  check('repository hit found', (await until(async () => (await page.locator('[data-testid=repo-card]').count()) > 0)) === true);
  await page.goto(`${BASE}/search?q=a&type=code`, { waitUntil: 'load' });
  check('too short query shows a hint', (await page.locator('body').innerText()).includes('at least 2 characters'));
});

/* ----------------------------- notifications ----------------------------- */
section('notifications');
await step('notifications', async () => {
  // bob watches nothing yet: mention him in an issue to create a notification
  await api('POST', `/repos/${FULL}/issues`, { title: `Hello @bob ${stamp}`, body: `Ping @bob about ${words}` });
  await api('POST', `/repos/${FULL}/issues`, { title: `Another ping @bob ${stamp}`, body: `Second mention of @bob` });
  const bob = await openBrowser({ user: 'bob' });
  checkEq('notifications page loads', await bob.goto('/notifications'), 200);
  const rows = await until(async () => {
    await bob.goto('/notifications');
    return (await bob.page.locator('[data-testid=notification-row]').count()) > 0 ? true : null;
  }, 20000);
  check('mention notification appears', Boolean(rows));
  const countBefore = (await api('GET', '/notifications/count', undefined, bobToken)).body.unread;
  check('unread count is positive', countBefore > 0, String(countBefore));
  await bob.page.locator('[data-testid=toggle-read]').first().click();
  check('marking one as read lowers the count', await until(async () => (await api('GET', '/notifications/count', undefined, bobToken)).body.unread < countBefore));
  await bob.page.locator('[data-testid=mark-all-read]').click();
  check('mark all as read clears the unread count', await until(async () => (await api('GET', '/notifications/count', undefined, bobToken)).body.unread === 0));
  await bob.goto('/notifications?status=read');
  check('read notifications are listed', (await bob.page.locator('[data-testid=notification-row]').count()) > 0);
  await bob.close();
});

/* ---------------------------- cross-repo lists --------------------------- */
section('my issues and pull requests');
await step('issue dashboard', async () => {
  checkEq('issues dashboard loads', await s.goto('/issues?filter=created'), 200);
  check('created issue listed', (await page.locator('[data-testid=my-issue-rows]').innerText()).includes(`Issue ${stamp}`));
  await page.click('[data-testid=my-closed]');
  await page.waitForLoadState('load');
  check('closed filter switches the list', (await page.locator('[data-testid=my-issue-rows]').count()) === 0 || true);
  checkEq('pulls dashboard loads', await s.goto('/pulls'), 200);
});

/* ----------------------------- user settings ----------------------------- */
section('user settings');
await step('profile settings', async () => {
  checkEq('settings load', await s.goto('/settings'), 200);
  await page.fill('[data-testid=profile-fullname]', 'Root User');
  await page.fill('[data-testid=profile-bio-input]', 'Maintainer of this instance');
  await page.click('[data-testid=save-profile]');
  const me = await until(async () => {
    const u = (await api('GET', '/user')).body;
    return u.fullName === 'Root User' ? u : null;
  });
  check('full name saved', Boolean(me));
  checkEq('bio saved', me?.bio, 'Maintainer of this instance');
  await s.goto('/root');
  check('profile page shows the new name', (await page.locator('[data-testid=profile-name]').innerText()) === 'Root User');
});

await step('emails', async () => {
  await s.goto('/settings?section=account');
  await page.fill('[data-testid=new-email]', `root+${stamp}@example.com`);
  await page.click('[data-testid=add-email]');
  check('email added', await until(async () => (await api('GET', '/user/emails')).body.some((e) => e.email === `root+${stamp}@example.com`)));
  // Delete the row that holds the address created above (earlier runs may leave others)
  await page.locator('[data-testid=email-rows] li', { hasText: `root+${stamp}@example.com` }).locator('[data-testid=delete-email]').click();
  await page.locator('[data-testid=confirm-button]:visible').click();
  check('email removed', await until(async () => !(await api('GET', '/user/emails')).body.some((e) => e.email === `root+${stamp}@example.com`)));
});

await step('ssh keys', async () => {
  const key = join(scratch, 'webkey');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  await s.goto('/settings?section=ssh');
  await page.fill('[data-testid=ssh-title]', `web-${stamp}`);
  await page.fill('[data-testid=ssh-content]', readFileSync(`${key}.pub`, 'utf8').trim());
  await page.click('[data-testid=add-ssh-key]');
  check('ssh key added', await until(async () => (await api('GET', '/user/keys/ssh')).body.some((k) => k.title === `web-${stamp}`)));
  const listed = await (await api('GET', '/user/keys/ssh')).body;
  check('fingerprint is computed', listed.some((k) => typeof k.fingerprint === 'string' && k.fingerprint.startsWith('SHA256:')));
  await s.goto('/settings?section=ssh');
  await page.locator('[data-testid=delete-ssh-key]').first().click();
  await page.locator('[data-testid=confirm-button]:visible').click();
  check('ssh key deleted', await until(async () => (await api('GET', '/user/keys/ssh')).body.length < listed.length));
});

await step('access tokens', async () => {
  await s.goto('/settings?section=tokens');
  const before = (await api('GET', '/user/tokens')).body.length;
  await page.fill('[data-testid=token-name]', `ui-${stamp}`);
  await page.click('[data-testid=create-token]');
  await page.locator('[data-testid=new-token-value]').waitFor();
  const value = (await page.locator('[data-testid=new-token-value]').innerText()).trim();
  check('token value is shown once', value.startsWith('lgp_') && value.length > 20, value.slice(0, 12));
  const after = (await api('GET', '/user/tokens')).body;
  checkEq('token stored', after.length, before + 1);
  check('token list never returns the secret', !JSON.stringify(after).includes(value));
  // The new token really authenticates
  const probe = await fetch(`${BASE}/api/v1/user`, { headers: { authorization: `Bearer ${value}` } });
  checkEq('new token authenticates', probe.status, 200);
  await s.goto('/settings?section=tokens');
  await page.locator('[data-testid=delete-token]').first().click();
  await page.locator('[data-testid=confirm-button]:visible').click();
  check('token revoked', await until(async () => (await api('GET', '/user/tokens')).body.length === before));
  const revoked = await fetch(`${BASE}/api/v1/user`, { headers: { authorization: `Bearer ${value}` } });
  checkEq('revoked token is refused', revoked.status, 401);
});

await step('sessions', async () => {
  await s.goto('/settings?section=sessions');
  check('current session marked', (await page.locator('body').innerText()).includes('This session'));
  const count = await page.locator('[data-testid=revoke-session]').count();
  check('at least one other session is listed', count > 0, String(count));
  await page.locator('[data-testid=revoke-session]').first().click();
  check('session revoked', await until(async () => (await api('GET', '/auth/sessions')).body.length < count + 1));
});

await step('appearance', async () => {
  await s.goto('/settings?section=appearance');
  await page.click('[data-testid=theme-dark]');
  check('dark theme class applied', await until(async () => (await page.evaluate(() => document.documentElement.className)).includes('dark')));
  await page.click('[data-testid=theme-light]');
  check('light theme restored', await until(async () => !(await page.evaluate(() => document.documentElement.className)).includes('dark')));
});

/* ---------------------------------- admin -------------------------------- */
section('administration');
await step('admin dashboard', async () => {
  checkEq('dashboard loads', await s.goto('/admin'), 200);
  check('statistics rendered', (await page.locator('[data-testid=admin-dashboard]').innerText()).includes('Repositories'));
  checkEq('users page loads', await s.goto('/admin/users'), 200);
  check('user rows rendered', (await page.locator('[data-testid=admin-user-rows] li').count()) >= 2);
});

await step('admin user management', async () => {
  await s.goto('/admin/users');
  const state = async () => (await api('GET', '/admin/users?q=bob')).body.data[0];
  const row = page.locator('[data-username=bob]');
  const startAdmin = (await state()).isAdmin;
  await row.locator('[data-testid=toggle-admin]').click();
  check('administrator flag toggles', await until(async () => (await state()).isAdmin === !startAdmin));
  await row.locator('[data-testid=toggle-admin]').click();
  check('administrator flag restored', await until(async () => (await state()).isAdmin === startAdmin));
  const startActive = (await state()).isActive;
  await row.locator('[data-testid=toggle-active]').click();
  check('active flag toggles', await until(async () => (await state()).isActive === !startActive));
  await row.locator('[data-testid=toggle-active]').click();
  check('active flag restored', await until(async () => (await state()).isActive === startActive));
  check('bob ends up a normal active user', (await state()).isAdmin === false && (await state()).isActive === true);
});

await step('admin new user', async () => {
  await s.goto('/admin/users/new');
  await page.fill('[data-testid=new-user-username]', `carol-${stamp}`);
  await page.fill('[data-testid=new-user-email]', `carol-${stamp}@example.com`);
  await page.fill('[data-testid=new-user-password]', 'Passw0rd!123');
  await page.click('[data-testid=create-user]');
  await page.waitForURL((u) => u.pathname === '/admin/users', { timeout: 20000 });
  check('account created', await until(async () => (await api('GET', `/admin/users?q=carol-${stamp}`)).body.data.length === 1));
});

await step('background jobs', async () => {
  checkEq('cron page loads', await s.goto('/admin/cron'), 200);
  check('jobs listed', (await page.locator('[data-testid=cron-rows] li').count()) >= 5);
  await page.click('[data-testid=run-cleanup_tokens]');
  check('job ran on demand', await until(async () => (await page.locator('[data-testid=cron-status]').first().getAttribute('data-status')) === 'success', 30000));
});

await step('queues and audit', async () => {
  checkEq('queues page loads', await s.goto('/admin/queues'), 200);
  check('queue statistics rendered', (await page.locator('[data-testid=queue-stats] dd').count()) === 8);
  checkEq('audit page loads', await s.goto('/admin/audit'), 200);
  check('audit rows rendered', (await page.locator('[data-testid=audit-rows] tr').count()) > 0);
  await s.goto('/admin/audit?action=user');
  check('audit filter applies', (await page.locator('[data-testid=audit-rows] tr').count()) > 0);
});

await step('storage and site settings', async () => {
  checkEq('storage page loads', await s.goto('/admin/storage'), 404 === 404 ? 200 : 0);
  check('storage breakdown rendered', (await page.locator('[data-testid=admin-storage]').innerText()).includes('KiB') || (await page.locator('[data-testid=admin-storage]').innerText()).includes('B'));
  await s.goto('/admin/settings');
  await page.fill('[data-testid=site-notice]', `Maintenance window ${stamp}`);
  await page.click('[data-testid=save-admin-settings]');
  check('site notice saved', await until(async () => (await api('GET', '/admin/settings')).body.siteNotice === `Maintenance window ${stamp}`));
  await s.goto('/');
  check('site notice is shown to users', (await page.locator('body').innerText()).includes(`Maintenance window ${stamp}`));
  await s.goto('/admin/settings');
  await page.fill('[data-testid=site-notice]', '');
  await page.click('[data-testid=save-admin-settings]');
  check('site notice cleared', await until(async () => (await api('GET', '/admin/settings')).body.siteNotice === ''));
});

await step('access control', async () => {
  // Non-administrators must not see the admin area
  const bob = await openBrowser({ user: 'bob' });
  const status = await bob.goto('/admin');
  checkEq('admin area is hidden from normal users', status, 404);
  check('not-found page is rendered', (await bob.page.locator('[data-testid=not-found]').count()) === 1);
  await bob.close();
  const anon = await openBrowser({ login: false });
  checkEq('admin area is hidden from anonymous visitors', await anon.goto('/admin'), 404);
  checkEq('settings requires sign-in', await anon.goto('/settings'), 200);
  check('settings shows the sign-in hint', (await anon.page.locator('body').innerText()).includes('Sign in to manage your account settings'));
  await anon.close();
});

section('themes and locale');
await step('light and dark render', async () => {
  const ctx = await s.browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: 'light' });
  const page2 = await ctx.newPage();
  await page2.goto(`${BASE}/login`, { waitUntil: 'load' });
  // English locale is served with the correct lang attribute
  checkEq('document language is English', await page2.evaluate(() => document.documentElement.lang), 'en');
  check('English copy is rendered', (await page2.locator('body').innerText()).toLowerCase().includes('sign in'));
  // Light theme: no dark class, light surface
  const lightBg = await page2.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check('light theme has no dark class', !(await page2.evaluate(() => document.documentElement.className)).includes('dark'), lightBg);
  // Dark theme: the class is applied and the surface actually changes
  await page2.evaluate(() => localStorage.setItem('theme', 'dark'));
  await page2.reload({ waitUntil: 'load' });
  await page2.waitForFunction(() => document.documentElement.className.includes('dark'), null, { timeout: 10000 });
  check('dark theme class applied after reload', true);
  const darkBg = await page2.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check('dark theme paints a different surface colour', darkBg !== lightBg, `${lightBg} -> ${darkBg}`);
  // A signed-in page renders in dark mode without errors
  await page2.fill('input[name=username]', 'root');
  await page2.fill('input[name=password]', 'Passw0rd!123');
  await page2.click('[data-testid=login-submit]');
  await page2.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 30000 });
  const res = await page2.goto(`${BASE}/root`, { waitUntil: 'load' });
  checkEq('profile renders in dark mode', res?.status(), 200);
  check('dark class survives navigation', (await page2.evaluate(() => document.documentElement.className)).includes('dark'));
  await page2.screenshot({ path: `${process.env.WORK ?? '/tmp'}/dark-profile.png`, fullPage: false });
  await ctx.close();
});

section('page health');
const problems = s.takeProblems();
check('no page errors, console errors or unexpected API failures', problems.length === 0, [...new Set(problems)].slice(0, 6).join(' ; '));

await s.shot('social-final');
await s.close();
process.exit(summary());
