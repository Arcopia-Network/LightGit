import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, createWebhookSchema, paginationSchema, safeJsonParse, toCsv, wikiPageSchema, WEBHOOK_EVENTS, parseCsv } from '@lightgit/shared';
import type { Webhook, WebhookDelivery } from '@lightgit/db';
import { requireAdmin, requireUser } from '../../plugins/auth.js';
import { pageArgs, sendPage, findOrg } from '../util.js';
import { loadRepo, repoParams } from '../repos/common.js';
import { COLUMN_KINDS, type BoardWithColumns } from '../../services/boards.js';
import { redactUrl } from '../../services/webhooks.js';
import { serializeIssue } from '../issues/routes.js';
import { cloneUrls } from '../../serializers.js';
import { issueInclude } from '../../services/issues.js';
import type { RepoWithOwner } from '../../services/repos.js';

/* ================================ boards ================================ */

export const boardRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const svc = ctx.services.boards;
  const boardParams = repoParams.extend({ id: z.string() });

  async function serializeBoard(repo: RepoWithOwner, b: BoardWithColumns) {
    const issueIds = b.columns.flatMap((c) => c.cards.map((card) => card.issueId)).filter((x): x is string => Boolean(x));
    const issues = new Map((await ctx.prisma.issue.findMany({ where: { id: { in: issueIds } }, include: issueInclude })).map((i) => [i.id, i]));
    return {
      id: b.id,
      title: b.title,
      description: b.description,
      state: b.state,
      template: b.template,
      columns: b.columns.map((c) => ({
        id: c.id,
        title: c.title,
        kind: c.kind,
        wipLimit: c.wipLimit,
        position: c.position,
        cards: c.cards.map((card) => {
          const issue = card.issueId ? issues.get(card.issueId) : undefined;
          return { id: card.id, note: card.note, position: card.position, issue: issue ? serializeIssue(repo, issue) : null };
        }),
      })),
      createdAt: b.createdAt.toISOString(),
      updatedAt: b.updatedAt.toISOString(),
    };
  }

  app.get('/repos/:owner/:repo/boards', { schema: { tags: ['boards'], params: repoParams } }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'projects', 'read');
    const boards = await ctx.prisma.projectBoard.findMany({ where: { repoId: repo.id }, orderBy: { position: 'asc' }, include: { columns: { include: { _count: { select: { cards: true } } } } } });
    return boards.map((b) => ({ id: b.id, title: b.title, description: b.description, state: b.state, columns: b.columns.length, cards: b.columns.reduce((s, c) => s + c._count.cards, 0), updatedAt: b.updatedAt.toISOString() }));
  });

  app.post(
    '/repos/:owner/:repo/boards',
    { schema: { tags: ['boards'], params: repoParams, body: z.object({ title: z.string().min(1).max(100), description: z.string().max(1000).default(''), template: z.enum(['basic_kanban', 'bugs_triage', 'none']).default('basic_kanban') }) }, preHandler: requireUser },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'projects', 'write');
      return reply.status(201).send(await serializeBoard(repo, await svc.create(repo, req.body, req)));
    },
  );

  app.get('/repos/:owner/:repo/boards/:id', { schema: { tags: ['boards'], params: boardParams } }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'projects', 'read');
    return serializeBoard(repo, await svc.getBoard(repo.id, req.params.id));
  });

  app.patch(
    '/repos/:owner/:repo/boards/:id',
    { schema: { tags: ['boards'], params: boardParams, body: z.object({ title: z.string().min(1).max(100).optional(), description: z.string().max(1000).optional(), state: z.enum(['open', 'closed']).optional() }) }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'projects', 'write');
      await svc.getBoard(repo.id, req.params.id);
      await ctx.prisma.projectBoard.update({ where: { id: req.params.id }, data: req.body });
      return serializeBoard(repo, await svc.getBoard(repo.id, req.params.id));
    },
  );

  app.delete('/repos/:owner/:repo/boards/:id', { schema: { tags: ['boards'], params: boardParams }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'projects', 'write');
    await svc.getBoard(repo.id, req.params.id);
    await ctx.prisma.projectBoard.delete({ where: { id: req.params.id } });
    return { ok: true };
  });

  app.post(
    '/repos/:owner/:repo/boards/:id/columns',
    { schema: { tags: ['boards'], params: boardParams, body: z.object({ title: z.string().min(1).max(100), kind: z.enum(COLUMN_KINDS).default('custom'), wipLimit: z.number().int().min(0).max(1000).default(0), after: z.string().nullish() }) }, preHandler: requireUser },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'projects', 'write');
      const board = await svc.getBoard(repo.id, req.params.id);
      await svc.addColumn(board, req.body);
      return reply.status(201).send(await serializeBoard(repo, await svc.getBoard(repo.id, board.id)));
    },
  );

  app.patch(
    '/repos/:owner/:repo/boards/:id/columns/:columnId',
    {
      schema: {
        tags: ['boards'],
        params: boardParams.extend({ columnId: z.string() }),
        body: z.object({ title: z.string().min(1).max(100).optional(), kind: z.enum(COLUMN_KINDS).optional(), wipLimit: z.number().int().min(0).max(1000).optional(), after: z.string().nullish() }),
      },
      preHandler: requireUser,
    },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'projects', 'write');
      const board = await svc.getBoard(repo.id, req.params.id);
      if (!board.columns.some((c) => c.id === req.params.columnId)) throw AppError.notFound('Column not found');
      const { after, ...data } = req.body;
      if (Object.keys(data).length) await ctx.prisma.boardColumn.update({ where: { id: req.params.columnId }, data });
      if (after !== undefined) await svc.moveColumn(board, req.params.columnId, after ?? null);
      return serializeBoard(repo, await svc.getBoard(repo.id, board.id));
    },
  );

  app.delete('/repos/:owner/:repo/boards/:id/columns/:columnId', { schema: { tags: ['boards'], params: boardParams.extend({ columnId: z.string() }) }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'projects', 'write');
    const board = await svc.getBoard(repo.id, req.params.id);
    if (!board.columns.some((c) => c.id === req.params.columnId)) throw AppError.notFound('Column not found');
    await ctx.prisma.boardColumn.delete({ where: { id: req.params.columnId } });
    return { ok: true };
  });

  app.post(
    '/repos/:owner/:repo/boards/:id/cards',
    { schema: { tags: ['boards'], params: boardParams, body: z.object({ columnId: z.string(), issue: z.number().int().min(1).optional(), note: z.string().max(5000).optional(), after: z.string().nullish() }) }, preHandler: requireUser },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'projects', 'write');
      const board = await svc.getBoard(repo.id, req.params.id);
      await svc.addCard(repo, board, { columnId: req.body.columnId, issueIndex: req.body.issue, note: req.body.note, after: req.body.after }, req);
      return reply.status(201).send(await serializeBoard(repo, await svc.getBoard(repo.id, board.id)));
    },
  );

  app.patch(
    '/repos/:owner/:repo/boards/:id/cards/:cardId/move',
    { schema: { tags: ['boards'], summary: 'Drag and drop a card', params: boardParams.extend({ cardId: z.string() }), body: z.object({ columnId: z.string(), after: z.string().nullable().default(null) }) }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'projects', 'write');
      const board = await svc.getBoard(repo.id, req.params.id);
      await svc.moveCard(repo, board, req.params.cardId, req.body.columnId, req.body.after, req);
      return serializeBoard(repo, await svc.getBoard(repo.id, board.id));
    },
  );

  app.patch(
    '/repos/:owner/:repo/boards/:id/cards/:cardId',
    { schema: { tags: ['boards'], params: boardParams.extend({ cardId: z.string() }), body: z.object({ note: z.string().max(5000) }) }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'projects', 'write');
      const board = await svc.getBoard(repo.id, req.params.id);
      const card = board.columns.flatMap((c) => c.cards).find((c) => c.id === req.params.cardId);
      if (!card) throw AppError.notFound('Card not found');
      if (card.issueId) throw AppError.unprocessable('Issue cards have no editable note');
      await ctx.prisma.boardCard.update({ where: { id: card.id }, data: { note: req.body.note } });
      return serializeBoard(repo, await svc.getBoard(repo.id, board.id));
    },
  );

  app.delete('/repos/:owner/:repo/boards/:id/cards/:cardId', { schema: { tags: ['boards'], params: boardParams.extend({ cardId: z.string() }) }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'projects', 'write');
    const board = await svc.getBoard(repo.id, req.params.id);
    if (!board.columns.some((c) => c.cards.some((card) => card.id === req.params.cardId))) throw AppError.notFound('Card not found');
    await ctx.prisma.boardCard.delete({ where: { id: req.params.cardId } });
    return { ok: true };
  });
};

