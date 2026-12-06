/**
 * Push processing for server hooks.
 *
 * pre-receive  (synchronous, can reject): re-validates the pusher's
 *              permission, archived/mirror state, branch protection and
 *              repository quota against the objects still in quarantine.
 * post-receive (asynchronous): push log, activity, repository stats,
 *              signature verification and domain events (webhooks, CI,
 *              notifications, PR synchronisation are subscribers).
 */
import { ZERO_SHA } from '@lightgit/git-core';
import type { Repository, User } from '@lightgit/db';
import { AppError, type AuthSubject, type PushedCommit, type RefChange } from '@lightgit/shared';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import { dirSize } from '../lib/fs.js';
import type { PushContext } from './git.js';
import type { RefUpdate } from './protection.js';
import { toEventRepo } from './repos.js';

export interface HookRequest {
  context: PushContext;
  updates: RefUpdate[];
  pushOptions: string[];
  quarantine?: { objectDirectory: string | null; alternateObjectDirectories: string | null };
}

export interface HookDecision {
  allow: boolean;
  messages: string[];
  error?: string;
}

export class PushService {
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'push');
  }

  private quarantineEnv(q: HookRequest['quarantine']): Record<string, string> | undefined {
    if (!q?.objectDirectory) return undefined;
    return {
      GIT_OBJECT_DIRECTORY: q.objectDirectory,
      ...(q.alternateObjectDirectories ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: q.alternateObjectDirectories } : {}),
    };
  }

  private async subjectFor(ctx: PushContext): Promise<{ subject: AuthSubject; user: User | null }> {
    if (ctx.deployKeyId) {
      const key = await this.ctx.prisma.deployKey.findUnique({ where: { id: ctx.deployKeyId } });
      if (!key) throw AppError.forbidden('Deploy key no longer exists');
      return { subject: { kind: 'deployKey', repoId: key.repoId, keyId: key.id, writable: key.writable }, user: null };
    }
    if (!ctx.userId) throw AppError.forbidden('Unknown pusher');
    const user = await this.ctx.prisma.user.findUnique({ where: { id: ctx.userId } });
    if (!user || !user.isActive) throw AppError.forbidden('Account is disabled');
    return { subject: { kind: 'user', userId: user.id, isAdmin: user.isAdmin, via: 'basic' }, user };
  }

  /* ------------------------------ pre-receive ---------------------------- */

  async preReceive(req: HookRequest): Promise<HookDecision> {
    const started = Date.now();
    const { context: push, updates } = req;
    const repo = await this.ctx.prisma.repository.findUnique({ where: { id: push.repoId }, include: { owner: true } });
    if (!repo || repo.deletedAt) return { allow: false, messages: [], error: 'Repository not found' };
    const fullName = `${repo.owner.username}/${repo.name}`;

    try {
      if (push.wiki) {
        // Wiki pushes only need write access to the wiki unit
        const { subject } = await this.subjectFor(push);
        await this.ctx.services.perms.assertRepo(subject, repo, 'wiki', 'write');
        return { allow: true, messages: [] };
      }
      if (!push.internalMerge) {
        const { subject } = await this.subjectFor(push);
        if (repo.isArchived) return this.reject(fullName, push, 'This repository is archived and read-only');
        if (repo.isMirror) return this.reject(fullName, push, 'This repository is a mirror and cannot be pushed to');
        await this.ctx.services.perms.assertRepo(subject, repo, 'code', 'write');
      }

      // Only branches and tags may be pushed; refs/pull/*, refs/lightgit/* etc. are managed by LightGit
      if (!push.internalMerge) {
        const foreign = updates.find((u) => !u.ref.startsWith('refs/heads/') && !u.ref.startsWith('refs/tags/'));
        if (foreign) return this.reject(fullName, push, `Updating ${foreign.ref} is not allowed; only branches (refs/heads/*) and tags (refs/tags/*) can be pushed`);
      }
      const env = this.quarantineEnv(req.quarantine);
      const git = this.ctx.services.git.open(repo);
      const violations = await this.ctx.services.protection.checkPush(repo, git, updates, push, env);
      if (violations.length) {
        const lines = violations.map((v) => `${v.ref}: ${v.message} (rule "${v.rule}")`);
        return this.reject(fullName, push, `Push rejected by branch protection:\n  ${lines.join('\n  ')}`);
      }

      const quota = this.ctx.config.storage.repo_quota;
      if (quota > 0 && !push.internalMerge) {
        // Existing objects plus the objects of this push (still in quarantine)
        const incoming = req.quarantine?.objectDirectory ? await dirSize(req.quarantine.objectDirectory) : 0;
        const size = (await git.sizeBytes()) + incoming;
        if (size > quota) return this.reject(fullName, push, `Repository size quota exceeded (${Math.round(size / 1048576)} MiB > ${Math.round(quota / 1048576)} MiB)`);
      }
      this.logger.debug({ repo: fullName, user: push.username, refs: updates.length, durationMs: Date.now() - started }, 'pre-receive accepted');
      return { allow: true, messages: [] };
    } catch (err) {
      const message = err instanceof AppError ? err.message : 'Internal error while validating the push';
      if (!(err instanceof AppError)) this.logger.error({ err, repo: fullName }, 'pre-receive failed');
      return this.reject(fullName, push, message);
    }
  }

  private reject(repo: string, push: PushContext, error: string): HookDecision {
    this.logger.warn({ repo, user: push.username, protocol: push.protocol, ip: push.ip }, `push rejected: ${error.split('\n')[0]}`);
    return { allow: false, messages: [], error: `LightGit: ${error}` };
  }

  /* ------------------------------ post-receive --------------------------- */

  async postReceive(req: HookRequest): Promise<HookDecision> {
    const { context: push, updates } = req;
    const repo = await this.ctx.prisma.repository.findUnique({ where: { id: push.repoId }, include: { owner: true } });
    if (!repo) return { allow: true, messages: [] };
    const fullName = `${repo.owner.username}/${repo.name}`;
    const messages: string[] = [];

    if (push.wiki) {
      this.ctx.events.publish({ type: 'wiki', action: 'edited', repo: toEventRepo(repo), actor: { id: push.userId, username: push.username }, slug: '' });
      return { allow: true, messages };
    }

    const git = this.ctx.services.git.open(repo);
    const changes: RefChange[] = [];
    let totalCommits = 0;

    for (const u of updates) {
      const changeType: RefChange['changeType'] =
        u.oldSha === ZERO_SHA ? 'create' : u.newSha === ZERO_SHA ? 'delete' : (await git.isAncestor(u.oldSha, u.newSha)) ? 'update' : 'force';
      let commits: PushedCommit[] = [];
      if (u.newSha !== ZERO_SHA && u.ref.startsWith('refs/heads/')) {
        const range = changeType === 'create' ? null : u.oldSha;
        const list = range
          ? await git.commitsBetween(range, u.newSha, 100).catch(() => [])
          : await git.log({ rev: u.newSha, limit: 20 }).then((l) => l.reverse()).catch(() => []);
        commits = list.map((c) => ({ sha: c.sha, message: c.message, authorName: c.author.name, authorEmail: c.author.email, timestamp: c.author.date }));
        // Verify signatures now so commit lists show badges without delay
        await this.ctx.services.signatures.forCommits(repo.id, git, list.map((c) => c.sha)).catch((err) => this.logger.warn({ err, repo: fullName }, 'signature verification failed'));
      }
      totalCommits += commits.length;
      changes.push({ refName: u.ref, oldSha: u.oldSha, newSha: u.newSha, changeType, commits });

      await this.ctx.prisma.pushLog.create({
        data: {
          repoId: repo.id,
          pusherId: push.userId,
          protocol: push.protocol,
          refName: u.ref,
          oldSha: u.oldSha,
          newSha: u.newSha,
          changeType,
          commitCount: commits.length,
          ip: push.ip,
        },
      });

      const isBranch = u.ref.startsWith('refs/heads/');
      const isTag = u.ref.startsWith('refs/tags/');
      const shortRef = u.ref.replace(/^refs\/(heads|tags)\//, '');
      const actor = { id: push.userId, username: push.username };
      if ((isBranch || isTag) && changeType === 'create') {
        this.ctx.events.publish({ type: 'create', repo: toEventRepo(repo), actor, refName: shortRef, refType: isBranch ? 'branch' : 'tag' });
      } else if ((isBranch || isTag) && changeType === 'delete') {
        this.ctx.events.publish({ type: 'delete', repo: toEventRepo(repo), actor, refName: shortRef, refType: isBranch ? 'branch' : 'tag' });
      }
      if (push.userId && changeType !== 'delete') {
        await this.ctx.prisma.activity.create({
          data: {
            actorId: push.userId,
            repoId: repo.id,
            kind: isTag && changeType === 'create' ? 'create_tag' : isBranch && changeType === 'create' && commits.length === 0 ? 'create_branch' : 'push',
            refName: shortRef,
            isPrivate: repo.isPrivate,
            payloadJson: JSON.stringify({ commits: commits.slice(-5).map((c) => ({ sha: c.sha, title: c.message.split('\n')[0] })), count: commits.length, forced: changeType === 'force' }),
          },
        });
      }
      // Hint for pushes to non-default branches: suggest opening a pull request
      if (isBranch && changeType === 'create' && shortRef !== repo.defaultBranch) {
        messages.push(`Create a pull request for '${shortRef}':`, `  ${this.ctx.config.server.base_url}/${repo.owner.username}/${repo.name}/compare/${repo.defaultBranch}...${encodeURIComponent(shortRef)}`);
      }
    }

    await this.ctx.services.repos.refreshStats(repo.id).catch((err) => this.logger.warn({ err, repo: fullName }, 'failed to refresh repository stats'));
    await this.ctx.prisma.repository.update({ where: { id: repo.id }, data: { lastPushedAt: new Date() } });
    if (push.userId) {
      await this.ctx.services.contributions.record(push.userId, 'commits', totalCommits).catch(() => undefined);
    }

    this.logger.info(
      { repo: fullName, user: push.username, protocol: push.protocol, refs: changes.map((c) => `${c.changeType}:${c.refName}`), commits: totalCommits },
      `push to ${fullName} by ${push.username}: ${changes.length} ref(s), ${totalCommits} commit(s)`,
    );
    this.ctx.events.publish({ type: 'push', repo: toEventRepo(repo as Repository & { owner: User }), actor: { id: push.userId, username: push.username }, protocol: push.protocol, changes, ip: push.ip });
    return { allow: true, messages };
  }
}
