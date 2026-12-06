/**
 * Webhook payloads in a GitHub-compatible shape (most CI systems and chat
 * integrations understand them), plus Slack / Discord message formatting.
 */
import type { User } from '@lightgit/db';
import type { DomainEvent } from '@lightgit/shared';
import { ZERO_SHA } from '@lightgit/git-core';
import type { AppContext } from '../context.js';
import { avatarFor } from '../serializers.js';
import type { RepoWithOwner } from './repos.js';

export class WebhookPayloadService {
  constructor(private readonly ctx: AppContext) {}

  private base(): string {
    return this.ctx.config.server.base_url;
  }

  userPayload(u: Pick<User, 'id' | 'username' | 'fullName' | 'email' | 'avatarUrl'> | null) {
    if (!u) return null;
    return {
      id: u.id,
      login: u.username,
      username: u.username,
      full_name: u.fullName,
      email: u.email ?? '',
      avatar_url: `${this.base()}${avatarFor(u)}`.replace(`${this.base()}http`, 'http'),
      html_url: `${this.base()}/${u.username}`,
    };
  }

  repoPayload(repo: RepoWithOwner) {
    const full = `${repo.owner.username}/${repo.name}`;
    return {
      id: repo.id,
      name: repo.name,
      full_name: full,
      owner: this.userPayload(repo.owner),
      private: repo.isPrivate,
      fork: repo.isFork,
      archived: repo.isArchived,
      description: repo.description,
      default_branch: repo.defaultBranch,
      html_url: `${this.base()}/${full}`,
      clone_url: `${this.base()}/${full}.git`,
      ssh_url: `ssh://${this.ctx.config.ssh.user}@${this.ctx.config.ssh.domain}:${this.ctx.config.ssh.public_port}/${full}.git`,
      stars_count: repo.numStars,
      forks_count: repo.numForks,
      created_at: repo.createdAt.toISOString(),
      updated_at: repo.updatedAt.toISOString(),
    };
  }

  private async actor(id: string | null) {
    if (!id) return null;
    const u = await this.ctx.prisma.user.findUnique({ where: { id } });
    return this.userPayload(u);
  }

  private async issuePayload(repo: RepoWithOwner, issueId: string) {
    const issue = await this.ctx.prisma.issue.findUnique({
      where: { id: issueId },
      include: { poster: true, labels: { include: { label: true } }, assignees: { include: { user: true } }, milestone: true },
    });
    if (!issue) return null;
    const full = `${repo.owner.username}/${repo.name}`;
    return {
      id: issue.id,
      number: issue.index,
      title: issue.title,
      body: issue.bodyMarkdown,
      state: issue.state,
      locked: issue.isLocked,
      user: this.userPayload(issue.poster),
      labels: issue.labels.map((l) => ({ id: l.label.id, name: l.label.name, color: l.label.color.replace('#', '') })),
      assignees: issue.assignees.map((a) => this.userPayload(a.user)),
      milestone: issue.milestone ? { id: issue.milestone.id, title: issue.milestone.title, state: issue.milestone.state } : null,
      comments: issue.numComments,
      html_url: `${this.base()}/${full}/${issue.isPull ? 'pulls' : 'issues'}/${issue.index}`,
      created_at: issue.createdAt.toISOString(),
      updated_at: issue.updatedAt.toISOString(),
      closed_at: issue.closedAt?.toISOString() ?? null,
    };
  }

