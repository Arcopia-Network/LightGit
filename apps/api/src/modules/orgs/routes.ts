import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  AppError,
  AUDIT_ACTIONS,
  ORG_ROLES,
  PERMISSION_LEVELS,
  REPO_UNITS,
  createOrgSchema,
  createTeamSchema,
  paginationSchema,
  setOrgRoleSchema,
  updateOrgSchema,
} from '@lightgit/shared';
import { currentUser, requireScope, requireUser } from '../../plugins/auth.js';
import { serializeUserBrief, serializeUserPublic } from '../../serializers.js';
import { deleteAvatar, uploadAvatarFromRequest } from '../../services/avatars.js';
import { findOrg, findOwner, pageArgs, sendPage } from '../util.js';
import type { Team, TeamUnit } from '@lightgit/db';

const orgParams = z.object({ org: z.string() });
const teamParams = z.object({ org: z.string(), team: z.string() });

function serializeTeam(t: Team & { units?: TeamUnit[]; _count?: { members: number; repos: number } }) {
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    permission: t.permission,
    includesAllRepos: t.includesAllRepos,
    canCreateOrgRepo: t.canCreateOrgRepo,
    units: Object.fromEntries((t.units ?? []).map((u) => [u.unit, u.permission])),
    numMembers: t._count?.members ?? 0,
    numRepos: t._count?.repos ?? 0,
    createdAt: t.createdAt.toISOString(),
  };
}

