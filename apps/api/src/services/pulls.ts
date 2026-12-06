/**
 * Pull request engine.
 *
 * Refs: every PR keeps `refs/pull/<n>/head` in the BASE repository (fetched
 * from the head repository for cross-fork PRs), so diffs, reviews and merges
 * never depend on the fork still existing. These refs are managed only by
 * LightGit (user pushes to refs/pull/* are rejected in pre-receive).
 *
 * Mergeability is computed with `git merge-tree --write-tree` (no worktree).
 * Merges are built with plumbing (merge-tree + commit-tree, or cherry-pick
 * emulation for rebase) and applied with an atomic update-ref, after the same
 * pre-receive checks a push would get, plus the merge requirements of the
 * branch protection rule (approvals, status checks, up-to-date).
 */
import type { FastifyRequest } from 'fastify';
import type { BranchProtection, Comment, PullRequest, Review, User } from '@lightgit/db';
import { AppError, AUDIT_ACTIONS, bestGlobMatch, parseCsv, type MergeStyle } from '@lightgit/shared';
import { GitError, LOCAL_TRANSPORT_ENV, ZERO_SHA, type GitCommit, type Repo } from '@lightgit/git-core';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import { issueInclude, type IssueWithRelations } from './issues.js';
import { toEventRepo, type RepoWithOwner } from './repos.js';

export type PullWithIssue = PullRequest & { issue: IssueWithRelations };

export interface MergeCheck {
  mergeable: boolean;
  state: 'mergeable' | 'conflicting' | 'blocked' | 'behind' | 'closed' | 'unknown';
  conflicts: string[];
  reasons: string[];
  approvals: number;
  requiredApprovals: number;
  changesRequested: number;
  statusChecks: Array<{ context: string; state: string }>;
  allowedStyles: MergeStyle[];
}

