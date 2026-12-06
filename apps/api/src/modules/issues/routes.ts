import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Comment, Issue } from '@lightgit/db';
import {
  AppError,
  REACTIONS,
  commentSchema,
  createIssueSchema,
  createLabelSchema,
  createMilestoneSchema,
  nameSchema,
  paginationSchema,
  safeJsonParse,
  updateIssueSchema,
} from '@lightgit/shared';
import { requireUser } from '../../plugins/auth.js';
import { serializeUserBrief } from '../../serializers.js';
import { pageArgs, sendPage } from '../util.js';
import { loadRepo, repoParams, TRACKER_UNITS } from '../repos/common.js';
import type { IssueWithRelations } from '../../services/issues.js';
import type { RepoWithOwner } from '../../services/repos.js';

const issueParams = repoParams.extend({ index: z.coerce.number().int().min(1) });

export function serializeIssue(repo: RepoWithOwner, i: IssueWithRelations) {
  return {
    id: i.id,
    number: i.index,
    title: i.title,
    body: i.bodyMarkdown,
    state: i.state,
    isPull: i.isPull,
    isLocked: i.isLocked,
    lockReason: i.lockReason,
    numComments: i.numComments,
    author: i.poster ? serializeUserBrief(i.poster) : null,
    labels: i.labels.map((l) => ({ id: l.label.id, name: l.label.name, color: l.label.color, description: l.label.description, exclusive: l.label.exclusive })),
    assignees: i.assignees.map((a) => serializeUserBrief(a.user)),
    milestone: i.milestone ? { id: i.milestone.id, title: i.milestone.title, state: i.milestone.state, dueDate: i.milestone.dueDate?.toISOString() ?? null } : null,
    htmlUrl: `/${repo.owner.username}/${repo.name}/${i.isPull ? 'pulls' : 'issues'}/${i.index}`,
    closedAt: i.closedAt?.toISOString() ?? null,
    createdAt: i.createdAt.toISOString(),
    updatedAt: i.updatedAt.toISOString(),
  };
}

/** Parse a GitHub-like search query: "is:open label:bug assignee:@me author:x milestone:v1 sort:..." */
export function parseIssueQuery(q: string) {
  const out: { text: string[]; state?: string; labels: string[]; assignee?: string; author?: string; mentions?: string; milestone?: string; noAssignee?: boolean; noLabel?: boolean; noMilestone?: boolean } = { text: [], labels: [] };
  for (const token of q.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []) {
    const m = /^([a-z]+):(.+)$/.exec(token);
    const val = m?.[2]?.replace(/^"|"$/g, '') ?? '';
    if (!m) out.text.push(token.replace(/^"|"$/g, ''));
    else if (m[1] === 'is' && (val === 'open' || val === 'closed')) out.state = val;
    else if (m[1] === 'state') out.state = val;
    else if (m[1] === 'label') out.labels.push(val);
    else if (m[1] === 'assignee') out.assignee = val;
    else if (m[1] === 'author') out.author = val;
    else if (m[1] === 'mentions') out.mentions = val;
    else if (m[1] === 'milestone') out.milestone = val;
    else if (m[1] === 'no' && val === 'assignee') out.noAssignee = true;
    else if (m[1] === 'no' && val === 'label') out.noLabel = true;
    else if (m[1] === 'no' && val === 'milestone') out.noMilestone = true;
    else out.text.push(token);
  }
  return out;
}