/* ================================= wiki ================================= */

export const wikiRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const svc = ctx.services.wiki;
  const pageParams = repoParams.extend({ slug: z.string().min(1).max(200) });

  const commitOut = (c: { sha: string; title: string; author: { name: string; email: string; date: string } } | null) =>
    c ? { sha: c.sha, message: c.title, author: c.author } : null;

  app.get('/repos/:owner/:repo/wiki/pages', { schema: { tags: ['wiki'], params: repoParams } }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'wiki', 'read');
    const pages = await svc.list(repo);
    const special = await ctx.prisma.wikiPage.findMany({ where: { repoId: repo.id, OR: [{ isSidebar: true }, { isFooter: true }] } });
    return {
      pages: pages.map((p) => ({ slug: p.slug, title: p.title, excerpt: p.excerpt, lastCommitSha: p.lastCommitSha, updatedAt: p.updatedAt.toISOString() })),
      hasSidebar: special.some((p) => p.isSidebar),
      hasFooter: special.some((p) => p.isFooter),
    };
  });

  app.get(
    '/repos/:owner/:repo/wiki/pages/:slug',
    { schema: { tags: ['wiki'], params: pageParams, querystring: z.object({ rev: z.string().regex(/^[0-9a-f]{7,64}$/).optional() }) } },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'wiki', 'read');
      const page = await svc.page(repo, req.params.slug, req.query.rev);
      return { ...page, commit: commitOut(page.commit) };
    },
  );

  app.post('/repos/:owner/:repo/wiki/pages', { schema: { tags: ['wiki'], summary: 'Create a wiki page', params: repoParams, body: wikiPageSchema }, preHandler: requireUser }, async (req, reply) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'wiki', 'write');
    const p = await svc.save(repo, { title: req.body.title, content: req.body.content, message: req.body.message }, req);
    return reply.status(201).send({ slug: p.slug, title: p.title, lastCommitSha: p.lastCommitSha });
  });

  app.put(
    '/repos/:owner/:repo/wiki/pages/:slug',
    { schema: { tags: ['wiki'], summary: 'Update (or rename) a wiki page', params: pageParams, body: wikiPageSchema.extend({ sha: z.string().optional() }) }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'wiki', 'write');
      const p = await svc.save(repo, { slug: req.params.slug, title: req.body.title, content: req.body.content, message: req.body.message, expectedSha: req.body.sha }, req);
      return { slug: p.slug, title: p.title, lastCommitSha: p.lastCommitSha };
    },
  );

  app.delete('/repos/:owner/:repo/wiki/pages/:slug', { schema: { tags: ['wiki'], params: pageParams }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'wiki', 'write');
    await svc.remove(repo, req.params.slug, req);
    return { ok: true };
  });

  app.get(
    '/repos/:owner/:repo/wiki/pages/:slug/revisions',
    { schema: { tags: ['wiki'], summary: 'Revision history of a page', params: pageParams, querystring: paginationSchema } },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'wiki', 'read');
      return svc.history(repo, req.params.slug, req.query.page, req.query.limit);
    },
  );

  app.post(
    '/repos/:owner/:repo/wiki/pages/:slug/revert',
    { schema: { tags: ['wiki'], params: pageParams, body: z.object({ rev: z.string().regex(/^[0-9a-f]{7,64}$/) }) }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'wiki', 'write');
      const p = await svc.revert(repo, req.params.slug, req.body.rev, req);
      return { slug: p.slug, lastCommitSha: p.lastCommitSha };
    },
  );

  app.get('/repos/:owner/:repo/wiki/clone', { schema: { tags: ['wiki'], params: repoParams } }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'wiki', 'read');
    return cloneUrls(ctx.config, repo.owner.username, repo.name, true);
  });
};

