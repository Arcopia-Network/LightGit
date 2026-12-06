import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  AppError,
  canAdmin,
  collaboratorSchema,
  createRepoSchema,
  detectLanguage,
  forkRepoSchema,
  migrateRepoSchema,
  nameSchema,
  paginationSchema,
  permissionAtLeast,
  subjectUserId,
  transferRepoSchema,
  updateRepoSchema,
} from '@lightgit/shared';
import { GITIGNORE_TEMPLATES, LICENSE_TEMPLATES } from '@lightgit/git-core';
import { currentUser, requireScope, requireUser } from '../../plugins/auth.js';
import { serializeRepo, serializeUserBrief } from '../../serializers.js';
import { findOwner, pageArgs, sendPage } from '../util.js';
import { loadRepo, repoParams, TRACKER_UNITS } from './common.js';
import { splitUrlCredentials, toEventRepo, type RepoWithOwner } from '../../services/repos.js';
import { parseDuration } from '@lightgit/config';

const listQuery = paginationSchema.extend({
  q: z.string().max(100).optional(),
  sort: z.enum(['updated', 'created', 'name', 'stars', 'size']).default('updated'),
  order: z.enum(['asc', 'desc']).default('desc'),
  type: z.enum(['all', 'owner', 'member', 'public', 'private', 'fork', 'mirror', 'template', 'archived']).default('all'),
  topic: z.string().max(35).optional(),
});

function orderBy(sort: string, order: 'asc' | 'desc') {
  switch (sort) {
    case 'created':
      return { createdAt: order };
    case 'name':
      return { nameLower: order };
    case 'stars':
      return { numStars: order };
    case 'size':
      return { sizeBytes: order };
    default:
      return { updatedAt: order };
  }
}

