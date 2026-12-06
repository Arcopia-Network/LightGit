/**
 * Issue engine shared by issues and pull requests (they share the #N index).
 *
 * Responsibilities:
 *  - atomic per-repository index allocation
 *  - create / edit / close / reopen / lock, labels, assignees, milestones
 *  - comments and reactions
 *  - timeline events
 *  - cross references (#123, owner/repo#123) and @mentions
 *  - closing keywords from commit messages ("fixes #12") on push
 *  - counters (repository, milestone, label)
 */
import type { FastifyRequest } from 'fastify';
import type { Comment, Issue, Label, Milestone, User } from '@lightgit/db';
import {
  AppError,
  parseIssueReferences,
  parseMentions,
  type DomainEvent,
  type IssueRef,
} from '@lightgit/shared';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import { toEventRepo, type RepoWithOwner } from './repos.js';

export type IssueWithRelations = Issue & {
  labels: Array<{ label: Label }>;
  assignees: Array<{ user: User }>;
  milestone: Milestone | null;
  poster: User | null;
};

export const issueInclude = {
  labels: { include: { label: true } },
  assignees: { include: { user: true } },
  milestone: true,
  poster: true,
} as const;

export interface CreateIssueInput {
  title: string;
  body: string;
  assignees?: string[];
  labelIds?: string[];
  milestoneId?: string | null | undefined;
  isPull?: boolean;
}