/* =============================== webhooks =============================== */

export const webhookRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const svc = ctx.services.webhooks;

  const hookOut = (h: Webhook) => ({
    id: h.id,
    url: h.url,
    contentType: h.contentType,
    hasSecret: Boolean(h.secretEnc),
    events: parseCsv(h.events),
    branchFilter: h.branchFilter,
    isActive: h.isActive,
    kind: h.kind,
    lastStatus: h.lastStatus,
    lastDeliveryAt: h.lastDeliveryAt?.toISOString() ?? null,
    createdAt: h.createdAt.toISOString(),
  });

  const deliveryOut = (d: WebhookDelivery, full: boolean) => ({
    id: d.id,
    deliveryId: d.deliveryId,
    event: d.event,
    status: d.status,
    attempt: d.attempt,
    responseStatus: d.responseStatus,
    durationMs: d.durationMs,
    errorMessage: d.errorMessage,
    nextRetryAt: d.nextRetryAt?.toISOString() ?? null,
    createdAt: d.createdAt.toISOString(),
    completedAt: d.completedAt?.toISOString() ?? null,
    ...(full
      ? {
          request: { headers: safeJsonParse(d.requestHeadersJson, {}), body: d.requestBody },
          response: { headers: safeJsonParse(d.responseHeadersJson, {}), body: d.responseBody },
        }
      : {}),
  });

  /** Owner scope of a hook route: repo, org or system */
  type Scope = { where: { repoId?: string | null; orgId?: string | null }; create: { repoId?: string; orgId?: string } };

  async function validate(url: string) {
    try {
      await svc.validateUrl(url);
    } catch (err) {
      throw AppError.unprocessable(err instanceof Error ? err.message : 'Invalid webhook URL');
    }
  }

  function register(prefix: string, paramsSchema: z.ZodTypeAny, resolve: (req: import('fastify').FastifyRequest) => Promise<Scope>) {
    const idParams = (paramsSchema as z.AnyZodObject).extend({ hookId: z.string() });
    const deliveryParams = idParams.extend({ deliveryId: z.string() });

    const loadHook = async (req: import('fastify').FastifyRequest, hookId: string) => {
      const scope = await resolve(req);
      const hook = await ctx.prisma.webhook.findFirst({ where: { id: hookId, ...scope.where } });
      if (!hook) throw AppError.notFound('Webhook not found');
      return hook;
    };

    app.get(`${prefix}/webhooks`, { schema: { tags: ['webhooks'], params: paramsSchema }, preHandler: requireUser }, async (req) => {
      const scope = await resolve(req);
      return (await ctx.prisma.webhook.findMany({ where: scope.where, orderBy: { createdAt: 'asc' } })).map(hookOut);
    });

    app.post(`${prefix}/webhooks`, { schema: { tags: ['webhooks'], params: paramsSchema, body: createWebhookSchema }, preHandler: requireUser }, async (req, reply) => {
      const scope = await resolve(req);
      const body = req.body as z.infer<typeof createWebhookSchema>;
      await validate(body.url);
      const hook = await ctx.prisma.webhook.create({
        data: {
          ...scope.create,
          creatorId: req.user?.id ?? null,
          url: body.url,
          contentType: body.contentType,
          secretEnc: body.secret ? ctx.secrets.encrypt(body.secret) : '',
          events: toCsv(body.events),
          branchFilter: body.branchFilter,
          isActive: body.isActive,
          kind: body.kind,
        },
      });
      await ctx.services.audit.fromRequest(req, { action: 'webhook.create', targetType: 'webhook', targetId: hook.id, targetName: redactUrl(body.url), detail: { events: body.events } });
      return reply.status(201).send(hookOut(hook));
    });

    app.get(`${prefix}/webhooks/:hookId`, { schema: { tags: ['webhooks'], params: idParams }, preHandler: requireUser }, async (req) =>
      hookOut(await loadHook(req, (req.params as { hookId: string }).hookId)),
    );

    app.patch(`${prefix}/webhooks/:hookId`, { schema: { tags: ['webhooks'], params: idParams, body: createWebhookSchema.partial() }, preHandler: requireUser }, async (req) => {
      const hook = await loadHook(req, (req.params as { hookId: string }).hookId);
      const body = req.body as Partial<z.infer<typeof createWebhookSchema>>;
      if (body.url) await validate(body.url);
      const data: Record<string, unknown> = {};
      for (const k of ['url', 'contentType', 'branchFilter', 'isActive', 'kind'] as const) if (body[k] !== undefined) data[k] = body[k];
      if (body.events) data.events = toCsv(body.events);
      if (body.secret !== undefined) data.secretEnc = body.secret ? ctx.secrets.encrypt(body.secret) : '';
      return hookOut(await ctx.prisma.webhook.update({ where: { id: hook.id }, data }));
    });

    app.delete(`${prefix}/webhooks/:hookId`, { schema: { tags: ['webhooks'], params: idParams }, preHandler: requireUser }, async (req) => {
      const hook = await loadHook(req, (req.params as { hookId: string }).hookId);
      await ctx.prisma.webhook.delete({ where: { id: hook.id } });
      await ctx.services.audit.fromRequest(req, { action: 'webhook.delete', targetType: 'webhook', targetId: hook.id, targetName: redactUrl(hook.url) });
      return { ok: true };
    });

    app.post(`${prefix}/webhooks/:hookId/test`, { schema: { tags: ['webhooks'], summary: 'Send a ping delivery', params: idParams }, preHandler: requireUser }, async (req, reply) => {
      const hook = await loadHook(req, (req.params as { hookId: string }).hookId);
      const repo = hook.repoId ? await ctx.services.repos.byId(hook.repoId) : null;
      const payload = {
        zen: 'Keep it logically awesome.',
        hook_id: hook.id,
        hook: { id: hook.id, events: parseCsv(hook.events), active: hook.isActive, config: { url: hook.url, content_type: hook.contentType } },
        ...(repo ? { repository: ctx.services.webhookPayloads.repoPayload(repo) } : {}),
        sender: ctx.services.webhookPayloads.userPayload(req.user),
      };
      const d = await svc.createDelivery(hook, 'ping', payload);
      return reply.status(202).send(deliveryOut(d, false));
    });

    app.get(
      `${prefix}/webhooks/:hookId/deliveries`,
      { schema: { tags: ['webhooks'], params: idParams, querystring: paginationSchema }, preHandler: requireUser },
      async (req, reply) => {
        const hook = await loadHook(req, (req.params as { hookId: string }).hookId);
        const { skip, take, page, limit } = pageArgs(req.query as { page: number; limit: number });
        const [rows, total] = await Promise.all([
          ctx.prisma.webhookDelivery.findMany({ where: { webhookId: hook.id }, orderBy: { createdAt: 'desc' }, skip, take }),
          ctx.prisma.webhookDelivery.count({ where: { webhookId: hook.id } }),
        ]);
        return sendPage(reply, rows.map((d) => deliveryOut(d, false)), total, page, limit);
      },
    );

    app.get(`${prefix}/webhooks/:hookId/deliveries/:deliveryId`, { schema: { tags: ['webhooks'], params: deliveryParams }, preHandler: requireUser }, async (req) => {
      const hook = await loadHook(req, (req.params as { hookId: string }).hookId);
      const d = await ctx.prisma.webhookDelivery.findFirst({ where: { id: (req.params as { deliveryId: string }).deliveryId, webhookId: hook.id } });
      if (!d) throw AppError.notFound('Delivery not found');
      return deliveryOut(d, true);
    });

    app.post(`${prefix}/webhooks/:hookId/deliveries/:deliveryId/redeliver`, { schema: { tags: ['webhooks'], params: deliveryParams }, preHandler: requireUser }, async (req, reply) => {
      const hook = await loadHook(req, (req.params as { hookId: string }).hookId);
      const d = await ctx.prisma.webhookDelivery.findFirst({ where: { id: (req.params as { deliveryId: string }).deliveryId, webhookId: hook.id }, include: { webhook: true } });
      if (!d) throw AppError.notFound('Delivery not found');
      return reply.status(202).send(deliveryOut(await svc.redeliver(d), false));
    });
  }

  register('/repos/:owner/:repo', repoParams, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params as { owner: string; repo: string }, 'settings', 'admin');
    return { where: { repoId: repo.id }, create: { repoId: repo.id } };
  });
  register('/orgs/:org', z.object({ org: z.string() }), async (req) => {
    const org = await findOrg(ctx, (req.params as { org: string }).org);
    await ctx.services.perms.requireOrgRole(req.auth, org.id, 'admin');
    return { where: { orgId: org.id, repoId: null }, create: { orgId: org.id } };
  });
  register('/admin', z.object({}), async (req) => {
    await requireAdmin(req);
    return { where: { repoId: null, orgId: null }, create: {} };
  });

  app.get('/webhooks/events', { schema: { tags: ['webhooks'], summary: 'Supported webhook events' } }, async () => WEBHOOK_EVENTS);
};

