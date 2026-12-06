import os from 'node:os';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  AppError,
  AUDIT_ACTIONS,
  adminSettingsSchema,
  adminUpdateUserSchema,
  isValidEmail,
  nameSchema,
  paginationSchema,
} from '@lightgit/shared';
import { requireAdmin } from '../../plugins/auth.js';
import { serializeUserPrivate } from '../../serializers.js';
import { sanitizeSettingsForApi, saveSettings } from '../../services/settings.js';
import { hashPassword } from '../../lib/crypto.js';
import { findOwner, pageArgs, sendPage } from '../util.js';
import { dirSize } from '../../lib/fs.js';
import { findJob, jobStates, runJob } from '../../jobs/scheduler.js';

export const adminRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  app.addHook('preHandler', requireAdmin);

  app.get('/dashboard', { schema: { tags: ['admin'], summary: 'Get system overview' } }, async () => {
    const [users, orgs, repos, privateRepos, issues, pulls, openPulls, releases, packages, runners, activeRunners, sessions] =
      await Promise.all([
        ctx.prisma.user.count({ where: { type: 'user', deletedAt: null } }),
        ctx.prisma.user.count({ where: { type: 'org', deletedAt: null } }),
        ctx.prisma.repository.count({ where: { deletedAt: null } }),
        ctx.prisma.repository.count({ where: { deletedAt: null, isPrivate: true } }),
        ctx.prisma.issue.count({ where: { isPull: false } }),
        ctx.prisma.pullRequest.count(),
        ctx.prisma.pullRequest.count({ where: { prState: 'open' } }),
        ctx.prisma.release.count(),
        ctx.prisma.package.count(),
        ctx.prisma.runner.count(),
        ctx.prisma.runner.count({ where: { status: { not: 'offline' } } }),
        ctx.prisma.session.count({ where: { revokedAt: null, expiresAt: { gt: new Date() } } }),
      ]);
    const mem = process.memoryUsage();
    return {
      counts: { users, orgs, repos, privateRepos, issues, pulls, openPulls, releases, packages, runners, activeRunners, sessions },
      system: {
        version: '0.1.0',
        node: process.version,
        platform: `${os.type()} ${os.release()} ${os.arch()}`,
        uptimeSec: Math.round(process.uptime()),
        startedAt: ctx.startedAt.toISOString(),
        loadAvg: os.loadavg(),
        cpus: os.cpus().length,
        memory: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal, systemTotal: os.totalmem(), systemFree: os.freemem() },
        database: ctx.db?.type ?? null,
      },
      settings: sanitizeSettingsForApi(ctx.settings),
    };
  });

  app.get('/storage', { schema: { tags: ['admin'], summary: 'Get storage usage' } }, async () => {
    const p = ctx.paths;
    const [repos, wikis, lfs, attachments, packages, actionLogs, artifacts, avatars] = await Promise.all([
      dirSize(p.repos),
      dirSize(p.wikis),
      dirSize(p.lfs),
      dirSize(p.attachments),
      dirSize(p.packages),
      dirSize(p.actionLogs),
      dirSize(p.actionArtifacts),
      dirSize(p.avatars),
    ]);
    const top = await ctx.prisma.repository.findMany({
      where: { deletedAt: null },
      orderBy: { sizeBytes: 'desc' },
      take: 10,
      select: { id: true, ownerName: true, name: true, sizeBytes: true, lfsSizeBytes: true },
    });
    return {
      breakdown: { repos, wikis, lfs, attachments, packages, actionLogs, artifacts, avatars },
      total: repos + wikis + lfs + attachments + packages + actionLogs + artifacts + avatars,
      topRepos: top.map((r) => ({ ...r, sizeBytes: Number(r.sizeBytes), lfsSizeBytes: Number(r.lfsSizeBytes) })),
    };
  });

  app.get('/health', { schema: { tags: ['admin'] } }, async () => {
    const started = Date.now();
    let db = 'ok';
    try {
      await ctx.prisma.$queryRawUnsafe('SELECT 1');
    } catch {
      db = 'error';
    }
    return { status: db === 'ok' ? 'ok' : 'degraded', db, dbLatencyMs: Date.now() - started, ssh: ctx.config.ssh.enabled };
  });

  /* ------------------------------ Cron jobs ----------------------------- */

  app.get('/cron', { schema: { tags: ['admin'], summary: 'Background jobs with schedule and last run' } }, async () => jobStates(ctx));

  app.post(
    '/cron/:name/run',
    { schema: { tags: ['admin'], summary: 'Run a background job now (waits for completion)', params: z.object({ name: z.string().max(64) }) } },
    async (req) => {
      const job = findJob(ctx, req.params.name);
      if (!job) throw AppError.notFound(`Unknown job "${req.params.name}"`);
      await ctx.services.audit.fromRequest(req, { action: AUDIT_ACTIONS.adminCronRun, targetType: 'cron', targetName: job.name });
      const st = await runJob(ctx, job, 'manual');
      return { name: job.name, schedule: job.schedule, ...st };
    },
  );

  /* ------------------------------- Queues -------------------------------- */

  app.get('/queues', { schema: { tags: ['admin'], summary: 'Webhook, Actions and repository task queues' } }, async () => {
    const [whPending, whFailed, whRetrying, jobsQueued, jobsRunning, jobsBlocked, runsActive, tasks] = await Promise.all([
      ctx.prisma.webhookDelivery.count({ where: { status: 'pending' } }),
      ctx.prisma.webhookDelivery.count({ where: { status: 'failed' } }),
      ctx.prisma.webhookDelivery.count({ where: { status: 'retrying' } }),
      ctx.prisma.actionJob.count({ where: { status: 'queued' } }),
      ctx.prisma.actionJob.count({ where: { status: 'in_progress' } }),
      ctx.prisma.actionJob.count({ where: { status: 'blocked' } }),
      ctx.prisma.actionRun.count({ where: { status: { in: ['queued', 'in_progress'] } } }),
      ctx.prisma.repoTask.groupBy({ by: ['kind', 'status'], _count: { _all: true } }),
    ]);
    return {
      webhooks: { ...ctx.services.webhooks.stats(), pending: whPending, retrying: whRetrying, failed: whFailed },
      actions: { queued: jobsQueued, running: jobsRunning, blocked: jobsBlocked, activeRuns: runsActive, waitingRunners: ctx.services.actions.waitingRunners() },
      tasks: tasks.map((t) => ({ kind: t.kind, status: t.status, count: t._count._all })),
    };
  });

  app.get(
    '/queues/actions',
    { schema: { tags: ['admin'], summary: 'Queued and running jobs across all repositories', querystring: paginationSchema.extend({ status: z.enum(['queued', 'in_progress', 'blocked']).optional() }) } },
    async (req, reply) => {
      const { skip, take, page, limit } = pageArgs(req.query);
      const where = { status: req.query.status ? req.query.status : { in: ['queued', 'in_progress', 'blocked'] } };
      const [rows, total] = await Promise.all([
        ctx.prisma.actionJob.findMany({ where, include: { run: { include: { repo: true } }, runner: true }, orderBy: { createdAt: 'asc' }, skip, take }),
        ctx.prisma.actionJob.count({ where }),
      ]);
      return sendPage(
        reply,
        rows.map((j) => ({
          id: j.id,
          name: j.name,
          status: j.status,
          runsOn: j.runsOn.split(',').filter(Boolean),
          runner: j.runner ? { id: j.runner.id, name: j.runner.name } : null,
          repo: `${j.run.repo.ownerName}/${j.run.repo.name}`,
          run: j.run.index,
          createdAt: j.createdAt.toISOString(),
          startedAt: j.startedAt?.toISOString() ?? null,
        })),
        total,
        page,
        limit,
      );
    },
  );

  app.post(
    '/queues/actions/runs/:runId/cancel',
    { schema: { tags: ['admin'], summary: 'Cancel any run (admin)', params: z.object({ runId: z.string() }) } },
    async (req) => {
      const run = await ctx.prisma.actionRun.findUnique({ where: { id: req.params.runId } });
      if (!run) throw AppError.notFound('Run not found');
      await ctx.services.actions.cancelRun(run.id);
      await ctx.services.audit.fromRequest(req, { action: AUDIT_ACTIONS.adminQueueAction, targetType: 'action_run', targetId: run.id, detail: { action: 'cancel' } });
      return { ok: true };
    },
  );

  app.get(
    '/queues/webhooks',
    { schema: { tags: ['admin'], summary: 'Failed and pending webhook deliveries', querystring: paginationSchema.extend({ status: z.enum(['pending', 'retrying', 'failed']).default('failed') }) } },
    async (req, reply) => {
      const { skip, take, page, limit } = pageArgs(req.query);
      const where = { status: req.query.status };
      const [rows, total] = await Promise.all([
        ctx.prisma.webhookDelivery.findMany({ where, include: { webhook: true }, orderBy: { createdAt: 'desc' }, skip, take }),
        ctx.prisma.webhookDelivery.count({ where }),
      ]);
      return sendPage(
        reply,
        rows.map((d) => ({ id: d.id, event: d.event, status: d.status, attempt: d.attempt, responseStatus: d.responseStatus, error: d.errorMessage, nextRetryAt: d.nextRetryAt?.toISOString() ?? null, webhookId: d.webhookId, scope: d.webhook.repoId ? 'repo' : d.webhook.orgId ? 'org' : 'system', createdAt: d.createdAt.toISOString() })),
        total,
        page,
        limit,
      );
    },
  );

  app.post(
    '/queues/webhooks/:id/redeliver',
    { schema: { tags: ['admin'], params: z.object({ id: z.string() }) } },
    async (req) => {
      const d = await ctx.prisma.webhookDelivery.findUnique({ where: { id: req.params.id }, include: { webhook: true } });
      if (!d) throw AppError.notFound('Delivery not found');
      const fresh = await ctx.services.webhooks.redeliver(d);
      await ctx.services.audit.fromRequest(req, { action: AUDIT_ACTIONS.adminQueueAction, targetType: 'webhook_delivery', targetId: d.id, detail: { action: 'redeliver' } });
      return { id: fresh.id, status: fresh.status };
    },
  );

  app.get(
    '/tasks',
    { schema: { tags: ['admin'], summary: 'Repository background tasks (migrations, indexing, ...)', querystring: paginationSchema.extend({ kind: z.string().max(40).optional(), status: z.string().max(20).optional() }) } },
    async (req, reply) => {
      const { skip, take, page, limit } = pageArgs(req.query);
      const where = { ...(req.query.kind ? { kind: req.query.kind } : {}), ...(req.query.status ? { status: req.query.status } : {}) };
      const [rows, total] = await Promise.all([
        ctx.prisma.repoTask.findMany({ where, include: { repo: true }, orderBy: { createdAt: 'desc' }, skip, take }),
        ctx.prisma.repoTask.count({ where }),
      ]);
      return sendPage(
        reply,
        rows.map((t) => ({ id: t.id, kind: t.kind, status: t.status, progress: t.progress, message: t.message, repo: `${t.repo.ownerName}/${t.repo.name}`, startedAt: t.startedAt?.toISOString() ?? null, finishedAt: t.finishedAt?.toISOString() ?? null, createdAt: t.createdAt.toISOString() })),
        total,
        page,
        limit,
      );
    },
  );

  /* ------------------------------ Settings ------------------------------ */

  app.get('/settings', { schema: { tags: ['admin'] } }, async () => sanitizeSettingsForApi(ctx.settings));

  app.patch('/settings', { schema: { tags: ['admin'], body: adminSettingsSchema } }, async (req) => {
    if (req.body.mailer) {
      const nextEnabled = req.body.mailer.enabled ?? ctx.settings.mailer.enabled;
      const nextHost = (req.body.mailer.host ?? ctx.settings.mailer.host).trim();
      const nextFromAddress = (req.body.mailer.fromAddress ?? ctx.settings.mailer.fromAddress).trim();
      if (nextEnabled && !nextHost) {
        throw AppError.unprocessable('SMTP host is required when mailer is enabled');
      }
      if (nextEnabled && !isValidEmail(nextFromAddress)) {
        throw AppError.unprocessable('A valid sender email address is required when mailer is enabled');
      }
    }
    const updated = await saveSettings(ctx.prisma, ctx.settings, req.body, ctx.secrets);
    const auditDetail = req.body.mailer?.password !== undefined
      ? { ...req.body, mailer: { ...req.body.mailer, password: '[REDACTED]' } }
      : req.body;
    await ctx.services.audit.fromRequest(req, {
      action: AUDIT_ACTIONS.adminSettingsUpdate,
      targetType: 'system',
      detail: auditDetail,
    });
    return sanitizeSettingsForApi(updated);
  });

  app.post(
    '/mailer/test',
    {
      schema: {
        tags: ['admin'],
        summary: 'Send a test email using the current SMTP configuration',
        body: z.object({ to: z.string().email() }),
      },
    },
    async (req) => {
      if (!ctx.services.mailer.isEnabled) {
        throw AppError.unprocessable('Mailer is disabled or SMTP host is not configured');
      }
      const res = await ctx.services.mailer.sendTestEmail(req.body.to);
      if (!res.ok) {
        throw AppError.unprocessable(res.error ?? 'Failed to send test email');
      }
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.adminSettingsUpdate,
        targetType: 'system',
        detail: { action: 'mailer_test', to: req.body.to },
      });
      return { ok: true };
    },
  );

  /* ------------------------------ Users ------------------------------ */

  app.get(
    '/users',
    {
      schema: {
        tags: ['admin'],
        querystring: paginationSchema.extend({
          q: z.string().max(100).optional(),
          type: z.enum(['user', 'org']).optional(),
        }),
      },
    },
    async (req, reply) => {
      const { skip, take, page, limit } = pageArgs(req.query);
      const q = req.query.q?.toLowerCase();
      const where = {
        deletedAt: null,
        ...(req.query.type ? { type: req.query.type } : {}),
        ...(q ? { OR: [{ usernameLower: { contains: q } }, { emailLower: { contains: q } }] } : {}),
      };
      const [rows, total] = await Promise.all([
        ctx.prisma.user.findMany({ where, skip, take, orderBy: { createdAt: 'desc' } }),
        ctx.prisma.user.count({ where }),
      ]);
      return sendPage(reply, rows.map(serializeUserPrivate), total, page, limit);
    },
  );

  app.post(
    '/users',
    {
      schema: {
        tags: ['admin'],
        body: z.object({
          username: nameSchema,
          email: z.string().email(),
          password: z.string().min(8),
          isAdmin: z.boolean().default(false),
          mustChangePwd: z.boolean().default(true),
        }),
      },
    },
    async (req, reply) => {
      const user = await ctx.services.auth.createUser({
        ...req.body,
        emailVerified: true,
        skipDomainCheck: true,
      });
      if (req.body.mustChangePwd) {
        await ctx.prisma.user.update({ where: { id: user.id }, data: { mustChangePwd: true } });
      }
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.adminUserUpdate,
        targetType: 'user',
        targetId: user.id,
        targetName: user.username,
        detail: { op: 'create' },
      });
      return reply.status(201).send(serializeUserPrivate(user));
    },
  );

  app.patch(
    '/users/:username',
    { schema: { tags: ['admin'], params: z.object({ username: z.string() }), body: adminUpdateUserSchema } },
    async (req) => {
      const user = await findOwner(ctx, req.params.username);
      const { password, email, ...rest } = req.body;
      if (user.id === req.user!.id && (rest.isAdmin === false || rest.isActive === false)) {
        throw AppError.unprocessable('You cannot revoke your own admin rights or disable yourself');
      }
      const data: Record<string, unknown> = { ...rest };
      if (password) {
        ctx.services.auth.validatePasswordStrength(password);
        data.passwordHash = await hashPassword(password, ctx.services.auth.passwordParams());
      }
      if (email) {
        data.email = email;
        data.emailLower = email.toLowerCase();
      }
      const updated = await ctx.prisma.user.update({ where: { id: user.id }, data });
      if (password || rest.isActive === false) await ctx.services.auth.revokeAllSessions(user.id);
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.adminUserUpdate,
        targetType: 'user',
        targetId: user.id,
        targetName: user.username,
        detail: { fields: Object.keys(req.body) },
      });
      return serializeUserPrivate(updated);
    },
  );

  app.post(
    '/users/:username/reset-2fa',
    { schema: { tags: ['admin'], params: z.object({ username: z.string() }) } },
    async (req) => {
      const user = await findOwner(ctx, req.params.username);
      await ctx.prisma.$transaction([
        ctx.prisma.user.update({
          where: { id: user.id },
          data: { twoFactorEnabled: false, totpSecretEnc: null, totpActivatedAt: null },
        }),
        ctx.prisma.recoveryCode.deleteMany({ where: { userId: user.id } }),
      ]);
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.userTwoFactorDisable,
        targetType: 'user',
        targetId: user.id,
        targetName: user.username,
        detail: { by: 'admin' },
      });
      return { ok: true };
    },
  );

  app.delete(
    '/users/:username',
    { schema: { tags: ['admin'], params: z.object({ username: z.string() }), querystring: z.object({ purge: z.coerce.boolean().default(false) }) } },
    async (req) => {
      const user = await findOwner(ctx, req.params.username);
      if (user.id === req.user!.id) throw AppError.unprocessable('You cannot delete yourself');
      const repoCount = await ctx.prisma.repository.count({ where: { ownerId: user.id, deletedAt: null } });
      if (repoCount > 0 && !req.query.purge) {
        throw AppError.unprocessable(`This account still owns ${repoCount} repositories; remove them first or use purge=true`);
      }
      if (repoCount > 0 && ctx.services.repos) {
        const repos = await ctx.prisma.repository.findMany({ where: { ownerId: user.id, deletedAt: null } });
        for (const r of repos) await ctx.services.repos.deleteRepo(r, req);
      }
      await ctx.prisma.user.delete({ where: { id: user.id } });
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.userDelete,
        targetType: 'user',
        targetId: user.id,
        targetName: user.username,
      });
      return { ok: true };
    },
  );

  /* ---------------------------- Organizations / Repositories ---------------------------- */

  app.get(
    '/repos',
    { schema: { tags: ['admin'], querystring: paginationSchema.extend({ q: z.string().max(100).optional() }) } },
    async (req, reply) => {
      const { skip, take, page, limit } = pageArgs(req.query);
      const q = req.query.q?.toLowerCase();
      const where = {
        deletedAt: null,
        ...(q ? { OR: [{ nameLower: { contains: q } }, { ownerName: { contains: q } }] } : {}),
      };
      const [rows, total] = await Promise.all([
        ctx.prisma.repository.findMany({ where, skip, take, orderBy: { updatedAt: 'desc' }, include: { owner: true } }),
        ctx.prisma.repository.count({ where }),
      ]);
      return sendPage(
        reply,
        rows.map((r) => ({
          id: r.id,
          fullName: `${r.owner.username}/${r.name}`,
          owner: r.owner.username,
          name: r.name,
          isPrivate: r.isPrivate,
          isArchived: r.isArchived,
          isMirror: r.isMirror,
          isFork: r.isFork,
          sizeBytes: Number(r.sizeBytes),
          numStars: r.numStars,
          numIssues: r.numIssues,
          numPulls: r.numPulls,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        })),
        total,
        page,
        limit,
      );
    },
  );

  /* ------------------------------ Audit ------------------------------ */

  app.get(
    '/audit-logs',
    {
      schema: {
        tags: ['admin'],
        querystring: paginationSchema.extend({
          actor: z.string().optional(),
          action: z.string().optional(),
          targetType: z.string().optional(),
          result: z.enum(['success', 'failure']).optional(),
          from: z.string().datetime().optional(),
          to: z.string().datetime().optional(),
        }),
      },
    },
    async (req, reply) => {
      const { skip, take, page, limit } = pageArgs(req.query);
      const q = req.query;
      const where = {
        ...(q.actor ? { actorName: q.actor } : {}),
        ...(q.action ? { action: { startsWith: q.action } } : {}),
        ...(q.targetType ? { targetType: q.targetType } : {}),
        ...(q.result ? { result: q.result } : {}),
        ...(q.from || q.to
          ? { createdAt: { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lte: new Date(q.to) } : {}) } }
          : {}),
      };
      const [rows, total] = await Promise.all([
        ctx.prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
        ctx.prisma.auditLog.count({ where }),
      ]);
      return sendPage(
        reply,
        rows.map((a) => ({
          id: a.id,
          actorId: a.actorId,
          actorName: a.actorName,
          action: a.action,
          targetType: a.targetType,
          targetId: a.targetId,
          targetName: a.targetName,
          result: a.result,
          ip: a.ip,
          userAgent: a.userAgent,
          detail: JSON.parse(a.detailJson) as unknown,
          createdAt: a.createdAt.toISOString(),
        })),
        total,
        page,
        limit,
      );
    },
  );
};
