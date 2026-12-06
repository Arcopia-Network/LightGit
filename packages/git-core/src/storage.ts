/**
 * Bare repository storage: creation, forking, mirroring, moving and deletion
 * on disk, plus installation of LightGit's server-side hooks.
 *
 * Layout: <root>/<owner_lower>/<repo_lower>.git  (wikis: <wikiRoot>/<owner>/<repo>.wiki.git)
 */
import { constants as fsConstants } from 'node:fs';
import { access, chmod, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GitError, LOCAL_TRANSPORT_ENV, type GitRunner } from './runner.js';
import { Repo } from './repo.js';

export interface HookConfig {
  /** Absolute path of the Node binary used to run the hook script */
  nodeBin: string;
  /** Absolute path of the hook script (apps/api/bin/lightgit-hook.mjs) */
  hookScript: string;
}

export interface RepoStorageOptions {
  git: GitRunner;
  repoRoot: string;
  wikiRoot: string;
  hooks: HookConfig;
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,98}$/;
export const HOOK_NAMES = ['pre-receive', 'update', 'post-receive'] as const;
export const HOOK_MARKER = '# lightgit-managed-hook';

export class RepoStorage {
  readonly git: GitRunner;
  readonly repoRoot: string;
  readonly wikiRoot: string;
  private readonly hooks: HookConfig;

  constructor(opts: RepoStorageOptions) {
    this.git = opts.git;
    this.repoRoot = path.resolve(opts.repoRoot);
    this.wikiRoot = path.resolve(opts.wikiRoot);
    this.hooks = opts.hooks;
  }

  /** Relative path stored in the database */
  static relPath(owner: string, name: string): string {
    const o = owner.toLowerCase();
    const n = name.toLowerCase();
    if (!NAME.test(o) || !NAME.test(n)) throw new GitError(['init'], 128, `invalid repository name: ${owner}/${name}`);
    return `${o}/${n}.git`;
  }

  private inside(root: string, rel: string): string {
    const full = path.resolve(root, rel);
    if (!full.startsWith(root + path.sep)) throw new GitError(['init'], 128, `path escapes storage root: ${rel}`);
    return full;
  }

  pathOf(relPath: string): string {
    return this.inside(this.repoRoot, relPath);
  }

  wikiPathOf(relPath: string): string {
    return this.inside(this.wikiRoot, relPath.replace(/\.git$/, '.wiki.git'));
  }

  open(relPath: string): Repo {
    return new Repo(this.git, this.pathOf(relPath));
  }

  openWiki(relPath: string): Repo {
    return new Repo(this.git, this.wikiPathOf(relPath));
  }

  async exists(dir: string): Promise<boolean> {
    try {
      await access(path.join(dir, 'HEAD'), fsConstants.F_OK);
      return true;
    } catch {
      return false;
    }
  }

  /* ------------------------------ creation ------------------------------ */

  private async configureBare(dir: string, defaultBranch: string): Promise<void> {
    const repo = new Repo(this.git, dir);
    await repo.setHead(defaultBranch);
    const settings: Array<[string, string]> = [
      ['core.logAllRefUpdates', 'false'],
      ['receive.denyNonFastForwards', 'false'],
      ['receive.fsckObjects', 'true'],
      ['receive.advertisePushOptions', 'true'],
      ['uploadpack.allowFilter', 'true'],
      ['uploadpack.allowAnySHA1InWant', 'false'],
      ['uploadpack.allowReachableSHA1InWant', 'true'],
      ['http.receivepack', 'true'],
      ['gc.auto', '6700'],
    ];
    for (const [k, v] of settings) await repo.configSet(k, v);
    await this.installHooks(dir);
  }

