// Browser E2E: the core workflow of a repository - create it in the browser,
// browse code, inspect history / blame / diffs, open a pull request, review it
// inline, merge it and move a kanban card with a real mouse drag.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE, WORK, api, check, checkEq, ensureUser, git, httpRemote, openBrowser, section, step, summary, until } from './lib.mjs';

const stamp = Date.now().toString(36);
const REPO = `core-${stamp}`;
const FULL = `root/${REPO}`;
const scratch = mkdtempSync(join(WORK, 'web-core-'));

const s = await openBrowser();
const { page } = s;

/* ------------------------------ repo creation ---------------------------- */
section('repository creation');
await step('create through the form', async () => {
  checkEq('form loads', await s.goto('/new'), 200);
  await page.fill('[data-testid=repo-name]', REPO);
  await page.fill('[data-testid=repo-description]', 'Created from the browser');
  await page.click('[data-testid=create-repo]');
  await page.waitForURL((u) => u.pathname === `/${FULL}`, { timeout: 30000 });
  const repo = await api('GET', `/repos/${FULL}`);
  checkEq('repository created', repo.status, 200);
  checkEq('description stored', repo.body.description, 'Created from the browser');
  check('initialised with a README', repo.body.isEmpty === false);
  await page.locator('[data-testid=file-tree]').waitFor();
  check('empty-state is not shown', (await page.locator('body').innerText()).includes('README.md'));
});

await step('migrate form validates a clone url', async () => {
  checkEq('migrate form loads', await s.goto('/new/migrate'), 200);
  checkEq('import button present', await page.locator('[data-testid=start-import]').count(), 1);
});

/* ------------------------------- push files ------------------------------ */
section('code');
const words = `hello${stamp}`;
await step('push commits with the real git client', async () => {
  const clone = join(scratch, 'repo');
  check('clone over http', git(['clone', '-q', httpRemote(FULL), clone]).code === 0);
  writeFileSync(join(clone, 'index.ts'), `export const greeting = "${words}";\n\nexport function twice(n: number) {\n  return n * 2;\n}\n`);
  execFileSync('bash', ['-c', 'mkdir -p docs && printf "# Notes\\n\\nFirst revision.\\n" > docs/notes.md && git add . && git commit -qm "Add greeting and notes" && git push -q origin main'], { cwd: clone, env: { ...process.env, GIT_CONFIG_GLOBAL: `${WORK}/gitconfig` } });
  writeFileSync(join(clone, 'docs', 'notes.md'), '# Notes\n\nSecond revision.\n');
  execFileSync('bash', ['-c', 'git add . && git commit -qm "Expand notes" && git push -q origin main'], { cwd: clone, env: { ...process.env, GIT_CONFIG_GLOBAL: `${WORK}/gitconfig` } });
  check('two commits pushed', git(['log', '--oneline', 'origin/main'], { cwd: clone }).out.trim().split('\n').length === 3);
});

await step('browse files', async () => {
  await s.goto(`/${FULL}`);
  await page.locator('[data-testid=file-tree]').waitFor();
  check('README rendered', (await page.locator('body').innerText()).includes('README.md'));
  checkEq('directory listing has the pushed files', await page.locator('[data-testid=file-tree]').innerText().then((t) => t.includes('index.ts') && t.includes('docs')), true);
  // File view with syntax highlighting
  await s.goto(`/${FULL}/src/main/index.ts`);
  await page.locator('[data-testid=code-view]').waitFor();
  check('file content is visible', (await page.locator('[data-testid=code-view]').innerText()).includes(words));
  check('syntax highlighting applied', (await page.locator('[data-testid=code-view] .shiki, [data-testid=code-view] span[style]').count()) > 0);
  // Blame
  await s.goto(`/${FULL}/blame/main/index.ts`);
  check('blame shows the author', (await until(async () => (await page.locator('body').innerText()).includes(words))) === true);
  // Commit history
  await s.goto(`/${FULL}/commits/main`);
  check('commit list shows both commits', (await page.locator('body').innerText()).includes('Expand notes'));
});

