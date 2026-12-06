#!/usr/bin/env node
/**
 * LightGit server-side git hook.
 *
 * Installed into every bare repository as hooks/{pre-receive,update,post-receive}.
 * Forwards the ref updates to the LightGit API (internal endpoint) and relays
 * the decision and messages back to the pushing client.
 *
 * Environment (set by LightGit when spawning git-receive-pack):
 *   LIGHTGIT_INTERNAL_URL    base URL of the API, e.g. http://127.0.0.1:3000
 *   LIGHTGIT_INTERNAL_TOKEN  shared secret for the internal API
 *   LIGHTGIT_PUSH_CTX        JSON push context (repo id, pusher, protocol, ip)
 *
 * Pushes that do not originate from LightGit (no context) are rejected so a
 * repository on disk cannot be modified behind the platform's back.
 * Dependency-free on purpose: it runs for every push.
 */
const hook = process.argv[2];
const url = process.env.LIGHTGIT_INTERNAL_URL;
const token = process.env.LIGHTGIT_INTERNAL_TOKEN;
const ctx = process.env.LIGHTGIT_PUSH_CTX;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

if (hook === 'update') {
  // Per-ref checks are done in pre-receive (atomic for the whole push)
  process.exit(0);
}

if (!url || !token || !ctx) {
  if (hook === 'post-receive') process.exit(0);
  fail('LightGit: direct pushes to the repository on disk are not allowed');
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const input = await readStdin();
  const updates = input
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [oldSha, newSha, ref] = l.split(' ');
      return { oldSha, newSha, ref };
    });

  const pushOptions = [];
  const count = Number(process.env.GIT_PUSH_OPTION_COUNT || 0);
  for (let i = 0; i < count; i += 1) pushOptions.push(process.env[`GIT_PUSH_OPTION_${i}`] || '');

  let res;
  try {
    res = await fetch(`${url}/internal/hooks/${hook}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        context: JSON.parse(ctx),
        updates,
        pushOptions,
        // Objects of a push in progress live in quarantine until pre-receive succeeds
        quarantine: {
          objectDirectory: process.env.GIT_OBJECT_DIRECTORY || null,
          alternateObjectDirectories: process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES || null,
        },
      }),
      signal: AbortSignal.timeout(hook === 'pre-receive' ? 120_000 : 30_000),
    });
  } catch (err) {
    if (hook === 'post-receive') {
      process.stderr.write(`LightGit: post-receive notification failed: ${err.message}\n`);
      process.exit(0);
    }
    fail(`LightGit: cannot reach the server to validate this push (${err.message})`);
  }

  let body = {};
  try {
    body = await res.json();
  } catch {
    /* non-JSON response */
  }
  for (const line of body.messages || []) process.stderr.write(`${line}\n`);
  if (!res.ok || body.allow === false) {
    if (hook === 'post-receive') process.exit(0);
    fail(body.error || `LightGit: push rejected (HTTP ${res.status})`);
  }
  process.exit(0);
}

main().catch((err) => fail(`LightGit: hook error: ${err.message}`));