  async init(relPath: string, defaultBranch: string, wiki = false): Promise<Repo> {
    const dir = wiki ? this.wikiPathOf(relPath) : this.pathOf(relPath);
    if (await this.exists(dir)) throw new GitError(['init'], 128, `repository already exists on disk: ${relPath}`);
    await mkdir(path.dirname(dir), { recursive: true });
    await this.git.run(['init', '--bare', '--quiet', `--initial-branch=${defaultBranch}`, dir]);
    await this.configureBare(dir, defaultBranch);
    await writeFile(path.join(dir, 'description'), `${relPath}\n`);
    return new Repo(this.git, dir);
  }

  async ensureWiki(relPath: string, defaultBranch = 'main'): Promise<Repo> {
    const dir = this.wikiPathOf(relPath);
    if (await this.exists(dir)) return new Repo(this.git, dir);
    return this.init(relPath, defaultBranch, true);
  }

  /** Clone another local bare repo (fork / template) */
  async cloneLocal(srcRel: string, dstRel: string, opts: { defaultBranch: string; singleBranch?: string }): Promise<Repo> {
    const src = this.pathOf(srcRel);
    const dst = this.pathOf(dstRel);
    if (await this.exists(dst)) throw new GitError(['clone'], 128, `repository already exists on disk: ${dstRel}`);
    await mkdir(path.dirname(dst), { recursive: true });
    const args = ['clone', '--bare', '--quiet', '--no-local'];
    if (opts.singleBranch) args.push('--single-branch', '--branch', opts.singleBranch);
    args.push(src, dst);
    await this.git.run(args, { timeoutMs: 60 * 60_000, env: LOCAL_TRANSPORT_ENV });
    // The clone registers the source as "origin"; forks must not keep it
    await this.git.run(['remote', 'remove', 'origin'], { cwd: dst, okCodes: [2] }).catch(() => undefined);
    await this.configureBare(dst, opts.defaultBranch);
    return new Repo(this.git, dst);
  }

  /**
   * Clone a remote repository (migration or pull mirror).
   * `mirror` keeps all refs and configures `remote.origin.mirror` for syncing.
   */
  async cloneRemote(
    url: string,
    dstRel: string,
    opts: { mirror: boolean; auth?: { username: string; password: string } | undefined; timeoutMs?: number },
  ): Promise<Repo> {
    const dst = this.pathOf(dstRel);
    if (await this.exists(dst)) throw new GitError(['clone'], 128, `repository already exists on disk: ${dstRel}`);
    await mkdir(path.dirname(dst), { recursive: true });
    const authed = withCredentials(url, opts.auth);
    try {
      // fsck incoming objects; never follow redirects to other hosts (SSRF)
      await this.git.run(['-c', 'transfer.fsckObjects=true', '-c', 'http.followRedirects=false', 'clone', opts.mirror ? '--mirror' : '--bare', '--quiet', '--end-of-options', authed, dst], {
        timeoutMs: opts.timeoutMs ?? 60 * 60_000,
      });
    } catch (err) {
      await rm(dst, { recursive: true, force: true });
      throw scrubCredentials(err, opts.auth);
    }
    // Never persist credentials in the repo config
    await this.git.run(['remote', 'set-url', 'origin', url], { cwd: dst });
    if (!opts.mirror) {
      await this.git.run(['remote', 'remove', 'origin'], { cwd: dst }).catch(() => undefined);
    }
    const repo = new Repo(this.git, dst);
    const head = (await repo.headBranch()) ?? 'main';
    await this.configureBare(dst, head);
    return repo;
  }

  /** Fetch updates for a pull mirror (prunes deleted refs) */
  async syncMirror(relPath: string, url: string, auth?: { username: string; password: string }): Promise<void> {
    const dir = this.pathOf(relPath);
    try {
      await this.git.run(['-c', 'transfer.fsckObjects=true', '-c', 'http.followRedirects=false', 'fetch', '--prune', '--force', '--quiet', '--end-of-options', withCredentials(url, auth), '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'], {
        cwd: dir,
        timeoutMs: 60 * 60_000,
      });
    } catch (err) {
      throw scrubCredentials(err, auth);
    }
  }