export const repoRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const svc = ctx.services.repos;

  const out = async (req: { auth: import('@lightgit/shared').AuthSubject }, repo: RepoWithOwner) => {
    const perm = await ctx.services.perms.repoPermission(req.auth, repo);
    return serializeRepo(ctx.config, repo, perm.level);
  };

  /* ------------------------------ metadata ------------------------------ */

  app.get('/repos/templates/init', { schema: { tags: ['repos'], summary: 'List .gitignore and license templates' } }, async () => ({
    gitignore: Object.keys(GITIGNORE_TEMPLATES),
    licenses: Object.entries(LICENSE_TEMPLATES).map(([id, t]) => ({ id, name: t.name })),
  }));

  /* ------------------------------- create ------------------------------- */

  const createHandler = async (ownerName: string | null, body: z.infer<typeof createRepoSchema>, req: import('fastify').FastifyRequest) => {
    const user = currentUser(req);
    const owner = ownerName ? await findOwner(ctx, ownerName) : user;
    if (!(await ctx.services.perms.canCreateRepoIn(req.auth, owner))) {
      throw AppError.forbidden(`You cannot create repositories in ${owner.username}`);
    }
    const repo = await svc.create(
      {
        owner,
        name: body.name,
        description: body.description,
        ...(body.visibility ? { isPrivate: body.visibility === 'private' } : {}),
        autoInit: body.autoInit,
        readme: body.readme,
        gitignore: body.gitignore,
        license: body.license,
        defaultBranch: body.defaultBranch,
        isTemplate: body.isTemplate,
      },
      req,
    );
    return out(req, repo);
  };

  app.post(
    '/user/repos',
    { schema: { tags: ['repos'], summary: 'Create a repository for the current user', body: createRepoSchema }, preHandler: [requireUser, requireScope('repo:write', 'repo:admin')] },
    async (req, reply) => reply.status(201).send(await createHandler(null, req.body, req)),
  );

  app.post(
    '/orgs/:org/repos',
    {
      schema: { tags: ['repos'], summary: 'Create a repository in an organization', params: z.object({ org: z.string() }), body: createRepoSchema },
      preHandler: [requireUser, requireScope('repo:write', 'repo:admin')],
    },
    async (req, reply) => {
      const org = await findOwner(ctx, req.params.org);
      if (org.type !== 'org') throw AppError.notFound('Organization not found');
      return reply.status(201).send(await createHandler(org.username, req.body, req));
    },
  );

  app.post(
    '/repos/migrate',
    {
      schema: { tags: ['repos'], summary: 'Import or mirror an external repository', body: migrateRepoSchema },
      preHandler: [requireUser, requireScope('repo:write', 'repo:admin')],
    },
    async (req, reply) => {
      const user = currentUser(req);
      const owner = req.body.owner ? await findOwner(ctx, req.body.owner) : user;
      if (!(await ctx.services.perms.canCreateRepoIn(req.auth, owner))) throw AppError.forbidden(`You cannot create repositories in ${owner.username}`);
      const repo = await svc.migrate(owner, req.body, req);
      return reply.status(201).send(await out(req, repo));
    },
  );

  /* -------------------------------- lists ------------------------------- */

  app.get('/repos', { schema: { tags: ['repos'], summary: 'Explore repositories', querystring: listQuery } }, async (req, reply) => {
    const { skip, take, page, limit } = pageArgs(req.query);
    const visible = await ctx.services.perms.visibleRepoWhere(req.auth);
    const q = req.query.q?.toLowerCase();
    const where = {
      AND: [
        visible,
        ...(q ? [{ OR: [{ nameLower: { contains: q } }, { description: { contains: req.query.q ?? '' } }, { topics: { contains: q } }] }] : []),
        ...(req.query.topic ? [{ topics: { contains: req.query.topic.toLowerCase() } }] : []),
        ...typeFilter(req.query.type),
      ],
    };
    const [rows, total] = await Promise.all([
      ctx.prisma.repository.findMany({ where, include: { owner: true }, skip, take, orderBy: orderBy(req.query.sort, req.query.order) }),
      ctx.prisma.repository.count({ where }),
    ]);
    return sendPage(reply, rows.map((r) => serializeRepo(ctx.config, r)), total, page, limit);
  });

  app.get('/user/repos', { schema: { tags: ['repos'], querystring: listQuery }, preHandler: requireUser }, async (req, reply) => {
    const user = currentUser(req);
    const { skip, take, page, limit } = pageArgs(req.query);
    const orgIds = (await ctx.prisma.orgMember.findMany({ where: { userId: user.id }, select: { orgId: true } })).map((m) => m.orgId);
    const scope =
      req.query.type === 'owner'
        ? { ownerId: user.id }
        : req.query.type === 'member'
          ? { OR: [{ collaborators: { some: { userId: user.id } } }, { ownerId: { in: orgIds } }] }
          : { OR: [{ ownerId: user.id }, { ownerId: { in: orgIds } }, { collaborators: { some: { userId: user.id } } }] };
    const q = req.query.q?.toLowerCase();
    const where = { AND: [{ deletedAt: null }, scope, ...(q ? [{ nameLower: { contains: q } }] : []), ...typeFilter(req.query.type)] };
    const [rows, total] = await Promise.all([
      ctx.prisma.repository.findMany({ where, include: { owner: true }, skip, take, orderBy: orderBy(req.query.sort, req.query.order) }),
      ctx.prisma.repository.count({ where }),
    ]);
    return sendPage(reply, rows.map((r) => serializeRepo(ctx.config, r)), total, page, limit);
  });

  app.get(
    '/users/:username/repos',
    { schema: { tags: ['repos'], params: z.object({ username: z.string() }), querystring: listQuery } },
    async (req, reply) => {
      const owner = await findOwner(ctx, req.params.username);
      const { skip, take, page, limit } = pageArgs(req.query);
      const visible = await ctx.services.perms.visibleRepoWhere(req.auth);
      const q = req.query.q?.toLowerCase();
      const where = { AND: [visible, { ownerId: owner.id }, ...(q ? [{ nameLower: { contains: q } }] : []), ...typeFilter(req.query.type)] };
      const [rows, total] = await Promise.all([
        ctx.prisma.repository.findMany({ where, include: { owner: true }, skip, take, orderBy: orderBy(req.query.sort, req.query.order) }),
        ctx.prisma.repository.count({ where }),
      ]);
      return sendPage(reply, rows.map((r) => serializeRepo(ctx.config, r)), total, page, limit);
    },
  );

  app.get(
    '/users/:username/starred',
    { schema: { tags: ['repos'], params: z.object({ username: z.string() }), querystring: paginationSchema } },
    async (req, reply) => {
      const owner = await findOwner(ctx, req.params.username);
      const { skip, take, page, limit } = pageArgs(req.query);
      const visible = await ctx.services.perms.visibleRepoWhere(req.auth);
      const where = { AND: [visible, { stars: { some: { userId: owner.id } } }] };
      const [rows, total] = await Promise.all([
        ctx.prisma.repository.findMany({ where, include: { owner: true }, skip, take, orderBy: { updatedAt: 'desc' } }),
        ctx.prisma.repository.count({ where }),
      ]);
      return sendPage(reply, rows.map((r) => serializeRepo(ctx.config, r)), total, page, limit);
    },
  );

  /* ------------------------------ single repo ---------------------------- */

  app.get('/repos/:owner/:repo', { schema: { tags: ['repos'], summary: 'Get a repository', params: repoParams } }, async (req) => {
    const { repo, perm } = await loadRepo(ctx, req, req.params);
    const userId = subjectUserId(req.auth);
    const [starred, watch, parent, mirror] = await Promise.all([
      userId ? ctx.prisma.star.findUnique({ where: { userId_repoId: { userId, repoId: repo.id } } }) : null,
      userId ? ctx.prisma.watch.findUnique({ where: { userId_repoId: { userId, repoId: repo.id } } }) : null,
      repo.forkFromId ? ctx.prisma.repository.findUnique({ where: { id: repo.forkFromId }, include: { owner: true } }) : null,
      repo.isMirror ? ctx.prisma.mirrorConfig.findUnique({ where: { repoId: repo.id } }) : null,
    ]);
    const parentVisible = parent ? permissionAtLeast((await ctx.services.perms.repoPermission(req.auth, parent)).level, 'read') : false;
    return {
      ...serializeRepo(ctx.config, repo, perm.level),
      permissions: perm.units,
      viewer: { starred: Boolean(starred), watching: watch?.mode ?? null },
      parent: parent && parentVisible ? { fullName: `${parent.owner.username}/${parent.name}`, id: parent.id } : null,
      mirror: mirror && canAdmin(perm)
        ? {
            remoteUrl: mirror.remoteUrl,
            interval: mirror.interval,
            enabled: mirror.enabled,
            lastSyncAt: mirror.lastSyncAt?.toISOString() ?? null,
            nextSyncAt: mirror.nextSyncAt?.toISOString() ?? null,
            lastError: mirror.lastError,
          }
        : mirror
          ? { remoteUrl: mirror.remoteUrl, lastSyncAt: mirror.lastSyncAt?.toISOString() ?? null }
          : null,
    };
  });

  app.patch(
    '/repos/:owner/:repo',
    { schema: { tags: ['repos'], summary: 'Update repository settings', params: repoParams, body: updateRepoSchema }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      return out(req, await svc.update(repo, req.body, req));
    },
  );

  app.delete(
    '/repos/:owner/:repo',
    { schema: { tags: ['repos'], summary: 'Delete a repository', params: repoParams }, preHandler: requireUser },
    async (req) => {
      const { repo, perm } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      if (perm.level !== 'owner' && perm.level !== 'admin') throw AppError.forbidden();
      await svc.deleteRepo(repo, req);
      return { ok: true };
    },
  );

  app.post(
    '/repos/:owner/:repo/archive',
    { schema: { tags: ['repos'], summary: 'Archive a repository (read-only)', params: repoParams }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      return out(req, await svc.setArchived(repo, true, req));
    },
  );

  app.post(
    '/repos/:owner/:repo/unarchive',
    { schema: { tags: ['repos'], summary: 'Unarchive a repository', params: repoParams }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      return out(req, await svc.setArchived(repo, false, req));
    },
  );

  app.post(
    '/repos/:owner/:repo/transfer',
    { schema: { tags: ['repos'], summary: 'Transfer ownership', params: repoParams, body: transferRepoSchema }, preHandler: requireUser },
    async (req) => {
      const { repo, perm } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      if (perm.level !== 'owner') throw AppError.forbidden('Only the repository owner can transfer it');
      const newOwner = await findOwner(ctx, req.body.newOwner);
      return out(req, await svc.transfer(repo, newOwner, req.body.teamIds ?? [], req));
    },
  );

  app.post(
    '/repos/:owner/:repo/forks',
    { schema: { tags: ['repos'], summary: 'Fork a repository', params: repoParams, body: forkRepoSchema }, preHandler: [requireUser, requireScope('repo:write', 'repo:admin')] },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'code', 'read');
      const user = currentUser(req);
      const owner = req.body.owner ? await findOwner(ctx, req.body.owner) : user;
      if (!(await ctx.services.perms.canCreateRepoIn(req.auth, owner))) throw AppError.forbidden(`You cannot create repositories in ${owner.username}`);
      return reply.status(201).send(await out(req, await svc.fork(repo, owner, req.body.name, req)));
    },
  );

  app.get(
    '/repos/:owner/:repo/forks',
    { schema: { tags: ['repos'], params: repoParams, querystring: paginationSchema } },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params);
      const { skip, take, page, limit } = pageArgs(req.query);
      const visible = await ctx.services.perms.visibleRepoWhere(req.auth);
      const where = { AND: [visible, { forkFromId: repo.id }] };
      const [rows, total] = await Promise.all([
        ctx.prisma.repository.findMany({ where, include: { owner: true }, skip, take, orderBy: { createdAt: 'desc' } }),
        ctx.prisma.repository.count({ where }),
      ]);
      return sendPage(reply, rows.map((r) => serializeRepo(ctx.config, r)), total, page, limit);
    },
  );

  app.post(
    '/repos/:owner/:repo/generate',
    {
      schema: {
        tags: ['repos'],
        summary: 'Create a repository from a template',
        params: repoParams,
        body: z.object({
          owner: nameSchema.optional(),
          name: nameSchema,
          description: z.string().max(500).optional(),
          isPrivate: z.boolean().optional(),
          includeAllBranches: z.boolean().default(false),
        }),
      },
      preHandler: [requireUser, requireScope('repo:write', 'repo:admin')],
    },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params);
      const user = currentUser(req);
      const owner = req.body.owner ? await findOwner(ctx, req.body.owner) : user;
      if (!(await ctx.services.perms.canCreateRepoIn(req.auth, owner))) throw AppError.forbidden(`You cannot create repositories in ${owner.username}`);
      return reply.status(201).send(await out(req, await svc.generateFromTemplate(repo, owner, req.body, req)));
    },
  );

  /* -------------------------------- mirror ------------------------------- */

  app.post(
    '/repos/:owner/:repo/mirror/sync',
    { schema: { tags: ['repos'], summary: 'Sync a pull mirror now', params: repoParams }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      const res = await svc.syncMirror(repo.id);
      if (!res.ok) throw AppError.unprocessable(`Mirror sync failed: ${res.error}`);
      return { ok: true };
    },
  );

  app.patch(
    '/repos/:owner/:repo/mirror',
    {
      schema: {
        tags: ['repos'],
        params: repoParams,
        body: z.object({
          interval: z.string().max(20).optional(),
          remoteUrl: z.string().url().optional(),
          authUsername: z.string().max(100).optional(),
          authPassword: z.string().max(500).optional(),
        }),
      },
      preHandler: requireUser,
    },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      const mirror = await ctx.prisma.mirrorConfig.findUnique({ where: { repoId: repo.id } });
      if (!mirror) throw AppError.unprocessable('Repository is not a mirror');
      const data: Record<string, unknown> = {};
      if (req.body.interval !== undefined) {
        let ms: number;
        try {
          ms = parseDuration(req.body.interval);
        } catch (err) {
          throw AppError.unprocessable((err as Error).message);
        }
        if (ms > 0 && ms < 10 * 60_000) throw AppError.unprocessable('Mirror interval must be at least 10m (or 0 to disable)');
        data.interval = ms;
        data.enabled = ms > 0;
        data.nextSyncAt = ms > 0 ? new Date(Date.now() + ms) : null;
      }
      if (req.body.remoteUrl) {
        await svc.assertMigrationUrl(req.body.remoteUrl);
        const split = splitUrlCredentials(req.body.remoteUrl);
        data.remoteUrl = split.url;
        if (split.username && req.body.authUsername === undefined) data.authUsername = split.username;
        if (split.password && req.body.authPassword === undefined) data.authSecretEnc = ctx.secrets.encrypt(split.password);
      }
      if (req.body.authUsername !== undefined) data.authUsername = req.body.authUsername;
      if (req.body.authPassword !== undefined) data.authSecretEnc = req.body.authPassword ? ctx.secrets.encrypt(req.body.authPassword) : '';
      await ctx.prisma.mirrorConfig.update({ where: { repoId: repo.id }, data });
      return { ok: true };
    },
  );

  app.post(
    '/repos/:owner/:repo/mirror/convert',
    { schema: { tags: ['repos'], summary: 'Convert a mirror into a regular repository', params: repoParams }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      await svc.convertMirror(repo, req);
      return out(req, await svc.byId(repo.id));
    },
  );

  app.get('/repos/:owner/:repo/tasks', { schema: { tags: ['repos'], params: repoParams }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
    const tasks = await ctx.prisma.repoTask.findMany({ where: { repoId: repo.id }, orderBy: { createdAt: 'desc' }, take: 50 });
    return tasks.map((t) => ({
      id: t.id,
      kind: t.kind,
      status: t.status,
      progress: t.progress,
      message: t.message,
      startedAt: t.startedAt?.toISOString() ?? null,
      finishedAt: t.finishedAt?.toISOString() ?? null,
      createdAt: t.createdAt.toISOString(),
    }));
  });

  /* ------------------------------ assignees ------------------------------ */

  /** Users that can be assigned to issues / requested as reviewers (write access) */
  app.get('/repos/:owner/:repo/assignees', { schema: { tags: ['repos'], params: repoParams, querystring: z.object({ q: z.string().max(100).optional() }) } }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, TRACKER_UNITS, 'read');
    const ids = new Set<string>();
    if (repo.owner.type === 'user') ids.add(repo.ownerId);
    for (const c of await ctx.prisma.collaborator.findMany({ where: { repoId: repo.id, permission: { in: ['write', 'admin'] } }, select: { userId: true } })) ids.add(c.userId);
    if (repo.owner.type === 'org') {
      const members = await ctx.prisma.orgMember.findMany({ where: { orgId: repo.ownerId, role: { in: ['owner', 'admin'] } }, select: { userId: true } });
      members.forEach((m) => ids.add(m.userId));
      const teams = await ctx.prisma.team.findMany({
        where: { orgId: repo.ownerId, permission: { in: ['write', 'admin', 'owner'] }, OR: [{ includesAllRepos: true }, { repos: { some: { repoId: repo.id } } }] },
        select: { members: { select: { userId: true } } },
      });
      teams.forEach((t) => t.members.forEach((m) => ids.add(m.userId)));
    }
    const q = req.query.q?.toLowerCase();
    const users = await ctx.prisma.user.findMany({
      where: { id: { in: [...ids] }, isActive: true, deletedAt: null, ...(q ? { usernameLower: { contains: q } } : {}) },
      orderBy: { usernameLower: 'asc' },
      take: 100,
    });
    return users.map(serializeUserBrief);
  });

  /* ---------------------------- collaborators ---------------------------- */

  app.get('/repos/:owner/:repo/collaborators', { schema: { tags: ['repos'], params: repoParams }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'code', 'write');
    const rows = await ctx.prisma.collaborator.findMany({ where: { repoId: repo.id }, include: { user: true }, orderBy: { createdAt: 'asc' } });
    return rows.map((c) => ({ ...serializeUserBrief(c.user), permission: c.permission, addedAt: c.createdAt.toISOString() }));
  });

  app.put(
    '/repos/:owner/:repo/collaborators/:username',
    { schema: { tags: ['repos'], params: repoParams.extend({ username: z.string() }), body: collaboratorSchema }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      const user = await findOwner(ctx, req.params.username);
      if (user.type !== 'user') throw AppError.unprocessable('Only users can be collaborators');
      if (user.id === repo.ownerId) throw AppError.unprocessable('The owner is not a collaborator');
      await ctx.prisma.collaborator.upsert({
        where: { repoId_userId: { repoId: repo.id, userId: user.id } },
        create: { repoId: repo.id, userId: user.id, permission: req.body.permission },
        update: { permission: req.body.permission },
      });
      await ctx.services.audit.fromRequest(req, {
        action: 'repo.collaborator_add',
        targetType: 'repo',
        targetId: repo.id,
        targetName: `${repo.owner.username}/${repo.name}`,
        detail: { user: user.username, permission: req.body.permission },
      });
      return { ok: true };
    },
  );

  app.delete(
    '/repos/:owner/:repo/collaborators/:username',
    { schema: { tags: ['repos'], params: repoParams.extend({ username: z.string() }) }, preHandler: requireUser },
    async (req) => {
      const repo = await svc.get(req.params.owner, req.params.repo);
      const user = await findOwner(ctx, req.params.username);
      // Collaborators may remove themselves
      if (user.id !== req.user?.id) await ctx.services.perms.assertRepo(req.auth, repo, 'settings', 'admin');
      const res = await ctx.prisma.collaborator.deleteMany({ where: { repoId: repo.id, userId: user.id } });
      if (res.count === 0) throw AppError.notFound('Collaborator not found');
      await ctx.services.audit.fromRequest(req, {
        action: 'repo.collaborator_remove',
        targetType: 'repo',
        targetId: repo.id,
        targetName: `${repo.owner.username}/${repo.name}`,
        detail: { user: user.username },
      });
      return { ok: true };
    },
  );

  /* ------------------------------ teams (org) ---------------------------- */

  app.get('/repos/:owner/:repo/teams', { schema: { tags: ['repos'], params: repoParams }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
    if (repo.owner.type !== 'org') return [];
    const teams = await ctx.prisma.team.findMany({ where: { orgId: repo.ownerId, OR: [{ includesAllRepos: true }, { repos: { some: { repoId: repo.id } } }] } });
    return teams.map((t) => ({ id: t.id, name: t.name, permission: t.permission, includesAllRepos: t.includesAllRepos }));
  });

  /* ---------------------------- star / watch ----------------------------- */

  app.put('/repos/:owner/:repo/star', { schema: { tags: ['repos'], params: repoParams }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params);
    const user = currentUser(req);
    const exists = await ctx.prisma.star.findUnique({ where: { userId_repoId: { userId: user.id, repoId: repo.id } } });
    if (!exists) {
      await ctx.prisma.$transaction([
        ctx.prisma.star.create({ data: { userId: user.id, repoId: repo.id } }),
        ctx.prisma.repository.update({ where: { id: repo.id }, data: { numStars: { increment: 1 } } }),
        ctx.prisma.user.update({ where: { id: user.id }, data: { numStars: { increment: 1 } } }),
        ctx.prisma.activity.create({ data: { actorId: user.id, repoId: repo.id, kind: 'star', isPrivate: repo.isPrivate } }),
      ]);
      ctx.events.publish({ type: 'star', action: 'created', repo: toEventRepo(repo), actor: { id: user.id, username: user.username } });
    }
    return { starred: true };
  });

  app.delete('/repos/:owner/:repo/star', { schema: { tags: ['repos'], params: repoParams }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params);
    const user = currentUser(req);
    const res = await ctx.prisma.star.deleteMany({ where: { userId: user.id, repoId: repo.id } });
    if (res.count) {
      await ctx.prisma.$transaction([
        ctx.prisma.repository.update({ where: { id: repo.id }, data: { numStars: { decrement: 1 } } }),
        ctx.prisma.user.update({ where: { id: user.id }, data: { numStars: { decrement: 1 } } }),
      ]);
    }
    return { starred: false };
  });

  app.get('/repos/:owner/:repo/stargazers', { schema: { tags: ['repos'], params: repoParams, querystring: paginationSchema } }, async (req, reply) => {
    const { repo } = await loadRepo(ctx, req, req.params);
    const { skip, take, page, limit } = pageArgs(req.query);
    const [rows, total] = await Promise.all([
      ctx.prisma.star.findMany({ where: { repoId: repo.id }, include: { user: true }, skip, take, orderBy: { createdAt: 'desc' } }),
      ctx.prisma.star.count({ where: { repoId: repo.id } }),
    ]);
    return sendPage(reply, rows.map((s) => serializeUserBrief(s.user)), total, page, limit);
  });

  app.put(
    '/repos/:owner/:repo/subscription',
    {
      schema: { tags: ['repos'], summary: 'Watch / ignore a repository', params: repoParams, body: z.object({ mode: z.enum(['watching', 'ignoring', 'releases_only']) }) },
      preHandler: requireUser,
    },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params);
      const user = currentUser(req);
      const existed = await ctx.prisma.watch.findUnique({ where: { userId_repoId: { userId: user.id, repoId: repo.id } } });
      await ctx.prisma.watch.upsert({
        where: { userId_repoId: { userId: user.id, repoId: repo.id } },
        create: { userId: user.id, repoId: repo.id, mode: req.body.mode },
        update: { mode: req.body.mode },
      });
      const wasCounted = existed && existed.mode !== 'ignoring';
      const isCounted = req.body.mode !== 'ignoring';
      if (wasCounted !== isCounted) {
        await ctx.prisma.repository.update({ where: { id: repo.id }, data: { numWatches: { [isCounted ? 'increment' : 'decrement']: 1 } } });
      }
      return { mode: req.body.mode };
    },
  );

  app.delete('/repos/:owner/:repo/subscription', { schema: { tags: ['repos'], params: repoParams }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params);
    const user = currentUser(req);
    const existed = await ctx.prisma.watch.findUnique({ where: { userId_repoId: { userId: user.id, repoId: repo.id } } });
    if (existed) {
      await ctx.prisma.watch.delete({ where: { id: existed.id } });
      if (existed.mode !== 'ignoring') await ctx.prisma.repository.update({ where: { id: repo.id }, data: { numWatches: { decrement: 1 } } });
    }
    return { mode: null };
  });

  /* ------------------------------ statistics ----------------------------- */

  app.get('/repos/:owner/:repo/languages', { schema: { tags: ['repos'], params: repoParams } }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params);
    if (repo.isEmpty) return {};
    return ctx.services.git.open(repo).languageBytes(repo.defaultBranch, detectLanguage);
  });

  app.put(
    '/repos/:owner/:repo/topics',
    { schema: { tags: ['repos'], params: repoParams, body: z.object({ topics: z.array(z.string().max(35)).max(25) }) }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      return out(req, await svc.update(repo, { topics: req.body.topics }, req));
    },
  );
};

function typeFilter(type: string): Array<Record<string, unknown>> {
  switch (type) {
    case 'public':
      return [{ isPrivate: false }];
    case 'private':
      return [{ isPrivate: true }];
    case 'fork':
      return [{ isFork: true }];
    case 'mirror':
      return [{ isMirror: true }];
    case 'template':
      return [{ isTemplate: true }];
    case 'archived':
      return [{ isArchived: true }];
    default:
      return [];
  }
}
