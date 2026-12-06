/**
 * Social and discovery endpoints:
 *   - activity feeds: dashboard (repos you watch + users you follow), user
 *     public activity, repository activity, organization activity
 *   - contribution heatmap per user
 *   - global search: repositories, issues / pull requests, users, code
 *   - per-repository code search and index status / rebuild
 *
 * Every list filters private data by the caller's read permissions.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Activity, Repository, User } from '@lightgit/db';
import { AppError, paginationSchema, safeJsonParse, type AuthSubject } from '@lightgit/shared';
import { requireAdmin, requireUser } from '../../plugins/auth.js';
import { serializeRepo, serializeUserBrief, serializeUserPublic } from '../../serializers.js';
import { findOwner, pageArgs, sendPage } from '../util.js';
import { loadRepo, repoParams } from '../repos/common.js';
import { serializeIssue } from '../issues/routes.js';
import type { RepoWithOwner } from '../../services/repos.js';

type ActivityRow = Activity & { actor: User | null; repo: (Repository & { owner: User }) | null };

function serializeActivity(a: ActivityRow) {
  return {
    id: a.id,
    kind: a.kind,
    refName: a.refName,
    actor: a.actor ? serializeUserBrief(a.actor) : null,
    repo: a.repo ? { id: a.repo.id, owner: a.repo.owner.username, name: a.repo.name, fullName: `${a.repo.owner.username}/${a.repo.name}`, isPrivate: a.repo.isPrivate } : null,
    payload: safeJsonParse<Record<string, unknown>>(a.payloadJson, {}),
    isPrivate: a.isPrivate,
    createdAt: a.createdAt.toISOString(),
  };
}

const feedQuery = paginationSchema.extend({ kind: z.string().max(40).optional(), before: z.string().datetime().optional() });

export const socialRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const search = ctx.services.search;

  /** Restrict activity to repositories the subject may read (null repo = global) */
  async function visibleActivityWhere(subject: AuthSubject) {
    const visible = await ctx.services.perms.visibleRepoWhere(subject);
    return { OR: [{ repoId: null, isPrivate: false }, { repo: visible }] };
  }

  async function feed(reqQuery: z.infer<typeof feedQuery>, subject: AuthSubject, scope: Record<string, unknown>) {
    const { skip, take, page, limit } = pageArgs(reqQuery);
    const where = {
      AND: [
        scope,
        await visibleActivityWhere(subject),
        ...(reqQuery.kind ? [{ kind: reqQuery.kind }] : []),
        ...(reqQuery.before ? [{ createdAt: { lt: new Date(reqQuery.before) } }] : []),
      ],
    };
    const [rows, total] = await Promise.all([
      ctx.prisma.activity.findMany({ where, include: { actor: true, repo: { include: { owner: true } } }, orderBy: { createdAt: 'desc' }, skip, take }),
      ctx.prisma.activity.count({ where }),
    ]);
    return { rows: (rows as ActivityRow[]).map(serializeActivity), total, page, limit };
  }

  /* ------------------------------ activity ------------------------------- */

  app.get('/user/feed', { schema: { tags: ['activity'], summary: 'Dashboard feed: your activity, watched repositories and followed users', querystring: feedQuery }, preHandler: requireUser }, async (req, reply) => {
    const user = req.user!;
    const [watching, following, orgs] = await Promise.all([
      ctx.prisma.watch.findMany({ where: { userId: user.id, mode: { not: 'ignoring' } }, select: { repoId: true } }),
      ctx.prisma.follow.findMany({ where: { followerId: user.id }, select: { followeeId: true } }),
      ctx.prisma.orgMember.findMany({ where: { userId: user.id }, select: { orgId: true } }),
    ]);
    const scope = {
      OR: [
        { actorId: user.id },
        { repoId: { in: watching.map((w) => w.repoId) } },
        { actorId: { in: following.map((f) => f.followeeId) } },
        { repo: { ownerId: { in: orgs.map((o) => o.orgId) } } },
      ],
    };
    const r = await feed(req.query, req.auth, scope);
    return sendPage(reply, r.rows, r.total, r.page, r.limit);
  });

  app.get(
    '/users/:username/activity',
    { schema: { tags: ['activity'], summary: 'Public activity of a user or organization', params: z.object({ username: z.string() }), querystring: feedQuery } },
    async (req, reply) => {
      const owner = await findOwner(ctx, req.params.username);
      if (owner.visibility === 'private' && req.user?.id !== owner.id && !req.user?.isAdmin) throw AppError.notFound('User not found');
      const scope = owner.type === 'org' ? { repo: { ownerId: owner.id } } : { actorId: owner.id };
      const r = await feed(req.query, req.auth, scope);
      return sendPage(reply, r.rows, r.total, r.page, r.limit);
    },
  );

  app.get('/repos/:owner/:repo/activity', { schema: { tags: ['activity'], params: repoParams, querystring: feedQuery } }, async (req, reply) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'code', 'read');
    const r = await feed(req.query, req.auth, { repoId: repo.id });
    return sendPage(reply, r.rows, r.total, r.page, r.limit);
  });

  app.get(
    '/users/:username/heatmap',
    { schema: { tags: ['activity'], summary: 'Contribution heatmap (days with contributions in the configured window)', params: z.object({ username: z.string() }) } },
    async (req) => {
      const user = await findOwner(ctx, req.params.username);
      if (user.type !== 'user') throw AppError.notFound('Contribution graphs exist for users only');
      if (user.visibility === 'private' && req.user?.id !== user.id && !req.user?.isAdmin) throw AppError.notFound('User not found');
      const data = await ctx.services.contributions.heatmap(user.id);
      // Busiest-day based levels 0..4, like the GitHub graph
      const max = data.days.reduce((m, d) => Math.max(m, d.total), 0);
      const level = (n: number) => (n === 0 || max === 0 ? 0 : Math.min(4, Math.ceil((n / max) * 4)));
      return { ...data, max, days: data.days.map((d) => ({ ...d, level: level(d.total) })) };
    },
  );

  /* ------------------------- your issues / pull requests ------------------------- */

  app.get(
    '/user/issues',
    {
      schema: {
        tags: ['issues'],
        summary: 'Issues or pull requests across repositories that involve you',
        querystring: paginationSchema.extend({
          type: z.enum(['issues', 'pulls']).default('issues'),
          filter: z.enum(['created', 'assigned', 'mentioned', 'review_requested']).default('created'),
          state: z.enum(['open', 'closed']).default('open'),
        }),
      },
      preHandler: requireUser,
    },
    async (req, reply) => {
      const user = req.user!;
      const { skip, take, page, limit } = pageArgs(req.query, 50);
      const visible = await ctx.services.perms.visibleRepoWhere(req.auth);
      const isPull = req.query.type === 'pulls';
      const involvement =
        req.query.filter === 'created'
          ? { posterId: user.id }
          : req.query.filter === 'assigned'
            ? { assignees: { some: { userId: user.id } } }
            : req.query.filter === 'mentioned'
              ? { bodyMarkdown: { contains: `@${user.username}` } }
              : { pull: { requestedReviewers: { some: { userId: user.id } } } };
      const base = { deletedAt: null, isPull, repo: visible, ...involvement };
      const where = { ...base, state: req.query.state === 'open' ? 'open' : { in: ['closed', 'merged'] } };
      const include = { repo: { include: { owner: true } }, labels: { include: { label: true } }, assignees: { include: { user: true } }, milestone: true, poster: true, pull: true } as const;
      const [rows, total, openCount, closedCount] = await Promise.all([
        ctx.prisma.issue.findMany({ where, include, orderBy: { updatedAt: 'desc' }, skip, take }),
        ctx.prisma.issue.count({ where }),
        ctx.prisma.issue.count({ where: { ...base, state: 'open' } }),
        ctx.prisma.issue.count({ where: { ...base, state: { in: ['closed', 'merged'] } } }),
      ]);
      void reply.header('X-Open-Count', String(openCount)).header('X-Closed-Count', String(closedCount));
      const items = rows.map((i) => ({
        ...serializeIssue(i.repo as RepoWithOwner, i as never),
        repo: { owner: i.repo.owner.username, name: i.repo.name, fullName: `${i.repo.owner.username}/${i.repo.name}` },
        pull: i.pull ? { state: i.pull.prState, isDraft: i.pull.isDraft, reviewState: i.pull.reviewState, head: i.pull.headLabel, base: i.pull.baseBranch } : null,
      }));
      return { ...sendPage(reply, items, total, page, limit), openCount, closedCount };
    },
  );

  /* ------------------------------- search -------------------------------- */

  const searchQuery = paginationSchema.extend({
    q: z.string().max(200).default(''),
    type: z.enum(['repositories', 'issues', 'pulls', 'users', 'orgs', 'code']).default('repositories'),
    state: z.enum(['open', 'closed', 'all']).default('all'),
    language: z.string().max(50).optional(),
    path: z.string().max(300).optional(),
    owner: z.string().max(100).optional(),
  });

  app.get('/search', { schema: { tags: ['search'], summary: 'Global search across repositories, issues, pull requests, users and code', querystring: searchQuery } }, async (req, reply) => {
    const { page, limit } = pageArgs(req.query, 50);
    const q = req.query.q;
    const startedAt = Date.now();
    let result: { total: number; items: unknown[]; extra?: Record<string, unknown> };
    switch (req.query.type) {
      case 'repositories': {
        const r = await search.searchRepos(req.auth, { q, page, limit });
        result = { total: r.total, items: r.rows.map((x) => serializeRepo(ctx.config, x)) };
        break;
      }
      case 'issues':
      case 'pulls': {
        const r = await search.searchIssues(req.auth, { q, type: req.query.type === 'pulls' ? 'pull' : 'issue', state: req.query.state, page, limit });
        result = {
          total: r.total,
          items: r.rows.map((i) => ({
            id: i.id,
            number: i.index,
            title: i.title,
            state: i.state,
            isPull: i.isPull,
            numComments: i.numComments,
            author: i.poster ? serializeUserBrief(i.poster) : null,
            repo: { owner: i.repo.owner.username, name: i.repo.name, fullName: `${i.repo.owner.username}/${i.repo.name}` },
            createdAt: i.createdAt.toISOString(),
            updatedAt: i.updatedAt.toISOString(),
          })),
        };
        break;
      }
      case 'users':
      case 'orgs': {
        const r = await search.searchUsers(req.auth, { q, type: req.query.type === 'orgs' ? 'org' : 'user', page, limit });
        result = { total: r.total, items: r.rows.map(serializeUserPublic) };
        break;
      }
      case 'code': {
        const owner = req.query.owner ? await findOwner(ctx, req.query.owner) : null;
        const r = await search.searchCode(req.auth, { q, ...(owner ? { ownerId: owner.id } : {}), ...(req.query.language ? { language: req.query.language } : {}), ...(req.query.path ? { path: req.query.path } : {}), page, limit });
        result = { total: r.total, items: r.hits, extra: { languages: r.languages } };
        break;
      }
    }
    req.log.debug({ module: 'search', type: req.query.type, q, total: result.total, durationMs: Date.now() - startedAt }, 'search executed');
    void reply.header('x-search-type', req.query.type);
    if (result.extra) void reply.header('x-search-languages', JSON.stringify(result.extra.languages));
    return sendPage(reply, result.items, result.total, page, limit);
  });

  app.get(
    '/repos/:owner/:repo/search',
    { schema: { tags: ['search'], summary: 'Search code in one repository (default branch)', params: repoParams, querystring: paginationSchema.extend({ q: z.string().min(1).max(200), language: z.string().max(50).optional(), path: z.string().max(300).optional() }) } },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'code', 'read');
      const { page, limit } = pageArgs(req.query, 50);
      const r = await search.searchCode(req.auth, { q: req.query.q, repo, ...(req.query.language ? { language: req.query.language } : {}), ...(req.query.path ? { path: req.query.path } : {}), page, limit });
      void reply.header('x-search-languages', JSON.stringify(r.languages));
      return sendPage(reply, r.hits, r.total, page, limit);
    },
  );

  app.get('/repos/:owner/:repo/search/status', { schema: { tags: ['search'], params: repoParams } }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'code', 'read');
    return search.status(repo.id);
  });

  app.post('/repos/:owner/:repo/search/reindex', { schema: { tags: ['search'], summary: 'Rebuild the code index of a repository', params: repoParams }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
    await search.schedule(repo.id, { full: true });
    return search.status(repo.id);
  });

  app.post('/admin/search/reindex', { schema: { tags: ['admin'], summary: 'Rebuild the code index of every repository' }, preHandler: requireAdmin }, async () => {
    const repos = await ctx.prisma.repository.findMany({ where: { deletedAt: null, isEmpty: false }, select: { id: true } });
    for (const r of repos) await search.schedule(r.id, { full: true });
    const files = await ctx.prisma.codeIndexEntry.count();
    return { repositories: repos.length, files };
  });
};
