import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { GitRunner, RepoStorage, ZERO_SHA, assertRev, renderLicense, parseReceiveCommands, pktLine, FLUSH_PKT } from '../src/index.js';

const limits = { maxFiles: 100, maxLines: 10000, maxLineChars: 500 };
const author = { name: 'Alice', email: 'alice@example.com', timestamp: 1_700_000_000 };

let tmp: string;
let storage: RepoStorage;

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'gitcore-'));
  // Fixture hook: accepts every push (the real hook is tested in the API e2e suite)
  writeFileSync(path.join(tmp, 'hook.mjs'), 'process.exit(0);\n');
  storage = new RepoStorage({
    git: new GitRunner(),
    repoRoot: path.join(tmp, 'repos'),
    wikiRoot: path.join(tmp, 'wikis'),
    hooks: { nodeBin: process.execPath, hookScript: path.join(tmp, 'hook.mjs') },
  });
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('RepoStorage + Repo', () => {
  it('initialises a bare repo and commits files without a worktree', async () => {
    const repo = await storage.init('alice/demo.git', 'main');
    expect(await repo.isEmpty()).toBe(true);
    expect(await repo.headBranch()).toBe('main');

    const c1 = await repo.commitChanges({
      branch: 'main',
      parent: null,
      message: 'Initial commit',
      author,
      changes: [
        { action: 'upsert', path: 'README.md', content: Buffer.from('# Demo\n\nhello\n') },
        { action: 'upsert', path: 'src/a b.txt', content: Buffer.from('line1\nline2\nline3\n') },
        { action: 'upsert', path: 'LICENSE', content: Buffer.from(renderLicense('MIT', 'Alice', 2024)!) },
      ],
    });
    expect(c1).toMatch(/^[0-9a-f]{40}$/);
    expect(await repo.isEmpty()).toBe(false);

    const tree = await repo.tree('main');
    expect(tree.map((e) => `${e.type}:${e.name}`)).toEqual(['dir:src', 'file:LICENSE', 'file:README.md']);
    const sub = await repo.tree('main', 'src');
    expect(sub[0]?.path).toBe('src/a b.txt');

    const entry = await repo.entry('main', 'src/a b.txt');
    expect(entry?.size).toBe(18);
    expect((await repo.blob(entry!.sha)).toString()).toBe('line1\nline2\nline3\n');
    expect((await repo.blob((await repo.entry('main', 'LICENSE'))!.sha)).toString()).toContain('Copyright (c) 2024 Alice');

    // second commit: modify + delete + add
    const c2 = await repo.commitChanges({
      branch: 'main',
      parent: c1,
      message: 'Update files\n\nLonger body',
      author,
      changes: [
        { action: 'upsert', path: 'src/a b.txt', content: Buffer.from('line1\nCHANGED\nline3\nline4\n') },
        { action: 'delete', path: 'LICENSE' },
        { action: 'move', from: 'README.md', path: 'docs/README.md' },
      ],
    });

    const log = await repo.log({ rev: 'main', limit: 10 });
    expect(log.map((c) => c.title)).toEqual(['Update files', 'Initial commit']);
    expect(log[0]?.body).toBe('Longer body');
    expect(await repo.countCommits('main')).toBe(2);

    const diff = await repo.commitDiff(c2, limits);
    const byPath = Object.fromEntries(diff.files.map((f) => [f.newPath, f]));
    expect(byPath['src/a b.txt']?.status).toBe('modified');
    expect(byPath['src/a b.txt']?.additions).toBe(2);
    expect(byPath['src/a b.txt']?.deletions).toBe(1);
    expect(byPath['LICENSE']?.status).toBe('deleted');
    expect(byPath['docs/README.md']?.status).toBe('renamed');
    expect(byPath['docs/README.md']?.oldPath).toBe('README.md');

    const rootDiff = await repo.commitDiff(c1, limits);
    expect(rootDiff.files.every((f) => f.status === 'added')).toBe(true);

    const blame = await repo.blame('main', 'src/a b.txt');
    expect(blame.flatMap((r) => r.lines).length).toBe(4);
    expect(blame.find((r) => r.lines.some((l) => l.content === 'line1'))?.sha).toBe(c1);
    expect(blame.find((r) => r.lines.some((l) => l.content === 'CHANGED'))?.sha).toBe(c2);

    // optimistic locking: stale parent is rejected
    await expect(
      repo.commitChanges({ branch: 'main', parent: c1, message: 'stale', author, changes: [{ action: 'upsert', path: 'x', content: Buffer.from('x') }] }),
    ).rejects.toThrow();

    // nothing-to-commit is rejected
    await expect(
      repo.commitChanges({ branch: 'main', parent: c2, message: 'noop', author, changes: [{ action: 'upsert', path: 'src/a b.txt', content: Buffer.from('line1\nCHANGED\nline3\nline4\n') }] }),
    ).rejects.toThrow(/nothing to commit/);
  });

  it('handles branches, tags, merge-tree and ahead/behind', async () => {
    const repo = storage.open('alice/demo.git');
    const main = (await repo.resolve('main'))!;
    await repo.createBranch('feature', main);
    const f1 = await repo.commitChanges({ branch: 'feature', parent: main, message: 'feature work', author, changes: [{ action: 'upsert', path: 'feature.txt', content: Buffer.from('f\n') }] });
    const branches = await repo.branches('main');
    const feature = branches.find((b) => b.name === 'feature')!;
    expect(feature.ahead).toBe(1);
    expect(feature.behind).toBe(0);

    const clean = await repo.mergeTree(main, f1);
    expect(clean.clean).toBe(true);

    // conflicting change on main
    const m2 = await repo.commitChanges({ branch: 'main', parent: main, message: 'main edit', author, changes: [{ action: 'upsert', path: 'feature.txt', content: Buffer.from('main\n') }] });
    const conflict = await repo.mergeTree(m2, f1);
    expect(conflict.clean).toBe(false);
    expect(conflict.conflicts).toContain('feature.txt');

    await repo.createTag('v1.0.0', m2, { message: 'Release 1.0', tagger: author });
    await repo.createTag('light', main);
    const tags = await repo.tags();
    const v1 = tags.find((t) => t.name === 'v1.0.0')!;
    expect(v1.annotated).toBe(true);
    expect(v1.commitSha).toBe(m2);
    expect(v1.message).toBe('Release 1.0');
    expect(tags.find((t) => t.name === 'light')?.annotated).toBe(false);

    const between = await repo.commitsBetween(main, f1);
    expect(between.map((c) => c.title)).toEqual(['feature work']);
    expect(await repo.isAncestor(main, f1)).toBe(true);
    expect(await repo.sizeBytes()).toBeGreaterThan(0);
  });

  it('forks locally, moves and removes repos', async () => {
    const fork = await storage.cloneLocal('alice/demo.git', 'bob/demo.git', { defaultBranch: 'main' });
    expect((await fork.branches('main')).map((b) => b.name).sort()).toEqual(['feature', 'main']);
    await storage.move('bob/demo.git', 'bob/renamed.git');
    expect(await storage.exists(storage.pathOf('bob/renamed.git'))).toBe(true);
    expect(await storage.exists(storage.pathOf('bob/demo.git'))).toBe(false);
    await storage.remove('bob/renamed.git');
    expect(await storage.exists(storage.pathOf('bob/renamed.git'))).toBe(false);
  });

  it('parses GPG-signed commits created by the git CLI', async () => {
    const gnupg = path.join(tmp, 'gnupg');
    execFileSync('mkdir', ['-p', '-m', '700', gnupg]);
    // Isolate the client git from the developer's global config (signing key, hooks, ...)
    const env = { ...process.env, GNUPGHOME: gnupg, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    execFileSync('gpg', ['--batch', '--passphrase', '', '--quick-gen-key', 'Signer <signer@example.com>', 'ed25519', 'sign', '1d'], { env, stdio: 'ignore' });
    const work = path.join(tmp, 'work');
    execFileSync('git', ['clone', '-q', storage.pathOf('alice/demo.git'), work], { env });
    writeFileSync(path.join(work, 'signed.txt'), 'signed\n');
    const g = (...a: string[]) => execFileSync('git', ['-C', work, '-c', 'user.name=Signer', '-c', 'user.email=signer@example.com', ...a], { env });
    g('add', '.');
    g('commit', '-q', '-S', '-m', 'signed commit');
    const sha = g('rev-parse', 'HEAD').toString().trim();
    g('push', '-q', 'origin', 'HEAD:refs/heads/signed');
    const repo = storage.open('alice/demo.git');
    const c = await repo.commit(sha);
    expect(c?.signature).toContain('-----BEGIN PGP SIGNATURE-----');
    expect(c?.signedPayload).not.toContain('gpgsig');
    // the payload must be exactly what was signed: gpg --verify must accept it
    writeFileSync(path.join(tmp, 'payload'), c!.signedPayload!);
    writeFileSync(path.join(tmp, 'sig.asc'), c!.signature!);
    execFileSync('gpg', ['--batch', '--verify', path.join(tmp, 'sig.asc'), path.join(tmp, 'payload')], { env, stdio: 'ignore' });
  });
});

describe('helpers', () => {
  it('validates revisions', () => {
    for (const ok of ['main', 'feature/x', 'v1.0.0', 'a1b2c3d', 'main...feature', 'main..dev', 'HEAD^{commit}']) expect(assertRev(ok)).toBe(ok);
    for (const bad of ['--upload-pack=x', '-n', 'a b', 'main:file', 'x~1', 'a..b..c', '../x', 'refs//x', 'x@{1}', '']) expect(() => assertRev(bad)).toThrow();
  });
  it('parses receive-pack commands', () => {
    const body = Buffer.concat([
      pktLine(`${ZERO_SHA} ${'a'.repeat(40)} refs/heads/main\0report-status side-band-64k\n`),
      pktLine(`${'b'.repeat(40)} ${ZERO_SHA} refs/heads/old\n`),
      FLUSH_PKT,
      Buffer.from('PACK...'),
    ]);
    const parsed = parseReceiveCommands(body)!;
    expect(parsed.commands).toHaveLength(2);
    expect(parsed.capabilities).toContain('report-status');
    expect(body.subarray(parsed.end, parsed.end + 4).toString()).toBe('PACK');
  });
});