export class IssueService {
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'issues');
  }

  /* ------------------------------- lookup ------------------------------- */

  async get(repoId: string, index: number): Promise<IssueWithRelations> {
    const issue = await this.ctx.prisma.issue.findUnique({ where: { repoId_index: { repoId, index } }, include: issueInclude });
    if (!issue || issue.deletedAt) throw AppError.notFound('Issue not found');
    return issue;
  }

  /** Allocate the next #index for a repository (atomic increment) */
  async nextIndex(repoId: string): Promise<number> {
    const repo = await this.ctx.prisma.repository.update({
      where: { id: repoId },
      data: { issueIndexCursor: { increment: 1 } },
      select: { issueIndexCursor: true },
    });
    return repo.issueIndexCursor;
  }

  private actor(req: FastifyRequest | null) {
    return { id: req?.user?.id ?? null, username: req?.user?.username ?? 'system' };
  }

  async event(issueId: string, actorId: string | null, kind: string, payload: Record<string, unknown> = {}): Promise<void> {
    await this.ctx.prisma.issueEvent.create({ data: { issueId, actorId, kind, payloadJson: JSON.stringify(payload) } });
  }

  /* ------------------------------- create ------------------------------- */

  async create(repo: RepoWithOwner, input: CreateIssueInput, req: FastifyRequest): Promise<IssueWithRelations> {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    const canTriage = await this.canTriage(repo, req, input.isPull ? 'pulls' : 'issues');

    if (input.milestoneId) await this.assertMilestone(repo.id, input.milestoneId);
    const labels = input.labelIds?.length ? await this.resolveLabels(repo, input.labelIds) : [];
    const assignees = input.assignees?.length ? await this.resolveAssignees(repo, input.assignees) : [];

    const index = await this.nextIndex(repo.id);
    const issue = await this.ctx.prisma.issue.create({
      data: {
        repoId: repo.id,
        index,
        posterId: user.id,
        title: input.title.trim(),
        bodyMarkdown: input.body,
        isPull: input.isPull ?? false,
        // Only triagers may set metadata on creation (like GitHub)
        milestoneId: canTriage ? (input.milestoneId ?? null) : null,
        labels: canTriage ? { create: labels.map((l) => ({ labelId: l.id, addedById: user.id })) } : undefined,
        assignees: canTriage ? { create: assignees.map((a) => ({ userId: a.id })) } : undefined,
      },
      include: issueInclude,
    });
    await this.ctx.prisma.repository.update({
      where: { id: repo.id },
      data: input.isPull ? { numPulls: { increment: 1 } } : { numIssues: { increment: 1 } },
    });
    if (canTriage && issue.milestoneId) await this.refreshMilestone(issue.milestoneId);
    if (canTriage) for (const l of labels) await this.refreshLabel(l.id);

    await this.processText(repo, issue, issue.bodyMarkdown, user, 'issue');
    if (!input.isPull) {
      await this.ctx.prisma.activity.create({
        data: { actorId: user.id, repoId: repo.id, kind: 'create_issue', isPrivate: repo.isPrivate, payloadJson: JSON.stringify({ index, title: issue.title }) },
      });
      await this.ctx.services.contributions.record(user.id, 'issues');
      this.publish({ type: 'issues', action: 'opened', repo: toEventRepo(repo), actor: this.actor(req), issueId: issue.id, issueIndex: index });
    }
    this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, index, pull: Boolean(input.isPull), user: user.username }, `${input.isPull ? 'pull request' : 'issue'} #${index} opened`);
    return issue;
  }

  private publish(event: DomainEvent): void {
    this.ctx.events.publish(event);
  }

  /* -------------------------------- edit -------------------------------- */

  async update(
    repo: RepoWithOwner,
    issue: IssueWithRelations,
    patch: { title?: string | undefined; body?: string | undefined; state?: 'open' | 'closed' | undefined; milestoneId?: string | null | undefined },
    req: FastifyRequest,
  ): Promise<IssueWithRelations> {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    const unit = issue.isPull ? 'pulls' : 'issues';
    const canTriage = await this.canTriage(repo, req, unit);
    const isAuthor = issue.posterId === user.id;
    if (!canTriage && !isAuthor) throw AppError.forbidden('Only the author or collaborators can edit this');
    if (issue.isLocked && !canTriage) throw AppError.forbidden('This conversation is locked');

    const data: Record<string, unknown> = {};
    if (patch.title !== undefined && patch.title.trim() !== issue.title) {
      data.title = patch.title.trim();
      await this.event(issue.id, user.id, 'renamed', { from: issue.title, to: data.title });
    }
    if (patch.body !== undefined && patch.body !== issue.bodyMarkdown) data.bodyMarkdown = patch.body;
    if (patch.milestoneId !== undefined && patch.milestoneId !== issue.milestoneId) {
      if (!canTriage) throw AppError.forbidden('Only collaborators can change the milestone');
      if (patch.milestoneId) await this.assertMilestone(repo.id, patch.milestoneId);
      data.milestoneId = patch.milestoneId;
      await this.event(issue.id, user.id, patch.milestoneId ? 'milestoned' : 'demilestoned', { milestoneId: patch.milestoneId ?? issue.milestoneId });
    }
    if (Object.keys(data).length) {
      await this.ctx.prisma.issue.update({ where: { id: issue.id }, data });
      if ('milestoneId' in data) {
        if (issue.milestoneId) await this.refreshMilestone(issue.milestoneId);
        if (patch.milestoneId) await this.refreshMilestone(patch.milestoneId);
      }
      if (data.bodyMarkdown !== undefined) await this.processText(repo, issue, String(data.bodyMarkdown), user, 'issue');
      if (!issue.isPull) {
        this.publish({ type: 'issues', action: 'edited', repo: toEventRepo(repo), actor: this.actor(req), issueId: issue.id, issueIndex: issue.index });
      }
    }
    if (patch.state && patch.state !== issue.state) {
      if (issue.isPull) throw AppError.badRequest('Use the pull request endpoints to close or reopen pull requests');
      await this.setState(repo, issue, patch.state, user, req);
    }
    return this.get(repo.id, issue.index);
  }

  /** Close / reopen. Pull requests call this with their own semantics (merged = closed). */
  async setState(repo: RepoWithOwner, issue: Issue, state: 'open' | 'closed', user: User | null, req: FastifyRequest | null, reason: Record<string, unknown> = {}): Promise<void> {
    if (issue.state === state) return;
    await this.ctx.prisma.issue.update({
      where: { id: issue.id },
      data: { state, closedAt: state === 'closed' ? new Date() : null, closedById: state === 'closed' ? (user?.id ?? null) : null },
    });
    const closedDelta = state === 'closed' ? 1 : -1;
    await this.ctx.prisma.repository.update({
      where: { id: repo.id },
      data: issue.isPull ? { numClosedPulls: { increment: closedDelta } } : { numClosedIssues: { increment: closedDelta } },
    });
    if (issue.milestoneId) await this.refreshMilestone(issue.milestoneId);
    await this.event(issue.id, user?.id ?? null, state === 'closed' ? 'closed' : 'reopened', reason);
    await this.ctx.services.boards.onIssueStateChange(issue.id, state).catch((err: unknown) => this.logger.warn({ err }, 'board automation failed'));
    if (!issue.isPull) {
      if (state === 'closed' && user) {
        await this.ctx.prisma.activity.create({
          data: { actorId: user.id, repoId: repo.id, kind: 'close_issue', isPrivate: repo.isPrivate, payloadJson: JSON.stringify({ index: issue.index, title: issue.title }) },
        });
      }
      this.publish({
        type: 'issues',
        action: state === 'closed' ? 'closed' : 'reopened',
        repo: toEventRepo(repo),
        actor: { id: user?.id ?? null, username: user?.username ?? 'system' },
        issueId: issue.id,
        issueIndex: issue.index,
      });
    }
    this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, index: issue.index, state, user: user?.username, ...reason }, `#${issue.index} ${state === 'closed' ? 'closed' : 'reopened'}`);
    void req;
  }

  async setLocked(repo: RepoWithOwner, issue: Issue, locked: boolean, reason: string, req: FastifyRequest): Promise<void> {
    if (!(await this.canTriage(repo, req, issue.isPull ? 'pulls' : 'issues'))) throw AppError.forbidden();
    if (issue.isLocked === locked) return;
    await this.ctx.prisma.issue.update({ where: { id: issue.id }, data: { isLocked: locked, lockReason: locked ? reason : '' } });
    await this.event(issue.id, req.user?.id ?? null, locked ? 'locked' : 'unlocked', locked ? { reason } : {});
  }

  /* ----------------------------- metadata ----------------------------- */

  async canTriage(repo: RepoWithOwner, req: FastifyRequest, unit: 'issues' | 'pulls'): Promise<boolean> {
    const perm = await this.ctx.services.perms.repoPermission(req.auth, repo);
    return ['write', 'admin', 'owner'].includes(perm.units[unit]);
  }

  private async assertMilestone(repoId: string, id: string): Promise<void> {
    const m = await this.ctx.prisma.milestone.findFirst({ where: { id, repoId } });
    if (!m) throw AppError.unprocessable('Milestone not found in this repository');
  }

  /** Repository labels plus labels shared by the owning organization */
  async resolveLabels(repo: RepoWithOwner, ids: string[]): Promise<Label[]> {
    const labels = await this.ctx.prisma.label.findMany({
      where: { id: { in: ids }, OR: [{ repoId: repo.id }, ...(repo.owner.type === 'org' ? [{ orgId: repo.ownerId }] : [])] },
    });
    if (labels.length !== new Set(ids).size) throw AppError.unprocessable('One or more labels do not exist in this repository');
    return labels;
  }

  private async resolveAssignees(repo: RepoWithOwner, usernames: string[]): Promise<User[]> {
    const users = await this.ctx.prisma.user.findMany({ where: { usernameLower: { in: usernames.map((u) => u.toLowerCase()) }, type: 'user' } });
    if (users.length !== new Set(usernames.map((u) => u.toLowerCase())).size) throw AppError.unprocessable('One or more assignees do not exist');
    for (const u of users) {
      const perm = await this.ctx.services.perms.repoPermission({ kind: 'user', userId: u.id, isAdmin: u.isAdmin, via: 'cookie' }, repo);
      if (!['write', 'admin', 'owner'].includes(perm.level)) throw AppError.unprocessable(`${u.username} cannot be assigned: no write access to this repository`);
    }
    return users;
  }

  async setLabels(repo: RepoWithOwner, issue: IssueWithRelations, labelIds: string[], mode: 'replace' | 'add' | 'remove', req: FastifyRequest): Promise<void> {
    if (!(await this.canTriage(repo, req, issue.isPull ? 'pulls' : 'issues'))) throw AppError.forbidden();
    const current = new Set(issue.labels.map((l) => l.label.id));
    const requested = labelIds.length ? await this.resolveLabels(repo, labelIds) : [];
    let target = new Set(current);
    if (mode === 'replace') target = new Set(requested.map((l) => l.id));
    if (mode === 'add') requested.forEach((l) => target.add(l.id));
    if (mode === 'remove') requested.forEach((l) => target.delete(l.id));

    // Exclusive scoped labels ("kind/bug" vs "kind/feature"): adding one removes the others of the scope
    const all = await this.ctx.prisma.label.findMany({ where: { id: { in: [...target, ...current] } } });
    const byId = new Map(all.map((l) => [l.id, l]));
    for (const added of requested.filter((l) => !current.has(l.id) && target.has(l.id))) {
      const scope = added.exclusive && added.name.includes('/') ? added.name.slice(0, added.name.lastIndexOf('/')) : null;
      if (!scope) continue;
      for (const id of [...target]) {
        const l = byId.get(id);
        if (l && l.id !== added.id && l.exclusive && l.name.startsWith(`${scope}/`)) target.delete(id);
      }
    }

    const toAdd = [...target].filter((id) => !current.has(id));
    const toRemove = [...current].filter((id) => !target.has(id));
    const actorId = req.user?.id ?? null;
    for (const id of toAdd) {
      await this.ctx.prisma.issueLabel.create({ data: { issueId: issue.id, labelId: id, addedById: actorId } });
      await this.event(issue.id, actorId, 'labeled', { labelId: id, name: byId.get(id)?.name });
    }
    for (const id of toRemove) {
      await this.ctx.prisma.issueLabel.delete({ where: { issueId_labelId: { issueId: issue.id, labelId: id } } });
      await this.event(issue.id, actorId, 'unlabeled', { labelId: id, name: byId.get(id)?.name });
    }
    for (const id of [...toAdd, ...toRemove]) await this.refreshLabel(id);
    if ((toAdd.length || toRemove.length) && !issue.isPull) {
      this.publish({ type: 'issues', action: toAdd.length ? 'labeled' : 'unlabeled', repo: toEventRepo(repo), actor: this.actor(req), issueId: issue.id, issueIndex: issue.index });
    }
  }

  async setAssignees(repo: RepoWithOwner, issue: IssueWithRelations, usernames: string[], mode: 'replace' | 'add' | 'remove', req: FastifyRequest): Promise<void> {
    if (!(await this.canTriage(repo, req, issue.isPull ? 'pulls' : 'issues'))) throw AppError.forbidden();
    const current = new Map(issue.assignees.map((a) => [a.user.id, a.user]));
    const requested = usernames.length ? (mode === 'remove' ? await this.ctx.prisma.user.findMany({ where: { usernameLower: { in: usernames.map((u) => u.toLowerCase()) } } }) : await this.resolveAssignees(repo, usernames)) : [];
    const target = new Map(mode === 'replace' ? [] : current);
    if (mode !== 'remove') requested.forEach((u) => target.set(u.id, u));
    else requested.forEach((u) => target.delete(u.id));
    if (target.size > 10) throw AppError.unprocessable('At most 10 assignees are allowed');
    const actorId = req.user?.id ?? null;
    for (const [id, u] of target) {
      if (current.has(id)) continue;
      await this.ctx.prisma.issueAssignee.create({ data: { issueId: issue.id, userId: id } });
      await this.event(issue.id, actorId, 'assigned', { user: u.username });
      await this.ctx.services.notifications.notifyUser(u.id, repo, issue, issue.isPull ? 'pull' : 'issue', req.user ?? null, `${req.user?.username ?? 'Someone'} assigned you to #${issue.index}`);
    }
    for (const [id, u] of current) {
      if (target.has(id)) continue;
      await this.ctx.prisma.issueAssignee.delete({ where: { issueId_userId: { issueId: issue.id, userId: id } } });
      await this.event(issue.id, actorId, 'unassigned', { user: u.username });
    }
    if (!issue.isPull) this.publish({ type: 'issues', action: 'assigned', repo: toEventRepo(repo), actor: this.actor(req), issueId: issue.id, issueIndex: issue.index });
  }

  async refreshMilestone(id: string): Promise<void> {
    const [total, closed] = await Promise.all([
      this.ctx.prisma.issue.count({ where: { milestoneId: id, deletedAt: null } }),
      this.ctx.prisma.issue.count({ where: { milestoneId: id, deletedAt: null, state: 'closed' } }),
    ]);
    await this.ctx.prisma.milestone.update({ where: { id }, data: { numIssues: total, numClosedIssues: closed } }).catch(() => undefined);
  }

  async refreshLabel(id: string): Promise<void> {
    const n = await this.ctx.prisma.issueLabel.count({ where: { labelId: id, issue: { state: 'open', deletedAt: null } } });
    await this.ctx.prisma.label.update({ where: { id }, data: { numIssues: n } }).catch(() => undefined);
  }

  /* ------------------------------ comments ------------------------------ */

  async addComment(repo: RepoWithOwner, issue: Issue, body: string, req: FastifyRequest, extra: Partial<Comment> = {}): Promise<Comment> {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    if (issue.isLocked && !(await this.canTriage(repo, req, issue.isPull ? 'pulls' : 'issues'))) {
      throw AppError.forbidden('This conversation is locked to collaborators');
    }
    const comment = await this.ctx.prisma.comment.create({
      data: {
        issueId: issue.id,
        authorId: user.id,
        bodyMarkdown: body,
        kind: extra.kind ?? 'comment',
        reviewId: extra.reviewId ?? null,
        filePath: extra.filePath ?? null,
        diffSide: extra.diffSide ?? null,
        line: extra.line ?? null,
        startLine: extra.startLine ?? null,
        commitSha: extra.commitSha ?? null,
        diffHunk: extra.diffHunk ?? null,
        replyToId: extra.replyToId ?? null,
      },
    });
    await this.ctx.prisma.issue.update({ where: { id: issue.id }, data: { numComments: { increment: 1 } } });
    await this.processText(repo, issue, body, user, 'comment');
    await this.ctx.prisma.activity.create({
      data: { actorId: user.id, repoId: repo.id, kind: 'comment', isPrivate: repo.isPrivate, payloadJson: JSON.stringify({ index: issue.index, pull: issue.isPull, commentId: comment.id }) },
    });
    this.publish({ type: 'issue_comment', action: 'created', repo: toEventRepo(repo), actor: this.actor(req), issueId: issue.id, issueIndex: issue.index, commentId: comment.id, isPull: issue.isPull });
    this.logger.debug({ repo: `${repo.owner.username}/${repo.name}`, index: issue.index, commentId: comment.id, kind: comment.kind }, 'comment added');
    return comment;
  }

  async editComment(repo: RepoWithOwner, issue: Issue, comment: Comment, body: string, req: FastifyRequest): Promise<Comment> {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    if (comment.authorId !== user.id && !(await this.canAdmin(repo, req))) throw AppError.forbidden('Only the author can edit this comment');
    const updated = await this.ctx.prisma.comment.update({ where: { id: comment.id }, data: { bodyMarkdown: body, editedAt: new Date() } });
    await this.processText(repo, issue, body, user, 'comment');
    this.publish({ type: 'issue_comment', action: 'edited', repo: toEventRepo(repo), actor: this.actor(req), issueId: issue.id, issueIndex: issue.index, commentId: comment.id, isPull: issue.isPull });
    return updated;
  }

  async deleteComment(repo: RepoWithOwner, issue: Issue, comment: Comment, req: FastifyRequest): Promise<void> {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    if (comment.authorId !== user.id && !(await this.canTriage(repo, req, issue.isPull ? 'pulls' : 'issues'))) throw AppError.forbidden();
    await this.ctx.prisma.comment.update({ where: { id: comment.id }, data: { deletedAt: new Date(), bodyMarkdown: '' } });
    await this.ctx.prisma.issue.update({ where: { id: issue.id }, data: { numComments: { decrement: 1 } } });
    this.publish({ type: 'issue_comment', action: 'deleted', repo: toEventRepo(repo), actor: this.actor(req), issueId: issue.id, issueIndex: issue.index, commentId: comment.id, isPull: issue.isPull });
  }

  private async canAdmin(repo: RepoWithOwner, req: FastifyRequest): Promise<boolean> {
    const perm = await this.ctx.services.perms.repoPermission(req.auth, repo);
    return ['admin', 'owner'].includes(perm.level);
  }

  /* ------------------------------ reactions ----------------------------- */

  async toggleReaction(target: { issueId?: string; commentId?: string }, content: string, user: User, add: boolean): Promise<void> {
    const where = { userId: user.id, content, issueId: target.issueId ?? null, commentId: target.commentId ?? null };
    const existing = await this.ctx.prisma.reaction.findFirst({ where });
    if (add && !existing) await this.ctx.prisma.reaction.create({ data: where });
    if (!add && existing) await this.ctx.prisma.reaction.delete({ where: { id: existing.id } });
  }

  async reactionSummary(target: { issueIds?: string[]; commentIds?: string[] }, viewerId: string | null) {
    const rows = await this.ctx.prisma.reaction.findMany({
      where: { OR: [...(target.issueIds?.length ? [{ issueId: { in: target.issueIds } }] : []), ...(target.commentIds?.length ? [{ commentId: { in: target.commentIds } }] : [])] },
      include: { },
    });
    const userIds = Array.from(new Set(rows.map((r) => r.userId)));
    const users = new Map((await this.ctx.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, username: true } })).map((u) => [u.id, u.username]));
    const out = new Map<string, Array<{ content: string; count: number; users: string[]; viewerReacted: boolean }>>();
    for (const r of rows) {
      const key = r.commentId ?? r.issueId ?? '';
      const list = out.get(key) ?? [];
      let entry = list.find((e) => e.content === r.content);
      if (!entry) {
        entry = { content: r.content, count: 0, users: [], viewerReacted: false };
        list.push(entry);
      }
      entry.count += 1;
      if (entry.users.length < 10) entry.users.push(users.get(r.userId) ?? '');
      if (r.userId === viewerId) entry.viewerReacted = true;
      out.set(key, list);
    }
    return out;
  }

  /* ---------------------------- references ------------------------------ */

  /**
   * Handle #refs and @mentions in issue bodies and comments:
   *  - creates cross references (with a timeline event on the target)
   *  - notifies mentioned users who can read the repository
   */
  async processText(repo: RepoWithOwner, source: Issue, text: string, actor: User, origin: 'issue' | 'comment'): Promise<void> {
    if (!text) return;
    for (const ref of parseIssueReferences(text).slice(0, 50)) {
      const target = await this.resolveRef(repo, ref);
      if (!target || target.id === source.id) continue;
      const kind = ref.action === 'closes' && source.isPull ? 'closes' : 'mention';
      const created = await this.ctx.prisma.issueReference
        .create({ data: { sourceId: source.id, targetId: target.id, kind } })
        .then(() => true)
        .catch(() => false); // unique: already referenced
      if (created) {
        await this.event(target.id, actor.id, 'referenced', {
          fromRepo: `${repo.owner.username}/${repo.name}`,
          fromIndex: source.index,
          fromTitle: source.title,
          fromIsPull: source.isPull,
          kind,
        });
      }
    }
    const mentions = parseMentions(text).slice(0, 50);
    if (mentions.length) {
      const users = await this.ctx.prisma.user.findMany({ where: { usernameLower: { in: mentions.map((m) => m.toLowerCase()) }, type: 'user', isActive: true } });
      for (const u of users) {
        if (u.id === actor.id) continue;
        const perm = await this.ctx.services.perms.repoPermission({ kind: 'user', userId: u.id, isAdmin: u.isAdmin, via: 'cookie' }, repo);
        if (perm.level === 'none') continue;
        await this.ctx.services.notifications.notifyUser(u.id, repo, source, 'mention', actor, `${actor.username} mentioned you in #${source.index}`);
      }
    }
    void origin;
  }

  private async resolveRef(repo: RepoWithOwner, ref: IssueRef): Promise<Issue | null> {
    let targetRepoId = repo.id;
    if (ref.owner && ref.repo) {
      const other = await this.ctx.services.repos.find(ref.owner, ref.repo);
      if (!other) return null;
      targetRepoId = other.id;
    }
    const issue = await this.ctx.prisma.issue.findUnique({ where: { repoId_index: { repoId: targetRepoId, index: ref.index } } });
    return issue && !issue.deletedAt ? issue : null;
  }

  /**
   * Closing keywords in commits pushed to the default branch close issues
   * ("fixes #12", "closes owner/repo#3"). Other commits create references.
   */
  async onPush(event: Extract<DomainEvent, { type: 'push' }>): Promise<void> {
    const repo = await this.ctx.services.repos.byId(event.repo.id).catch(() => null);
    if (!repo || !event.actor.id) return;
    const actor = await this.ctx.prisma.user.findUnique({ where: { id: event.actor.id } });
    if (!actor) return;
    for (const change of event.changes) {
      if (!change.refName.startsWith('refs/heads/') || change.changeType === 'delete') continue;
      const onDefault = change.refName === `refs/heads/${repo.defaultBranch}`;
      for (const commit of change.commits.slice(-100)) {
        for (const ref of parseIssueReferences(commit.message)) {
          const target = await this.resolveRef(repo, ref);
          if (!target) continue;
          const targetRepo = target.repoId === repo.id ? repo : await this.ctx.services.repos.byId(target.repoId);
          // The pusher must be able to write the target repository to close or reference it
          const perm = await this.ctx.services.perms.repoPermission({ kind: 'user', userId: actor.id, isAdmin: actor.isAdmin, via: 'cookie' }, targetRepo);
          if (perm.level === 'none') continue;
          await this.event(target.id, actor.id, 'commit_referenced', { sha: commit.sha, repo: `${repo.owner.username}/${repo.name}`, title: commit.message.split('\n')[0] });
          if (ref.action === 'closes' && onDefault && target.state === 'open' && !target.isPull && ['write', 'admin', 'owner'].includes(perm.units.issues)) {
            await this.setState(targetRepo, target, 'closed', actor, null, { commit: commit.sha });
          }
        }
      }
    }
  }
}