  private async pullPayload(repo: RepoWithOwner, pullId: string) {
    const pull = await this.ctx.prisma.pullRequest.findUnique({ where: { id: pullId } });
    if (!pull) return null;
    const issue = await this.issuePayload(repo, pull.issueId);
    const headRepo = pull.headRepoId ? await this.ctx.services.repos.byId(pull.headRepoId).catch(() => null) : null;
    return {
      ...issue,
      id: pull.id,
      draft: pull.isDraft,
      merged: pull.prState === 'merged',
      merged_at: pull.mergedAt?.toISOString() ?? null,
      merge_commit_sha: pull.mergeCommitSha || null,
      mergeable: pull.mergeableState === 'mergeable',
      mergeable_state: pull.mergeableState,
      state: pull.prState === 'merged' ? 'closed' : pull.prState,
      head: { ref: pull.headBranch, sha: pull.headSha, label: pull.headLabel, repo: headRepo ? this.repoPayload(headRepo) : null },
      base: { ref: pull.baseBranch, sha: pull.baseSha, label: `${repo.owner.username}:${pull.baseBranch}`, repo: this.repoPayload(repo) },
      commits: pull.numCommits,
      additions: pull.numAdditions,
      deletions: pull.numDeletions,
      changed_files: pull.numFilesChanged,
    };
  }

  /**
   * Payload(s) for a domain event. `ref` is returned for push / create /
   * delete so hooks can apply their branch filter.
   */
  async build(event: DomainEvent, repo: RepoWithOwner): Promise<Array<{ payload: Record<string, unknown>; ref?: string }>> {
    const common = { repository: this.repoPayload(repo), sender: await this.actor(event.actor.id) };
    switch (event.type) {
      case 'push': {
        const pusher = event.actor.id ? await this.ctx.prisma.user.findUnique({ where: { id: event.actor.id } }) : null;
        return event.changes.map((c) => {
          const commits = c.commits.map((m) => ({
            id: m.sha,
            message: m.message,
            timestamp: m.timestamp,
            url: `${this.base()}/${repo.owner.username}/${repo.name}/commit/${m.sha}`,
            author: { name: m.authorName, email: m.authorEmail },
            committer: { name: m.authorName, email: m.authorEmail },
          }));
          return {
            ref: c.refName,
            payload: {
              ref: c.refName,
              before: c.oldSha,
              after: c.newSha,
              created: c.oldSha === ZERO_SHA,
              deleted: c.newSha === ZERO_SHA,
              forced: c.changeType === 'force',
              compare_url: `${this.base()}/${repo.owner.username}/${repo.name}/compare/${c.oldSha.slice(0, 10)}...${c.newSha.slice(0, 10)}`,
              commits,
              head_commit: commits[commits.length - 1] ?? null,
              total_commits: commits.length,
              pusher: pusher ? { name: pusher.username, email: pusher.email ?? '' } : { name: event.actor.username, email: '' },
              ...common,
            },
          };
        });
      }
      case 'create':
      case 'delete':
        return [{ ref: event.refName, payload: { ref: event.refName, ref_type: event.refType, ...common } }];
      case 'issues':
        return [{ payload: { action: event.action, number: event.issueIndex, issue: await this.issuePayload(repo, event.issueId), ...common } }];
      case 'issue_comment': {
        const comment = await this.ctx.prisma.comment.findUnique({ where: { id: event.commentId }, include: { author: true } });
        return [
          {
            payload: {
              action: event.action,
              issue: { ...(await this.issuePayload(repo, event.issueId)), pull_request: event.isPull ? {} : undefined },
              comment: comment
                ? { id: comment.id, body: comment.bodyMarkdown, user: this.userPayload(comment.author), created_at: comment.createdAt.toISOString(), updated_at: comment.updatedAt.toISOString() }
                : null,
              is_pull: event.isPull,
              ...common,
            },
          },
        ];
      }
      case 'pull_request': {
        const action = event.action === 'merged' ? 'closed' : event.action === 'synchronized' ? 'synchronize' : event.action;
        return [{ payload: { action, number: event.pullIndex, pull_request: await this.pullPayload(repo, event.pullId), ...common } }];
      }
      case 'pull_request_review': {
        const review = await this.ctx.prisma.review.findUnique({ where: { id: event.reviewId }, include: { reviewer: true } });
        return [
          {
            payload: {
              action: event.action,
              review: review ? { id: review.id, state: review.state, body: review.bodyMarkdown, commit_id: review.commitSha, user: this.userPayload(review.reviewer), submitted_at: review.submittedAt?.toISOString() ?? null } : null,
              pull_request: await this.pullPayload(repo, event.pullId),
              ...common,
            },
          },
        ];
      }
      case 'release': {
        const release = await this.ctx.prisma.release.findUnique({ where: { id: event.releaseId }, include: { assets: true, author: true } });
        return [
          {
            payload: {
              action: event.action,
              release: release
                ? {
                    id: release.id,
                    tag_name: release.tagName,
                    target_commitish: release.targetCommitish,
                    name: release.title,
                    body: release.bodyMarkdown,
                    draft: release.isDraft,
                    prerelease: release.isPrerelease,
                    author: this.userPayload(release.author),
                    html_url: `${this.base()}/${repo.owner.username}/${repo.name}/releases/tag/${encodeURIComponent(release.tagName)}`,
                    assets: release.assets.map((a) => ({
                      id: a.id,
                      name: a.name,
                      size: Number(a.size),
                      browser_download_url: `${this.base()}/api/v1/repos/${repo.owner.username}/${repo.name}/releases/download/${encodeURIComponent(release.tagName)}/${encodeURIComponent(a.name)}`,
                    })),
                    published_at: release.publishedAt?.toISOString() ?? null,
                  }
                : { id: event.releaseId, tag_name: event.tagName },
              ...common,
            },
          },
        ];
      }
      case 'fork':
        return [{ payload: { forkee: this.repoPayload(await this.ctx.services.repos.byId(event.forkRepo.id)), ...common } }];
      case 'wiki':
        return [{ payload: { action: event.action, page: { slug: event.slug, html_url: `${this.base()}/${repo.owner.username}/${repo.name}/wiki/${event.slug}` }, ...common } }];
      case 'status':
        return [{ payload: { sha: event.sha, state: event.state, context: event.context, target_url: event.targetUrl, description: event.description, ...common } }];
      case 'workflow_run':
        return [
          {
            payload: {
              action: event.action,
              workflow_run: {
                id: event.runId,
                run_number: event.runIndex,
                status: event.action === 'completed' ? 'completed' : 'queued',
                conclusion: event.action === 'completed' ? event.status : null,
                html_url: `${this.base()}/${repo.owner.username}/${repo.name}/actions/runs/${event.runIndex}`,
              },
              ...common,
            },
          },
        ];
      case 'package':
        return [{ payload: { action: event.action, package: { id: event.packageId, type: event.packageType, name: event.packageName, version: event.version }, ...common } }];
      case 'repository.created':
      case 'repository.deleted':
      case 'repository.transferred':
        return [{ payload: { action: event.type.split('.')[1], ...common } }];
      default:
        return [];
    }
  }