export class PullService {
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'pulls');
  }

  private git(repo: { relPath: string }): Repo {
    return this.ctx.services.git.open(repo);
  }

  headRef(index: number): string {
    return `refs/pull/${index}/head`;
  }

  async get(repoId: string, index: number): Promise<PullWithIssue> {
    const pull = await this.ctx.prisma.pullRequest.findFirst({ where: { repoId, index }, include: { issue: { include: issueInclude } } });
    if (!pull || pull.issue.deletedAt) throw AppError.notFound('Pull request not found');
    return pull;
  }

  async headRepo(pull: PullRequest): Promise<RepoWithOwner | null> {
    if (!pull.headRepoId) return null;
    return this.ctx.services.repos.byId(pull.headRepoId).catch(() => null);
  }

  /* ------------------------------- create ------------------------------- */

  /** Resolve "branch" or "owner:branch" relative to the base repository network */
  async resolveHead(base: RepoWithOwner, head: string): Promise<{ repo: RepoWithOwner; branch: string }> {
    const colon = head.indexOf(':');
    if (colon < 0) return { repo: base, branch: head };
    const owner = head.slice(0, colon);
    const branch = head.slice(colon + 1);
    if (owner.toLowerCase() === base.owner.username.toLowerCase()) return { repo: base, branch };
    const rootId = base.forkFromId ?? base.id;
    const candidates = await this.ctx.prisma.repository.findMany({
      where: { ownerName: { in: [owner, owner.toLowerCase()] }, deletedAt: null, OR: [{ forkFromId: rootId }, { id: rootId }, { forkFromId: base.id }] },
      include: { owner: true },
    });
    const repo = candidates.find((c) => c.owner.username.toLowerCase() === owner.toLowerCase());
    if (!repo) throw AppError.unprocessable(`${owner} has no fork of this repository`);
    return { repo, branch };
  }

  /** Copy the head commit into the base repository under refs/pull/<n>/head */
  private async syncHeadRef(base: RepoWithOwner, headRepo: RepoWithOwner, headSha: string, index: number): Promise<void> {
    const git = this.git(base);
    if (headRepo.id !== base.id) {
      await git.git.run(['fetch', '--quiet', '--no-tags', this.ctx.services.git.storage.pathOf(headRepo.relPath), `+${headSha}:${this.headRef(index)}`], {
        cwd: git.dir,
        env: LOCAL_TRANSPORT_ENV,
      });
    } else {
      await git.updateRef(this.headRef(index), headSha, null);
    }
  }

  async create(
    base: RepoWithOwner,
    input: { title: string; body: string; head: string; base: string; isDraft: boolean; assignees: string[]; labelIds: string[]; milestoneId?: string | null | undefined },
    req: FastifyRequest,
  ): Promise<PullWithIssue> {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    const { repo: headRepo, branch: headBranch } = await this.resolveHead(base, input.head);
    if (headRepo.id !== base.id) {
      if (!base.allowForkPr) throw AppError.forbidden('Pull requests from forks are disabled for this repository');
      await this.ctx.services.perms.assertRepo(req.auth, headRepo, 'code', 'read');
    }
    const baseGit = this.git(base);
    const headGit = this.git(headRepo);
    const baseSha = await baseGit.resolve(`refs/heads/${input.base}`);
    if (!baseSha) throw AppError.unprocessable(`Base branch "${input.base}" does not exist`);
    const headSha = await headGit.resolve(`refs/heads/${headBranch}`);
    if (!headSha) throw AppError.unprocessable(`Head branch "${headBranch}" does not exist`);
    if (headRepo.id === base.id && headBranch === input.base) throw AppError.unprocessable('Head and base must be different branches');

    const existing = await this.ctx.prisma.pullRequest.findFirst({
      where: { baseRepoId: base.id, baseBranch: input.base, headRepoId: headRepo.id, headBranch, prState: 'open' },
      select: { index: true },
    });
    if (existing) throw AppError.conflict(`A pull request for these branches already exists: #${existing.index}`);

    const issue = await this.ctx.services.issues.create(
      base,
      { title: input.title, body: input.body, assignees: input.assignees, labelIds: input.labelIds, milestoneId: input.milestoneId, isPull: true },
      req,
    );
    try {
      await this.syncHeadRef(base, headRepo, headSha, issue.index);
      // Commits only on the head side must exist; otherwise there is nothing to merge
      if (await baseGit.isAncestor(headSha, baseSha)) throw AppError.unprocessable(`There are no new commits on ${input.head} compared to ${input.base}`);
    } catch (err) {
      await this.ctx.prisma.issue.delete({ where: { id: issue.id } });
      await this.ctx.prisma.repository.update({ where: { id: base.id }, data: { numPulls: { decrement: 1 } } });
      await baseGit.deleteRef(this.headRef(issue.index)).catch(() => undefined);
      throw err;
    }
    const pull = await this.ctx.prisma.pullRequest.create({
      data: {
        issueId: issue.id,
        repoId: base.id,
        index: issue.index,
        baseRepoId: base.id,
        baseBranch: input.base,
        baseSha,
        headRepoId: headRepo.id,
        headBranch,
        headSha,
        headLabel: `${headRepo.owner.username}:${headBranch}`,
        isDraft: input.isDraft,
      },
    });
    await this.refresh(base, pull.id);
    await this.ctx.prisma.activity.create({
      data: { actorId: user.id, repoId: base.id, kind: 'create_pull', isPrivate: base.isPrivate, payloadJson: JSON.stringify({ index: pull.index, title: input.title }) },
    });
    await this.ctx.services.contributions.record(user.id, 'pulls');
    this.ctx.events.publish({ type: 'pull_request', action: 'opened', repo: toEventRepo(base), actor: { id: user.id, username: user.username }, pullId: pull.id, pullIndex: pull.index, headSha });
    this.logger.info({ repo: `${base.owner.username}/${base.name}`, index: pull.index, head: pull.headLabel, base: input.base, user: user.username }, `pull request #${pull.index} opened`);
    return this.get(base.id, pull.index);
  }

  /* ------------------------------- refresh ------------------------------ */

  /** Recompute diff stats and mergeability (after create and every push) */
  async refresh(base: RepoWithOwner, pullId: string): Promise<PullRequest> {
    const pull = await this.ctx.prisma.pullRequest.findUniqueOrThrow({ where: { id: pullId } });
    const git = this.git(base);
    const baseSha = (await git.resolve(`refs/heads/${pull.baseBranch}`)) ?? pull.baseSha;
    const headSha = (await git.resolve(this.headRef(pull.index))) ?? pull.headSha;
    const mergeBase = (await git.mergeBase(baseSha, headSha)) ?? '';
    let mergeableState: string = 'unknown';
    let conflicts: string[] = [];
    if (pull.prState === 'open') {
      try {
        const res = await git.mergeTree(baseSha, headSha);
        mergeableState = res.clean ? 'mergeable' : 'conflicting';
        conflicts = res.conflicts;
      } catch (err) {
        this.logger.warn({ pull: pull.index, err: (err as Error).message }, 'merge-tree failed');
      }
    }
    const commits = mergeBase ? await git.commitsBetween(mergeBase, headSha, 250).catch(() => []) : [];
    const limits = { maxFiles: 10_000, maxLines: Number.MAX_SAFE_INTEGER, maxLineChars: 1 };
    const stats = mergeBase ? await this.diffStats(git, mergeBase, headSha).catch(() => ({ files: 0, additions: 0, deletions: 0 })) : { files: 0, additions: 0, deletions: 0 };
    void limits;
    return this.ctx.prisma.pullRequest.update({
      where: { id: pull.id },
      data: {
        baseSha,
        headSha,
        mergeBaseSha: mergeBase,
        mergeableState,
        conflictedFilesJson: JSON.stringify(conflicts),
        numCommits: commits.length,
        numFilesChanged: stats.files,
        numAdditions: stats.additions,
        numDeletions: stats.deletions,
      },
    });
  }

  private async diffStats(git: Repo, base: string, head: string) {
    const out = await git.git.text(['diff', '--numstat', '-M', base, head], { cwd: git.dir });
    let files = 0;
    let additions = 0;
    let deletions = 0;
    for (const line of out.split('\n').filter(Boolean)) {
      const [a = '0', d = '0'] = line.split('\t');
      files += 1;
      additions += a === '-' ? 0 : Number(a);
      deletions += d === '-' ? 0 : Number(d);
    }
    return { files, additions, deletions };
  }

  /**
   * Push subscriber: synchronise open PRs whose head branch moved (same repo
   * or a fork), re-check PRs targeting a moved base branch, mark review
   * comments outdated and dismiss stale approvals.
   */
  async onPush(repoId: string, changes: Array<{ refName: string; newSha: string; oldSha: string }>, actor: { id: string | null; username: string }): Promise<void> {
    for (const change of changes) {
      if (!change.refName.startsWith('refs/heads/')) continue;
      const branch = change.refName.slice('refs/heads/'.length);
      // PRs whose head is this branch
      const asHead = await this.ctx.prisma.pullRequest.findMany({ where: { headRepoId: repoId, headBranch: branch, prState: 'open' } });
      for (const pull of asHead) {
        const base = await this.ctx.services.repos.byId(pull.baseRepoId).catch(() => null);
        if (!base) continue;
        if (change.newSha === ZERO_SHA) continue; // branch deleted: keep the PR on its last head
        const headRepo = await this.headRepo(pull);
        if (!headRepo) continue;
        await this.syncHeadRef(base, headRepo, change.newSha, pull.index);
        const before = pull.headSha;
        const updated = await this.refresh(base, pull.id);
        await this.ctx.services.issues.event(pull.issueId, actor.id, 'pushed', { before, after: updated.headSha, commits: updated.numCommits });
        await this.markOutdated(base, updated);
        await this.dismissStale(base, updated);
        this.ctx.events.publish({ type: 'pull_request', action: 'synchronized', repo: toEventRepo(base), actor, pullId: pull.id, pullIndex: pull.index, headSha: updated.headSha });
        this.logger.info({ repo: `${base.owner.username}/${base.name}`, index: pull.index, head: updated.headSha.slice(0, 10) }, `pull request #${pull.index} synchronized`);
      }
      // PRs targeting this branch: base moved, mergeability may change
      const asBase = await this.ctx.prisma.pullRequest.findMany({ where: { baseRepoId: repoId, baseBranch: branch, prState: 'open' } });
      for (const pull of asBase) {
        const base = await this.ctx.services.repos.byId(pull.baseRepoId).catch(() => null);
        if (base) await this.refresh(base, pull.id);
      }
    }
  }

  /** Review comments whose line content changed in the new head are outdated */
  private async markOutdated(base: RepoWithOwner, pull: PullRequest): Promise<void> {
    const comments = await this.ctx.prisma.comment.findMany({ where: { issueId: pull.issueId, kind: 'review_comment', isOutdated: false, replyToId: null } });
    const git = this.git(base);
    for (const c of comments) {
      if (!c.filePath || !c.commitSha || c.commitSha === pull.headSha) continue;
      const side = c.diffSide === 'LEFT' ? 'LEFT' : 'RIGHT';
      let outdated = false;
      if (side === 'RIGHT') {
        // Did the commented line (or the file) change between the reviewed commit and the new head?
        const out = await git.git.text(['diff', '--unified=0', c.commitSha, pull.headSha, '--', c.filePath], { cwd: git.dir }).catch(() => 'error');
        if (out === 'error') outdated = true;
        else {
          const line = c.line ?? 0;
          const start = c.startLine ?? line;
          for (const m of out.matchAll(/^@@ -(\d+)(?:,(\d+))? /gm)) {
            const s = Number(m[1]);
            const n = m[2] === undefined ? 1 : Number(m[2]);
            const end = n === 0 ? s : s + n - 1;
            if (n === 0 ? s >= start - 1 && s <= line : s <= line && end >= start) outdated = true;
          }
        }
      } else if (pull.mergeBaseSha && c.commitSha) {
        // LEFT-side comments refer to the merge base; outdated if the merge base moved
        const prevBase = await git.mergeBase(pull.baseSha, c.commitSha).catch(() => null);
        outdated = Boolean(prevBase && prevBase !== pull.mergeBaseSha);
      }
      if (outdated) {
        await this.ctx.prisma.comment.updateMany({ where: { OR: [{ id: c.id }, { replyToId: c.id }] }, data: { isOutdated: true } });
      }
    }
  }

  private async dismissStale(base: RepoWithOwner, pull: PullRequest): Promise<void> {
    const rule = await this.ctx.services.protection.ruleFor(base.id, pull.baseBranch);
    if (!rule?.dismissStaleApprovals) return;
    const res = await this.ctx.prisma.review.updateMany({
      where: { pullId: pull.id, state: 'approved', isStale: false, NOT: { commitSha: pull.headSha } },
      data: { isStale: true },
    });
    if (res.count) {
      await this.ctx.services.issues.event(pull.issueId, null, 'reviews_dismissed', { count: res.count, reason: 'new commits pushed' });
      await this.recomputeReviewState(pull.id);
    }
  }

  /* ------------------------------- reviews ------------------------------ */

  async recomputeReviewState(pullId: string): Promise<string> {
    const reviews = await this.ctx.prisma.review.findMany({ where: { pullId, state: { in: ['approved', 'changes_requested'] }, isStale: false }, orderBy: { submittedAt: 'asc' } });
    // Latest decisive review per reviewer counts
    const latest = new Map<string, Review>();
    for (const r of reviews) if (r.reviewerId) latest.set(r.reviewerId, r);
    const states = [...latest.values()].map((r) => r.state);
    const state = states.includes('changes_requested') ? 'changes_requested' : states.includes('approved') ? 'approved' : '';
    await this.ctx.prisma.pullRequest.update({ where: { id: pullId }, data: { reviewState: state } });
    return state;
  }

  async approvals(pullId: string, headSha: string, countStale: boolean): Promise<{ approvals: number; changesRequested: number }> {
    const reviews = await this.ctx.prisma.review.findMany({ where: { pullId, state: { in: ['approved', 'changes_requested'] } }, orderBy: { submittedAt: 'asc' } });
    const latest = new Map<string, Review>();
    for (const r of reviews) if (r.reviewerId) latest.set(r.reviewerId, r);
    let approvals = 0;
    let changesRequested = 0;
    for (const r of latest.values()) {
      if (r.state === 'approved' && (countStale || (!r.isStale && (r.commitSha === headSha || !r.commitSha)) || !r.isStale)) approvals += 1;
      if (r.state === 'changes_requested') changesRequested += 1;
    }
    return { approvals, changesRequested };
  }

  /**
   * Submit a review with inline comments. Positions are validated against the
   * diff of the reviewed commit; the diff hunk around each comment is stored
   * so the thread stays readable after the code changes.
   */
  async submitReview(
    base: RepoWithOwner,
    pull: PullWithIssue,
    input: { event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT' | 'PENDING'; body: string; commitSha?: string | undefined; comments: Array<{ path: string; side: 'LEFT' | 'RIGHT'; line: number; startLine?: number | undefined; body: string }> },
    req: FastifyRequest,
  ): Promise<Review> {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    if (pull.prState !== 'open' && input.event !== 'COMMENT') throw AppError.unprocessable('This pull request is closed');
    if ((input.event === 'APPROVE' || input.event === 'REQUEST_CHANGES') && pull.issue.posterId === user.id) {
      throw AppError.unprocessable('You cannot approve or request changes on your own pull request');
    }
    if (input.event === 'APPROVE' || input.event === 'REQUEST_CHANGES') {
      const perm = await this.ctx.services.perms.repoPermission(req.auth, base);
      if (!['write', 'admin', 'owner'].includes(perm.units.pulls)) throw AppError.forbidden('Only collaborators with write access can approve or request changes');
    }
    if (input.event === 'REQUEST_CHANGES' && !input.body.trim() && input.comments.length === 0) {
      throw AppError.unprocessable('Requesting changes needs a comment');
    }
    const commitSha = input.commitSha ?? pull.headSha;
    if (commitSha !== pull.headSha && !(await this.git(base).isAncestor(commitSha, pull.headSha).catch(() => false))) {
      throw AppError.unprocessable('The reviewed commit is not part of this pull request');
    }

    // Validate positions and capture hunks
    const anchors = await Promise.all(input.comments.map((c) => this.anchor(base, pull, commitSha, c.path, c.side, c.line, c.startLine)));

    const state =
      input.event === 'APPROVE' ? 'approved' : input.event === 'REQUEST_CHANGES' ? 'changes_requested' : input.event === 'PENDING' ? 'pending' : 'commented';
    // Pending reviews accumulate comments: reuse the reviewer's existing draft
    const draft = await this.ctx.prisma.review.findFirst({ where: { pullId: pull.id, reviewerId: user.id, state: 'pending' } });
    const review = draft
      ? await this.ctx.prisma.review.update({
          where: { id: draft.id },
          data: { state, bodyMarkdown: input.body || draft.bodyMarkdown, commitSha, submittedAt: state === 'pending' ? null : new Date() },
        })
      : await this.ctx.prisma.review.create({
          data: { pullId: pull.id, reviewerId: user.id, state, bodyMarkdown: input.body, commitSha, submittedAt: state === 'pending' ? null : new Date() },
        });

    for (let i = 0; i < input.comments.length; i += 1) {
      const c = input.comments[i]!;
      const a = anchors[i]!;
      await this.ctx.services.issues.addComment(base, pull.issue, c.body, req, {
        kind: 'review_comment',
        reviewId: review.id,
        filePath: c.path,
        diffSide: c.side,
        line: c.line,
        startLine: c.startLine ?? null,
        commitSha,
        diffHunk: a,
      });
    }
    if (state !== 'pending') {
      if (input.body.trim()) {
        await this.ctx.services.issues.addComment(base, pull.issue, input.body, req, { kind: 'review_summary', reviewId: review.id });
      }
      // Publishing makes the draft comments visible: they belong to the submitted review now
      await this.ctx.services.issues.event(pull.issueId, user.id, 'reviewed', { state, reviewId: review.id });
      await this.ctx.prisma.reviewRequest.deleteMany({ where: { pullId: pull.id, userId: user.id } });
      await this.recomputeReviewState(pull.id);
      await this.ctx.services.contributions.record(user.id, 'reviews');
      this.ctx.events.publish({
        type: 'pull_request_review',
        action: 'submitted',
        repo: toEventRepo(base),
        actor: { id: user.id, username: user.username },
        pullId: pull.id,
        pullIndex: pull.index,
        reviewId: review.id,
        state,
      });
    }
    this.logger.info({ repo: `${base.owner.username}/${base.name}`, index: pull.index, reviewer: user.username, state, comments: input.comments.length }, `review ${state} on #${pull.index}`);
    return review;
  }

  /** Validate a review comment position; returns the diff hunk text around it */
  async anchor(base: RepoWithOwner, pull: PullRequest, commitSha: string, filePath: string, side: 'LEFT' | 'RIGHT', line: number, startLine?: number): Promise<string> {
    const git = this.git(base);
    const mergeBase = (await git.mergeBase(pull.baseSha, commitSha)) ?? pull.mergeBaseSha;
    const diff = await git.diff(mergeBase, commitSha, { maxFiles: 5000, maxLines: 200_000, maxLineChars: 2000 }, { paths: [filePath] });
    const file = diff.files.find((f) => f.newPath === filePath || f.oldPath === filePath);
    if (!file) throw AppError.unprocessable(`${filePath} is not changed in this pull request`);
    const key = side === 'LEFT' ? 'oldLine' : 'newLine';
    for (const h of file.hunks) {
      const idx = h.lines.findIndex((l) => l[key] === line);
      if (idx >= 0) {
        if (startLine !== undefined && startLine > line) throw AppError.unprocessable('startLine must not be after line');
        const from = Math.max(0, idx - 3);
        return [h.header, ...h.lines.slice(from, idx + 1).map((l) => `${l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}${l.content}`)].join('\n');
      }
    }
    throw AppError.unprocessable(`Line ${line} (${side}) of ${filePath} is not part of the diff`);
  }

  async reply(base: RepoWithOwner, pull: PullWithIssue, parent: Comment, body: string, req: FastifyRequest): Promise<Comment> {
    if (parent.kind !== 'review_comment') throw AppError.unprocessable('Replies are only possible on review comments');
    const root = parent.replyToId ? await this.ctx.prisma.comment.findUniqueOrThrow({ where: { id: parent.replyToId } }) : parent;
    return this.ctx.services.issues.addComment(base, pull.issue, body, req, {
      kind: 'review_comment',
      reviewId: root.reviewId,
      filePath: root.filePath,
      diffSide: root.diffSide,
      line: root.line,
      startLine: root.startLine,
      commitSha: root.commitSha,
      diffHunk: root.diffHunk,
      replyToId: root.id,
      isOutdated: root.isOutdated,
    });
  }

  async setResolved(base: RepoWithOwner, pull: PullWithIssue, comment: Comment, resolved: boolean, req: FastifyRequest): Promise<void> {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    const root = comment.replyToId ? await this.ctx.prisma.comment.findUniqueOrThrow({ where: { id: comment.replyToId } }) : comment;
    const perm = await this.ctx.services.perms.repoPermission(req.auth, base);
    const canWrite = ['write', 'admin', 'owner'].includes(perm.units.pulls);
    if (!canWrite && root.authorId !== user.id && pull.issue.posterId !== user.id) throw AppError.forbidden();
    await this.ctx.prisma.comment.updateMany({
      where: { OR: [{ id: root.id }, { replyToId: root.id }] },
      data: { isResolved: resolved, resolvedById: resolved ? user.id : null },
    });
    await this.ctx.services.issues.event(pull.issueId, user.id, resolved ? 'thread_resolved' : 'thread_unresolved', { commentId: root.id, path: root.filePath });
  }

  async dismissReview(base: RepoWithOwner, pull: PullWithIssue, review: Review, reason: string, req: FastifyRequest): Promise<void> {
    const perm = await this.ctx.services.perms.repoPermission(req.auth, base);
    if (!['admin', 'owner'].includes(perm.level)) throw AppError.forbidden('Only repository administrators can dismiss reviews');
    if (!['approved', 'changes_requested'].includes(review.state)) throw AppError.unprocessable('Only approvals and change requests can be dismissed');
    await this.ctx.prisma.review.update({ where: { id: review.id }, data: { state: 'dismissed', dismissedById: req.user?.id ?? null, dismissReason: reason } });
    await this.ctx.services.issues.event(pull.issueId, req.user?.id ?? null, 'review_dismissed', { reviewId: review.id, reason });
    await this.recomputeReviewState(pull.id);
    this.ctx.events.publish({
      type: 'pull_request_review',
      action: 'dismissed',
      repo: toEventRepo(base),
      actor: { id: req.user?.id ?? null, username: req.user?.username ?? '' },
      pullId: pull.id,
      pullIndex: pull.index,
      reviewId: review.id,
      state: 'dismissed',
    });
  }

  async requestReviewers(base: RepoWithOwner, pull: PullWithIssue, usernames: string[], teamNames: string[], remove: boolean, req: FastifyRequest): Promise<void> {
    const perm = await this.ctx.services.perms.repoPermission(req.auth, base);
    if (!['write', 'admin', 'owner'].includes(perm.units.pulls) && pull.issue.posterId !== req.user?.id) throw AppError.forbidden();
    const users = await this.ctx.prisma.user.findMany({ where: { usernameLower: { in: usernames.map((u) => u.toLowerCase()) }, type: 'user' } });
    const teams = teamNames.length && base.owner.type === 'org' ? await this.ctx.prisma.team.findMany({ where: { orgId: base.ownerId, nameLower: { in: teamNames.map((t) => t.toLowerCase()) } } }) : [];
    if (users.length !== usernames.length || teams.length !== teamNames.length) throw AppError.unprocessable('Unknown reviewer');
    for (const u of users) {
      if (remove) {
        await this.ctx.prisma.reviewRequest.deleteMany({ where: { pullId: pull.id, userId: u.id } });
        continue;
      }
      if (u.id === pull.issue.posterId) throw AppError.unprocessable('The author cannot be requested as reviewer');
      const p = await this.ctx.services.perms.repoPermission({ kind: 'user', userId: u.id, isAdmin: u.isAdmin, via: 'cookie' }, base);
      if (p.level === 'none') throw AppError.unprocessable(`${u.username} cannot read this repository`);
      const exists = await this.ctx.prisma.reviewRequest.findFirst({ where: { pullId: pull.id, userId: u.id } });
      if (!exists) await this.ctx.prisma.reviewRequest.create({ data: { pullId: pull.id, userId: u.id, requestedById: req.user?.id ?? null } });
      await this.ctx.services.issues.event(pull.issueId, req.user?.id ?? null, 'review_requested', { user: u.username });
      await this.ctx.services.notifications.notifyUser(u.id, base, pull.issue, 'review_request', req.user ?? null, `${req.user?.username ?? 'Someone'} requested your review on #${pull.index}`);
    }
    for (const t of teams) {
      if (remove) {
        await this.ctx.prisma.reviewRequest.deleteMany({ where: { pullId: pull.id, teamId: t.id } });
        continue;
      }
      const exists = await this.ctx.prisma.reviewRequest.findFirst({ where: { pullId: pull.id, teamId: t.id } });
      if (!exists) await this.ctx.prisma.reviewRequest.create({ data: { pullId: pull.id, teamId: t.id, requestedById: req.user?.id ?? null } });
      await this.ctx.services.issues.event(pull.issueId, req.user?.id ?? null, 'review_requested', { team: t.name });
      const members = await this.ctx.prisma.teamMember.findMany({ where: { teamId: t.id } });
      for (const m of members) await this.ctx.services.notifications.notifyUser(m.userId, base, pull.issue, 'review_request', req.user ?? null, `Review requested from ${t.name} on #${pull.index}`);
    }
    if (!remove && (users.length || teams.length)) {
      this.ctx.events.publish({ type: 'pull_request', action: 'review_requested', repo: toEventRepo(base), actor: { id: req.user?.id ?? null, username: req.user?.username ?? '' }, pullId: pull.id, pullIndex: pull.index });
    }
  }

  /* ----------------------------- merge checks --------------------------- */

  allowedStyles(base: RepoWithOwner): MergeStyle[] {
    const site = new Set(this.ctx.config.repository.allowed_merge_styles);
    const out: MergeStyle[] = [];
    if (base.allowMerge && site.has('merge')) out.push('merge');
    if (base.allowSquash && site.has('squash')) out.push('squash');
    if (base.allowRebase && site.has('rebase')) out.push('rebase');
    return out;
  }

  async mergeCheck(base: RepoWithOwner, pullId: string, viewer: User | null): Promise<MergeCheck> {
    const pull = await this.refresh(base, pullId);
    const rule: BranchProtection | null = bestGlobMatch(await this.ctx.services.protection.rules(base.id), pull.baseBranch);
    const conflicts = JSON.parse(pull.conflictedFilesJson) as string[];
    const reasons: string[] = [];
    const { approvals, changesRequested } = await this.approvals(pull.id, pull.headSha, false);
    const requiredApprovals = rule?.requiredApprovals ?? 0;
    const required = parseCsv(rule?.requiredStatusChecks ?? '');
    const statuses = await this.ctx.prisma.commitStatus.findMany({ where: { repoId: base.id, sha: pull.headSha }, orderBy: { createdAt: 'desc' } });
    const latest = new Map<string, string>();
    for (const s of statuses) if (!latest.has(s.context)) latest.set(s.context, s.state);
    const statusChecks = required.map((context) => ({ context, state: latest.get(context) ?? 'missing' }));
    const allowedStyles = this.allowedStyles(base);

    let state: MergeCheck['state'] = 'mergeable';
    if (pull.prState !== 'open') {
      state = 'closed';
      reasons.push(`This pull request is ${pull.prState}`);
    } else {
      if (pull.isDraft) reasons.push('This pull request is still a draft');
      if (pull.mergeableState === 'conflicting') {
        state = 'conflicting';
        reasons.push(`Merge conflicts in ${conflicts.length} file(s)`);
      }
      // Admins can bypass merge requirements unless the rule enforces them for admins
      let bypass = false;
      if (viewer && rule && !rule.enforceForAdmins) {
        const p = await this.ctx.services.perms.repoPermission({ kind: 'user', userId: viewer.id, isAdmin: viewer.isAdmin, via: 'cookie' }, base);
        bypass = ['admin', 'owner'].includes(p.level);
      }
      if (rule && !bypass) {
        if (approvals < requiredApprovals) reasons.push(`${requiredApprovals - approvals} more approving review(s) required`);
        if (changesRequested > 0 && requiredApprovals > 0) reasons.push('Changes were requested by a reviewer');
        for (const s of statusChecks) if (s.state !== 'success') reasons.push(`Required status check "${s.context}" is ${s.state}`);
        if (rule.requireUpToDate && pull.mergeBaseSha !== pull.baseSha) {
          reasons.push(`The head branch is behind ${pull.baseBranch}; update it first`);
          if (state === 'mergeable') state = 'behind';
        }
        if (rule.requireLinearHistory && !allowedStyles.some((s) => s !== 'merge')) reasons.push('Linear history is required but only merge commits are enabled');
      }
      if (allowedStyles.length === 0) reasons.push('No merge style is enabled for this repository');
      if (reasons.length && state === 'mergeable') state = 'blocked';
    }
    return { mergeable: reasons.length === 0, state, conflicts, reasons, approvals, requiredApprovals, changesRequested, statusChecks, allowedStyles };
  }

  /* -------------------------------- merge ------------------------------- */

  async merge(
    base: RepoWithOwner,
    pull: PullWithIssue,
    input: { style?: MergeStyle | undefined; title?: string | undefined; message?: string | undefined; deleteBranch: boolean; headSha?: string | undefined },
    req: FastifyRequest,
  ): Promise<{ sha: string; style: MergeStyle }> {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    await this.ctx.services.perms.assertRepo(req.auth, base, 'code', 'write');
    const style = input.style ?? (this.ctx.config.repository.default_merge_style as MergeStyle);
    const check = await this.mergeCheck(base, pull.id, user);
    if (!check.allowedStyles.includes(style)) throw AppError.unprocessable(`Merge style "${style}" is not allowed in this repository`);
    if (!check.mergeable) throw new AppError('conflict', `This pull request cannot be merged: ${check.reasons.join('; ')}`, { reasons: check.reasons, conflicts: check.conflicts });
    const rule = await this.ctx.services.protection.ruleFor(base.id, pull.baseBranch);
    if (style === 'merge' && rule?.requireLinearHistory) throw AppError.unprocessable('The base branch requires linear history: use squash or rebase');

    const fresh = await this.ctx.prisma.pullRequest.findUniqueOrThrow({ where: { id: pull.id } });
    if (input.headSha && input.headSha !== fresh.headSha) throw AppError.conflict('The head branch was updated; review the latest changes before merging');

    const git = this.git(base);
    const baseSha = fresh.baseSha;
    const headSha = fresh.headSha;
    const committer = { name: user.fullName || user.username, email: user.email ?? `${user.username}@users.noreply.lightgit` };
    const title = input.title?.trim() || pull.issue.title;
    let newSha: string;

    try {
      if (style === 'merge') {
        const res = await git.mergeTree(baseSha, headSha);
        if (!res.clean || !res.tree) throw AppError.conflict('Merge conflicts appeared; refresh the pull request');
        const message = `${input.title?.trim() || `Merge pull request #${pull.index} from ${pull.headLabel}`}\n\n${input.message ?? title}`;
        newSha = await git.commitTree(res.tree, [baseSha, headSha], message, committer, committer);
      } else if (style === 'squash') {
        const res = await git.mergeTree(baseSha, headSha);
        if (!res.clean || !res.tree) throw AppError.conflict('Merge conflicts appeared; refresh the pull request');
        const commits = await git.commitsBetween(fresh.mergeBaseSha || baseSha, headSha, 250);
        const body = input.message ?? commits.map((c) => `* ${c.title}`).join('\n');
        const author = await this.squashAuthor(pull, commits, committer);
        newSha = await git.commitTree(res.tree, [baseSha], `${title} (#${pull.index})\n\n${body}`.trimEnd(), author, committer);
      } else {
        newSha = await this.rebase(git, baseSha, fresh.mergeBaseSha || baseSha, headSha, committer);
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof GitError) throw AppError.conflict(`Merge failed: ${err.message}`);
      throw err;
    }

    // Same checks as a push (signed commits etc.); approvals were checked above
    const push = { ...this.ctx.services.repos.pushContext(base, req), internalMerge: false };
    const update = { oldSha: baseSha, newSha, ref: `refs/heads/${pull.baseBranch}` };
    const violations = await this.ctx.services.protection.checkPush(base, git, [update], { ...push, internalMerge: false }, undefined, { mergeOf: pull.index });
    if (violations.length) throw new AppError('protected_branch', violations.map((v) => v.message).join('; '));
    try {
      await git.updateRef(update.ref, newSha, baseSha);
    } catch {
      throw AppError.conflict(`${pull.baseBranch} was updated during the merge; please retry`);
    }

    await this.ctx.prisma.pullRequest.update({
      where: { id: pull.id },
      data: { prState: 'merged', mergedAt: new Date(), mergedById: user.id, mergeCommitSha: newSha, mergeStyle: style, mergeableState: 'unknown' },
    });
    await this.ctx.services.issues.setState(base, pull.issue, 'closed', user, req, { merged: true });
    await this.ctx.services.issues.event(pull.issueId, user.id, 'merged', { sha: newSha, style, base: pull.baseBranch });
    await this.ctx.services.push.postReceive({ context: { ...push, internalMerge: true }, updates: [update], pushOptions: [] });
    await this.closeLinkedIssues(base, pull, user, req, newSha);
    await this.ctx.prisma.activity.create({
      data: { actorId: user.id, repoId: base.id, kind: 'merge_pull', isPrivate: base.isPrivate, payloadJson: JSON.stringify({ index: pull.index, title: pull.issue.title, style }) },
    });
    await this.ctx.services.audit.fromRequest(req, {
      action: AUDIT_ACTIONS.pullMerge,
      targetType: 'repo',
      targetId: base.id,
      targetName: `${base.owner.username}/${base.name}#${pull.index}`,
      detail: { style, sha: newSha },
    });
    this.ctx.events.publish({ type: 'pull_request', action: 'merged', repo: toEventRepo(base), actor: { id: user.id, username: user.username }, pullId: pull.id, pullIndex: pull.index, headSha });
    this.logger.info({ repo: `${base.owner.username}/${base.name}`, index: pull.index, style, sha: newSha.slice(0, 10), user: user.username }, `pull request #${pull.index} merged (${style})`);

    if (input.deleteBranch || base.deleteBranchOnMerge) await this.deleteHeadBranch(pull, req).catch((err) => this.logger.warn({ err: (err as Error).message }, 'could not delete head branch'));
    return { sha: newSha, style };
  }

  private async squashAuthor(pull: PullWithIssue, commits: GitCommit[], fallback: { name: string; email: string }) {
    const poster = pull.issue.poster;
    if (poster) return { name: poster.fullName || poster.username, email: poster.email ?? `${poster.username}@users.noreply.lightgit` };
    const first = commits[0];
    return first ? { name: first.author.name, email: first.author.email } : fallback;
  }

  /**
   * Rebase head commits onto base without a worktree: every commit is
   * replayed with merge-tree using its parent as merge base (cherry-pick).
   * Authors are preserved; the merger becomes the committer.
   */
  private async rebase(git: Repo, baseSha: string, mergeBase: string, headSha: string, committer: { name: string; email: string }): Promise<string> {
    const commits = await git.commitsBetween(mergeBase, headSha, 1000);
    if (commits.some((c) => c.parents.length > 1)) throw AppError.unprocessable('Cannot rebase: the pull request contains merge commits');
    let tip = baseSha;
    for (const c of commits) {
      const parent = c.parents[0] ?? mergeBase;
      const res = await git.git.run(['merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', `--merge-base=${parent}`, tip, c.sha], { cwd: git.dir, okCodes: [1] });
      const parts = res.stdout.toString('utf8').split('\0').filter(Boolean);
      if (res.code !== 0) throw AppError.conflict(`Rebase conflict while applying ${c.sha.slice(0, 10)} "${c.title}": ${parts.slice(1).join(', ')}`);
      const tree = parts[0] as string;
      const tipTree = (await git.git.text(['rev-parse', `${tip}^{tree}`], { cwd: git.dir })).trim();
      if (tree === tipTree) continue; // already applied upstream
      const authorTs = Math.floor(new Date(c.author.date).getTime() / 1000);
      tip = await git.commitTree(tree, [tip], c.message, { name: c.author.name, email: c.author.email, timestamp: authorTs }, committer);
    }
    if (tip === baseSha) throw AppError.unprocessable('Nothing to rebase: all changes are already in the base branch');
    return tip;
  }

  private async closeLinkedIssues(base: RepoWithOwner, pull: PullWithIssue, user: User, req: FastifyRequest, sha: string): Promise<void> {
    if (pull.baseBranch !== base.defaultBranch) return;
    const refs = await this.ctx.prisma.issueReference.findMany({ where: { sourceId: pull.issueId, kind: 'closes' }, include: { target: true } });
    for (const r of refs) {
      if (r.target.isPull || r.target.state !== 'open') continue;
      const targetRepo = r.target.repoId === base.id ? base : await this.ctx.services.repos.byId(r.target.repoId);
      const perm = await this.ctx.services.perms.repoPermission(req.auth, targetRepo);
      if (!['write', 'admin', 'owner'].includes(perm.units.issues)) continue;
      await this.ctx.services.issues.setState(targetRepo, r.target, 'closed', user, req, { pull: pull.index, commit: sha });
    }
  }

  async deleteHeadBranch(pull: PullRequest, req: FastifyRequest): Promise<void> {
    const headRepo = await this.headRepo(pull);
    if (!headRepo) return;
    await this.ctx.services.perms.assertRepo(req.auth, headRepo, 'code', 'write');
    if (pull.headBranch === headRepo.defaultBranch) return;
    const git = this.git(headRepo);
    const sha = await git.resolve(`refs/heads/${pull.headBranch}`);
    if (!sha || sha !== pull.headSha) return; // moved since the merge: keep it
    const push = this.ctx.services.repos.pushContext(headRepo, req);
    const update = { oldSha: sha, newSha: ZERO_SHA, ref: `refs/heads/${pull.headBranch}` };
    const decision = await this.ctx.services.push.preReceive({ context: push, updates: [update], pushOptions: [] });
    if (!decision.allow) return;
    await git.deleteRef(update.ref, sha);
    await this.ctx.services.push.postReceive({ context: push, updates: [update], pushOptions: [] });
    await this.ctx.services.issues.event(pull.issueId, req.user?.id ?? null, 'branch_deleted', { branch: pull.headBranch });
  }

  /* -------------------------- close / reopen / update -------------------------- */

  async setState(base: RepoWithOwner, pull: PullWithIssue, state: 'open' | 'closed', req: FastifyRequest): Promise<void> {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    if (pull.prState === 'merged') throw AppError.unprocessable('A merged pull request cannot be reopened or closed');
    const perm = await this.ctx.services.perms.repoPermission(req.auth, base);
    if (!['write', 'admin', 'owner'].includes(perm.units.pulls) && pull.issue.posterId !== user.id) throw AppError.forbidden();
    if (state === 'open') {
      const headRepo = await this.headRepo(pull);
      const headSha = headRepo ? await this.git(headRepo).resolve(`refs/heads/${pull.headBranch}`) : null;
      if (!headSha) throw AppError.unprocessable('The head branch no longer exists');
      const dup = await this.ctx.prisma.pullRequest.findFirst({
        where: { baseRepoId: pull.baseRepoId, baseBranch: pull.baseBranch, headRepoId: pull.headRepoId, headBranch: pull.headBranch, prState: 'open', NOT: { id: pull.id } },
      });
      if (dup) throw AppError.conflict(`Another open pull request exists for these branches: #${dup.index}`);
      await this.syncHeadRef(base, headRepo as RepoWithOwner, headSha, pull.index);
    }
    await this.ctx.prisma.pullRequest.update({ where: { id: pull.id }, data: { prState: state } });
    await this.ctx.services.issues.setState(base, pull.issue, state, user, req);
    if (state === 'open') await this.refresh(base, pull.id);
    this.ctx.events.publish({ type: 'pull_request', action: state === 'open' ? 'reopened' : 'closed', repo: toEventRepo(base), actor: { id: user.id, username: user.username }, pullId: pull.id, pullIndex: pull.index });
  }

  async setDraft(base: RepoWithOwner, pull: PullWithIssue, draft: boolean, req: FastifyRequest): Promise<void> {
    const perm = await this.ctx.services.perms.repoPermission(req.auth, base);
    if (!['write', 'admin', 'owner'].includes(perm.units.pulls) && pull.issue.posterId !== req.user?.id) throw AppError.forbidden();
    await this.ctx.prisma.pullRequest.update({ where: { id: pull.id }, data: { isDraft: draft } });
    await this.ctx.services.issues.event(pull.issueId, req.user?.id ?? null, draft ? 'converted_to_draft' : 'ready_for_review', {});
    if (!draft) {
      this.ctx.events.publish({ type: 'pull_request', action: 'ready_for_review', repo: toEventRepo(base), actor: { id: req.user?.id ?? null, username: req.user?.username ?? '' }, pullId: pull.id, pullIndex: pull.index });
    }
  }

  /** Bring the head branch up to date with the base (merge or rebase) */
  async updateBranch(base: RepoWithOwner, pull: PullWithIssue, style: 'merge' | 'rebase', req: FastifyRequest): Promise<string> {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    const headRepo = await this.headRepo(pull);
    if (!headRepo) throw AppError.unprocessable('The head repository no longer exists');
    await this.ctx.services.perms.assertRepo(req.auth, headRepo, 'code', 'write');
    const fresh = await this.refresh(base, pull.id);
    if (fresh.mergeBaseSha === fresh.baseSha) throw AppError.unprocessable('The head branch is already up to date');
    const headGit = this.git(headRepo);
    // Bring the base commit into the head repository
    if (headRepo.id !== base.id) {
      await headGit.git.run(['fetch', '--quiet', '--no-tags', this.ctx.services.git.storage.pathOf(base.relPath), `+${fresh.baseSha}:refs/lightgit/update/${fresh.baseSha}`], {
        cwd: headGit.dir,
        env: LOCAL_TRANSPORT_ENV,
      });
    }
    const committer = { name: user.fullName || user.username, email: user.email ?? `${user.username}@users.noreply.lightgit` };
    let newSha: string;
    if (style === 'merge') {
      const res = await headGit.mergeTree(fresh.headSha, fresh.baseSha);
      if (!res.clean || !res.tree) throw AppError.conflict(`Cannot update: conflicts in ${res.conflicts.join(', ')}`);
      newSha = await headGit.commitTree(res.tree, [fresh.headSha, fresh.baseSha], `Merge branch '${pull.baseBranch}' into ${pull.headBranch}`, committer, committer);
    } else {
      newSha = await this.rebase(headGit, fresh.baseSha, fresh.mergeBaseSha, fresh.headSha, committer);
    }
    if (headRepo.id !== base.id) await headGit.deleteRef(`refs/lightgit/update/${fresh.baseSha}`).catch(() => undefined);
    const push = this.ctx.services.repos.pushContext(headRepo, req);
    const update = { oldSha: fresh.headSha, newSha, ref: `refs/heads/${pull.headBranch}` };
    const decision = await this.ctx.services.push.preReceive({ context: push, updates: [update], pushOptions: [] });
    if (!decision.allow) throw new AppError('protected_branch', (decision.error ?? 'Rejected').replace(/^LightGit: /, ''));
    await headGit.updateRef(update.ref, newSha, fresh.headSha);
    await this.ctx.services.push.postReceive({ context: push, updates: [update], pushOptions: [] });
    this.logger.info({ repo: `${base.owner.username}/${base.name}`, index: pull.index, style, sha: newSha.slice(0, 10) }, `head branch of #${pull.index} updated`);
    return newSha;
  }

  /** Merged PRs whose head commit landed via a plain push are marked merged too */
  async detectManualMerges(repoId: string, branch: string, newSha: string): Promise<void> {
    const open = await this.ctx.prisma.pullRequest.findMany({ where: { baseRepoId: repoId, baseBranch: branch, prState: 'open' }, include: { issue: { include: issueInclude } } });
    if (!open.length) return;
    const base = await this.ctx.services.repos.byId(repoId);
    const git = this.git(base);
    for (const pull of open) {
      if (!(await git.isAncestor(pull.headSha, newSha).catch(() => false))) continue;
      await this.ctx.prisma.pullRequest.update({ where: { id: pull.id }, data: { prState: 'merged', mergedAt: new Date(), mergeCommitSha: newSha, mergeStyle: 'merge' } });
      await this.ctx.services.issues.setState(base, pull.issue, 'closed', null, null, { merged: true, manual: true });
      await this.ctx.services.issues.event(pull.issueId, null, 'merged', { sha: newSha, manual: true });
      this.logger.info({ repo: `${base.owner.username}/${base.name}`, index: pull.index }, `pull request #${pull.index} marked as merged (pushed manually)`);
    }
  }
}