/* ============================ notifications ============================= */

export const notificationRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const svc = ctx.services.notifications;

  app.get(
    '/notifications',
    { schema: { tags: ['notifications'], querystring: paginationSchema.extend({ status: z.enum(['unread', 'read', 'pinned', 'all']).default('unread'), repo: z.string().optional() }) }, preHandler: requireUser },
    async (req, reply) => {
      const user = req.user!;
      const { skip, take, page, limit } = pageArgs(req.query);
      const where = { userId: user.id, ...(req.query.status !== 'all' ? { status: req.query.status } : {}), ...(req.query.repo ? { repoId: req.query.repo } : {}) };
      const [rows, total] = await Promise.all([
        ctx.prisma.notification.findMany({ where, orderBy: { updatedAt: 'desc' }, skip, take }),
        ctx.prisma.notification.count({ where }),
      ]);
      const repos = new Map(
        (await ctx.prisma.repository.findMany({ where: { id: { in: rows.map((r) => r.repoId).filter((x): x is string => Boolean(x)) } }, include: { owner: true } })).map((r) => [r.id, `${r.owner.username}/${r.name}`]),
      );
      const issues = new Map((await ctx.prisma.issue.findMany({ where: { id: { in: rows.map((r) => r.issueId).filter((x): x is string => Boolean(x)) } } })).map((i) => [i.id, i]));
      return sendPage(
        reply,
        rows.map((n) => ({
          id: n.id,
          kind: n.kind,
          title: n.title,
          status: n.status,
          url: n.url,
          repo: n.repoId ? (repos.get(n.repoId) ?? null) : null,
          subject: n.issueId && issues.get(n.issueId) ? { number: issues.get(n.issueId)!.index, state: issues.get(n.issueId)!.state, isPull: issues.get(n.issueId)!.isPull } : null,
          updatedAt: n.updatedAt.toISOString(),
        })),
        total,
        page,
        limit,
      );
    },
  );

  app.get('/notifications/count', { schema: { tags: ['notifications'] }, preHandler: requireUser }, async (req) => ({ unread: await svc.unreadCount(req.user!.id) }));

  app.patch(
    '/notifications/:id',
    { schema: { tags: ['notifications'], params: z.object({ id: z.string() }), body: z.object({ status: z.enum(['unread', 'read', 'pinned']) }) }, preHandler: requireUser },
    async (req) => {
      const res = await ctx.prisma.notification.updateMany({ where: { id: req.params.id, userId: req.user!.id }, data: { status: req.body.status } });
      if (!res.count) throw AppError.notFound('Notification not found');
      return { ok: true, unread: await svc.unreadCount(req.user!.id) };
    },
  );

  app.post(
    '/notifications/read-all',
    { schema: { tags: ['notifications'], body: z.object({ repoId: z.string().optional() }).default({}) }, preHandler: requireUser },
    async (req) => {
      await ctx.prisma.notification.updateMany({ where: { userId: req.user!.id, status: 'unread', ...(req.body.repoId ? { repoId: req.body.repoId } : {}) }, data: { status: 'read' } });
      return { ok: true, unread: await svc.unreadCount(req.user!.id) };
    },
  );

  /** Server-sent events: pushes the unread count whenever it changes */
  app.get('/notifications/stream', { schema: { tags: ['notifications'], summary: 'SSE stream of unread counts', hide: true }, preHandler: requireUser }, async (req, reply) => {
    const userId = req.user!.id;
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (count: number) => reply.raw.write(`event: unread\ndata: ${JSON.stringify({ unread: count })}\n\n`);
    send(await svc.unreadCount(userId));
    const listener = (count: number) => send(count);
    svc.bus.on(`user:${userId}`, listener);
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 25_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      svc.bus.off(`user:${userId}`, listener);
    });
    return reply;
  });
};
