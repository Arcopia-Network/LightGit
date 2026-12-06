// Shared helpers for the browser end-to-end suites.
//
// Environment (exported by scripts/e2e/lib.sh + web-lib.sh):
//   BASE   public URL of the API process (which proxies the web app)
//   TOKEN  admin personal access token
//   WORK   scratch directory of the running test instance
//   SSH_PORT, E2E_SHOTS (screenshot directory, optional)
import { chromium } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';

export const BASE = process.env.BASE;
export const TOKEN = process.env.TOKEN;
export const WORK = process.env.WORK;
export const SSH_PORT = process.env.SSH_PORT ?? String(Number(new URL(BASE).port) + 1);
export const PASSWORD = 'Passw0rd!123';
const SHOTS = process.env.E2E_SHOTS ?? `${WORK ?? '/tmp/lightgit-shots'}/shots`;

if (!BASE) {
  console.error('BASE must be set');
  process.exit(2);
}

let passed = 0;
let failed = 0;
const failures = [];

export function section(name) {
  console.log(`\n== ${name}`);
}

export function check(name, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`  ok    ${name}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? `  (${String(detail).slice(0, 400)})` : ''}`);
  }
  return Boolean(ok);
}

export function checkEq(name, actual, expected) {
  return check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

/** Runs a step; a thrown error (e.g. a selector timeout) becomes one failed check instead of aborting the suite. */
export async function step(name, fn) {
  try {
    await fn();
  } catch (err) {
    check(name, false, err instanceof Error ? err.message.split('\n')[0] : String(err));
  }
}

export function summary() {
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) console.log(`failed: ${failures.join(' | ')}`);
  return failed ? 1 : 0;
}

/** JSON API call with a personal access token. Returns { status, body, headers }. */
export async function api(method, path, body, token = TOKEN) {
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
    /* keep raw text */
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

/** Creates a user through the admin API (idempotent). */
export async function ensureUser(username) {
  const r = await api('POST', '/admin/users', { username, email: `${username}@example.com`, password: PASSWORD, mustChangePwd: false });
  return r.status === 201 || r.status === 409 || r.status === 422;
}

/**
 * Signs in as the user and creates a personal access token (git over HTTP does
 * not accept account passwords unless security.allow_password_over_http is on).
 */
export async function userToken(username, scopes = ['repo:read', 'repo:write', 'repo:admin', 'user:read', 'user:write', 'issue:write', 'pull:write', 'package:write']) {
  const headers = { 'content-type': 'application/json', origin: BASE };
  const login = await fetch(`${BASE}/api/v1/auth/login`, { method: 'POST', headers, body: JSON.stringify({ username, password: PASSWORD }) });
  if (!login.ok) throw new Error(`login as ${username} failed: ${login.status}`);
  const cookie = login.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  const res = await fetch(`${BASE}/api/v1/user/tokens`, { method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify({ name: `e2e-${Date.now().toString(36)}`, scopes }) });
  if (!res.ok) throw new Error(`token for ${username} failed: ${res.status} ${await res.text()}`);
  return (await res.json()).token;
}

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: `${WORK}/gitconfig`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '/bin/false',
  SSH_ASKPASS: '/bin/false',
  SSH_ASKPASS_REQUIRE: 'never',
  GCM_INTERACTIVE: 'never',
};

/** Runs the real git CLI. Returns { code, out } and never throws. */
export function git(args, opts = {}) {
  try {
    const out = execFileSync('git', args, { env: { ...GIT_ENV, ...(opts.env ?? {}) }, cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 60000 });
    return { code: 0, out };
  } catch (err) {
    return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

export function sshCommand(keyFile) {
  return `ssh -i ${keyFile} -p ${SSH_PORT} -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR`;
}

/** Git remote URL with the admin token embedded. */
export function httpRemote(fullName, token = TOKEN, user = 'root') {
  const u = new URL(BASE);
  return `${u.protocol}//${user}:${token}@${u.host}/${fullName}.git`;
}

/**
 * Opens a browser session. Page errors, console errors and failed API calls
 * are collected in `problems`; call `takeProblems()` to read and reset them.
 */
export async function openBrowser({ user = 'root', theme = 'light', login = true } = {}) {
  mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: theme });
  const page = await context.newPage();
  page.setDefaultTimeout(Number(process.env.E2E_TIMEOUT ?? 20000));
  let problems = [];
  const ignored = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message.split('\n')[0]}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    // The browser logs every non-2xx response; those are tracked precisely below
    if (/Failed to load resource/.test(text)) return;
    problems.push(`console: ${text.split('\n')[0].slice(0, 240)}`);
  });
  page.on('response', (r) => {
    const u = new URL(r.url());
    if (!u.pathname.startsWith('/api/') || r.status() < 400) return;
    const entry = `api ${r.status()} ${r.request().method()} ${u.pathname}`;
    if (ignored.some((re) => re.test(entry))) return;
    problems.push(entry);
  });
  const session = {
    browser,
    context,
    page,
    /** Marks API failures matching the pattern as expected (e.g. a deliberate 409). */
    expectApiFailure: (re) => ignored.push(re),
    takeProblems: () => {
      const p = problems;
      problems = [];
      return p;
    },
    shot: (name) => page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }).catch(() => {}),
    goto: async (path) => {
      const res = await page.goto(`${BASE}${path}`, { waitUntil: 'load', timeout: 120000 });
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
      return res?.status() ?? 0;
    },
    close: () => browser.close(),
  };
  if (login) {
    await page.goto(`${BASE}/login`, { waitUntil: 'load', timeout: 120000 });
    await page.fill('input[name=username]', user);
    await page.fill('input[name=password]', PASSWORD);
    await page.click('[data-testid=login-submit]');
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 60000 });
  }
  return session;
}

/** Waits until fn() returns a truthy value or the timeout elapses; returns the last value. */
export async function until(fn, timeoutMs = 15000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await fn();
    if (last || Date.now() > deadline) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
