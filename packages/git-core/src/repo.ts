/**
 * High-level operations on a single bare repository.
 *
 * Reads use plumbing commands with machine-readable output. Writes made from
 * the web UI (file edits, initial commits) are built with a temporary index
 * file (GIT_INDEX_FILE) + commit-tree + update-ref, so no worktree or lock on
 * the bare repo is needed and concurrent edits are rejected via the expected
 * old ref value.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { GitError, type GitRunner } from './runner.js';
import {
  LOG_FORMAT,
  parseBlamePorcelain,
  parseCommitObject,
  parseLogOutput,
  parseUnifiedDiff,
} from './parse.js';
import type {
  BlameRange,
  BranchInfo,
  DiffLimits,
  DiffResult,
  GitCommit,
  GitRef,
  MergeResult,
  TagInfo,
  TreeEntry,
  TreeEntryType,
} from './types.js';

export const ZERO_SHA = '0000000000000000000000000000000000000000';

const REF_SAFE = /^[A-Za-z0-9._/@+-]+$/;

/**
 * Validate a user-supplied revision (branch, tag, sha, or `a..b` / `a...b`).
 * Rejects option-like values and characters with special meaning in revision
 * syntax that are never needed by the UI (`:`, `~`, `^` except `^{...}` peel,
 * whitespace, globs).
 */
