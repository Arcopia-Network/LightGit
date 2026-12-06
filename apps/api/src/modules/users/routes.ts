import { createReadStream } from 'node:fs';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import QRCode from 'qrcode';
import {
  AppError,
  AUDIT_ACTIONS,
  createTokenSchema,
  disableTwoFactorSchema,
  enableTwoFactorSchema,
  isValidEmail,
  paginationSchema,
  updateProfileSchema,
} from '@lightgit/shared';
import { currentUser, requireScope, requireUser } from '../../plugins/auth.js';
import { serializeToken, serializeUserPrivate, serializeUserPublic } from '../../serializers.js';
import { findOwner, pageArgs, sendPage } from '../util.js';
import { identiconSvg } from '../../lib/identicon.js';
import { deleteAvatar, findAvatarFile, uploadAvatarFromRequest } from '../../services/avatars.js';

export const userRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;

  /* ----------------------------- Profile ----------------------------- */

  app.get('/user', { schema: { tags: ['user'], summary: 'Get your profile' }, preHandler: requireUser }, async (req) =>
    serializeUserPrivate(currentUser(req)),
  );

  app.patch(
    '/user',
    {
      schema: { tags: ['user'], summary: 'Update your profile', body: updateProfileSchema },
      preHandler: [requireUser, requireScope('user:write')],
    },
    async (req) => {
      const user = currentUser(req);
      const updated = await ctx.prisma.user.update({ where: { id: user.id }, data: req.body });
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.userUpdate,
        targetType: 'user',
        targetId: user.id,
        detail: { fields: Object.keys(req.body) },
      });
      return serializeUserPrivate(updated);
    },
  );

  app.post(
    '/user/avatar',
    {
      schema: { tags: ['user'], summary: 'Upload your avatar', consumes: ['multipart/form-data'] },
      preHandler: [requireUser, requireScope('user:write')],
    },
    async (req) => {
      const user = currentUser(req);
      const { user: updated, format } = await uploadAvatarFromRequest(ctx, req, user);
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.userAvatarUpdate,
        targetType: 'user',
        targetId: user.id,
        targetName: user.username,
        detail: { format: format.ext },
      });
      return serializeUserPrivate(updated);
    },
  );

  app.delete(
    '/user/avatar',
    {
      schema: { tags: ['user'], summary: 'Delete your custom avatar' },
      preHandler: [requireUser, requireScope('user:write')],
    },
    async (req) => {
      const user = currentUser(req);
      const updated = await deleteAvatar(ctx, user);
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.userAvatarDelete,
        targetType: 'user',
        targetId: user.id,
        targetName: user.username,
      });
      return serializeUserPrivate(updated);
    },
  );

  /* ------------------------------ Emails ------------------------------ */

  app.get('/user/emails', { schema: { tags: ['user'] }, preHandler: requireUser }, async (req) => {
    const emails = await ctx.prisma.userEmail.findMany({ where: { userId: currentUser(req).id } });
    return emails.map((e) => ({
      id: e.id,
      email: e.email,
      isPrimary: e.isPrimary,
      isVerified: e.isVerified,
      isPublic: e.isPublic,
    }));
  });

  app.post(
    '/user/emails',
    {
      schema: { tags: ['user'], body: z.object({ email: z.string().email() }) },
      preHandler: [requireUser, requireScope('user:write')],
    },
    async (req, reply) => {
      const user = currentUser(req);
      if (!isValidEmail(req.body.email)) throw AppError.unprocessable('Invalid email address');
      const emailLower = req.body.email.toLowerCase();
      const taken = await ctx.prisma.userEmail.findUnique({ where: { emailLower } });
      if (taken) throw AppError.conflict('Email is already in use');
      const e = await ctx.prisma.userEmail.create({
        data: {
          userId: user.id,
          email: req.body.email,
          emailLower,
          isVerified: !ctx.settings.requireEmailVerification,
        },
      });
      return reply.status(201).send({ id: e.id, email: e.email, isPrimary: false, isVerified: e.isVerified });
    },
  );

  app.post(
    '/user/emails/:id/primary',
    { schema: { tags: ['user'], params: z.object({ id: z.string() }) }, preHandler: requireUser },
    async (req) => {
      const user = currentUser(req);
      const e = await ctx.prisma.userEmail.findFirst({ where: { id: req.params.id, userId: user.id } });
      if (!e) throw AppError.notFound('Email not found');
      if (!e.isVerified) throw AppError.unprocessable('Email is not verified');
      await ctx.prisma.$transaction([
        ctx.prisma.userEmail.updateMany({ where: { userId: user.id }, data: { isPrimary: false } }),
        ctx.prisma.userEmail.update({ where: { id: e.id }, data: { isPrimary: true } }),
        ctx.prisma.user.update({ where: { id: user.id }, data: { email: e.email, emailLower: e.emailLower } }),
      ]);
      return { ok: true };
    },
  );

  app.delete(
    '/user/emails/:id',
    { schema: { tags: ['user'], params: z.object({ id: z.string() }) }, preHandler: requireUser },
    async (req) => {
      const user = currentUser(req);
      const e = await ctx.prisma.userEmail.findFirst({ where: { id: req.params.id, userId: user.id } });
      if (!e) throw AppError.notFound('Email not found');
      if (e.isPrimary) throw AppError.unprocessable('Cannot delete your primary email');
      await ctx.prisma.userEmail.delete({ where: { id: e.id } });
      return { ok: true };
    },
  );

  /* ------------------------------ 2FA ------------------------------ */

  app.post(
    '/user/2fa/setup',
    { schema: { tags: ['user', '2fa'], summary: 'Generate a TOTP secret and QR code' }, preHandler: requireUser },
    async (req) => {
      if (req.auth.kind === 'token') throw AppError.forbidden('Two-factor authentication must be managed from a web session');
      const { secret, uri } = await ctx.services.auth.beginTwoFactorSetup(currentUser(req));
      const qrDataUrl = await QRCode.toDataURL(uri, { margin: 1, width: 240 });
      return { secret, uri, qrDataUrl };
    },
  );

  app.post(
    '/user/2fa/enable',
    { schema: { tags: ['user', '2fa'], body: enableTwoFactorSchema }, preHandler: requireUser },
    async (req) => {
      if (req.auth.kind === 'token') throw AppError.forbidden('Two-factor authentication must be managed from a web session');
      const codes = await ctx.services.auth.enableTwoFactor(currentUser(req), req.body.code, req);
      return { recoveryCodes: codes };
    },
  );

  app.post(
    '/user/2fa/disable',
    { schema: { tags: ['user', '2fa'], body: disableTwoFactorSchema }, preHandler: requireUser },
    async (req) => {
      if (req.auth.kind === 'token') throw AppError.forbidden('Two-factor authentication must be managed from a web session');
      await ctx.services.auth.disableTwoFactor(currentUser(req), req.body.password, req.body.code, req);
      return { ok: true };
    },
  );

  app.post(
    '/user/2fa/recovery-codes',
    {
      schema: { tags: ['user', '2fa'], body: z.object({ code: z.string().min(6) }) },
      preHandler: requireUser,
    },
    async (req) => {
      const user = currentUser(req);
      if (!user.twoFactorEnabled) throw AppError.badRequest('Two-factor authentication is not enabled');
      if (!(await ctx.services.auth.verifySecondFactor(user, req.body.code))) {
        throw AppError.unauthorized('Invalid verification code');
      }
      return { recoveryCodes: await ctx.services.auth.regenerateRecoveryCodes(user.id) };
    },
  );

  app.get('/user/2fa', { schema: { tags: ['user', '2fa'] }, preHandler: requireUser }, async (req) => {
    const user = currentUser(req);
    const remaining = await ctx.prisma.recoveryCode.count({ where: { userId: user.id, usedAt: null } });
    return {
      enabled: user.twoFactorEnabled,
      activatedAt: user.totpActivatedAt?.toISOString() ?? null,
      recoveryCodesRemaining: remaining,
      enforced: ctx.config.security.two_factor.enforce,
    };
  });

  /* ------------------------------ PAT ------------------------------ */

  app.get('/user/tokens', { schema: { tags: ['user', 'tokens'] }, preHandler: requireUser }, async (req) => {
    const tokens = await ctx.prisma.accessToken.findMany({
      where: { userId: currentUser(req).id, revokedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return tokens.map(serializeToken);
  });

  app.post(
    '/user/tokens',
    {
      schema: { tags: ['user', 'tokens'], summary: 'Create a personal access token (shown only once)', body: createTokenSchema },
      preHandler: requireUser,
    },
    async (req, reply) => {
      if (req.auth.kind === 'token') throw AppError.forbidden('Cannot create a token using a token');
      const { record, token } = await ctx.services.auth.createAccessToken(currentUser(req), req.body, req);
      return reply.status(201).send({ ...serializeToken(record), token });
    },
  );

  app.delete(
    '/user/tokens/:id',
    { schema: { tags: ['user', 'tokens'], params: z.object({ id: z.string() }) }, preHandler: requireUser },
    async (req) => {
      const user = currentUser(req);
      const res = await ctx.prisma.accessToken.updateMany({
        where: { id: req.params.id, userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (res.count === 0) throw AppError.notFound('Token not found');
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.tokenRevoke,
        targetType: 'token',
        targetId: req.params.id,
      });
      return { ok: true };
    },
  );

  /* ---------------------------- Security log ---------------------------- */

  app.get(
    '/user/audit-logs',
    { schema: { tags: ['user'], querystring: paginationSchema }, preHandler: requireUser },
    async (req, reply) => {
      const user = currentUser(req);
      const { skip, take, page, limit } = pageArgs(req.query);
      const where = { OR: [{ actorId: user.id }, { targetType: 'user', targetId: user.id }] };
      const [items, total] = await Promise.all([
        ctx.prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
        ctx.prisma.auditLog.count({ where }),
      ]);
      return sendPage(
        reply,
        items.map((a) => ({
          id: a.id,
          action: a.action,
          targetType: a.targetType,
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

  /* ---------------------------- Public info ---------------------------- */

  app.get(
    '/users/:username',
    { schema: { tags: ['users'], params: z.object({ username: z.string() }) } },
    async (req) => {
      const user = await findOwner(ctx, req.params.username);
      if (user.visibility === 'private' && req.user?.id !== user.id && !req.user?.isAdmin) {
        if (user.type !== 'org' || !(await ctx.services.perms.orgRole(user.id, req.user?.id ?? null))) {
          throw AppError.notFound('User not found');
        }
      }
      const isFollowing = req.user
        ? Boolean(
            await ctx.prisma.follow.findUnique({
              where: { followerId_followeeId: { followerId: req.user.id, followeeId: user.id } },
            }),
          )
        : false;
      return { ...serializeUserPublic(user), isFollowing };
    },
  );

  app.get(
    '/users/:username/followers',
    { schema: { tags: ['users'], params: z.object({ username: z.string() }), querystring: paginationSchema } },
    async (req, reply) => {
      const user = await findOwner(ctx, req.params.username);
      const { skip, take, page, limit } = pageArgs(req.query);
      const [rows, total] = await Promise.all([
        ctx.prisma.follow.findMany({ where: { followeeId: user.id }, include: { follower: true }, skip, take }),
        ctx.prisma.follow.count({ where: { followeeId: user.id } }),
      ]);
      return sendPage(reply, rows.map((r) => serializeUserPublic(r.follower)), total, page, limit);
    },
  );

  app.get(
    '/users/:username/following',
    { schema: { tags: ['users'], params: z.object({ username: z.string() }), querystring: paginationSchema } },
    async (req, reply) => {
      const user = await findOwner(ctx, req.params.username);
      const { skip, take, page, limit } = pageArgs(req.query);
      const [rows, total] = await Promise.all([
        ctx.prisma.follow.findMany({ where: { followerId: user.id }, include: { followee: true }, skip, take }),
        ctx.prisma.follow.count({ where: { followerId: user.id } }),
      ]);
      return sendPage(reply, rows.map((r) => serializeUserPublic(r.followee)), total, page, limit);
    },
  );

  app.put(
    '/users/:username/follow',
    { schema: { tags: ['users'], params: z.object({ username: z.string() }) }, preHandler: requireUser },
    async (req) => {
      const me = currentUser(req);
      const target = await findOwner(ctx, req.params.username);
      if (target.id === me.id) throw AppError.badRequest('You cannot follow yourself');
      const exists = await ctx.prisma.follow.findUnique({
        where: { followerId_followeeId: { followerId: me.id, followeeId: target.id } },
      });
      if (!exists) {
        await ctx.prisma.$transaction([
          ctx.prisma.follow.create({ data: { followerId: me.id, followeeId: target.id } }),
          ctx.prisma.user.update({ where: { id: target.id }, data: { numFollowers: { increment: 1 } } }),
          ctx.prisma.user.update({ where: { id: me.id }, data: { numFollowing: { increment: 1 } } }),
        ]);
      }
      return { following: true };
    },
  );

  app.delete(
    '/users/:username/follow',
    { schema: { tags: ['users'], params: z.object({ username: z.string() }) }, preHandler: requireUser },
    async (req) => {
      const me = currentUser(req);
      const target = await findOwner(ctx, req.params.username);
      const res = await ctx.prisma.follow.deleteMany({ where: { followerId: me.id, followeeId: target.id } });
      if (res.count > 0) {
        await ctx.prisma.$transaction([
          ctx.prisma.user.update({ where: { id: target.id }, data: { numFollowers: { decrement: 1 } } }),
          ctx.prisma.user.update({ where: { id: me.id }, data: { numFollowing: { decrement: 1 } } }),
        ]);
      }
      return { following: false };
    },
  );

  app.get(
    '/users/search',
    {
      schema: {
        tags: ['users'],
        querystring: z.object({ q: z.string().max(100).default(''), limit: z.coerce.number().int().min(1).max(50).default(10) }),
      },
    },
    async (req) => {
      const q = req.query.q.toLowerCase();
      const users = await ctx.prisma.user.findMany({
        where: {
          deletedAt: null,
          isActive: true,
          visibility: req.user ? { not: 'private' } : 'public',
          OR: [{ usernameLower: { contains: q } }, { fullName: { contains: req.query.q } }],
        },
        take: req.query.limit,
        orderBy: { usernameLower: 'asc' },
      });
      return users.map(serializeUserPublic);
    },
  );

  /* ------------------------------ Avatar ------------------------------ */

  app.get(
    '/avatars/:username',
    { schema: { tags: ['users'], hide: true, params: z.object({ username: z.string() }) } },
    async (req, reply) => {
      const owner = await ctx.prisma.user.findUnique({
        where: { usernameLower: req.params.username.toLowerCase() },
        select: { id: true, deletedAt: true },
      });
      if (owner && !owner.deletedAt) {
        const custom = await findAvatarFile(ctx.paths.avatars, owner.id);
        if (custom) {
          void reply
            .header('Content-Type', custom.contentType)
            .header('X-Content-Type-Options', 'nosniff')
            .header('Cache-Control', 'public, max-age=86400');
          return reply.send(createReadStream(custom.filePath));
        }
      }
      void reply
        .header('Content-Type', 'image/svg+xml')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'public, max-age=86400');
      return identiconSvg(req.params.username.toLowerCase());
    },
  );
};