export const orgRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const perms = ctx.services.perms;

  async function getTeam(orgId: string, name: string) {
    const team = await ctx.prisma.team.findUnique({
      where: { orgId_nameLower: { orgId, nameLower: name.toLowerCase() } },
      include: { units: true, _count: { select: { members: true, repos: true } } },
    });
    if (!team) throw AppError.notFound('Team not found');
    return team;
  }

  /* ------------------------------ Organizations ------------------------------ */

  app.post(
    '/orgs',
    {
      schema: { tags: ['orgs'], summary: 'Create an organization', body: createOrgSchema },
      preHandler: [requireUser, requireScope('org:admin')],
    },
    async (req, reply) => {
      const me = currentUser(req);
      if (ctx.settings.disableOrgCreation && !me.isAdmin) throw AppError.forbidden('Organization creation is disabled on this site');
      await ctx.services.auth.ensureNameAvailable(req.body.username);
      const org = await ctx.prisma.$transaction(async (tx) => {
        const org = await tx.user.create({
          data: {
            type: 'org',
            username: req.body.username,
            usernameLower: req.body.username.toLowerCase(),
            fullName: req.body.fullName ?? '',
            bio: req.body.description ?? '',
            website: req.body.website ?? '',
            visibility: req.body.visibility,
          },
        });
        await tx.orgMember.create({ data: { orgId: org.id, userId: me.id, role: 'owner', isPublic: true } });
        // Default Owners team
        await tx.team.create({
          data: {
            orgId: org.id,
            name: 'Owners',
            nameLower: 'owners',
            description: 'Organization owners',
            permission: 'owner',
            includesAllRepos: true,
            canCreateOrgRepo: true,
            members: { create: { userId: me.id } },
          },
        });
        return org;
      });
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.orgCreate,
        targetType: 'org',
        targetId: org.id,
        targetName: org.username,
      });
      return reply.status(201).send(serializeUserPublic(org));
    },
  );

  app.get(
    '/orgs',
    { schema: { tags: ['orgs'], summary: 'List organizations', querystring: paginationSchema } },
    async (req, reply) => {
      const { skip, take, page, limit } = pageArgs(req.query);
      const where = {
        type: 'org',
        deletedAt: null,
        ...(req.user?.isAdmin ? {} : { visibility: req.user ? { not: 'private' } : 'public' }),
      };
      const [rows, total] = await Promise.all([
        ctx.prisma.user.findMany({ where, skip, take, orderBy: { createdAt: 'desc' } }),
        ctx.prisma.user.count({ where }),
      ]);
      return sendPage(reply, rows.map(serializeUserPublic), total, page, limit);
    },
  );

  app.get('/user/orgs', { schema: { tags: ['orgs'] }, preHandler: requireUser }, async (req) => {
    const rows = await ctx.prisma.orgMember.findMany({
      where: { userId: currentUser(req).id },
      include: { org: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => ({ ...serializeUserPublic(r.org), role: r.role }));
  });

  app.get(
    '/users/:username/orgs',
    { schema: { tags: ['orgs'], params: z.object({ username: z.string() }) } },
    async (req) => {
      const user = await findOwner(ctx, req.params.username);
      const self = req.user?.id === user.id || req.user?.isAdmin;
      const rows = await ctx.prisma.orgMember.findMany({
        where: { userId: user.id, ...(self ? {} : { isPublic: true, org: { visibility: 'public' } }) },
        include: { org: true },
      });
      return rows.map((r) => serializeUserPublic(r.org));
    },
  );

  app.get('/orgs/:org', { schema: { tags: ['orgs'], params: orgParams } }, async (req) => {
    const org = await findOrg(ctx, req.params.org);
    const role = await perms.orgRole(org.id, req.user?.id ?? null);
    if (org.visibility === 'private' && !role && !req.user?.isAdmin) throw AppError.notFound('Organization not found');
    if (org.visibility === 'limited' && !req.user) throw AppError.notFound('Organization not found');
    const numMembers = await ctx.prisma.orgMember.count({ where: { orgId: org.id } });
    return {
      ...serializeUserPublic(org),
      orgDefaultRepoPerm: org.orgDefaultRepoPerm,
      orgMembersVisible: org.orgMembersVisible,
      numMembers,
      viewerRole: role,
      canCreateRepo: req.user ? await perms.canCreateRepoIn(req.auth, org) : false,
    };
  });

  app.patch(
    '/orgs/:org',
    { schema: { tags: ['orgs'], params: orgParams, body: updateOrgSchema }, preHandler: requireUser },
    async (req) => {
      const org = await findOrg(ctx, req.params.org);
      await perms.requireOrgRole(req.auth, org.id, 'admin');
      const updated = await ctx.prisma.user.update({ where: { id: org.id }, data: req.body });
      return serializeUserPublic(updated);
    },
  );

  app.post(
    '/orgs/:org/avatar',
    {
      schema: { tags: ['orgs'], summary: 'Upload organization avatar', params: orgParams, consumes: ['multipart/form-data'] },
      preHandler: requireUser,
    },
    async (req) => {
      const org = await findOrg(ctx, req.params.org);
      await perms.requireOrgRole(req.auth, org.id, 'owner');
      const { user: updated, format } = await uploadAvatarFromRequest(ctx, req, org);
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.orgAvatarUpdate,
        targetType: 'org',
        targetId: org.id,
        targetName: org.username,
        detail: { format: format.ext },
      });
      return serializeUserPublic(updated);
    },
  );

  app.delete(
    '/orgs/:org/avatar',
    {
      schema: { tags: ['orgs'], summary: 'Delete organization avatar', params: orgParams },
      preHandler: requireUser,
    },
    async (req) => {
      const org = await findOrg(ctx, req.params.org);
      await perms.requireOrgRole(req.auth, org.id, 'owner');
      const updated = await deleteAvatar(ctx, org);
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.orgAvatarDelete,
        targetType: 'org',
        targetId: org.id,
        targetName: org.username,
      });
      return serializeUserPublic(updated);
    },
  );

  app.delete(
    '/orgs/:org',
    { schema: { tags: ['orgs'], params: orgParams }, preHandler: requireUser },
    async (req) => {
      const org = await findOrg(ctx, req.params.org);
      await perms.requireOrgRole(req.auth, org.id, 'owner');
      const repoCount = await ctx.prisma.repository.count({ where: { ownerId: org.id, deletedAt: null } });
      if (repoCount > 0) throw AppError.unprocessable('Organization still owns repositories; transfer or delete them first');
      await ctx.prisma.user.delete({ where: { id: org.id } });
      return { ok: true };
    },
  );

  /* ------------------------------ Members ------------------------------ */

  app.get(
    '/orgs/:org/members',
    { schema: { tags: ['orgs'], params: orgParams, querystring: paginationSchema } },
    async (req, reply) => {
      const org = await findOrg(ctx, req.params.org);
      const role = await perms.orgRole(org.id, req.user?.id ?? null);
      const showAll = Boolean(role) || req.user?.isAdmin;
      if (!showAll && !org.orgMembersVisible) throw AppError.forbidden('Member list is not visible');
      const { skip, take, page, limit } = pageArgs(req.query);
      const where = { orgId: org.id, ...(showAll ? {} : { isPublic: true }) };
      const [rows, total] = await Promise.all([
        ctx.prisma.orgMember.findMany({ where, include: { user: true }, skip, take, orderBy: { createdAt: 'asc' } }),
        ctx.prisma.orgMember.count({ where }),
      ]);
      return sendPage(
        reply,
        rows.map((m) => ({ ...serializeUserBrief(m.user), role: m.role, isPublic: m.isPublic })),
        total,
        page,
        limit,
      );
    },
  );

  app.put(
    '/orgs/:org/members/:username',
    {
      schema: {
        tags: ['orgs'],
        summary: 'Add an organization member',
        params: z.object({ org: z.string(), username: z.string() }),
        body: z.object({ role: z.enum(ORG_ROLES).default('member') }).default({ role: 'member' }),
      },
      preHandler: requireUser,
    },
    async (req) => {
      const org = await findOrg(ctx, req.params.org);
      const myRole = await perms.requireOrgRole(req.auth, org.id, 'admin');
      if (req.body.role === 'owner' && myRole !== 'owner') throw AppError.forbidden('Only owners can add owners');
      const user = await findOwner(ctx, req.params.username);
      if (user.type !== 'user') throw AppError.badRequest('Only users can be added');
      await ctx.prisma.orgMember.upsert({
        where: { orgId_userId: { orgId: org.id, userId: user.id } },
        create: { orgId: org.id, userId: user.id, role: req.body.role, invitedBy: req.user!.id },
        update: { role: req.body.role },
      });
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.orgMemberAdd,
        targetType: 'org',
        targetId: org.id,
        targetName: org.username,
        detail: { member: user.username, role: req.body.role },
      });
      return { ok: true };
    },
  );

  app.put(
    '/orgs/:org/members/:username/role',
    {
      schema: { tags: ['orgs'], params: z.object({ org: z.string(), username: z.string() }), body: setOrgRoleSchema },
      preHandler: requireUser,
    },
    async (req) => {
      const org = await findOrg(ctx, req.params.org);
      await perms.requireOrgRole(req.auth, org.id, 'owner');
      const user = await findOwner(ctx, req.params.username);
      const member = await ctx.prisma.orgMember.findUnique({ where: { orgId_userId: { orgId: org.id, userId: user.id } } });
      if (!member) throw AppError.notFound('Member not found');
      if (member.role === 'owner' && req.body.role !== 'owner') {
        const owners = await ctx.prisma.orgMember.count({ where: { orgId: org.id, role: 'owner' } });
        if (owners <= 1) throw AppError.unprocessable('An organization must have at least one owner');
      }
      await ctx.prisma.orgMember.update({ where: { id: member.id }, data: { role: req.body.role } });
      return { ok: true };
    },
  );

  app.patch(
    '/orgs/:org/members/:username/visibility',
    {
      schema: {
        tags: ['orgs'],
        params: z.object({ org: z.string(), username: z.string() }),
        body: z.object({ isPublic: z.boolean() }),
      },
      preHandler: requireUser,
    },
    async (req) => {
      const org = await findOrg(ctx, req.params.org);
      const user = await findOwner(ctx, req.params.username);
      if (user.id !== req.user!.id) await perms.requireOrgRole(req.auth, org.id, 'admin');
      await ctx.prisma.orgMember.update({
        where: { orgId_userId: { orgId: org.id, userId: user.id } },
        data: { isPublic: req.body.isPublic },
      });
      return { ok: true };
    },
  );

  app.delete(
    '/orgs/:org/members/:username',
    { schema: { tags: ['orgs'], params: z.object({ org: z.string(), username: z.string() }) }, preHandler: requireUser },
    async (req) => {
      const org = await findOrg(ctx, req.params.org);
      const user = await findOwner(ctx, req.params.username);
      // Leaving the organization yourself does not require admin
      if (user.id !== req.user!.id) await perms.requireOrgRole(req.auth, org.id, 'admin');
      const member = await ctx.prisma.orgMember.findUnique({ where: { orgId_userId: { orgId: org.id, userId: user.id } } });
      if (!member) throw AppError.notFound('Member not found');
      if (member.role === 'owner') {
        const owners = await ctx.prisma.orgMember.count({ where: { orgId: org.id, role: 'owner' } });
        if (owners <= 1) throw AppError.unprocessable('An organization must have at least one owner');
      }
      await ctx.prisma.$transaction([
        ctx.prisma.teamMember.deleteMany({ where: { userId: user.id, team: { orgId: org.id } } }),
        ctx.prisma.orgMember.delete({ where: { id: member.id } }),
      ]);
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.orgMemberRemove,
        targetType: 'org',
        targetId: org.id,
        targetName: org.username,
        detail: { member: user.username },
      });
      return { ok: true };
    },
  );

  /* ------------------------------ Teams ------------------------------ */

  app.get('/orgs/:org/teams', { schema: { tags: ['teams'], params: orgParams }, preHandler: requireUser }, async (req) => {
    const org = await findOrg(ctx, req.params.org);
    await perms.requireOrgRole(req.auth, org.id, 'member');
    const teams = await ctx.prisma.team.findMany({
      where: { orgId: org.id },
      include: { units: true, _count: { select: { members: true, repos: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return teams.map(serializeTeam);
  });

  app.post(
    '/orgs/:org/teams',
    { schema: { tags: ['teams'], params: orgParams, body: createTeamSchema }, preHandler: requireUser },
    async (req, reply) => {
      const org = await findOrg(ctx, req.params.org);
      await perms.requireOrgRole(req.auth, org.id, 'admin');
      const { units, ...rest } = req.body;
      const team = await ctx.prisma.team.create({
        data: {
          ...rest,
          orgId: org.id,
          nameLower: rest.name.toLowerCase(),
          units: units
            ? { create: Object.entries(units).map(([unit, permission]) => ({ unit, permission: permission as string })) }
            : undefined,
        },
        include: { units: true, _count: { select: { members: true, repos: true } } },
      });
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.orgTeamUpdate,
        targetType: 'org',
        targetId: org.id,
        targetName: org.username,
        detail: { team: team.name, op: 'create' },
      });
      return reply.status(201).send(serializeTeam(team));
    },
  );

  app.get('/orgs/:org/teams/:team', { schema: { tags: ['teams'], params: teamParams }, preHandler: requireUser }, async (req) => {
    const org = await findOrg(ctx, req.params.org);
    await perms.requireOrgRole(req.auth, org.id, 'member');
    const team = await getTeam(org.id, req.params.team);
    const [members, repos] = await Promise.all([
      ctx.prisma.teamMember.findMany({ where: { teamId: team.id }, include: { user: true } }),
      ctx.prisma.teamRepository.findMany({ where: { teamId: team.id }, include: { repo: true } }),
    ]);
    return {
      ...serializeTeam(team),
      members: members.map((m) => serializeUserBrief(m.user)),
      repos: repos.map((r) => ({ id: r.repo.id, name: r.repo.name, isPrivate: r.repo.isPrivate })),
    };
  });

  app.patch(
    '/orgs/:org/teams/:team',
    {
      schema: { tags: ['teams'], params: teamParams, body: createTeamSchema.partial() },
      preHandler: requireUser,
    },
    async (req) => {
      const org = await findOrg(ctx, req.params.org);
      await perms.requireOrgRole(req.auth, org.id, 'admin');
      const team = await getTeam(org.id, req.params.team);
      if (team.nameLower === 'owners' && (req.body.permission || req.body.name)) {
        throw AppError.unprocessable('Cannot change the name or permissions of the Owners team');
      }
      const { units, ...rest } = req.body;
      await ctx.prisma.$transaction(async (tx) => {
        await tx.team.update({
          where: { id: team.id },
          data: { ...rest, ...(rest.name ? { nameLower: rest.name.toLowerCase() } : {}) },
        });
        if (units) {
          await tx.teamUnit.deleteMany({ where: { teamId: team.id } });
          await tx.teamUnit.createMany({
            data: Object.entries(units).map(([unit, permission]) => ({ teamId: team.id, unit, permission: permission as string })),
          });
        }
      });
      return serializeTeam(await getTeam(org.id, rest.name ?? req.params.team));
    },
  );

  app.put(
    '/orgs/:org/teams/:team/units',
    {
      schema: {
        tags: ['teams'],
        summary: 'Set per-unit team permissions',
        params: teamParams,
        body: z.record(z.enum(REPO_UNITS), z.enum(PERMISSION_LEVELS)),
      },
      preHandler: requireUser,
    },
    async (req) => {
      const org = await findOrg(ctx, req.params.org);
      await perms.requireOrgRole(req.auth, org.id, 'admin');
      const team = await getTeam(org.id, req.params.team);
      await ctx.prisma.$transaction([
        ctx.prisma.teamUnit.deleteMany({ where: { teamId: team.id } }),
        ctx.prisma.teamUnit.createMany({
          data: Object.entries(req.body).map(([unit, permission]) => ({ teamId: team.id, unit, permission: permission as string })),
        }),
      ]);
      return serializeTeam(await getTeam(org.id, req.params.team));
    },
  );

  app.delete('/orgs/:org/teams/:team', { schema: { tags: ['teams'], params: teamParams }, preHandler: requireUser }, async (req) => {
    const org = await findOrg(ctx, req.params.org);
    await perms.requireOrgRole(req.auth, org.id, 'admin');
    const team = await getTeam(org.id, req.params.team);
    if (team.nameLower === 'owners') throw AppError.unprocessable('Cannot delete the Owners team');
    await ctx.prisma.team.delete({ where: { id: team.id } });
    return { ok: true };
  });

  app.put(
    '/orgs/:org/teams/:team/members/:username',
    {
      schema: { tags: ['teams'], params: teamParams.extend({ username: z.string() }) },
      preHandler: requireUser,
    },
    async (req) => {
      const org = await findOrg(ctx, req.params.org);
      await perms.requireOrgRole(req.auth, org.id, 'admin');
      const team = await getTeam(org.id, req.params.team);
      const user = await findOwner(ctx, req.params.username);
      if (user.type !== 'user') throw AppError.badRequest('Only users can be added');
      await ctx.prisma.$transaction(async (tx) => {
        // Joining a team automatically makes the user an organization member
        await tx.orgMember.upsert({
          where: { orgId_userId: { orgId: org.id, userId: user.id } },
          create: { orgId: org.id, userId: user.id, role: team.permission === 'owner' ? 'owner' : 'member' },
          update: team.permission === 'owner' ? { role: 'owner' } : {},
        });
        await tx.teamMember.upsert({
          where: { teamId_userId: { teamId: team.id, userId: user.id } },
          create: { teamId: team.id, userId: user.id },
          update: {},
        });
      });
      return { ok: true };
    },
  );

  app.delete(
    '/orgs/:org/teams/:team/members/:username',
    { schema: { tags: ['teams'], params: teamParams.extend({ username: z.string() }) }, preHandler: requireUser },
    async (req) => {
      const org = await findOrg(ctx, req.params.org);
      await perms.requireOrgRole(req.auth, org.id, 'admin');
      const team = await getTeam(org.id, req.params.team);
      const user = await findOwner(ctx, req.params.username);
      if (team.nameLower === 'owners') {
        const count = await ctx.prisma.teamMember.count({ where: { teamId: team.id } });
        if (count <= 1) throw AppError.unprocessable('The Owners team must have at least one member');
      }
      await ctx.prisma.teamMember.deleteMany({ where: { teamId: team.id, userId: user.id } });
      return { ok: true };
    },
  );

  app.put(
    '/orgs/:org/teams/:team/repos/:repo',
    { schema: { tags: ['teams'], params: teamParams.extend({ repo: z.string() }) }, preHandler: requireUser },
    async (req) => {
      const org = await findOrg(ctx, req.params.org);
      await perms.requireOrgRole(req.auth, org.id, 'admin');
      const team = await getTeam(org.id, req.params.team);
      const repo = await ctx.prisma.repository.findUnique({
        where: { ownerId_nameLower: { ownerId: org.id, nameLower: req.params.repo.toLowerCase() } },
      });
      if (!repo) throw AppError.notFound('Repository not found');
      await ctx.prisma.teamRepository.upsert({
        where: { teamId_repoId: { teamId: team.id, repoId: repo.id } },
        create: { teamId: team.id, repoId: repo.id },
        update: {},
      });
      return { ok: true };
    },
  );

  app.delete(
    '/orgs/:org/teams/:team/repos/:repo',
    { schema: { tags: ['teams'], params: teamParams.extend({ repo: z.string() }) }, preHandler: requireUser },
    async (req) => {
      const org = await findOrg(ctx, req.params.org);
      await perms.requireOrgRole(req.auth, org.id, 'admin');
      const team = await getTeam(org.id, req.params.team);
      const repo = await ctx.prisma.repository.findUnique({
        where: { ownerId_nameLower: { ownerId: org.id, nameLower: req.params.repo.toLowerCase() } },
      });
      if (!repo) throw AppError.notFound('Repository not found');
      await ctx.prisma.teamRepository.deleteMany({ where: { teamId: team.id, repoId: repo.id } });
      return { ok: true };
    },
  );
};