export const issueRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const svc = ctx.services.issues;

  async function loadIssue(req: Parameters<typeof loadRepo>[1], params: { owner: string; repo: string; index: number }, level: 'read' | 'write' = 'read') {
    const repo = await ctx.services.repos.get(params.owner, params.repo);
    const issue = await svc.get(repo.id, params.index);
    await ctx.services.perms.assertRepo(req.auth, repo, issue.isPull ? 'pulls' : 'issues', level);
    return { repo, issue };
  }

  /* -------------------------------- list -------------------------------- */

  const listQuery = paginationSchema.extend({
    state: z.enum(['open', 'closed', 'all']).default('open'),
    q: z.string().max(500).default(''),
    labels: z.string().max(1000).optional(),
    milestone: z.string().max(100).optional(),
    assignee: z.string().max(100).optional(),
    author: z.string().max(100).optional(),
    type: z.enum(['issues', 'pulls', 'all']).default('issues'),
    sort: z.enum(['created', 'updated', 'comments']).default('created'),
    order: z.enum(['asc', 'desc']).default('desc'),
  });

  app.get('/repos/:owner/:repo/issues', { schema: { tags: ['issues'], summary: 'List issues', params: repoParams, querystring: listQuery } }, async (req, reply) => {
    const { repo } = await loadRepo(ctx, req, req.params, req.query.type === 'pulls' ? 'pulls' : 'issues', 'read');
    const parsed = parseIssueQuery(req.query.q);
    const me = req.user?.username;
    const resolveUser = (u?: string) => (u === '@me' ? me : u);
    const state = parsed.state ?? req.query.state;
    const labels = [...parsed.labels, ...(req.query.labels ? req.query.labels.split(',') : [])].filter(Boolean);
    const assignee = resolveUser(parsed.assignee ?? req.query.assignee);
    const author = resolveUser(parsed.author ?? req.query.author);
    const milestone = parsed.milestone ?? req.query.milestone;
    const text = parsed.text.join(' ').trim();
    const where: Record<string, unknown> = {
      repoId: repo.id,
      deletedAt: null,
      ...(req.query.type === 'issues' ? { isPull: false } : req.query.type === 'pulls' ? { isPull: true } : {}),
      ...(state !== 'all' ? { state } : {}),
      ...(author ? { poster: { usernameLower: author.toLowerCase() } } : {}),
      ...(assignee ? { assignees: { some: { user: { usernameLower: assignee.toLowerCase() } } } } : {}),
      ...(parsed.noAssignee ? { assignees: { none: {} } } : {}),
      ...(parsed.noLabel ? { labels: { none: {} } } : {}),
      ...(parsed.noMilestone ? { milestoneId: null } : milestone ? { milestone: { title: milestone } } : {}),
      ...(text ? { OR: [{ title: { contains: text } }, { bodyMarkdown: { contains: text } }, ...(/^\d+$/.test(text) ? [{ index: Number(text) }] : [])] } : {}),
      ...(labels.length ? { AND: labels.map((name) => ({ labels: { some: { label: { name } } } })) } : {}),
    };
    if (parsed.mentions) where.bodyMarkdown = { contains: `@${resolveUser(parsed.mentions)}` };
    const { skip, take, page, limit } = pageArgs(req.query);
    const orderBy = req.query.sort === 'updated' ? { updatedAt: req.query.order } : req.query.sort === 'comments' ? { numComments: req.query.order } : { index: req.query.order };
    const [rows, total, openCount, closedCount] = await Promise.all([
      ctx.prisma.issue.findMany({ where, include: { labels: { include: { label: true } }, assignees: { include: { user: true } }, milestone: true, poster: true, pull: true }, orderBy, skip, take }),
      ctx.prisma.issue.count({ where }),
      ctx.prisma.issue.count({ where: { ...where, state: 'open' } }),
      ctx.prisma.issue.count({ where: { ...where, state: 'closed' } }),
    ]);
    void reply.header('X-Open-Count', String(openCount)).header('X-Closed-Count', String(closedCount));
    return {
      ...sendPage(
        reply,
        rows.map((r) => ({ ...serializeIssue(repo, r), pull: r.pull ? { state: r.pull.prState, isDraft: r.pull.isDraft, reviewState: r.pull.reviewState, head: r.pull.headLabel, base: r.pull.baseBranch } : null })),
        total,
        page,
        limit,
      ),
      openCount,
      closedCount,
    };
  });

  /* ------------------------------ single ------------------------------- */

  app.post(
    '/repos/:owner/:repo/issues',
    { schema: { tags: ['issues'], summary: 'Create an issue', params: repoParams, body: createIssueSchema }, preHandler: requireUser },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'issues', 'read');
      if (repo.isArchived) throw AppError.forbidden('This repository is archived');
      const issue = await svc.create(repo, { ...req.body, isPull: false }, req);
      return reply.status(201).send(serializeIssue(repo, issue));
    },
  );

  app.get('/repos/:owner/:repo/issues/:index', { schema: { tags: ['issues'], params: issueParams } }, async (req) => {
    const { repo, issue } = await loadIssue(req, req.params);
    const reactions = await svc.reactionSummary({ issueIds: [issue.id] }, req.user?.id ?? null);
    const canTriage = req.user ? await svc.canTriage(repo, req, issue.isPull ? 'pulls' : 'issues') : false;
    const watching = req.user ? await ctx.prisma.watch.findUnique({ where: { userId_repoId: { userId: req.user.id, repoId: repo.id } } }) : null;
    return { ...serializeIssue(repo, issue), reactions: reactions.get(issue.id) ?? [], viewer: { canTriage, canEdit: canTriage || issue.posterId === req.user?.id, watching: watching?.mode ?? null } };
  });

  app.patch(
    '/repos/:owner/:repo/issues/:index',
    { schema: { tags: ['issues'], summary: 'Edit, close or reopen an issue', params: issueParams, body: updateIssueSchema }, preHandler: requireUser },
    async (req) => {
      const { repo, issue } = await loadIssue(req, req.params);
      return serializeIssue(repo, await svc.update(repo, issue, req.body, req));
    },
  );

  app.delete('/repos/:owner/:repo/issues/:index', { schema: { tags: ['issues'], params: issueParams }, preHandler: requireUser }, async (req) => {
    const { repo, issue } = await loadIssue(req, req.params);
    await ctx.services.perms.assertRepo(req.auth, repo, 'settings', 'admin');
    if (issue.isPull) throw AppError.unprocessable('Pull requests cannot be deleted; close them instead');
    await ctx.prisma.issue.update({ where: { id: issue.id }, data: { deletedAt: new Date() } });
    await ctx.prisma.repository.update({ where: { id: repo.id }, data: { numIssues: { decrement: 1 }, ...(issue.state === 'closed' ? { numClosedIssues: { decrement: 1 } } : {}) } });
    if (issue.milestoneId) await svc.refreshMilestone(issue.milestoneId);
    ctx.events.publish({ type: 'issues', action: 'deleted', repo: { id: repo.id, ownerId: repo.ownerId, ownerName: repo.owner.username, name: repo.name, fullName: `${repo.owner.username}/${repo.name}`, isPrivate: repo.isPrivate }, actor: { id: req.user!.id, username: req.user!.username }, issueId: issue.id, issueIndex: issue.index });
    return { ok: true };
  });

  app.put(
    '/repos/:owner/:repo/issues/:index/lock',
    { schema: { tags: ['issues'], params: issueParams, body: z.object({ reason: z.enum(['off-topic', 'too heated', 'resolved', 'spam', '']).default('') }).default({ reason: '' }) }, preHandler: requireUser },
    async (req) => {
      const { repo, issue } = await loadIssue(req, req.params);
      await svc.setLocked(repo, issue, true, req.body.reason, req);
      return { locked: true };
    },
  );

  app.delete('/repos/:owner/:repo/issues/:index/lock', { schema: { tags: ['issues'], params: issueParams }, preHandler: requireUser }, async (req) => {
    const { repo, issue } = await loadIssue(req, req.params);
    await svc.setLocked(repo, issue, false, '', req);
    return { locked: false };
  });

  /* --------------------------- labels / assignees ---------------------------- */

  for (const [method, mode] of [['PUT', 'replace'], ['POST', 'add'], ['DELETE', 'remove']] as const) {
    app.route({
      method,
      url: '/repos/:owner/:repo/issues/:index/labels',
      schema: { tags: ['issues'], summary: `${mode} issue labels`, params: issueParams, body: z.object({ labelIds: z.array(z.string()).max(50) }) },
      preHandler: requireUser,
      handler: async (req) => {
        const { repo, issue } = await loadIssue(req, req.params);
        await svc.setLabels(repo, issue, req.body.labelIds, mode, req);
        return serializeIssue(repo, await svc.get(repo.id, issue.index));
      },
    });
    app.route({
      method,
      url: '/repos/:owner/:repo/issues/:index/assignees',
      schema: { tags: ['issues'], summary: `${mode} issue assignees`, params: issueParams, body: z.object({ assignees: z.array(nameSchema).max(10) }) },
      preHandler: requireUser,
      handler: async (req) => {
        const { repo, issue } = await loadIssue(req, req.params);
        await svc.setAssignees(repo, issue, req.body.assignees, mode, req);
        return serializeIssue(repo, await svc.get(repo.id, issue.index));
      },
    });
  }

  /* -------------------------------- comments ------------------------------- */

  async function serializeComments(comments: Array<Comment & { author: import('@lightgit/db').User | null }>, viewerId: string | null) {
    const reactions = await svc.reactionSummary({ commentIds: comments.map((c) => c.id) }, viewerId);
    return comments.map((c) => serializeComment(c, reactions.get(c.id) ?? []));
  }

  app.get(
    '/repos/:owner/:repo/issues/:index/comments',
    { schema: { tags: ['issues'], params: issueParams, querystring: paginationSchema.extend({ limit: z.coerce.number().int().min(1).max(100).default(100) }) } },
    async (req, reply) => {
      const { issue } = await loadIssue(req, req.params);
      const { skip, take, page, limit } = pageArgs(req.query);
      const where = { issueId: issue.id, deletedAt: null, kind: { in: ['comment', 'review_summary'] } };
      const [rows, total] = await Promise.all([
        ctx.prisma.comment.findMany({ where, include: { author: true }, orderBy: { createdAt: 'asc' }, skip, take }),
        ctx.prisma.comment.count({ where }),
      ]);
      return sendPage(reply, await serializeComments(rows, req.user?.id ?? null), total, page, limit);
    },
  );

  app.post(
    '/repos/:owner/:repo/issues/:index/comments',
    { schema: { tags: ['issues'], summary: 'Comment on an issue or pull request', params: issueParams, body: commentSchema }, preHandler: requireUser },
    async (req, reply) => {
      const { repo, issue } = await loadIssue(req, req.params);
      if (repo.isArchived) throw AppError.forbidden('This repository is archived');
      const c = await svc.addComment(repo, issue, req.body.body, req);
      const full = await ctx.prisma.comment.findUniqueOrThrow({ where: { id: c.id }, include: { author: true } });
      return reply.status(201).send(serializeComment(full, []));
    },
  );

  const commentParams = repoParams.extend({ id: z.string() });
  async function loadComment(req: Parameters<typeof loadRepo>[1], params: { owner: string; repo: string; id: string }) {
    const repo = await ctx.services.repos.get(params.owner, params.repo);
    const comment = await ctx.prisma.comment.findUnique({ where: { id: params.id }, include: { issue: true, author: true } });
    if (!comment || comment.deletedAt || comment.issue.repoId !== repo.id) throw AppError.notFound('Comment not found');
    await ctx.services.perms.assertRepo(req.auth, repo, comment.issue.isPull ? 'pulls' : 'issues', 'read');
    return { repo, comment, issue: comment.issue as Issue };
  }

  app.patch(
    '/repos/:owner/:repo/issues/comments/:id',
    { schema: { tags: ['issues'], params: commentParams, body: commentSchema }, preHandler: requireUser },
    async (req) => {
      const { repo, comment, issue } = await loadComment(req, req.params);
      const c = await svc.editComment(repo, issue, comment, req.body.body, req);
      return serializeComment({ ...c, author: comment.author }, []);
    },
  );

  app.delete('/repos/:owner/:repo/issues/comments/:id', { schema: { tags: ['issues'], params: commentParams }, preHandler: requireUser }, async (req) => {
    const { repo, comment, issue } = await loadComment(req, req.params);
    await svc.deleteComment(repo, issue, comment, req);
    return { ok: true };
  });

  /* -------------------------------- reactions ------------------------------ */

  const reactionBody = z.object({ content: z.enum(REACTIONS) });
  app.put('/repos/:owner/:repo/issues/:index/reactions', { schema: { tags: ['issues'], params: issueParams, body: reactionBody }, preHandler: requireUser }, async (req) => {
    const { issue } = await loadIssue(req, req.params);
    await svc.toggleReaction({ issueId: issue.id }, req.body.content, req.user!, true);
    return (await svc.reactionSummary({ issueIds: [issue.id] }, req.user!.id)).get(issue.id) ?? [];
  });
  app.delete('/repos/:owner/:repo/issues/:index/reactions', { schema: { tags: ['issues'], params: issueParams, body: reactionBody }, preHandler: requireUser }, async (req) => {
    const { issue } = await loadIssue(req, req.params);
    await svc.toggleReaction({ issueId: issue.id }, req.body.content, req.user!, false);
    return (await svc.reactionSummary({ issueIds: [issue.id] }, req.user!.id)).get(issue.id) ?? [];
  });
  app.put('/repos/:owner/:repo/issues/comments/:id/reactions', { schema: { tags: ['issues'], params: commentParams, body: reactionBody }, preHandler: requireUser }, async (req) => {
    const { comment } = await loadComment(req, req.params);
    await svc.toggleReaction({ commentId: comment.id }, req.body.content, req.user!, true);
    return (await svc.reactionSummary({ commentIds: [comment.id] }, req.user!.id)).get(comment.id) ?? [];
  });
  app.delete('/repos/:owner/:repo/issues/comments/:id/reactions', { schema: { tags: ['issues'], params: commentParams, body: reactionBody }, preHandler: requireUser }, async (req) => {
    const { comment } = await loadComment(req, req.params);
    await svc.toggleReaction({ commentId: comment.id }, req.body.content, req.user!, false);
    return (await svc.reactionSummary({ commentIds: [comment.id] }, req.user!.id)).get(comment.id) ?? [];
  });

  /* -------------------------------- timeline ------------------------------- */

  app.get('/repos/:owner/:repo/issues/:index/timeline', { schema: { tags: ['issues'], summary: 'Comments and events in order', params: issueParams } }, async (req) => {
    const { issue } = await loadIssue(req, req.params);
    const [comments, events] = await Promise.all([
      ctx.prisma.comment.findMany({ where: { issueId: issue.id, deletedAt: null, kind: { in: ['comment', 'review_summary'] } }, include: { author: true }, orderBy: { createdAt: 'asc' } }),
      ctx.prisma.issueEvent.findMany({ where: { issueId: issue.id }, orderBy: { createdAt: 'asc' } }),
    ]);
    const actorIds = Array.from(new Set(events.map((e) => e.actorId).filter((x): x is string => Boolean(x))));
    const actors = new Map((await ctx.prisma.user.findMany({ where: { id: { in: actorIds } } })).map((u) => [u.id, serializeUserBrief(u)]));
    const serializedComments = await serializeComments(comments, req.user?.id ?? null);
    const items = [
      ...serializedComments.map((c) => ({ type: 'comment' as const, createdAt: c.createdAt, comment: c })),
      ...events.map((e) => ({
        type: 'event' as const,
        createdAt: e.createdAt.toISOString(),
        event: { id: e.id, kind: e.kind, actor: e.actorId ? (actors.get(e.actorId) ?? null) : null, payload: safeJsonParse(e.payloadJson, {}) },
      })),
    ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return items;
  });

  /* --------------------------------- labels -------------------------------- */

  const labelOut = (l: import('@lightgit/db').Label) => ({ id: l.id, name: l.name, color: l.color, description: l.description, exclusive: l.exclusive, numIssues: l.numIssues, scope: l.orgId ? 'org' : 'repo' });

  app.get('/repos/:owner/:repo/labels', { schema: { tags: ['labels'], params: repoParams } }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, TRACKER_UNITS, 'read');
    const rows = await ctx.prisma.label.findMany({ where: { OR: [{ repoId: repo.id }, ...(repo.owner.type === 'org' ? [{ orgId: repo.ownerId }] : [])] }, orderBy: { name: 'asc' } });
    return rows.map(labelOut);
  });

  app.post('/repos/:owner/:repo/labels', { schema: { tags: ['labels'], params: repoParams, body: createLabelSchema }, preHandler: requireUser }, async (req, reply) => {
    const { repo } = await loadRepo(ctx, req, req.params, TRACKER_UNITS, 'write');
    const dup = await ctx.prisma.label.findFirst({ where: { repoId: repo.id, name: req.body.name } });
    if (dup) throw AppError.conflict('A label with this name already exists');
    return reply.status(201).send(labelOut(await ctx.prisma.label.create({ data: { repoId: repo.id, ...req.body } })));
  });

  app.patch(
    '/repos/:owner/:repo/labels/:id',
    { schema: { tags: ['labels'], params: repoParams.extend({ id: z.string() }), body: createLabelSchema.partial() }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, TRACKER_UNITS, 'write');
      const label = await ctx.prisma.label.findFirst({ where: { id: req.params.id, repoId: repo.id } });
      if (!label) throw AppError.notFound('Label not found');
      return labelOut(await ctx.prisma.label.update({ where: { id: label.id }, data: req.body }));
    },
  );

  app.delete('/repos/:owner/:repo/labels/:id', { schema: { tags: ['labels'], params: repoParams.extend({ id: z.string() }) }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, TRACKER_UNITS, 'write');
    const label = await ctx.prisma.label.findFirst({ where: { id: req.params.id, repoId: repo.id } });
    if (!label) throw AppError.notFound('Label not found');
    await ctx.prisma.label.delete({ where: { id: label.id } });
    return { ok: true };
  });

  /* ------------------------------- milestones ------------------------------ */

  const msOut = (m: import('@lightgit/db').Milestone) => ({
    id: m.id,
    title: m.title,
    description: m.description,
    state: m.state,
    dueDate: m.dueDate?.toISOString() ?? null,
    openIssues: m.numIssues - m.numClosedIssues,
    closedIssues: m.numClosedIssues,
    progress: m.numIssues ? Math.round((m.numClosedIssues / m.numIssues) * 100) : 0,
    closedAt: m.closedAt?.toISOString() ?? null,
    createdAt: m.createdAt.toISOString(),
  });

  app.get(
    '/repos/:owner/:repo/milestones',
    { schema: { tags: ['milestones'], params: repoParams, querystring: z.object({ state: z.enum(['open', 'closed', 'all']).default('open') }) } },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, TRACKER_UNITS, 'read');
      const rows = await ctx.prisma.milestone.findMany({ where: { repoId: repo.id, ...(req.query.state !== 'all' ? { state: req.query.state } : {}) }, orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }] });
      return rows.map(msOut);
    },
  );

  app.post('/repos/:owner/:repo/milestones', { schema: { tags: ['milestones'], params: repoParams, body: createMilestoneSchema }, preHandler: requireUser }, async (req, reply) => {
    const { repo } = await loadRepo(ctx, req, req.params, TRACKER_UNITS, 'write');
    const m = await ctx.prisma.milestone.create({ data: { repoId: repo.id, title: req.body.title, description: req.body.description, dueDate: req.body.dueDate ? new Date(req.body.dueDate) : null } });
    return reply.status(201).send(msOut(m));
  });

  app.patch(
    '/repos/:owner/:repo/milestones/:id',
    { schema: { tags: ['milestones'], params: repoParams.extend({ id: z.string() }), body: createMilestoneSchema.partial().extend({ state: z.enum(['open', 'closed']).optional() }) }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, TRACKER_UNITS, 'write');
      const m = await ctx.prisma.milestone.findFirst({ where: { id: req.params.id, repoId: repo.id } });
      if (!m) throw AppError.notFound('Milestone not found');
      const data: Record<string, unknown> = {};
      if (req.body.title !== undefined) data.title = req.body.title;
      if (req.body.description !== undefined) data.description = req.body.description;
      if (req.body.dueDate !== undefined) data.dueDate = req.body.dueDate ? new Date(req.body.dueDate) : null;
      if (req.body.state && req.body.state !== m.state) {
        data.state = req.body.state;
        data.closedAt = req.body.state === 'closed' ? new Date() : null;
      }
      return msOut(await ctx.prisma.milestone.update({ where: { id: m.id }, data }));
    },
  );

  app.delete('/repos/:owner/:repo/milestones/:id', { schema: { tags: ['milestones'], params: repoParams.extend({ id: z.string() }) }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, TRACKER_UNITS, 'write');
    const m = await ctx.prisma.milestone.findFirst({ where: { id: req.params.id, repoId: repo.id } });
    if (!m) throw AppError.notFound('Milestone not found');
    await ctx.prisma.milestone.delete({ where: { id: m.id } });
    return { ok: true };
  });
};

export function serializeComment(c: Comment & { author: import('@lightgit/db').User | null }, reactions: unknown[]) {
  return {
    id: c.id,
    kind: c.kind,
    body: c.bodyMarkdown,
    author: c.author ? serializeUserBrief(c.author) : null,
    reviewId: c.reviewId,
    path: c.filePath,
    side: c.diffSide,
    line: c.line,
    startLine: c.startLine,
    commitSha: c.commitSha,
    diffHunk: c.diffHunk,
    replyToId: c.replyToId,
    isResolved: c.isResolved,
    isOutdated: c.isOutdated,
    reactions,
    editedAt: c.editedAt?.toISOString() ?? null,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}
