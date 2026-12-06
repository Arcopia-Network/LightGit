/**
 * Git integration for the API: owns the GitRunner (with the `git` module
 * logger), the RepoStorage and helpers to build the environment passed to
 * git-receive-pack so server hooks can call back into LightGit.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GitRunner, RepoStorage, type Repo } from '@lightgit/git-core';
import type { Repository } from '@lightgit/db';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const HOOK_SCRIPT = path.resolve(here, '../../bin/lightgit-hook.mjs');

/** Context forwarded to server hooks for every push */
export interface PushContext {
  repoId: string;
  /** User performing the push (null for deploy keys) */
  userId: string | null;
  username: string;
  deployKeyId: string | null;
  protocol: 'http' | 'ssh' | 'web';
  ip: string;
  /** Whether this push comes from a PR merge performed by LightGit itself */
  internalMerge?: boolean;
  /** Wiki repository push */
  wiki?: boolean;
}

export class GitService {
  readonly runner: GitRunner;
  readonly storage: RepoStorage;
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'git');
    this.runner = new GitRunner({
      binPath: ctx.config.git.bin_path,
      timeoutMs: ctx.config.git.timeout,
      logCommands: ctx.config.log.log_git_commands,
      logger: this.logger,
    });
    this.storage = new RepoStorage({
      git: this.runner,
      repoRoot: ctx.paths.repos,
      wikiRoot: ctx.paths.wikis,
      hooks: { nodeBin: process.execPath, hookScript: HOOK_SCRIPT },
    });
  }

  open(repo: Pick<Repository, 'relPath'>): Repo {
    return this.storage.open(repo.relPath);
  }

  openWiki(repo: Pick<Repository, 'relPath'>): Repo {
    return this.storage.openWiki(repo.relPath);
  }

  /** Environment for git-receive-pack (and web-originated ref updates) */
  hookEnv(push: PushContext): Record<string, string> {
    return {
      LIGHTGIT_INTERNAL_URL: this.ctx.config.server.internal_url,
      LIGHTGIT_INTERNAL_TOKEN: this.ctx.internalToken,
      LIGHTGIT_PUSH_CTX: JSON.stringify(push),
    };
  }

  /** Verify the git binary and refresh hooks in every repository (startup) */
  async startup(): Promise<void> {
    const version = (await this.runner.text(['--version'])).trim();
    const m = /(\d+)\.(\d+)/.exec(version);
    const ok = m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 38));
    if (!ok) throw new Error(`${version} is too old: LightGit requires git >= 2.38 (merge-tree --write-tree)`);
    this.logger.info({ version, bin: this.runner.binPath }, version);
    const count = await this.storage.reinstallAllHooks((dir, err) => this.logger.warn({ dir, err }, 'failed to install hooks'));
    if (count > 0) this.logger.info({ count, hook: HOOK_SCRIPT }, `refreshed server hooks in ${count} repositories`);
  }
}