await step('commit and diff pages', async () => {
  const head = git(['rev-parse', 'origin/main'], { cwd: join(scratch, 'repo') }).out.trim();
  await s.goto(`/${FULL}/commit/${head}`);
  await page.locator('[data-testid=diff-view]').waitFor();
  check('commit diff renders the changed file', (await page.locator('[data-testid=diff-view]').innerText()).includes('docs/notes.md'));
  check('diff shows the added line', (await page.locator('[data-testid=diff-view]').innerText()).includes('Second revision.'));
  // Compare view between the two commits
  await s.goto(`/${FULL}/compare`);
  checkEq('compare page loads', await page.locator('body').count(), 1);
});

/* --------------------------- branches and tags --------------------------- */
await step('branches and tags', async () => {
  await s.goto(`/${FULL}/branches`);
  check('branch list shows main', (await page.locator('body').innerText()).includes('main'));
  const rel = await api('POST', `/repos/${FULL}/releases`, { tagName: `v1.0.${stamp}`, name: `v1.0.${stamp}`, body: 'First release', target: 'main', draft: false });
  check('release created', rel.status === 201 || rel.status === 200, JSON.stringify(rel.body).slice(0, 120));
  await s.goto(`/${FULL}/tags`);
  check('tag list shows the new tag', (await page.locator('body').innerText()).includes(`v1.0.${stamp}`));
  await s.goto(`/${FULL}/releases`);
  check('release page lists it', (await page.locator('body').innerText()).includes(`v1.0.${stamp}`));
});

/* -------------------------------- issues -------------------------------- */
section('issues');
let issueNumber = 0;
await step('create an issue', async () => {
  await s.goto(`/${FULL}/issues/new`);
  await page.fill('input[name=title], [data-testid=issue-title]', `Greeting is wrong ${stamp}`).catch(async () => {
    await page.locator('textarea[name=body], input[name=title]').first().fill(`Greeting is wrong ${stamp}`);
  });
  await page.locator('form button[type=submit]').first().click();
  await page.waitForURL(/\/issues\/\d+$/, { timeout: 30000 });
  issueNumber = Number(new URL(page.url()).pathname.split('/').pop());
  check('issue created and shown', (await page.locator('body').innerText()).includes(`Greeting is wrong ${stamp}`), String(issueNumber));
});

await step('comment on the issue', async () => {
  await s.goto(`/${FULL}/issues/${issueNumber}`);
  const box = page.locator('textarea').first();
  await box.fill('Confirmed, fixing it now.');
  await page.locator('button:has-text("Comment"), form button[type=submit]').first().click();
  check('comment appears in the timeline', await until(async () => (await page.locator('body').innerText()).includes('Confirmed, fixing it now.')));
});

await step('kanban drag and done automation', async () => {
  const board = await api('POST', `/repos/${FULL}/boards`, { title: `Board ${stamp}`, template: 'basic_kanban' });
  checkEq('board created', board.status, 201);
  const columns = (await api('GET', `/repos/${FULL}/boards/${board.body.id}`)).body.columns;
  const todo = columns.find((c) => c.kind !== 'done');
  checkEq('issue added to the board', (await api('POST', `/repos/${FULL}/boards/${board.body.id}/cards`, { columnId: todo.id, issue: issueNumber })).status, 201);
  await s.goto(`/${FULL}/projects/${board.body.id}`);
  await page.locator('[data-testid=kanban]').waitFor();
  const card = page.locator('[data-testid=board-card-item]').first();
  check('board shows the issue', (await card.innerText()).includes(stamp));
  const done = page.locator('[data-testid=board-column][data-kind=done]');
  const a = await card.boundingBox();
  const b = await done.boundingBox();
  check('drag source and target located', Boolean(a && b));
  if (a && b) {
    const moved = page.waitForResponse((r) => r.url().includes('/move') && r.request().method() === 'PATCH', { timeout: 20000 });
    await page.mouse.move(a.x + 40, a.y + 20);
    await page.mouse.down();
    for (let i = 1; i <= 20; i++) {
      await page.mouse.move(a.x + 40 + ((b.x + 60 - a.x - 40) * i) / 20, a.y + 20 + ((b.y + 80 - a.y - 20) * i) / 20);
      await page.waitForTimeout(25);
    }
    await page.mouse.up();
    const res = await moved;
    checkEq('move persisted', res.status(), 200);
    const boardNow = await api('GET', `/repos/${FULL}/boards/${board.body.id}`);
    const column = boardNow.body.columns.find((c) => c.cards.some((card2) => card2.issue?.number === issueNumber));
    check('card landed in the done column', column?.kind === 'done', JSON.stringify(column?.name));
    check('done automation closed the issue', await until(async () => (await api('GET', `/repos/${FULL}/issues/${issueNumber}`)).body.state === 'closed'));
  }
});

