/**
 * Branch protection: rule lookup and enforcement of ref updates.
 *
 * Push-time checks (pre-receive): force push, deletion, "require pull request",
 * push whitelist, signed commits and linear history.
 * Merge-time checks (approvals, status checks, up-to-date) are exposed via
 * `mergeRequirements()` for the pull request engine.
 */
import type { BranchProtection, Repository } from '@lightgit/db';
import { bestGlobMatch, parseCsv } from '@lightgit/shared';
import { ZERO_SHA, type Repo } from '@lightgit/git-core';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import type { PushContext } from './git.js';

export interface RefUpdate {
  oldSha: string;
  newSha: string;
  ref: string;
}

export interface ProtectionViolation {
  ref: string;
  rule: string;
  message: string;
}

export class ProtectionService {
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'protection');
  }

  async rules(repoId: string): Promise<BranchProtection[]> {
    return this.ctx.prisma.branchProtection.findMany({ where: { repoId }, orderBy: { createdAt: 'asc' } });
  }

  /** Most specific rule matching a branch, or null */
  async ruleFor(repoId: string, branch: string): Promise<BranchProtection | null> {
    return bestGlobMatch(await this.rules(repoId), branch);
  }

  private async isWhitelisted(rule: BranchProtection, userId: string | null): Promise<boolean> {
    const users = parseCsv(rule.pushWhitelistUserIds);
    const teams = parseCsv(rule.pushWhitelistTeamIds);
    if (users.length === 0 && teams.length === 0) return true;
    if (!userId) return false;
    if (users.includes(userId)) return true;
    if (teams.length === 0) return false;
    const member = await this.ctx.prisma.teamMember.findFirst({ where: { userId, teamId: { in: teams } }, select: { id: true } });
    return Boolean(member);
  }

  private async isRepoAdmin(repo: Repository, userId: string | null): Promise<boolean> {
    if (!userId) return false;
    const user = await this.ctx.prisma.user.findUnique({ where: { id: userId } });
    if (!user) return false;
    const perm = await this.ctx.services.perms.repoPermission({ kind: 'user', userId, isAdmin: user.isAdmin, via: 'cookie' }, repo);
    return perm.level === 'admin' || perm.level === 'owner';
  }

  /**
   * Validate the ref updates of a push. `git` must be able to see the pushed
   * objects (quarantine environment applied by the caller).
   */
  async checkPush(
    repo: Repository,
    git: Repo,
    updates: RefUpdate[],
    push: PushContext,
    gitEnv?: Record<string, string>,
    /** Set when LightGit merges a pull request: "require pull request" is satisfied */
    opts: { mergeOf?: number } = {},
  ): Promise<ProtectionViolation[]> {
    const rules = await this.rules(repo.id);
    if (rules.length === 0) return [];
    const violations: ProtectionViolation[] = [];
    const admin = await this.isRepoAdmin(repo, push.userId);

    for (const u of updates) {
      if (!u.ref.startsWith('refs/heads/')) continue;
      const branch = u.ref.slice('refs/heads/'.length);
      const rule = bestGlobMatch(rules, branch);
      if (!rule) continue;
      if (admin && !rule.enforceForAdmins) continue;
      const v = (message: string) => violations.push({ ref: u.ref, rule: rule.pattern, message });

      const isDelete = u.newSha === ZERO_SHA;
      const isCreate = u.oldSha === ZERO_SHA;

      if (isDelete) {
        if (rule.blockDeletion) v(`branch "${branch}" is protected and cannot be deleted`);
        continue;
      }
      // Merges performed by LightGit itself have already passed merge checks
      if (push.internalMerge) continue;

      if (!opts.mergeOf && !(await this.isWhitelisted(rule, push.userId))) {
        v(`you are not allowed to push to protected branch "${branch}"`);
        continue;
      }
      if (rule.requirePullRequest && !opts.mergeOf) {
        v(`branch "${branch}" requires changes to be made through a pull request`);
        continue;
      }
      if (!isCreate && rule.blockForcePush) {
        const ff = await this.isFastForward(git, u.oldSha, u.newSha, gitEnv);
        if (!ff) {
          v(`force push to protected branch "${branch}" is not allowed`);
          continue;
        }
      }
      if (rule.requireLinearHistory || rule.requireSignedCommits) {
        const commits = await this.newCommits(git, isCreate ? null : u.oldSha, u.newSha, gitEnv);
        if (rule.requireLinearHistory) {
          const merge = commits.find((c) => c.parents.length > 1);
          if (merge) v(`branch "${branch}" requires linear history; merge commit ${merge.sha.slice(0, 10)} is not allowed`);
        }
        if (rule.requireSignedCommits) {
          for (const c of commits) {
            const state = await this.ctx.services.signatures.verifyCommit(repo.id, c.sha, git, gitEnv, { cache: false });
            if (state.state !== 'verified') {
              v(`branch "${branch}" requires signed commits; ${c.sha.slice(0, 10)} is ${state.state.replace(/_/g, ' ')}`);
              break;
            }
          }
        }
      }
    }
    if (violations.length) {
      this.logger.warn({ repoId: repo.id, user: push.username, violations }, `push rejected by branch protection (${violations.length})`);
    }
    return violations;
  }

  private async isFastForward(git: Repo, oldSha: string, newSha: string, env?: Record<string, string>): Promise<boolean> {
    const res = await git.git.run(['merge-base', '--is-ancestor', oldSha, newSha], { cwd: git.dir, okCodes: [1], ...(env ? { env } : {}) });
    return res.code === 0;
  }

  private async newCommits(git: Repo, oldSha: string | null, newSha: string, env?: Record<string, string>): Promise<Array<{ sha: string; parents: string[] }>> {
    // Commits introduced by this update: reachable from new but not from any existing branch
    // No --max-count: a cap would let violations hide deep in a large push
    const args = ['rev-list', '--parents', newSha];
    if (oldSha) args.push(`^${oldSha}`);
    else args.push('--not', '--branches');
    const out = await git.git.text(args, { cwd: git.dir, maxBuffer: 512 * 1024 * 1024, ...(env ? { env } : {}) });
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha = '', ...parents] = line.split(' ');
        return { sha, parents };
      });
  }
}