export function assertRev(rev: string): string {
  const fail = () => {
    throw new GitError(['rev-parse', rev], 128, `invalid revision: ${rev}`);
  };
  if (!rev || rev.length > 512 || rev.startsWith('-')) fail();
  const parts = rev.split(/\.\.\.?/);
  if (parts.length > 2) fail();
  for (const part of parts) {
    const base = part.replace(/\^\{(commit|tree)?\}$/, '');
    if (!base || base.startsWith('-') || base.startsWith('/') || base.endsWith('/') || base.endsWith('.lock')) fail();
    if (/[\s\0~^:?*[\\]|@\{|\/\/|\.\./.test(base)) fail();
  }
  return rev;
}

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Full object id (sha1 or sha256) */
export function assertSha(sha: string): string {
  if (!SHA_RE.test(sha)) throw new GitError(['rev-parse', sha], 128, `invalid object id: ${sha}`);
  return sha;
}

export function assertPath(p: string): string {
  // Control characters would break line-based plumbing input (--index-info)
  if (/[\0\n\r\t]/.test(p) || p.startsWith('-')) throw new GitError(['ls-tree', p], 128, `invalid path: ${JSON.stringify(p)}`);
  if (p.startsWith('/') || p.split('/').some((s) => s === '..' || s === '.git')) {
    throw new GitError(['ls-tree', p], 128, `invalid path: ${p}`);
  }
  return p;
}

export interface CommitAuthor {
  name: string;
  email: string;
  /** Unix seconds */
  timestamp?: number;
}

export type FileChange =
  | { action: 'upsert'; path: string; content: Buffer; executable?: boolean }
  | { action: 'delete'; path: string }
  | { action: 'move'; from: string; path: string; content?: Buffer };

export interface CommitChangesInput {
  /** Branch to update (short name) */
  branch: string;
  /** Parent commit; null for an orphan/initial commit */
  parent: string | null;
  changes: FileChange[];
  message: string;
  author: CommitAuthor;
  committer?: CommitAuthor;
  /** Fail if the branch tip moved (optimistic locking). Defaults to `parent`. */
  expectedOldSha?: string | null;
  /** Env passed to update-ref (e.g. hook context for web pushes) */
  env?: Record<string, string>;
  /** Skip update-ref; just return the new commit sha */
  dryRun?: boolean;
}

export interface LogOptions {
  rev: string;
  path?: string;
  skip?: number;
  limit?: number;
  author?: string;
  since?: string;
  until?: string;
  firstParent?: boolean;
}

export class Repo {
  constructor(
    readonly git: GitRunner,
    /** Absolute path to the bare repository */
    readonly dir: string,
  ) {}

  private run(args: string[], opts: Parameters<GitRunner['run']>[1] = {}) {
    return this.git.run(args, { cwd: this.dir, ...opts });
  }

  private text(args: string[], opts: Parameters<GitRunner['run']>[1] = {}) {
    return this.git.text(args, { cwd: this.dir, ...opts });
  }

  spawn(args: string[], opts: { env?: Record<string, string>; timeoutMs?: number } = {}): ChildProcess {
    return this.git.spawn(args, { cwd: this.dir, ...opts });
  }

  /* ------------------------------- refs -------------------------------- */

  async isEmpty(): Promise<boolean> {
    const out = await this.text(['for-each-ref', '--count=1', '--format=%(refname)', 'refs/heads/']);
    return out.trim() === '';
  }

  async headBranch(): Promise<string | null> {
    try {
      const out = await this.text(['symbolic-ref', '--short', 'HEAD']);
      return out.trim() || null;
    } catch {
      return null;
    }
  }

  async setHead(branch: string): Promise<void> {
    if (!REF_SAFE.test(branch)) throw new GitError(['symbolic-ref'], 128, `invalid branch: ${branch}`);
    await this.run(['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  }

  /** Resolve a revision to a full commit sha; null when it does not exist */
  async resolve(rev: string): Promise<string | null> {
    assertRev(rev);
    try {
      const out = await this.text(['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`], { okCodes: [] });
      return out.trim() || null;
    } catch {
      return null;
    }
  }

  async refExists(fullRef: string): Promise<boolean> {
    const res = await this.run(['show-ref', '--verify', '--quiet', fullRef], { okCodes: [1] });
    return res.code === 0;
  }

  async listRefs(prefix: 'refs/heads/' | 'refs/tags/'): Promise<GitRef[]> {
    const out = await this.text([
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(*objectname)',
      prefix,
    ]);
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [fullName = '', sha = '', peeled = ''] = line.split('\0');
        return {
          fullName,
          name: fullName.slice(prefix.length),
          sha: peeled || sha,
          type: prefix === 'refs/heads/' ? ('branch' as const) : ('tag' as const),
        };
      });
  }

  async branches(defaultBranch: string): Promise<BranchInfo[]> {
    const refs = await this.listRefs('refs/heads/');
    const commits = await this.commitsBySha(refs.map((r) => r.sha));
    const defaultSha = refs.find((r) => r.name === defaultBranch)?.sha;
    const out: BranchInfo[] = [];
    for (const r of refs) {
      const commit = commits.get(r.sha);
      if (!commit) continue;
      const info: BranchInfo = { ...r, type: 'branch', commit, isDefault: r.name === defaultBranch };
      if (defaultSha && r.name !== defaultBranch) {
        const counts = await this.aheadBehind(defaultSha, r.sha).catch(() => null);
        if (counts) {
          info.ahead = counts.ahead;
          info.behind = counts.behind;
        }
      }
      out.push(info);
    }
    return out.sort((a, b) => (a.isDefault ? -1 : b.isDefault ? 1 : b.commit.committer.date.localeCompare(a.commit.committer.date)));
  }

  async tags(): Promise<TagInfo[]> {
    const out = await this.text([
      'for-each-ref',
      '--sort=-creatordate',
      '--format=%(refname:strip=2)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(taggername)%00%(taggeremail)%00%(taggerdate:unix)%00%(contents:subject)',
      'refs/tags/',
    ]);
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [name = '', sha = '', type = '', peeled = '', tn = '', te = '', td = '', subject = ''] = line.split('\0');
        const annotated = type === 'tag';
        return {
          name,
          fullName: `refs/tags/${name}`,
          sha,
          type: 'tag' as const,
          commitSha: annotated ? peeled : sha,
          annotated,
          message: annotated ? subject : '',
          tagger: annotated && td ? { name: tn, email: te.replace(/^<|>$/g, ''), date: new Date(Number(td) * 1000).toISOString() } : null,
        };
      });
  }

  async aheadBehind(base: string, head: string): Promise<{ ahead: number; behind: number }> {
    const out = await this.text(['rev-list', '--left-right', '--count', `${base}...${head}`]);
    const [behind = '0', ahead = '0'] = out.trim().split(/\s+/);
    return { ahead: Number(ahead), behind: Number(behind) };
  }

  async createBranch(name: string, fromSha: string, env?: Record<string, string>): Promise<void> {
    await this.updateRef(`refs/heads/${name}`, fromSha, ZERO_SHA, env);
  }

  async deleteRef(fullRef: string, oldSha?: string, env?: Record<string, string>): Promise<void> {
    if (!REF_SAFE.test(fullRef) || fullRef.startsWith('-')) throw new GitError(['update-ref'], 128, `invalid ref: ${fullRef}`);
    if (oldSha) assertSha(oldSha);
    await this.run(['update-ref', '-d', fullRef, ...(oldSha ? [oldSha] : [])], env ? { env } : {});
  }

  /** Atomic ref update with an expected old value (ZERO_SHA = must not exist) */
  async updateRef(fullRef: string, newSha: string, oldSha: string | null, env?: Record<string, string>): Promise<void> {
    if (!REF_SAFE.test(fullRef) || fullRef.startsWith('-')) throw new GitError(['update-ref'], 128, `invalid ref: ${fullRef}`);
    assertSha(newSha);
    if (oldSha !== null) assertSha(oldSha);
    const args = ['update-ref', '-m', 'lightgit', fullRef, newSha];
    if (oldSha !== null) args.push(oldSha);
    await this.run(args, env ? { env } : {});
  }

  async createTag(name: string, targetSha: string, opts: { message?: string; tagger?: CommitAuthor } = {}): Promise<void> {
    if (!REF_SAFE.test(name)) throw new GitError(['tag'], 128, `invalid tag: ${name}`);
    if (opts.message && opts.tagger) {
      const ts = opts.tagger.timestamp ?? Math.floor(Date.now() / 1000);
      const objText =
        `object ${targetSha}\ntype commit\ntag ${name}\n` +
        `tagger ${opts.tagger.name} <${opts.tagger.email}> ${ts} +0000\n\n${opts.message.trimEnd()}\n`;
      const res = await this.run(['hash-object', '-t', 'tag', '-w', '--stdin'], { input: objText });
      await this.updateRef(`refs/tags/${name}`, res.stdout.toString().trim(), ZERO_SHA);
    } else {
      await this.updateRef(`refs/tags/${name}`, targetSha, ZERO_SHA);
    }
  }

  /* ------------------------------ objects ------------------------------ */

  async commit(rev: string): Promise<GitCommit | null> {
    const sha = await this.resolve(rev);
    if (!sha) return null;
    const raw = await this.text(['cat-file', 'commit', sha]);
    return parseCommitObject(sha, raw);
  }

  /** Batch-load commits by sha (single cat-file --batch process) */
  async commitsBySha(shas: string[]): Promise<Map<string, GitCommit>> {
    const unique = Array.from(new Set(shas.filter(Boolean)));
    const result = new Map<string, GitCommit>();
    if (unique.length === 0) return result;
    const res = await this.run(['cat-file', '--batch'], { input: `${unique.join('\n')}\n` });
    const buf = res.stdout;
    let pos = 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(10, pos);
      if (nl < 0) break;
      const header = buf.subarray(pos, nl).toString('utf8');
      pos = nl + 1;
      const [sha = '', type = '', sizeStr = ''] = header.split(' ');
      if (type === 'missing' || !sizeStr) continue;
      const size = Number(sizeStr);
      const body = buf.subarray(pos, pos + size).toString('utf8');
      pos += size + 1;
      if (type === 'commit') result.set(sha, parseCommitObject(sha, body));
    }
    return result;
  }

  async log(opts: LogOptions): Promise<GitCommit[]> {
    assertRev(opts.rev);
    const args = ['log', '-z', `--format=${LOG_FORMAT}`, `--skip=${opts.skip ?? 0}`, `--max-count=${opts.limit ?? 30}`];
    if (opts.firstParent) args.push('--first-parent');
    if (opts.author) args.push(`--author=${opts.author}`);
    if (opts.since) args.push(`--since=${opts.since}`);
    if (opts.until) args.push(`--until=${opts.until}`);
    args.push('--end-of-options', opts.rev);
    if (opts.path) args.push('--', assertPath(opts.path));
    const out = await this.text(args);
    return parseLogOutput(out);
  }

  async countCommits(rev: string, filePath?: string): Promise<number> {
    assertRev(rev);
    const args = ['rev-list', '--count', '--end-of-options', rev];
    if (filePath) args.push('--', assertPath(filePath));
    return Number((await this.text(args)).trim()) || 0;
  }

  /** Commits reachable from head but not base, oldest first */
  async commitsBetween(base: string, head: string, limit = 250): Promise<GitCommit[]> {
    const out = await this.text(['log', '-z', `--format=${LOG_FORMAT}`, '--reverse', `--max-count=${limit}`, `${base}..${head}`]);
    return parseLogOutput(out);
  }

  async mergeBase(a: string, b: string): Promise<string | null> {
    try {
      return (await this.text(['merge-base', a, b])).trim() || null;
    } catch {
      return null;
    }
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    const res = await this.run(['merge-base', '--is-ancestor', ancestor, descendant], { okCodes: [1] });
    return res.code === 0;
  }

  /** List a tree (one level) with sizes */
  async tree(rev: string, dirPath = ''): Promise<TreeEntry[]> {
    assertRev(rev);
    const treeish = dirPath ? `${rev}:${assertPath(dirPath)}` : `${rev}^{tree}`;
    const out = await this.text(['ls-tree', '-z', '-l', '--end-of-options', treeish]);
    const entries: TreeEntry[] = [];
    for (const rec of out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      const [mode = '', type = '', sha = '', size = '-'] = rec.slice(0, tab).split(/\s+/);
      const name = rec.slice(tab + 1);
      let kind: TreeEntryType = 'file';
      if (type === 'tree') kind = 'dir';
      else if (type === 'commit') kind = 'submodule';
      else if (mode === '120000') kind = 'symlink';
      entries.push({ name, path: dirPath ? `${dirPath}/${name}` : name, type: kind, mode, sha, size: size === '-' ? 0 : Number(size) });
    }
    return entries.sort((a, b) => (a.type === 'dir' && b.type !== 'dir' ? -1 : b.type === 'dir' && a.type !== 'dir' ? 1 : a.name.localeCompare(b.name)));
  }

  /** Recursive file list (paths only) */
  async listFiles(rev: string): Promise<string[]> {
    assertRev(rev);
    const out = await this.text(['ls-tree', '-r', '-z', '--name-only', '--end-of-options', rev]);
    return out.split('\0').filter(Boolean);
  }

  /** Stat a path at a revision; null when it does not exist */
  async entry(rev: string, filePath: string): Promise<TreeEntry | null> {
    assertRev(rev);
    if (!filePath) {
      const sha = (await this.text(['rev-parse', `${rev}^{tree}`])).trim();
      return { name: '', path: '', type: 'dir', mode: '040000', sha, size: 0 };
    }
    const out = await this.text(['ls-tree', '-z', '-l', '--end-of-options', rev, '--', assertPath(filePath)]);
    const rec = out.split('\0').find(Boolean);
    if (!rec) return null;
    const tab = rec.indexOf('\t');
    const [mode = '', type = '', sha = '', size = '-'] = rec.slice(0, tab).split(/\s+/);
    const name = rec.slice(tab + 1);
    if (name !== filePath) return null;
    let kind: TreeEntryType = 'file';
    if (type === 'tree') kind = 'dir';
    else if (type === 'commit') kind = 'submodule';
    else if (mode === '120000') kind = 'symlink';
    return { name: path.posix.basename(name), path: name, type: kind, mode, sha, size: size === '-' ? 0 : Number(size) };
  }

  async blob(sha: string, maxBytes?: number): Promise<Buffer> {
    assertRev(sha);
    return (await this.run(['cat-file', 'blob', sha], maxBytes ? { maxBuffer: maxBytes } : {})).stdout;
  }

  /**
   * Read many blobs in one `git cat-file --batch` call. Blobs larger than
   * `maxEach` are reported with `content: null` (their size is still known).
   */
  async readBlobs(shas: string[], maxEach: number): Promise<Map<string, { size: number; content: Buffer | null }>> {
    const out = new Map<string, { size: number; content: Buffer | null }>();
    if (shas.length === 0) return out;
    for (const s of shas) assertSha(s);
    // Ask for sizes first so oversized blobs are never loaded into memory
    const sizes = await this.text(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { input: `${shas.join('\n')}\n` });
    const wanted: string[] = [];
    for (const line of sizes.split('\n')) {
      const [sha = '', type = '', size = '0'] = line.split(' ');
      if (type !== 'blob') continue;
      const n = Number(size);
      if (n > maxEach) out.set(sha, { size: n, content: null });
      else wanted.push(sha);
    }
    // Read the remaining ones in batches that stay below ~32 MiB of output
    let batch: string[] = [];
    let batchBytes = 0;
    const flush = async () => {
      if (!batch.length) return;
      const { stdout } = await this.run(['cat-file', '--batch'], { input: `${batch.join('\n')}\n`, maxBuffer: batchBytes + batch.length * 128 + 1024 });
      let pos = 0;
      while (pos < stdout.length) {
        const nl = stdout.indexOf(0x0a, pos);
        if (nl < 0) break;
        const [sha = '', type = '', size = '0'] = stdout.subarray(pos, nl).toString('utf8').split(' ');
        if (type === 'missing') {
          pos = nl + 1;
          continue;
        }
        const n = Number(size);
        out.set(sha, { size: n, content: stdout.subarray(nl + 1, nl + 1 + n) });
        pos = nl + 1 + n + 1;
      }
      batch = [];
      batchBytes = 0;
    };
    for (const sha of wanted) {
      batch.push(sha);
      batchBytes += maxEach;
      if (batchBytes >= 32 * 1024 * 1024) await flush();
    }
    await flush();
    return out;
  }

  /** Changed paths between two commits (no rename detection): [status, path] */
  async changedPaths(from: string, to: string): Promise<Array<{ status: 'A' | 'M' | 'D' | 'T'; path: string }>> {
    assertRev(from);
    assertRev(to);
    const out = await this.text(['diff-tree', '-r', '-z', '--no-renames', '--name-status', from, to], { maxBuffer: 128 * 1024 * 1024 });
    const parts = out.split('\0');
    const res: Array<{ status: 'A' | 'M' | 'D' | 'T'; path: string }> = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const st = parts[i] as string;
      const p = parts[i + 1] as string;
      if (!st || !p) continue;
      res.push({ status: (st[0] as 'A' | 'M' | 'D' | 'T'), path: p });
    }
    return res;
  }

  /** Recursive blob listing with sizes (for indexing) */
  async listBlobs(rev: string): Promise<Array<{ path: string; sha: string; size: number; mode: string }>> {
    assertRev(rev);
    const out = await this.text(['ls-tree', '-r', '-l', '-z', '--end-of-options', rev], { maxBuffer: 128 * 1024 * 1024 });
    const res: Array<{ path: string; sha: string; size: number; mode: string }> = [];
    for (const rec of out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      const [mode = '', type = '', sha = '', size = '0'] = rec.slice(0, tab).split(/\s+/);
      if (type !== 'blob' || mode === '120000') continue;
      res.push({ path: rec.slice(tab + 1), sha, size: Number(size) || 0, mode });
    }
    return res;
  }

  /** Stream a blob (raw downloads) */
  blobStream(sha: string): ChildProcess {
    assertRev(sha);
    return this.spawn(['cat-file', 'blob', sha]);
  }

  /** Last commit touching each path of a directory listing (for the tree view) */
  async lastCommitsForPaths(rev: string, paths: string[]): Promise<Map<string, GitCommit>> {
    const result = new Map<string, GitCommit>();
    await Promise.all(
      paths.map(async (p) => {
        const [c] = await this.log({ rev, path: p, limit: 1 });
        if (c) result.set(p, c);
      }),
    );
    return result;
  }

  /* -------------------------------- diff -------------------------------- */

  async diff(base: string | null, head: string, limits: DiffLimits, opts: { paths?: string[]; contextLines?: number } = {}): Promise<DiffResult> {
    assertRev(head);
    if (base) assertRev(base);
    const ctx = `-U${opts.contextLines ?? 3}`;
    let res: string;
    if (base) {
      res = await this.text(
        ['diff', '--no-color', '--no-ext-diff', '-M', '--full-index', ctx, base, head, '--', ...(opts.paths ?? [])],
        { maxBuffer: 256 * 1024 * 1024 },
      );
    } else {
      res = await this.text(
        ['diff-tree', '-p', '--no-color', '--root', '-M', '--full-index', ctx, head, '--', ...(opts.paths ?? [])],
        { maxBuffer: 256 * 1024 * 1024 },
      );
      res = res.replace(/^[0-9a-f]{40,64}\n/, '');
    }
    return parseUnifiedDiff(res, limits);
  }

  /** Diff of a single commit against its first parent */
  async commitDiff(sha: string, limits: DiffLimits): Promise<DiffResult> {
    const c = await this.commit(sha);
    if (!c) throw new GitError(['show', sha], 128, 'commit not found');
    return this.diff(c.parents[0] ?? null, c.sha, limits);
  }

  /** Raw patch text (for .patch / .diff downloads) */
  async patch(base: string, head: string): Promise<string> {
    return this.text(['format-patch', '--stdout', `${assertRev(base)}..${assertRev(head)}`], { maxBuffer: 256 * 1024 * 1024 });
  }

  async blame(rev: string, filePath: string): Promise<BlameRange[]> {
    assertRev(rev);
    const out = await this.text(['blame', '--porcelain', rev, '--', assertPath(filePath)], {
      maxBuffer: 128 * 1024 * 1024,
    });
    return parseBlamePorcelain(out);
  }

  /* ------------------------------- merges ------------------------------- */

  /** Three-way merge without a worktree (git >= 2.38) */
  async mergeTree(ours: string, theirs: string): Promise<MergeResult> {
    const res = await this.run(['merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', ours, theirs], { okCodes: [1] });
    const parts = res.stdout.toString('utf8').split('\0').filter(Boolean);
    const tree = parts[0] ?? null;
    if (res.code === 0) return { clean: true, tree, conflicts: [] };
    return { clean: false, tree: null, conflicts: Array.from(new Set(parts.slice(1))) };
  }

  /** Create a commit object from a tree */
  async commitTree(tree: string, parents: string[], message: string, author: CommitAuthor, committer?: CommitAuthor): Promise<string> {
    assertSha(tree);
    parents.forEach(assertSha);
    const env = this.identityEnv(author, committer ?? author);
    const args = ['commit-tree', tree];
    for (const p of parents) args.push('-p', p);
    const res = await this.run(args, { input: message.endsWith('\n') ? message : `${message}\n`, env });
    return res.stdout.toString().trim();
  }

  identityEnv(author: CommitAuthor, committer: CommitAuthor): Record<string, string> {
    const ts = (a: CommitAuthor) => `${a.timestamp ?? Math.floor(Date.now() / 1000)} +0000`;
    return {
      GIT_AUTHOR_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_AUTHOR_DATE: ts(author),
      GIT_COMMITTER_NAME: committer.name,
      GIT_COMMITTER_EMAIL: committer.email,
      GIT_COMMITTER_DATE: ts(committer),
    };
  }

  /* --------------------------- web edit commits ------------------------- */

  /**
   * Apply file changes on top of `parent` and commit them to `branch`.
   * Uses a private index file so nothing touches the bare repo's state
   * until the final atomic update-ref.
   */
  async commitChanges(input: CommitChangesInput): Promise<string> {
    if (input.parent !== null) assertSha(input.parent);
    if (input.expectedOldSha) assertSha(input.expectedOldSha);
    if (!REF_SAFE.test(input.branch) || input.branch.startsWith('-')) throw new GitError(['commit'], 128, `invalid branch: ${input.branch}`);
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'lightgit-idx-'));
    const indexEnv = { GIT_INDEX_FILE: path.join(tmp, 'index') };
    try {
      if (input.parent) {
        await this.run(['read-tree', '--end-of-options', input.parent], { env: indexEnv });
      } else {
        await this.run(['read-tree', '--empty'], { env: indexEnv });
      }

      for (const change of input.changes) {
        if (change.action === 'delete' || change.action === 'move') {
          const target = change.action === 'move' ? change.from : change.path;
          assertPath(target);
          // `--index-info` with mode 0 removes the entry; unlike --force-remove it
          // works in a bare repository (no work tree required)
          await this.run(['update-index', '--index-info'], { env: indexEnv, input: `0 ${ZERO_SHA}\t${target}\n` });
        }
        if (change.action === 'upsert' || change.action === 'move') {
          assertPath(change.path);
          let content: Buffer | undefined = change.content;
          if (change.action === 'move' && !content && input.parent) {
            const old = await this.entry(input.parent, change.from);
            if (!old) throw new GitError(['mv'], 128, `source path not found: ${change.from}`);
            content = await this.blob(old.sha);
          }
          const blob = await this.run(['hash-object', '-w', '--stdin'], { input: content ?? Buffer.alloc(0) });
          const sha = blob.stdout.toString().trim();
          const mode = change.action === 'upsert' && change.executable ? '100755' : '100644';
          await this.run(['update-index', '--add', '--cacheinfo', `${mode},${sha},${change.path}`], { env: indexEnv });
        }
      }

      const tree = (await this.text(['write-tree'], { env: indexEnv })).trim();
      if (input.parent) {
        const parentTree = (await this.text(['rev-parse', `${input.parent}^{tree}`])).trim();
        if (parentTree === tree) throw new GitError(['commit'], 1, 'nothing to commit: the changes produce no difference');
      }
      const sha = await this.commitTree(tree, input.parent ? [input.parent] : [], input.message, input.author, input.committer);
      if (!input.dryRun) {
        const expected = input.expectedOldSha === undefined ? input.parent ?? ZERO_SHA : input.expectedOldSha ?? ZERO_SHA;
        await this.updateRef(`refs/heads/${input.branch}`, sha, expected, input.env);
      }
      return sha;
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  /* ------------------------------ archives ------------------------------ */

  archiveStream(rev: string, format: 'zip' | 'tar.gz', prefix: string): ChildProcess {
    assertRev(rev);
    const args = ['archive', `--prefix=${prefix}/`];
    if (format === 'zip') args.push('--format=zip');
    else args.push('--format=tar.gz');
    args.push('--end-of-options', rev);
    return this.spawn(args, { timeoutMs: 30 * 60_000 });
  }

  /* ------------------------------ statistics ---------------------------- */

  /** On-disk size in bytes (loose + packed objects) */
  async sizeBytes(): Promise<number> {
    const out = await this.text(['count-objects', '-v']);
    let kib = 0;
    for (const line of out.split('\n')) {
      const [k, v] = line.split(':').map((s) => s.trim());
      if (k === 'size' || k === 'size-pack') kib += Number(v) || 0;
    }
    return kib * 1024;
  }

  /** Language breakdown by bytes, using file extensions */
  async languageBytes(rev: string, detect: (p: string) => string): Promise<Record<string, number>> {
    assertRev(rev);
    const out = await this.text(['ls-tree', '-r', '-l', '-z', '--end-of-options', rev], { maxBuffer: 128 * 1024 * 1024 });
    const totals: Record<string, number> = {};
    for (const rec of out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      const fields = rec.slice(0, tab).split(/\s+/);
      if (fields[1] !== 'blob') continue;
      const lang = detect(rec.slice(tab + 1));
      if (lang === 'text') continue;
      totals[lang] = (totals[lang] ?? 0) + (Number(fields[3]) || 0);
    }
    return totals;
  }

  async gc(auto = true): Promise<void> {
    await this.run(['gc', ...(auto ? ['--auto'] : []), '--quiet'], { timeoutMs: 30 * 60_000 });
  }

  async configSet(key: string, value: string): Promise<void> {
    await this.run(['config', key, value]);
  }
}