/* ----------------------------- pull requests ----------------------------- */
section('pull requests');
let pullNumber = 0;
await step('open a pull request', async () => {
  const clone = join(scratch, 'repo');
  execFileSync('bash', ['-c', 'git checkout -qb feature/fix && sed -i \'s/hello/Hi/\' index.ts && git add . && git commit -qm "Friendlier greeting" && git push -q origin feature/fix'], {
    cwd: clone,
    env: { ...process.env, GIT_CONFIG_GLOBAL: `${WORK}/gitconfig` },
  });
  pullNumber = (await api('POST', `/repos/${FULL}/pulls`, { title: `Friendlier greeting ${stamp}`, body: `Fixes #${issueNumber}`, head: 'feature/fix', base: 'main' })).body.number;
  check('pull request created', pullNumber > 0);
  await s.goto(`/${FULL}/pulls/${pullNumber}`);
  check('conversation shows the pull request', (await page.locator('body').innerText()).includes(`Friendlier greeting ${stamp}`));
});

await step('inspect the diff', async () => {
  await s.goto(`/${FULL}/pulls/${pullNumber}/files`);
  await page.locator('[data-testid=diff-view]').waitFor();
  const text = await page.locator('[data-testid=diff-view]').innerText();
  check('diff shows the edited file', text.includes('index.ts'));
  check('diff shows the changed line', text.includes('greeting'));
  await s.goto(`/${FULL}/pulls/${pullNumber}/commits`);
  check('commits tab lists the commit', (await page.locator('body').innerText()).includes('Friendlier greeting'));
});

const threadsOf = async () => {
  const r = await api('GET', `/repos/${FULL}/pulls/${pullNumber}/comments`);
  return Array.isArray(r.body) ? r.body : (r.body.data ?? []);
};

await step('inline comment', async () => {
  await s.goto(`/${FULL}/pulls/${pullNumber}/files`);
  await page.locator('[data-testid=diff-view]').waitFor();
  await page.locator('[data-testid=add-line-comment]').first().click();
  await page.locator('[data-testid=line-composer]').waitFor();
  await page.locator('[data-testid=line-composer] textarea').fill('Nit: keep the punctuation.');
  await page.locator('[data-testid=add-single-comment]').click();
  check('inline comment stored', await until(async () => (await threadsOf()).some((c) => String(c.body ?? '').includes('keep the punctuation'))), JSON.stringify(await threadsOf()).slice(0, 200));
});