  /** One-line summary for chat integrations */
  summary(event: string, p: Record<string, any>): string {
    const repo = p.repository?.full_name ?? '';
    const who = p.sender?.login ?? p.pusher?.name ?? 'someone';
    switch (event) {
      case 'push':
        return `[${repo}] ${who} pushed ${p.total_commits ?? 0} commit(s) to ${String(p.ref ?? '').replace('refs/heads/', '')}`;
      case 'pull_request':
        return `[${repo}] ${who} ${p.action} pull request #${p.number}: ${p.pull_request?.title ?? ''}`;
      case 'issues':
        return `[${repo}] ${who} ${p.action} issue #${p.number}: ${p.issue?.title ?? ''}`;
      case 'issue_comment':
        return `[${repo}] ${who} commented on #${p.issue?.number}: ${String(p.comment?.body ?? '').slice(0, 200)}`;
      case 'release':
        return `[${repo}] ${who} ${p.action} release ${p.release?.tag_name ?? ''}`;
      case 'ping':
        return `[${repo}] webhook test from LightGit`;
      default:
        return `[${repo}] ${event} by ${who}`;
    }
  }

  chatMessage(kind: 'slack' | 'discord', event: string, payload: Record<string, unknown>): Record<string, unknown> {
    const text = this.summary(event, payload);
    return kind === 'slack' ? { text } : { content: text, username: this.ctx.settings.appName };
  }
}
