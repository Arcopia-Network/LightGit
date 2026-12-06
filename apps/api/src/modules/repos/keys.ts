import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  AppError,
  AUDIT_ACTIONS,
  branchProtectionSchema,
  createDeployKeySchema,
  createGpgKeySchema,
  createSshKeySchema,
  toCsv,
  parseCsv,
} from '@lightgit/shared';
import type { BranchProtection } from '@lightgit/db';
import { currentUser, requireScope, requireUser } from '../../plugins/auth.js';
import { serializeGpgKey, serializeSshKey } from '../../serializers.js';
import { findOwner } from '../util.js';
import { loadRepo, repoParams } from './common.js';

function serializeProtection(p: BranchProtection) {
  return {
    id: p.id,
    pattern: p.pattern,
    blockForcePush: p.blockForcePush,
    blockDeletion: p.blockDeletion,
    requirePullRequest: p.requirePullRequest,
    requiredApprovals: p.requiredApprovals,
    dismissStaleApprovals: p.dismissStaleApprovals,
    requireCodeOwnerReview: p.requireCodeOwnerReview,
    requiredStatusChecks: parseCsv(p.requiredStatusChecks),
    requireUpToDate: p.requireUpToDate,
    requireSignedCommits: p.requireSignedCommits,
    requireLinearHistory: p.requireLinearHistory,
    pushWhitelistUserIds: parseCsv(p.pushWhitelistUserIds),
    pushWhitelistTeamIds: parseCsv(p.pushWhitelistTeamIds),
    enforceForAdmins: p.enforceForAdmins,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export const keyRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const keys = ctx.services.keys;

  /* ----------------------------- user SSH keys ---------------------------- */

  app.get('/user/keys/ssh', { schema: { tags: ['keys'], summary: 'List your SSH keys' }, preHandler: requireUser }, async (req) => {
    const rows = await ctx.prisma.sshKey.findMany({ where: { userId: currentUser(req).id }, orderBy: { createdAt: 'desc' } });
    return rows.map(serializeSshKey);
  });

  app.post(
    '/user/keys/ssh',
    { schema: { tags: ['keys'], summary: 'Add an SSH key', body: createSshKeySchema }, preHandler: [requireUser, requireScope('user:write')] },
    async (req, reply) => reply.status(201).send(serializeSshKey(await keys.addUserSshKey(currentUser(req), req.body.title, req.body.content, req))),
  );

  app.delete(
    '/user/keys/ssh/:id',
    { schema: { tags: ['keys'], params: z.object({ id: z.string() }) }, preHandler: [requireUser, requireScope('user:write')] },
    async (req) => {
      await keys.removeUserSshKey(currentUser(req), req.params.id, req);
      return { ok: true };
    },
  );

  /** Public SSH keys of a user (like github.com/<user>.keys) */
  app.get('/users/:username/keys', { schema: { tags: ['keys'], params: z.object({ username: z.string() }) } }, async (req, reply) => {
    const user = await findOwner(ctx, req.params.username);
    const rows = await ctx.prisma.sshKey.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'asc' } });
    return reply.type('text/plain; charset=utf-8').send(rows.map((k) => k.content).join('\n') + (rows.length ? '\n' : ''));
  });

  /* ----------------------------- user GPG keys ---------------------------- */

  app.get('/user/keys/gpg', { schema: { tags: ['keys'], summary: 'List your GPG keys' }, preHandler: requireUser }, async (req) => {
    const rows = await ctx.prisma.gpgKey.findMany({ where: { userId: currentUser(req).id }, orderBy: { createdAt: 'desc' } });
    const primaries = rows.filter((r) => !r.primaryKeyId);
    return primaries.map((p) => ({ ...serializeGpgKey(p), subkeys: rows.filter((r) => r.primaryKeyId === p.keyId).map(serializeGpgKey) }));
  });

  app.post(
    '/user/keys/gpg',
    { schema: { tags: ['keys'], summary: 'Add a GPG public key', body: createGpgKeySchema }, preHandler: [requireUser, requireScope('user:write')] },
    async (req, reply) => {
      const rows = await keys.addGpgKey(currentUser(req), req.body.publicKeyArmored, req);
      const primary = rows[0];
      if (!primary) throw AppError.internal();
      return reply.status(201).send({ ...serializeGpgKey(primary), subkeys: rows.slice(1).map(serializeGpgKey) });
    },
  );

  app.delete(
    '/user/keys/gpg/:id',
    { schema: { tags: ['keys'], params: z.object({ id: z.string() }) }, preHandler: [requireUser, requireScope('user:write')] },
    async (req) => {
      await keys.removeGpgKey(currentUser(req), req.params.id, req);
      return { ok: true };
    },
  );

  app.get('/users/:username/gpg_keys', { schema: { tags: ['keys'], params: z.object({ username: z.string() }) } }, async (req) => {
    const user = await findOwner(ctx, req.params.username);
    const rows = await ctx.prisma.gpgKey.findMany({ where: { userId: user.id, primaryKeyId: null } });
    return rows.map((r) => ({ ...serializeGpgKey(r), publicKeyArmored: r.publicKeyArmored }));
  });

  /* ------------------------------ deploy keys ----------------------------- */

  app.get('/repos/:owner/:repo/keys', { schema: { tags: ['keys'], summary: 'List deploy keys', params: repoParams }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
    const rows = await ctx.prisma.deployKey.findMany({ where: { repoId: repo.id }, orderBy: { createdAt: 'desc' } });
    return rows.map((k) => ({
      id: k.id,
      title: k.title,
      fingerprint: k.fingerprint,
      keyType: k.keyType,
      writable: k.writable,
      content: k.content,
      lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
      createdAt: k.createdAt.toISOString(),
    }));
  });

  app.post(
    '/repos/:owner/:repo/keys',
    { schema: { tags: ['keys'], summary: 'Add a deploy key', params: repoParams, body: createDeployKeySchema }, preHandler: requireUser },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      const k = await keys.addDeployKey(repo.id, req.body.title, req.body.content, req.body.writable, req);
      return reply.status(201).send({ id: k.id, title: k.title, fingerprint: k.fingerprint, keyType: k.keyType, writable: k.writable, createdAt: k.createdAt.toISOString() });
    },
  );

  app.delete(
    '/repos/:owner/:repo/keys/:id',
    { schema: { tags: ['keys'], params: repoParams.extend({ id: z.string() }) }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      const k = await ctx.prisma.deployKey.findFirst({ where: { id: req.params.id, repoId: repo.id } });
      if (!k) throw AppError.notFound('Deploy key not found');
      await ctx.prisma.deployKey.delete({ where: { id: k.id } });
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.keyRemove,
        targetType: 'repo',
        targetId: repo.id,
        targetName: k.title,
        detail: { kind: 'deploy', fingerprint: k.fingerprint },
      });
      return { ok: true };
    },
  );

  /* --------------------------- branch protection -------------------------- */

  app.get(
    '/repos/:owner/:repo/branch-protections',
    { schema: { tags: ['protection'], summary: 'List branch protection rules', params: repoParams } },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params);
      return (await ctx.services.protection.rules(repo.id)).map(serializeProtection);
    },
  );

  const toData = (b: z.infer<typeof branchProtectionSchema>) => ({
    pattern: b.pattern,
    blockForcePush: b.blockForcePush,
    blockDeletion: b.blockDeletion,
    requirePullRequest: b.requirePullRequest,
    requiredApprovals: b.requiredApprovals,
    dismissStaleApprovals: b.dismissStaleApprovals,
    requireCodeOwnerReview: b.requireCodeOwnerReview,
    requiredStatusChecks: toCsv(b.requiredStatusChecks),
    requireUpToDate: b.requireUpToDate,
    requireSignedCommits: b.requireSignedCommits,
    requireLinearHistory: b.requireLinearHistory,
    pushWhitelistUserIds: toCsv(b.pushWhitelistUserIds),
    pushWhitelistTeamIds: toCsv(b.pushWhitelistTeamIds),
    enforceForAdmins: b.enforceForAdmins,
  });

  app.post(
    '/repos/:owner/:repo/branch-protections',
    { schema: { tags: ['protection'], summary: 'Create a branch protection rule', params: repoParams, body: branchProtectionSchema }, preHandler: requireUser },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      const exists = await ctx.prisma.branchProtection.findUnique({ where: { repoId_pattern: { repoId: repo.id, pattern: req.body.pattern } } });
      if (exists) throw AppError.conflict('A rule for this pattern already exists');
      const row = await ctx.prisma.branchProtection.create({ data: { repoId: repo.id, ...toData(req.body) } });
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.branchProtectionUpdate,
        targetType: 'repo',
        targetId: repo.id,
        targetName: `${repo.owner.username}/${repo.name}`,
        detail: { op: 'create', pattern: row.pattern },
      });
      return reply.status(201).send(serializeProtection(row));
    },
  );

  app.put(
    '/repos/:owner/:repo/branch-protections/:id',
    { schema: { tags: ['protection'], params: repoParams.extend({ id: z.string() }), body: branchProtectionSchema }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      const rule = await ctx.prisma.branchProtection.findFirst({ where: { id: req.params.id, repoId: repo.id } });
      if (!rule) throw AppError.notFound('Rule not found');
      const row = await ctx.prisma.branchProtection.update({ where: { id: rule.id }, data: toData(req.body) });
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.branchProtectionUpdate,
        targetType: 'repo',
        targetId: repo.id,
        targetName: `${repo.owner.username}/${repo.name}`,
        detail: { op: 'update', pattern: row.pattern },
      });
      return serializeProtection(row);
    },
  );

  app.delete(
    '/repos/:owner/:repo/branch-protections/:id',
    { schema: { tags: ['protection'], params: repoParams.extend({ id: z.string() }) }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
      const rule = await ctx.prisma.branchProtection.findFirst({ where: { id: req.params.id, repoId: repo.id } });
      if (!rule) throw AppError.notFound('Rule not found');
      await ctx.prisma.branchProtection.delete({ where: { id: rule.id } });
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.branchProtectionUpdate,
        targetType: 'repo',
        targetId: repo.id,
        targetName: `${repo.owner.username}/${repo.name}`,
        detail: { op: 'delete', pattern: rule.pattern },
      });
      return { ok: true };
    },
  );
};