  /** Move a repository (rename / transfer); also moves the wiki if present */
  async move(fromRel: string, toRel: string): Promise<void> {
    if (fromRel === toRel) return;
    const from = this.pathOf(fromRel);
    const to = this.pathOf(toRel);
    if (await this.exists(to)) throw new GitError(['mv'], 128, `target already exists: ${toRel}`);
    await mkdir(path.dirname(to), { recursive: true });
    await rename(from, to);
    const wFrom = this.wikiPathOf(fromRel);
    if (await this.exists(wFrom)) {
      const wTo = this.wikiPathOf(toRel);
      await mkdir(path.dirname(wTo), { recursive: true });
      await rename(wFrom, wTo);
    }
    await this.cleanupEmptyParent(path.dirname(from));
  }

  /** Delete a repository and its wiki from disk */
  async remove(relPath: string): Promise<void> {
    const dir = this.pathOf(relPath);
    // Rename first so a half-deleted repo is never served
    const trash = `${dir}.deleted-${Date.now()}`;
    if (await this.exists(dir)) {
      await rename(dir, trash);
      await rm(trash, { recursive: true, force: true });
    }
    const wiki = this.wikiPathOf(relPath);
    if (await this.exists(wiki)) await rm(wiki, { recursive: true, force: true });
    await this.cleanupEmptyParent(path.dirname(dir));
  }

  private async cleanupEmptyParent(dir: string): Promise<void> {
    try {
      if ((await readdir(dir)).length === 0) await rm(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  /* -------------------------------- hooks -------------------------------- */

  hookScript(name: string): string {
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    return `#!/bin/sh\n${HOOK_MARKER}\n# Do not edit: regenerated by LightGit on startup.\nexec ${q(this.hooks.nodeBin)} ${q(this.hooks.hookScript)} ${name} "$@"\n`;
  }

  async installHooks(dir: string): Promise<void> {
    const hooksDir = path.join(dir, 'hooks');
    await mkdir(hooksDir, { recursive: true });
    // Remove git's sample hooks
    for (const f of await readdir(hooksDir)) {
      if (f.endsWith('.sample')) await rm(path.join(hooksDir, f), { force: true });
    }
    for (const name of HOOK_NAMES) {
      const file = path.join(hooksDir, name);
      await writeFile(file, this.hookScript(name));
      await chmod(file, 0o755);
    }
  }

  /** Re-install hooks in every repository (startup; hook path may have changed) */
  async reinstallAllHooks(onError?: (dir: string, err: unknown) => void): Promise<number> {
    let count = 0;
    for (const root of [this.repoRoot, this.wikiRoot]) {
      let owners: string[] = [];
      try {
        owners = await readdir(root);
      } catch {
        continue;
      }
      for (const owner of owners) {
        let repos: string[] = [];
        try {
          repos = await readdir(path.join(root, owner));
        } catch {
          continue;
        }
        for (const r of repos) {
          if (!r.endsWith('.git')) continue;
          const dir = path.join(root, owner, r);
          try {
            await this.installHooks(dir);
            count += 1;
          } catch (err) {
            onError?.(dir, err);
          }
        }
      }
    }
    return count;
  }
}

/** Embed credentials into an http(s) URL for a one-off git command */
export function withCredentials(url: string, auth?: { username: string; password: string }): string {
  if (!auth || (!auth.username && !auth.password)) return url;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return url;
    u.username = encodeURIComponent(auth.username || 'oauth2');
    u.password = encodeURIComponent(auth.password);
    return u.toString();
  } catch {
    return url;
  }
}

/** Remove credentials from a git error before it is logged or returned */
export function scrubCredentials(err: unknown, auth?: { username: string; password: string }): unknown {
  if (!(err instanceof GitError) || !auth?.password) return err;
  const clean = (s: string) =>
    s.split(auth.password).join('***').split(encodeURIComponent(auth.password)).join('***').replace(/\/\/[^/@\s]+@/g, '//***@');
  return new GitError(err.args.map(clean), err.code, clean(err.stderr));
}
