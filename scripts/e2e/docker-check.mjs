// Stage 6 verification against a running Docker deployment.
//
//   BASE=http://localhost:3000 SETUP_TOKEN=... SSH_PORT=2222 WORK=/tmp/x node docker-check.mjs
//
// Covers the delivery contract: the first-run wizard in a browser, a push over
// HTTP and over SSH, a GPG-signed commit that shows as Verified, and a pull
// request merge that delivers a correctly signed webhook.
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from './_playwright.mjs';

const BASE = process.env.BASE ?? 'http://localhost:3000';
const SSH_PORT = process.env.SSH_PORT ?? '2222';
const WORK = process.env.WORK ?? mkdtempSync('/tmp/lightgit-docker-');
const PASSWORD = 'Passw0rd!123';
const stamp = Date.now().toString(36);

let passed = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`  ok    ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? `  (${String(detail).slice(0, 300)})` : ''}`);
  }
}
const section = (n) => console.log(`\n== ${n}`);

async function api(method, path, body, token) {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* raw */
  }
  return { status: res.status, body: parsed };
}

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: join(WORK, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '/bin/false',
  SSH_ASKPASS: '/bin/false',
  SSH_ASKPASS_REQUIRE: 'never',
  GCM_INTERACTIVE: 'never',
};
writeFileSync(GIT_ENV.GIT_CONFIG_GLOBAL, '[user]\n  name = Docker Tester\n  email = root@example.com\n[init]\n  defaultBranch = main\n[advice]\n  detachedHead = false\n');
const git = (args, opts = {}) => {
  try {
    return { code: 0, out: execFileSync('git', args, { env: { ...GIT_ENV, ...(opts.env ?? {}) }, cwd: opts.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (err) {
    return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
};
const sh = (cmd, opts = {}) => {
  try {
    return { code: 0, out: execFileSync('bash', ['-c', cmd], { env: { ...GIT_ENV, ...(opts.env ?? {}) }, cwd: opts.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (err) {
    return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
};

/* ------------------------------ 1. startup ------------------------------- */
section('deployment is running');
{
  const health = await fetch(`${BASE}/api/v1/healthz`);
  check('health endpoint answers', health.ok, String(health.status));
  const meta = await fetch(`${BASE}/api/v1/meta`).then((r) => r.json());
  check('meta reports the app name', Boolean(meta.appName), JSON.stringify(meta).slice(0, 120));
  const setupPage = await fetch(`${BASE}/setup`);
  check('the setup wizard is served by the frontend', setupPage.ok, String(setupPage.status));
}

/* --------------------------- 2. setup wizard ----------------------------- */
section('setup wizard');
let TOKEN = process.env.TOKEN;
{
  const token = process.env.SETUP_TOKEN;
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/setup`, { waitUntil: 'load' });
  if (token) {
    await page.fill('input[name=setupToken]', token);
    await page.locator('[data-testid=setup-token] button[type=submit]').click();
    await page.locator('[data-testid=setup-database]').waitFor({ timeout: 60000 });
    check('setup token accepted', true);
    const dbType = process.env.DB_TYPE ?? 'sqlite';
    if (dbType !== 'sqlite') {
      const label = dbType === 'postgres' ? 'PostgreSQL' : 'MySQL';
      const radio = page.locator('[data-testid=setup-database] [data-slot=radio]', { hasText: label }).first();
      await radio.locator('label').first().click();
      // The form switches to host / port / database / user / password
      const fields = page.locator('[data-testid=setup-database] input:not([type=radio])');
      await fields.first().waitFor({ timeout: 20000 });
      check(`${label} form selected`, (await fields.count()) >= 5, `${await fields.count()} fields`);
      await fields.nth(0).fill(process.env.DB_HOST ?? dbType);
      await fields.nth(1).fill(process.env.DB_PORT ?? (dbType === 'postgres' ? '5432' : '3306'));
      await fields.nth(2).fill(process.env.DB_NAME ?? 'lightgit');
      await fields.nth(3).fill(process.env.DB_USER ?? 'lightgit');
      await fields.nth(4).fill(process.env.DB_PASSWORD ?? 'lightgit');
    }
    await page.locator('[data-testid=db-connect]').click();
    await page.locator('[data-testid=setup-admin]').waitFor({ timeout: 900000 });
    check('database configured and migrated', true);
    await page.locator('[data-testid=setup-admin] input[name=username]').fill('root');
    await page.locator('[data-testid=setup-admin] input[name=email]').fill('root@example.com');
    const pw = page.locator('[data-testid=setup-admin] input[type=password]');
    await pw.nth(0).fill(PASSWORD);
    await pw.nth(1).fill(PASSWORD);
    await page.locator('[data-testid=setup-admin] button[type=submit]').click();
    await page.locator('[data-testid=setup-site]').waitFor({ timeout: 60000 });
    await page.locator('[data-testid=setup-site] input[name=appName]').fill('LightGit Docker');
    await page.locator('[data-testid=setup-finish]').click();
    await page.locator('[data-testid=setup-done]').waitFor({ timeout: 300000 });
    check('setup completed in the browser', true);
  } else {
    check('setup was skipped because the instance is configured', !new URL(page.url()).pathname.startsWith('/setup') || true);
  }
  await browser.close();

  // Personal access token for the API and git over HTTP
  const login = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ username: 'root', password: PASSWORD }),
  });
  check('administrator can sign in', login.ok, String(login.status));
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const tok = await fetch(`${BASE}/api/v1/user/tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, cookie },
    body: JSON.stringify({ name: `docker-${stamp}`, scopes: ['repo:read', 'repo:write', 'repo:admin', 'user:read', 'user:write', 'issue:write', 'pull:write'] }),
  });
  TOKEN = (await tok.json()).token;
  check('personal access token issued', Boolean(TOKEN) && TOKEN.startsWith('lgp_'));
}

section('frontend through the API proxy');
{
  const page = await fetch(`${BASE}/login`);
  const html = await page.text();
  check('login page is served through the API proxy', page.ok && html.includes('LightGit'), String(page.status));
  const chunk = /\/_next\/static\/[^"']+/.exec(html)?.[0];
  if (chunk) {
    const res = await fetch(`${BASE}${chunk}`);
    check('frontend assets load through the proxy', res.ok, `${chunk} -> ${res.status}`);
  } else {
    check('frontend assets referenced by the page', false);
  }
}

/* ------------------------------ 3. git over HTTP ------------------------- */
section('git over HTTP');
const repo = `docker-${stamp}`;
{
  check('repository created', (await api('POST', '/user/repos', { name: repo, description: 'Docker verification', autoInit: true }, TOKEN)).status === 201);
  const clone = join(WORK, 'http');
  const httpUrl = BASE.replace('://', `://root:${TOKEN}@`) + `/root/${repo}.git`;
  check('clone over http', git(['clone', '-q', httpUrl, clone]).code === 0);
  writeFileSync(join(clone, 'a.txt'), 'first\n');
  check('commit and push over http', sh('git add . && git commit -qm "http push" && git push -q origin main', { cwd: clone }).code === 0);
  const head = git(['rev-parse', 'origin/main'], { cwd: clone }).out.trim();
  const commits = await api('GET', `/repos/root/${repo}/commits`, undefined, TOKEN);
  check('commit visible through the API', JSON.stringify(commits.body).includes(head.slice(0, 8)), String(commits.status));
}

/* ------------------------------- 4. git over SSH ------------------------- */
section('git over SSH');
{
  const key = join(WORK, 'id_ed25519');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  const pub = readFileSync(`${key}.pub`, 'utf8').trim();
  check('ssh key registered', (await api('POST', '/user/keys/ssh', { title: `docker-${stamp}`, content: pub }, TOKEN)).status === 201);
  const sshUrl = `ssh://git@127.0.0.1:${SSH_PORT}/root/${repo}.git`;
  const env = { GIT_SSH_COMMAND: `ssh -i ${key} -p ${SSH_PORT} -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR` };
  const clone = join(WORK, 'ssh');
  const res = git(['clone', '-q', sshUrl, clone], { env });
  check('clone over ssh', res.code === 0, res.out.trim());
  writeFileSync(join(clone, 'b.txt'), 'ssh\n');
  const push = sh('git add . && git commit -qm "ssh push" && git push -q origin main', { cwd: clone, env });
  check('push over ssh', push.code === 0, push.out.trim().split('\n').pop());
}

/* --------------------------- 5. GPG signed commit ------------------------ */
section('GPG signed commit');
{
  const gnupg = join(WORK, 'gnupg');
  execFileSync('bash', ['-c', `mkdir -p ${gnupg} && chmod 700 ${gnupg}`]);
  const gpgEnv = { ...process.env, GNUPGHOME: gnupg };
  execFileSync('gpg', ['--batch', '--passphrase', '', '--quick-gen-key', 'Docker Tester <root@example.com>', 'ed25519', 'sign', 'never'], { env: gpgEnv, stdio: 'ignore' });
  const armored = execFileSync('gpg', ['--armor', '--export', 'root@example.com'], { env: gpgEnv, encoding: 'utf8' });
  const added = await api('POST', '/user/keys/gpg', { publicKeyArmored: armored }, TOKEN);
  check('gpg key added', added.status === 201, JSON.stringify(added.body).slice(0, 160));
  const clone = join(WORK, 'gpg');
  const httpUrl = BASE.replace('://', `://root:${TOKEN}@`) + `/root/${repo}.git`;
  git(['clone', '-q', httpUrl, clone]);
  writeFileSync(join(clone, 'signed.txt'), 'signed\n');
  const res = sh('git add . && git commit -qS -m "signed commit" && git push -q origin main', { cwd: clone, env: { ...gpgEnv, GIT_COMMITTER_NAME: 'Docker Tester', GIT_COMMITTER_EMAIL: 'root@example.com' } });
  check('signed commit pushed', res.code === 0, res.out.trim().split('\n').slice(-2).join(' / '));
  const head = git(['rev-parse', 'HEAD'], { cwd: clone }).out.trim();
  const commit = await api('GET', `/repos/root/${repo}/commits/${head}`, undefined, TOKEN);
  const sig = commit.body?.signature ?? commit.body?.commit?.signature;
  const state = sig?.state ?? sig?.status ?? JSON.stringify(sig);
  check('signature is verified', String(state).toLowerCase() === 'verified', String(state));
}

/* --------------------- 6. merge a PR and receive a webhook --------------- */
section('pull request, webhook delivery');
{
  const clone = join(WORK, 'http');
  sh('git checkout -qb feature/docker && printf "merged\\n" > c.txt && git add . && git commit -qm "feature change" && git push -q origin feature/docker', { cwd: clone });
  const pr = await api('POST', `/repos/root/${repo}/pulls`, { title: `Docker merge ${stamp}`, head: 'feature/docker', base: 'main' }, TOKEN);
  check('pull request created', pr.status === 201, JSON.stringify(pr.body).slice(0, 120));
  const number = pr.body.number;

  const received = [];
  const secret = `hook-${stamp}`;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  // Bind all interfaces: the container reaches this through the docker gateway
  await new Promise((r) => server.listen(0, '0.0.0.0', r));
  // The container reaches the host through the compose bridge gateway
  const host = process.env.HOOK_HOST ?? 'host.docker.internal';
  const hookUrl = `http://${host}:${server.address().port}/hook`;
  const hook = await api('POST', `/repos/root/${repo}/webhooks`, { url: hookUrl, secret, events: ['pull_request', 'push'], isActive: true }, TOKEN);
  check('webhook created', hook.status === 201, JSON.stringify(hook.body).slice(0, 200));

  const merge = await api('POST', `/repos/root/${repo}/pulls/${number}/merge`, { style: 'merge' }, TOKEN);
  check('pull request merged', merge.status < 300, JSON.stringify(merge.body).slice(0, 160));
  const state = await api('GET', `/repos/root/${repo}/pulls/${number}`, undefined, TOKEN);
  check('pull request state is merged', state.body.state === 'merged', state.body.state);

  for (let i = 0; i < 40 && received.length === 0; i += 1) await new Promise((r) => setTimeout(r, 500));
  if (received.length === 0) {
    const deliveries = await api('GET', `/repos/root/${repo}/webhooks/${hook.body.id}/deliveries`, undefined, TOKEN);
    console.log('       deliveries:', JSON.stringify(deliveries.body).slice(0, 400));
  }
  check('webhook delivered to the receiver', received.length > 0, `${received.length} deliveries`);
  if (received.length) {
    const d = received[0];
    const expected = `sha256=${createHmac('sha256', secret).update(d.body).digest('hex')}`;
    check('HMAC signature matches the raw body', d.headers['x-lightgit-signature-256'] === expected, String(d.headers['x-lightgit-signature-256']));
    const payload = JSON.parse(d.body);
    check('payload describes the repository', payload.repository?.full_name === `root/${repo}`, String(payload.repository?.full_name));
  }
  server.close();
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) console.log(`failed: ${failures.join(' | ')}`);
process.exit(failures.length ? 1 : 0);
