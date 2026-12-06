// Browser E2E: repository settings. Every UI action is verified through its
// real effect (git over HTTP/SSH, signed webhook deliveries, API state), not
// through the confirmation the UI shows.
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE, SSH_PORT, TOKEN, WORK, api, check, checkEq, ensureUser, git, httpRemote, openBrowser, section, sshCommand, step, summary, until, userToken } from './lib.mjs';

const REPO = `settings-${Date.now().toString(36)}`;
const FULL = `root/${REPO}`;
const scratch = mkdtempSync(join(WORK, 'web-settings-'));
const anonRemote = `${BASE}/${FULL}.git`;

/* ------------------------------- fixtures ------------------------------- */
await ensureUser('alice');
const aliceToken = await userToken('alice');
const aliceRemote = httpRemote(FULL, aliceToken, 'alice');
check('fixture: repository created', (await api('POST', '/user/repos', { name: REPO, description: 'before', autoInit: true })).status === 201);
const clone = join(scratch, 'clone');
check('fixture: clone over http', git(['clone', '-q', httpRemote(FULL), clone]).code === 0);
writeFileSync(join(clone, 'a.txt'), 'one\n');
git(['add', '.'], { cwd: clone });
git(['commit', '-qm', 'second commit'], { cwd: clone });
check('fixture: push second commit', git(['push', '-q', 'origin', 'main'], { cwd: clone }).code === 0);
git(['checkout', '-qb', 'develop'], { cwd: clone });
// git only sends credentials after a 401, and this repository is public, so the
// header is sent explicitly: a wrong credential must be refused even where
// anonymous access would be allowed.
const basicStatus = async (user, pass) =>
  (await fetch(`${BASE}/${FULL}.git/info/refs?service=git-upload-pack`, { headers: { authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` } })).status;
checkEq('fixture: account password is refused for git over http', await basicStatus('root', 'Passw0rd!123'), 401);
checkEq('fixture: personal access token is accepted for git over http', await basicStatus('root', TOKEN), 200);
check('fixture: push develop branch', git(['push', '-q', 'origin', 'develop'], { cwd: clone }).code === 0);
git(['checkout', '-q', 'main'], { cwd: clone });

// Local webhook receiver: records every request with its raw body
const received = [];
const receiver = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"received":true}');
  });
});
await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
const hookUrl = `http://127.0.0.1:${receiver.address().port}/hook`;
const HOOK_SECRET = 's3cr3t-signing-key';

const s = await openBrowser();
const { page } = s;
const settings = `/${FULL}/settings`;
const repoState = async () => (await api('GET', `/repos/${FULL}`)).body;

/* -------------------------------- general ------------------------------- */
section('general');
await step('general settings', async () => {
  checkEq('settings page loads', await s.goto(settings), 200);
  checkEq('six settings sections in the nav', await page.locator('[data-testid=settings-nav]').count(), 6);
  await page.fill('input[name=description]', 'Edited from the browser');
  await page.fill('input[name=website]', 'https://example.org/project');
  await page.fill('input[name=topics]', 'Git, self-hosted  ci');
  await page.click('[data-testid=save-general]');
  const r = await until(async () => {
    const b = await repoState();
    return b.description === 'Edited from the browser' ? b : null;
  });
  check('description persisted', Boolean(r), JSON.stringify((await repoState()).description));
  checkEq('website persisted', r?.website, 'https://example.org/project');
  checkEq('topics normalised and persisted', [...(r?.topics ?? [])].sort(), ['ci', 'git', 'self-hosted']);
  await s.goto(`/${FULL}`);
  check('repository page shows the new description', (await page.locator('body').innerText()).includes('Edited from the browser'));
});

await step('default branch', async () => {
  await s.goto(settings);
  await page.locator('button:has-text("main")').first().click();
  await page.locator('[role=option]:has-text("develop")').click();
  await page.click('[data-testid=save-general]');
  const ok = await until(async () => (await repoState()).defaultBranch === 'develop');
  check('default branch changed to develop', ok, (await repoState()).defaultBranch);
  const head = git(['ls-remote', '--symref', httpRemote(FULL), 'HEAD']).out;
  check('git reports HEAD -> refs/heads/develop', head.includes('ref: refs/heads/develop\tHEAD'), head.split('\n')[0]);
  check('default branch restored through the API', (await api('PATCH', `/repos/${FULL}`, { defaultBranch: 'main' })).status === 200);
});

section('enabled features');
await step('feature units', async () => {
  await s.goto(settings);
  check('wiki tab visible before', (await page.locator(`a[href="/${FULL}/wiki"]`).count()) > 0);
  const section = page.locator('section', { hasText: 'Enabled features' });
  await section.locator('label:has-text("Wiki")').click();
  await section.locator('button:has-text("Save")').click();
  const ok = await until(async () => !(await repoState()).enabledUnits.includes('wiki'));
  check('wiki removed from enabledUnits', ok, JSON.stringify((await repoState()).enabledUnits));
  check('code unit is always kept', (await repoState()).enabledUnits.includes('code'));
  await s.goto(settings);
  checkEq('wiki tab hidden after', await page.locator(`a[href="/${FULL}/wiki"]`).count(), 0);
  checkEq('wiki API answers 404 for a disabled feature', (await api('GET', `/repos/${FULL}/wiki/pages`)).status, 404);
  checkEq('wiki page answers with a real 404 status', await s.goto(`/${FULL}/wiki`), 404);
  check('the not-found page is shown, not an error', (await page.locator('[data-testid=not-found]').count()) === 1 && (await page.locator('[data-testid=error-boundary]').count()) === 0);
  checkEq('labels stay available because pull requests still use them', (await api('GET', `/repos/${FULL}/labels`)).status, 200);
});

section('merge styles');
await step('merge styles', async () => {
  await s.goto(settings);
  const section = page.locator('section', { hasText: 'Pull request merge styles' });
  await section.locator('label:has-text("Allow squash merging")').click();
  await section.locator('label:has-text("Automatically delete head branches")').click();
  await section.locator('button:has-text("Save")').click();
  const r = await until(async () => {
    const b = await repoState();
    return b.allowSquash === false ? b : null;
  });
  check('squash merging disabled', Boolean(r));
  checkEq('delete-branch-on-merge enabled', r?.deleteBranchOnMerge, true);
  checkEq('merge commits still allowed', r?.allowMerge, true);
  // The setting must be enforced, not just stored
  const b = join(scratch, 'pr');
  git(['clone', '-q', httpRemote(FULL), b]);
  git(['checkout', '-qb', 'feature/x'], { cwd: b });
  writeFileSync(join(b, 'x.txt'), 'x\n');
  git(['add', '.'], { cwd: b });
  git(['commit', '-qm', 'feature x'], { cwd: b });
  git(['push', '-q', 'origin', 'feature/x'], { cwd: b });
  const pr = await api('POST', `/repos/${FULL}/pulls`, { title: 'Feature X', head: 'feature/x', base: 'main' });
  checkEq('pull request created', pr.status, 201);
  const n = pr.body.number;
  const mc = await until(async () => {
    const r = await api('GET', `/repos/${FULL}/pulls/${n}/merge`);
    return r.body?.mergeable === true ? r.body : null;
  }, 20000);
  check('pull request is mergeable', Boolean(mc));
  checkEq('merge check no longer offers squash', (mc?.allowedStyles ?? []).includes('squash'), false);
  const squash = await api('POST', `/repos/${FULL}/pulls/${n}/merge`, { style: 'squash' });
  check('squash merge is rejected by the server', squash.status >= 400, `status ${squash.status}`);
  const merge = await api('POST', `/repos/${FULL}/pulls/${n}/merge`, { style: 'merge' });
  check('merge commit is accepted', merge.status < 300, `status ${merge.status} ${JSON.stringify(merge.body).slice(0, 200)}`);
  const gone = await until(() => !git(['ls-remote', '--heads', httpRemote(FULL)]).out.includes('refs/heads/feature/x'), 10000);
  check('head branch deleted automatically after merge', gone);
});

/* --------------------------- branch protection --------------------------- */
section('branch protection');
await step('branch protection', async () => {
  checkEq('page loads', await s.goto(`${settings}/branches`), 200);
  await page.click('[data-testid=add-rule]');
  await page.fill('input[name=pattern]', 'main');
  await page.fill('input[name=requiredApprovals]', '1');
  await page.locator('[role=dialog] label:has-text("Require a pull request")').click();
  await page.click('[data-testid=save-rule]');
  await page.locator('[data-testid=rule-row]').first().waitFor();
  const rules = (await api('GET', `/repos/${FULL}/branch-protections`)).body;
  checkEq('one rule stored', rules.length, 1);
  checkEq('rule flags', [rules[0].pattern, rules[0].blockForcePush, rules[0].blockDeletion, rules[0].requirePullRequest, rules[0].requiredApprovals], ['main', true, true, true, 1]);
  check('rule row lists its flags', (await page.locator('[data-testid=rule-row]').innerText()).includes('main'));

  // A write collaborator is bound by the rule
  check('fixture: alice added as write collaborator', (await api('PUT', `/repos/${FULL}/collaborators/alice`, { permission: 'write' })).status < 300);
  const ac = join(scratch, 'alice-protect');
  check('alice clones', git(['clone', '-q', aliceRemote, ac]).code === 0);
  const aliceCommit = (file, msg) => {
    writeFileSync(join(ac, file), `${msg}\n`);
    git(['add', '.'], { cwd: ac });
    git(['-c', 'user.name=Alice', '-c', 'user.email=alice@example.com', 'commit', '-qm', msg], { cwd: ac });
  };
  aliceCommit('direct.txt', 'direct push');
  const direct = git(['push', 'origin', 'main'], { cwd: ac });
  check('direct push to protected branch rejected by git', direct.code !== 0 && /pull request/i.test(direct.out), direct.out.trim().split('\n').slice(-3).join(' / '));
  const del = git(['push', 'origin', ':main'], { cwd: ac });
  check('deleting the protected branch rejected', del.code !== 0 && /cannot be deleted/i.test(del.out), del.out.trim().split('\n').slice(-2).join(' / '));
  check('unprotected branch still accepts pushes', git(['push', '-q', 'origin', 'HEAD:refs/heads/free'], { cwd: ac }).code === 0);

  // Administrators bypass the rule until "Include administrators" is ticked
  git(['fetch', '-q', 'origin'], { cwd: clone });
  git(['reset', '-q', '--hard', 'origin/main'], { cwd: clone });
  writeFileSync(join(clone, 'admin.txt'), 'admin\n');
  git(['add', '.'], { cwd: clone });
  git(['commit', '-qm', 'admin direct push'], { cwd: clone });
  check('administrator bypasses the rule by default', git(['push', '-q', 'origin', 'main'], { cwd: clone }).code === 0);
  await page.locator('[data-testid=rule-row] button[aria-label="Edit"]').click();
  await page.locator('[role=dialog] label:has-text("Include administrators")').click();
  await page.click('[data-testid=save-rule]');
  check('rule now enforced for administrators', await until(async () => (await api('GET', `/repos/${FULL}/branch-protections`)).body[0]?.enforceForAdmins === true));
  writeFileSync(join(clone, 'admin2.txt'), 'admin2\n');
  git(['add', '.'], { cwd: clone });
  git(['commit', '-qm', 'admin direct push 2'], { cwd: clone });
  const adminPush = git(['push', 'origin', 'main'], { cwd: clone });
  check('administrator push rejected once included', adminPush.code !== 0 && /pull request/i.test(adminPush.out), adminPush.out.trim().split('\n').slice(-2).join(' / '));

  // Edit: stop requiring pull requests; force pushes stay blocked
  await page.locator('[data-testid=rule-row] button[aria-label="Edit"]').click();
  await page.locator('[role=dialog] label:has-text("Require a pull request")').click();
  await page.fill('input[name=requiredApprovals]', '0');
  await page.click('[data-testid=save-rule]');
  const relaxed = await until(async () => (await api('GET', `/repos/${FULL}/branch-protections`)).body[0]?.requirePullRequest === false);
  check('rule edited (pull request no longer required)', relaxed);
  check('direct push accepted after relaxing', git(['push', '-q', 'origin', 'main'], { cwd: clone }).code === 0);
  git(['commit', '-q', '--amend', '-m', 'rewritten'], { cwd: clone });
  const force = git(['push', '--force', 'origin', 'main'], { cwd: clone });
  check('force push still rejected', force.code !== 0 && /force push/i.test(force.out), force.out.trim().split('\n').slice(-2).join(' / '));
  git(['reset', '-q', '--hard', 'origin/main'], { cwd: clone });
  check('fixture: alice removed again', (await api('DELETE', `/repos/${FULL}/collaborators/alice`)).status < 300);

  await page.locator('[data-testid=rule-row] button[aria-label="Delete"]').click();
  await page.click('[data-testid=confirm-button]');
  const none = await until(async () => (await api('GET', `/repos/${FULL}/branch-protections`)).body.length === 0);
  check('rule deleted', none);
  await page.locator('[data-testid=rule-row]').waitFor({ state: 'detached' });
  check('rule row removed from the page', true);
});

/* -------------------------------- webhooks ------------------------------- */
section('webhooks');
await step('webhooks', async () => {
  checkEq('page loads', await s.goto(`${settings}/webhooks`), 200);
  await page.click('[data-testid=add-webhook]');
  await page.fill('input[name=url]', hookUrl);
  await page.fill('input[name=secret]', HOOK_SECRET);
  await page.locator('[role=dialog] label:has-text("issues")').first().click();
  await page.click('[data-testid=save-webhook]');
  await page.locator('[data-testid=webhook-row]').first().waitFor();
  const hooks = (await api('GET', `/repos/${FULL}/webhooks`)).body;
  checkEq('one webhook stored', hooks.length, 1);
  checkEq('webhook events', [...hooks[0].events].sort(), ['issues', 'push']);
  checkEq('secret stored but never returned', [hooks[0].hasSecret, 'secret' in hooks[0]], [true, false]);

  await page.click('[data-testid=test-webhook]');
  const ping = await until(() => received[0], 15000);
  check('receiver got the test delivery', Boolean(ping));
  if (ping) {
    const expected = `sha256=${createHmac('sha256', HOOK_SECRET).update(ping.body).digest('hex')}`;
    checkEq('HMAC-SHA256 signature verifies against the raw body', ping.headers['x-lightgit-signature-256'], expected);
    checkEq('GitHub-compatible signature header matches', ping.headers['x-hub-signature-256'], expected);
    check('delivery id header present', Boolean(ping.headers['x-lightgit-delivery']), JSON.stringify(Object.keys(ping.headers)));
  }
  const row = page.locator('[data-testid=delivery-row]').first();
  await row.waitFor();
  // No manual refresh: the list must pick the result up on its own
  const okRow = await until(async () => (await page.locator('[data-testid=delivery-row][data-status=success]').count()) > 0, 15000);
  check('delivery turns successful without a manual refresh', Boolean(okRow));
  const st = await until(async () => (await page.locator('[data-testid=webhook-status]').getAttribute('data-status')) === 'ok', 10000);
  check('webhook row shows the last delivery as successful', Boolean(st), await page.locator('[data-testid=webhook-status]').getAttribute('data-status'));

  // A real push must produce a signed push event
  const before = received.length;
  writeFileSync(join(clone, 'hook.txt'), 'hook\n');
  git(['add', '.'], { cwd: clone });
  git(['commit', '-qm', 'trigger webhook'], { cwd: clone });
  check('push accepted', git(['push', '-q', 'origin', 'main'], { cwd: clone }).code === 0);
  const push = await until(() => received.slice(before).find((r) => r.headers['x-lightgit-event'] === 'push'), 15000);
  check('push event delivered', Boolean(push), JSON.stringify(received.slice(before).map((r) => r.headers['x-lightgit-event'])));
  if (push) {
    const payload = JSON.parse(push.body);
    checkEq('push payload ref', payload.ref, 'refs/heads/main');
    checkEq('push payload head commit message', payload.head_commit?.message?.trim() ?? payload.commits?.at(-1)?.message?.trim(), 'trigger webhook');
    checkEq('push payload repository', payload.repository?.full_name, FULL);
  }

  // Inspect a delivery and redeliver it
  await page.click('[data-testid=refresh-deliveries]');
  await page.locator('[data-testid=delivery-row] >> text=push').first().waitFor();
  await page.locator('[data-testid=delivery-row]', { hasText: 'push' }).first().locator('button').first().click();
  await page.click('[data-testid=redeliver]');
  const count = received.length;
  const again = await until(() => received.length > count || received.filter((r) => r.headers['x-lightgit-event'] === 'push').length >= 2, 15000);
  check('redelivery reaches the receiver', Boolean(again));
  const detail = await page.locator('[data-testid=delivery-row] pre').first().innerText();
  check('delivery detail shows request headers and body', /x-lightgit-event/i.test(detail) && detail.includes('"ref"'), detail.slice(0, 120));

  // Deactivate through the edit dialog: pushes must stop being delivered
  await page.locator('[data-testid=webhook-row] button:has-text("Edit")').click();
  await page.locator('[role=dialog] label:has-text("Active")').click();
  await page.click('[data-testid=save-webhook]');
  const off = await until(async () => (await api('GET', `/repos/${FULL}/webhooks`)).body[0]?.isActive === false);
  check('webhook deactivated', off);
  checkEq('secret kept when the edit leaves it blank', (await api('GET', `/repos/${FULL}/webhooks`)).body[0]?.hasSecret, true);
  const quiet = received.length;
  writeFileSync(join(clone, 'hook2.txt'), 'hook2\n');
  git(['add', '.'], { cwd: clone });
  git(['commit', '-qm', 'no delivery expected'], { cwd: clone });
  git(['push', '-q', 'origin', 'main'], { cwd: clone });
  await new Promise((r) => setTimeout(r, 3000));
  checkEq('inactive webhook receives nothing', received.length, quiet);

  await page.locator('[data-testid=webhook-row] button[aria-label="Delete"]').click();
  await page.click('[data-testid=confirm-button]');
  check('webhook deleted', await until(async () => (await api('GET', `/repos/${FULL}/webhooks`)).body.length === 0));
});

/* ------------------------------- deploy keys ------------------------------ */
section('deploy keys');
await step('deploy keys', async () => {
  const key = join(scratch, 'deploy');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  const sshUrl = `ssh://git@127.0.0.1:${SSH_PORT}/${FULL}.git`;
  const env = { GIT_SSH_COMMAND: sshCommand(key) };
  check('unknown key is refused before it is added', git(['ls-remote', sshUrl], { env }).code !== 0);

  checkEq('page loads', await s.goto(`${settings}/keys`), 200);
  await page.fill('input[name=title]', 'ci-readonly');
  await page.fill('textarea[name=content]', readFileSync(`${key}.pub`, 'utf8').trim());
  await page.locator('button:has-text("Add deploy key")').click();
  await page.locator('[data-testid=deploy-key]').first().waitFor();
  const text = await page.locator('[data-testid=deploy-key]').innerText();
  check('key listed with SHA256 fingerprint as read-only', text.includes('ci-readonly') && text.includes('SHA256:') && /read-only/i.test(text), text.replace(/\n/g, ' | '));

  const dk = join(scratch, 'dk');
  const cl = git(['clone', '-q', sshUrl, dk], { env });
  check('real ssh clone with the deploy key', cl.code === 0, cl.out.trim());
  writeFileSync(join(dk, 'dk.txt'), 'dk\n');
  git(['add', '.'], { cwd: dk });
  git(['commit', '-qm', 'deploy key commit'], { cwd: dk });
  const pushed = git(['push', 'origin', 'HEAD'], { cwd: dk, env });
  check('read-only deploy key cannot push', pushed.code !== 0, pushed.out.trim().split('\n').pop());
  const used = await until(async () => (await api('GET', `/repos/${FULL}/keys`)).body[0]?.lastUsedAt);
  check('last-used time recorded', Boolean(used));

  await page.locator('[data-testid=deploy-key] button[aria-label="Delete"]').click();
  await page.click('[data-testid=confirm-button]');
  check('key removed', await until(async () => (await api('GET', `/repos/${FULL}/keys`)).body.length === 0));
  check('removed key can no longer read', git(['ls-remote', sshUrl], { env }).code !== 0);

  // Invalid key material must be rejected with a visible error and nothing stored
  s.expectApiFailure(/api 4\d\d POST .*\/keys$/);
  await page.fill('input[name=title]', 'broken');
  await page.fill('textarea[name=content]', 'ssh-ed25519 not-really-a-key-at-all');
  await page.locator('button:has-text("Add deploy key")').click();
  await page.locator('[data-testid=deploy-key]').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 800));
  checkEq('invalid key is not stored', (await api('GET', `/repos/${FULL}/keys`)).body.length, 0);
});

/* --------------------------- actions settings ---------------------------- */
section('actions secrets, variables, runners');
await step('actions settings', async () => {
  checkEq('page loads', await s.goto(`${settings}/actions`), 200);
  check('empty hints shown', (await page.locator('[data-testid=secrets-empty]').count()) === 1 && (await page.locator('[data-testid=variables-empty]').count()) === 1);
  const secretsForm = page.locator('section', { hasText: 'Secrets are encrypted' }).locator('form');
  const varsForm = page.locator('section', { has: page.locator('h2', { hasText: /^Variables$/ }) }).locator('form');
  await secretsForm.locator('input[name=name]').fill('deploy_token');
  await secretsForm.locator('textarea[name=value]').fill('super-secret-value-123');
  await secretsForm.locator('button[type=submit]').click();
  await page.locator('[data-testid=secret-row]').first().waitFor();
  const secrets = (await api('GET', `/repos/${FULL}/actions/secrets`)).body;
  checkEq('secret stored under an upper-cased name', secrets.map((x) => x.name), ['DEPLOY_TOKEN']);
  check('secret value is never returned by the API', !JSON.stringify(secrets).includes('super-secret-value-123'));
  check('secret value is not present in the page', !(await page.content()).includes('super-secret-value-123'));

  await varsForm.locator('input[name=name]').fill('region');
  await varsForm.locator('input[name=value]').fill('eu-west-1');
  await varsForm.locator('button[type=submit]').click();
  await page.locator('[data-testid=variable-row]').first().waitFor();
  checkEq('variable stored and readable', (await api('GET', `/repos/${FULL}/actions/variables`)).body.map((v) => [v.name, v.value]), [['REGION', 'eu-west-1']]);

  await page.locator('button:has-text("Create registration token")').click();
  const cmd = page.locator('text=lightgit-runner register');
  await cmd.waitFor();
  const token = (await cmd.innerText()).split('--token ')[1]?.trim();
  check('registration token shown in a ready-to-run command', Boolean(token) && token.length >= 20 && (await cmd.innerText()).includes(`--url ${BASE}`), await cmd.innerText());

  await page.locator('[data-testid=secret-row] button[aria-label="Delete"]').click();
  await page.click('[data-testid=confirm-button]');
  check('secret deleted', await until(async () => (await api('GET', `/repos/${FULL}/actions/secrets`)).body.length === 0));
});

/* ------------------------------ visibility ------------------------------- */
section('visibility and collaborators');
await step('visibility', async () => {
  check('public repository readable anonymously', git(['ls-remote', anonRemote]).code === 0);
  await s.goto(settings);
  await page.click('[data-testid=toggle-visibility]');
  await page.click('[data-testid=confirm-button]');
  check('repository is now private', await until(async () => (await repoState()).isPrivate === true));
  check('anonymous git access refused', git(['ls-remote', anonRemote]).code !== 0);
  check('other users cannot read it', git(['ls-remote', aliceRemote]).code !== 0);
});

await step('collaborators', async () => {
  checkEq('page loads', await s.goto(`${settings}/collaborators`), 200);
  await page.fill('[data-testid=collaborator-input]', 'alice');
  // Default permission in the form is "write"; pick "read" explicitly
  await page.locator('button:has-text("Write")').first().click();
  await page.locator('[role=option]:has-text("Read")').click();
  await page.click('[data-testid=add-collaborator]');
  await page.locator('[data-testid=collaborator-row]').first().waitFor();
  checkEq('collaborator stored with read permission', (await api('GET', `/repos/${FULL}/collaborators`)).body.map((c) => [c.username, c.permission]), [['alice', 'read']]);

  const ac = join(scratch, 'alice');
  const cl = git(['clone', '-q', aliceRemote, ac]);
  check('read collaborator can clone the private repository', cl.code === 0, cl.out.trim());
  writeFileSync(join(ac, 'alice.txt'), 'alice\n');
  git(['add', '.'], { cwd: ac });
  git(['-c', 'user.name=Alice', '-c', 'user.email=alice@example.com', 'commit', '-qm', 'alice commit'], { cwd: ac });
  check('read collaborator cannot push', git(['push', 'origin', 'HEAD:refs/heads/alice'], { cwd: ac }).code !== 0);

  await page.locator('[data-testid=collaborator-row] button:has-text("Read")').click();
  await page.locator('[role=option]:has-text("Write")').click();
  check('permission raised to write', await until(async () => (await api('GET', `/repos/${FULL}/collaborators`)).body[0]?.permission === 'write'));
  const pw = git(['push', 'origin', 'HEAD:refs/heads/alice'], { cwd: ac });
  check('write collaborator can push', pw.code === 0, pw.out.trim().split('\n').pop());

  await page.click('[data-testid=remove-collaborator]');
  check('collaborator removed', await until(async () => (await api('GET', `/repos/${FULL}/collaborators`)).body.length === 0));
  check('removed collaborator loses access', git(['ls-remote', aliceRemote]).code !== 0);

  s.expectApiFailure(/api 404 PUT .*\/collaborators\/nobody-here/);
  await page.fill('[data-testid=collaborator-input]', 'nobody-here');
  await page.click('[data-testid=add-collaborator]');
  await new Promise((r) => setTimeout(r, 1000));
  checkEq('unknown user is not added', (await api('GET', `/repos/${FULL}/collaborators`)).body.length, 0);
});

/* ------------------------------ danger zone ------------------------------ */
section('danger zone');
await step('archive', async () => {
  await s.goto(settings);
  await page.click('[data-testid=toggle-archive]');
  await page.click('[data-testid=confirm-button]');
  check('repository archived', await until(async () => (await repoState()).isArchived === true));
  git(['fetch', '-q', 'origin'], { cwd: clone });
  git(['reset', '-q', '--hard', 'origin/main'], { cwd: clone });
  writeFileSync(join(clone, 'archived.txt'), 'x\n');
  git(['add', '.'], { cwd: clone });
  git(['commit', '-qm', 'push to archived'], { cwd: clone });
  const p = git(['push', 'origin', 'main'], { cwd: clone });
  check('push to archived repository rejected', p.code !== 0 && /archived/i.test(p.out), p.out.trim().split('\n').pop());
  await s.goto(settings);
  await page.click('[data-testid=toggle-archive]');
  await page.click('[data-testid=confirm-button]');
  check('repository unarchived', await until(async () => (await repoState()).isArchived === false));
  check('push accepted again', git(['push', '-q', 'origin', 'main'], { cwd: clone }).code === 0);
});

await step('rename', async () => {
  await s.goto(settings);
  await page.fill('input[name=name]', `${REPO}-renamed`);
  await page.click('[data-testid=save-general]');
  await page.waitForURL((u) => u.pathname === `/root/${REPO}-renamed/settings`, { timeout: 20000 });
  check('browser follows the rename', true);
  checkEq('repository reachable under the new name', (await api('GET', `/repos/root/${REPO}-renamed`)).status, 200);
  check('git works under the new name', git(['ls-remote', httpRemote(`root/${REPO}-renamed`)]).code === 0);
});

await step('delete', async () => {
  const name = `root/${REPO}-renamed`;
  await s.goto(`/${name}/settings`);
  await page.click('[data-testid=delete-repo]');
  const confirm = page.locator('[data-testid=confirm-button]');
  check('delete stays disabled until the name is typed', await confirm.isDisabled());
  await page.fill('[data-testid=confirm-input]', 'root/wrong-name');
  check('delete stays disabled for a wrong name', await confirm.isDisabled());
  checkEq('repository still exists', (await api('GET', `/repos/${name}`)).status, 200);
  await page.fill('[data-testid=confirm-input]', name);
  await confirm.click();
  await page.waitForURL((u) => u.pathname === '/root', { timeout: 20000 });
  checkEq('repository gone from the API', (await api('GET', `/repos/${name}`)).status, 404);
  check('git remote gone', git(['ls-remote', httpRemote(name)]).code !== 0);
});

section('page health');
const problems = s.takeProblems();
check('no page errors, console errors or unexpected API failures', problems.length === 0, [...new Set(problems)].slice(0, 6).join(' ; '));

await s.shot('settings-final');
await s.close();
receiver.close();
process.exit(summary());
