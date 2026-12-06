/**
 * Notifications: per-user inbox with watch-based fan-out and an in-process
 * pub/sub used by the SSE stream (`GET /api/v1/notifications/stream`).
 *
 * Fan-out rules (subject = issue / pull request / release / workflow run):
 *   - repository watchers (mode "watching"), except users ignoring the repo
 *   - "releases_only" watchers only receive release notifications
 *   - participants of the thread (author, assignees, commenters, reviewers)
 *   - never the actor themselves, never users without read access
 * One notification row per (user, subject); repeated activity bumps it to unread.
 */
import { EventEmitter } from 'node:events';
import type { Issue, Notification, User } from '@lightgit/db';
import type { DomainEvent, NotificationKind } from '@lightgit/shared';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import type { RepoWithOwner } from './repos.js';

export class NotificationService {
  private readonly logger: AppLogger;
  /** Emits `user:<id>` with the new unread count */
  readonly bus = new EventEmitter();

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'notifications');
    this.bus.setMaxListeners(0);
  }

  issueUrl(repo: RepoWithOwner, issue: Pick<Issue, 'index' | 'isPull'>): string {
    return `/${repo.owner.username}/${repo.name}/${issue.isPull ? 'pulls' : 'issues'}/${issue.index}`;
  }

  async unreadCount(userId: string): Promise<number> {
    return this.ctx.prisma.notification.count({ where: { userId, status: 'unread' } });
  }

  private async signal(userId: string): Promise<void> {
    if (this.bus.listenerCount(`user:${userId}`) === 0) return;
    this.bus.emit(`user:${userId}`, await this.unreadCount(userId));
  }

  /** Can the user read the repository unit the notification points to? */
  private async canRead(userId: string, repo: RepoWithOwner): Promise<boolean> {
    const u = await this.ctx.prisma.user.findUnique({ where: { id: userId }, select: { id: true, isAdmin: true, isActive: true } });
    if (!u?.isActive) return false;
    const perm = await this.ctx.services.perms.repoPermission({ kind: 'user', userId: u.id, isAdmin: u.isAdmin, via: 'cookie' }, repo);
    return perm.level !== 'none';
  }

  /** Create or bump the notification of one user for one subject */
  async upsert(
    userId: string,
    data: { repoId: string; issueId?: string | null; actionRunId?: string | null; kind: NotificationKind | string; title: string; url: string; actorId: string | null },
  ): Promise<Notification> {
    const existing = await this.ctx.prisma.notification.findFirst({
      where: {
        userId,
        repoId: data.repoId,
        ...(data.issueId ? { issueId: data.issueId } : data.actionRunId ? { actionRunId: data.actionRunId } : { kind: data.kind, url: data.url }),
      },
    });
    const n = existing
      ? await this.ctx.prisma.notification.update({
          where: { id: existing.id },
          data: { status: existing.status === 'pinned' ? 'pinned' : 'unread', title: data.title, kind: data.kind, actorId: data.actorId, url: data.url },
        })
      : await this.ctx.prisma.notification.create({ data: { userId, ...data, issueId: data.issueId ?? null, actionRunId: data.actionRunId ?? null } });
    void this.signal(userId);
    if (this.ctx.services.mailer?.isEnabled) {
      void this.dispatchEmail(userId, data).catch((err) => {
        this.logger.error({ err, userId }, 'failed to dispatch notification email');
      });
    }
    return n;
  }

  private async dispatchEmail(
    userId: string,
    data: { repoId: string; kind: NotificationKind | string; title: string; url: string; actorId: string | null },
  ): Promise<void> {
    const user = await this.ctx.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, emailVerified: true, emailNotifications: true, username: true, fullName: true, isActive: true, deletedAt: true },
    });
    if (!user || !user.isActive || user.deletedAt || !user.email || !user.emailVerified || !user.emailNotifications) {
      return;
    }
    const [repo, actor] = await Promise.all([
      this.ctx.prisma.repository.findUnique({ where: { id: data.repoId }, select: { ownerName: true, name: true } }),
      data.actorId
        ? this.ctx.prisma.user.findUnique({ where: { id: data.actorId }, select: { username: true } })
        : Promise.resolve(null),
    ]);
    await this.ctx.services.mailer.sendNotificationEmail({
      to: user.email,
      recipientName: user.fullName || user.username,
      kind: data.kind,
      title: data.title,
      url: data.url,
      ...(repo ? { repoFullName: `${repo.ownerName}/${repo.name}` } : {}),
      ...(actor ? { actorName: actor.username } : {}),
    });
  }

  /** Direct notification (mention, assignment, review request) */
  async notifyUser(userId: string, repo: RepoWithOwner, issue: Issue, kind: NotificationKind, actor: User | null, title: string): Promise<void> {
    if (actor && actor.id === userId) return;
    if (!(await this.canRead(userId, repo))) return;
    await this.upsert(userId, { repoId: repo.id, issueId: issue.id, kind, title, url: this.issueUrl(repo, issue), actorId: actor?.id ?? null });
  }

  /** Participants of an issue / PR thread */
  private async participants(issueId: string): Promise<Set<string>> {
    const [issue, assignees, commenters, reviewers] = await Promise.all([
      this.ctx.prisma.issue.findUnique({ where: { id: issueId }, select: { posterId: true } }),
      this.ctx.prisma.issueAssignee.findMany({ where: { issueId }, select: { userId: true } }),
      this.ctx.prisma.comment.findMany({ where: { issueId, deletedAt: null }, select: { authorId: true }, distinct: ['authorId'] }),
      this.ctx.prisma.review.findMany({ where: { pull: { issueId } }, select: { reviewerId: true } }),
    ]);
    const ids = new Set<string>();
    if (issue?.posterId) ids.add(issue.posterId);
    assignees.forEach((a) => ids.add(a.userId));
    commenters.forEach((c) => c.authorId && ids.add(c.authorId));
    reviewers.forEach((r) => r.reviewerId && ids.add(r.reviewerId));
    return ids;
  }

  /** Fan out to watchers + participants */
  async fanOut(
    repo: RepoWithOwner,
    actorId: string | null,
    subject: { issueId?: string; actionRunId?: string; kind: NotificationKind | string; title: string; url: string; releasesOnly?: boolean },
  ): Promise<number> {
    const watches = await this.ctx.prisma.watch.findMany({ where: { repoId: repo.id }, select: { userId: true, mode: true } });
    const ignoring = new Set(watches.filter((w) => w.mode === 'ignoring').map((w) => w.userId));
    const recipients = new Set(
      watches.filter((w) => w.mode === 'watching' || (subject.releasesOnly && w.mode === 'releases_only')).map((w) => w.userId),
    );
    if (subject.issueId) for (const p of await this.participants(subject.issueId)) recipients.add(p);
    if (actorId) recipients.delete(actorId);
    let sent = 0;
    for (const userId of recipients) {
      if (ignoring.has(userId)) continue;
      if (!(await this.canRead(userId, repo))) continue;
      await this.upsert(userId, {
        repoId: repo.id,
        issueId: subject.issueId ?? null,
        actionRunId: subject.actionRunId ?? null,
        kind: subject.kind,
        title: subject.title,
        url: subject.url,
        actorId,
      });
      sent += 1;
    }
    if (sent) this.logger.debug({ repo: `${repo.owner.username}/${repo.name}`, kind: subject.kind, recipients: sent }, 'notifications sent');
    return sent;
  }

  /** Domain event subscriber */
  async onEvent(event: DomainEvent): Promise<void> {
    if (!('repo' in event) || !event.repo) return;
    const repo = await this.ctx.services.repos.byId(event.repo.id).catch(() => null);
    if (!repo) return;
    const actorId = event.actor.id;
    switch (event.type) {
      case 'issues':
      case 'issue_comment':
      case 'pull_request':
      case 'pull_request_review': {
        const issueId = 'issueId' in event ? event.issueId : (await this.ctx.prisma.pullRequest.findUnique({ where: { id: event.pullId }, select: { issueId: true } }))?.issueId;
        if (!issueId) return;
        const issue = await this.ctx.prisma.issue.findUnique({ where: { id: issueId } });
        if (!issue) return;
        const interesting =
          event.type === 'issue_comment' ||
          event.type === 'pull_request_review' ||
          (event.type === 'issues' && ['opened', 'closed', 'reopened'].includes(event.action)) ||
          (event.type === 'pull_request' && ['opened', 'closed', 'reopened', 'merged', 'ready_for_review'].includes(event.action));
        if (!interesting) return;
        const verb =
          event.type === 'issue_comment'
            ? 'commented on'
            : event.type === 'pull_request_review'
              ? `reviewed (${event.state.replace('_', ' ')})`
              : event.action;
        await this.fanOut(repo, actorId, {
          issueId: issue.id,
          kind: issue.isPull ? 'pull' : 'issue',
          title: `${event.actor.username} ${verb} #${issue.index}: ${issue.title}`,
          url: this.issueUrl(repo, issue),
        });
        return;
      }
      case 'release':
        if (event.action !== 'published') return;
        await this.fanOut(repo, actorId, {
          kind: 'release',
          title: `${event.actor.username} published ${event.tagName}`,
          url: `/${repo.owner.username}/${repo.name}/releases/tag/${encodeURIComponent(event.tagName)}`,
          releasesOnly: true,
        });
        return;
      case 'workflow_run':
        if (event.action !== 'completed' || event.status === 'success') return;
        // Only the person who triggered a failing run is notified
        if (actorId) {
          await this.upsert(actorId, {
            repoId: repo.id,
            actionRunId: event.runId,
            kind: 'workflow_run',
            title: `Workflow run #${event.runIndex} ${event.status}`,
            url: `/${repo.owner.username}/${repo.name}/actions/runs/${event.runIndex}`,
            actorId: null,
          });
        }
        return;
      default:
        return;
    }
  }
}