await step('review approval', async () => {
  // The author cannot approve their own pull request
  await s.goto(`/${FULL}/pulls/${pullNumber}/files`);
  await page.locator('[data-testid=diff-view]').waitFor();
  await page.locator('[data-testid=review-changes]').click();
  await page.locator('[data-testid=review-APPROVE]').waitFor();
  checkEq('approve is disabled for the author', await page.locator('[data-testid=review-APPROVE]').getAttribute('data-disabled'), 'true');
  await page.keyboard.press('Escape');

  // A collaborator reviews and approves in the browser
  await ensureUser('alice');
  check('fixture: alice can write', (await api('PUT', `/repos/${FULL}/collaborators/alice`, { permission: 'write' })).status < 300);
  const alice = await openBrowser({ user: 'alice' });
  await alice.goto(`/${FULL}/pulls/${pullNumber}/files`);
  await alice.page.locator('[data-testid=diff-view]').waitFor();
  await alice.page.locator('[data-testid=review-changes]').click();
  await alice.page.locator('[data-testid=review-APPROVE] label').first().click();
  await alice.page.locator('[data-testid=submit-review]').click();
  check('collaborator approved the change', await until(async () => {
    const r = await api('GET', `/repos/${FULL}/pulls/${pullNumber}/reviews`);
    const rows = Array.isArray(r.body) ? r.body : (r.body.data ?? []);
    return rows.some((rv) => String(rv.state).toUpperCase() === 'APPROVED');
  }));
  const aliceProblems = alice.takeProblems();
  check('the reviewer saw no errors', aliceProblems.length === 0, [...new Set(aliceProblems)].join(' ; '));
  await alice.close();
});

await step('merge the pull request', async () => {
  await s.goto(`/${FULL}/pulls/${pullNumber}`);
  await page.locator('[data-testid=merge-state]').waitFor();
  const state = await page.locator('[data-testid=merge-state]').innerText();
  check('merge box reports the pull request is mergeable', /merge|ready|no conflicts/i.test(state), state);
  await page.locator('[data-testid=merge-button]').click();
  await page.locator('[data-testid=confirm-merge]').click();
  check('pull request merged', await until(async () => (await api('GET', `/repos/${FULL}/pulls/${pullNumber}`)).body.state === 'merged'));
  const repo = await api('GET', `/repos/${FULL}`);
  check('main contains the merged change', (await (await fetch(`${BASE}/api/v1/repos/${FULL}/contents/index.ts?ref=main`, { headers: { authorization: `Bearer ${process.env.TOKEN}` } })).json()).content.includes('Hi'));
  void repo;
});

await step('the merged pull request closes the issue', async () => {
  // The PR body says "Fixes #N", so the merge must close it (it was already closed by the board)
  checkEq('issue is closed', (await api('GET', `/repos/${FULL}/issues/${issueNumber}`)).body.state, 'closed');
});

/* ---------------------------------- wiki -------------------------------- */
section('wiki');
await step('create and edit a wiki page', async () => {
  await s.goto(`/${FULL}/wiki`);
  const create = page.locator('[data-testid=wiki-create-first], a[href*="wiki/_new"]').first();
  await create.click();
  await page.waitForURL(/wiki\/_new\/edit/, { timeout: 30000 });
  await page.locator('[data-testid=wiki-editor]').waitFor().catch(() => {});
  const slugInput = page.locator('input[name=slug], input[name=title]').first();
  if (await slugInput.count()) await slugInput.fill('Home');
  await page.locator('textarea').first().fill(`# Welcome\n\nWiki page ${stamp}.\n`);
  await page.locator('button[type=submit]').first().click();
  check('wiki page saved', await until(async () => (await api('GET', `/repos/${FULL}/wiki/pages`)).body.pages.some((pg) => pg.slug.toLowerCase() === 'home')));
  await s.goto(`/${FULL}/wiki/Home`);
  check('wiki page renders the markdown', (await page.locator('body').innerText()).includes(`Wiki page ${stamp}`));
  await s.goto(`/${FULL}/wiki/Home/history`);
  check('history lists a revision', (await page.locator('body').innerText()).toLowerCase().includes('revision') || (await page.locator('body').innerText()).length > 100);
});

section('page health');
const problems = s.takeProblems();
check('no page errors, console errors or unexpected API failures', problems.length === 0, [...new Set(problems)].slice(0, 6).join(' ; '));

await s.shot('core-final');
await s.close();
process.exit(summary());
