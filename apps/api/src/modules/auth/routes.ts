import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  AppError,
  AUDIT_ACTIONS,
  changePasswordSchema,
  loginSchema,
  registerSchema,
  twoFactorLoginSchema,
} from '@lightgit/shared';
import { currentUser, requireUser } from '../../plugins/auth.js';
import { avatarFor, serializeUserPrivate } from '../../serializers.js';
import { hashPassword, verifyPassword } from '../../lib/crypto.js';

export const authRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const rl = ctx.config.security.rate_limit;

  // When rate limiting is disabled the global plugin is not registered, so this option is ignored
  const loginLimit = { rateLimit: { max: rl.login_max, timeWindow: rl.login_window } };
  const signupLimit = { rateLimit: { max: rl.signup_max, timeWindow: rl.signup_window } };

  app.post(
    '/register',
    {
      schema: { tags: ['auth'], summary: 'Register an account', body: registerSchema },
      config: signupLimit,
    },
    async (req, reply) => {
      const user = await ctx.services.auth.register(req.body, req);
      const tokens = await ctx.services.auth.createSession(user, req, { twoFactorOk: false });
      ctx.services.auth.setSessionCookies(reply, tokens);
      return reply.status(201).send({ user: serializeUserPrivate(user) });
    },
  );

  app.post(
    '/login',
    {
      schema: { tags: ['auth'], summary: 'Sign in with username or email and password', body: loginSchema },
      config: loginLimit,
    },
    async (req, reply) => {
      const result = await ctx.services.auth.login(req.body, req);
      if (result.kind === 'two_factor_required') {
        return { twoFactorRequired: true, challengeToken: result.challengeToken };
      }
      ctx.services.auth.setSessionCookies(reply, result.tokens);
      return { twoFactorRequired: false, user: serializeUserPrivate(result.user) };
    },
  );

  app.post(
    '/login/2fa',
    {
      schema: { tags: ['auth'], summary: 'Complete sign-in with a two-factor code', body: twoFactorLoginSchema },
      config: loginLimit,
    },
    async (req, reply) => {
      const result = await ctx.services.auth.completeTwoFactorLogin(req.body.challengeToken, req.body.code, req);
      if (result.kind !== 'success') throw AppError.unauthorized();
      ctx.services.auth.setSessionCookies(reply, result.tokens);
      return { user: serializeUserPrivate(result.user) };
    },
  );

  app.post(
    '/logout',
    { schema: { tags: ['auth'], summary: 'Sign out of the current session' } },
    async (req, reply) => {
      if (req.sessionId) await ctx.services.auth.revokeSession(req.sessionId);
      if (req.user) {
        await ctx.services.audit.fromRequest(req, {
          action: AUDIT_ACTIONS.userLogout,
          targetType: 'user',
          targetId: req.user.id,
        });
      }
      ctx.services.auth.clearSessionCookies(reply);
      return { ok: true };
    },
  );

  app.get(
    '/me',
    { schema: { tags: ['auth'], summary: 'Get the signed-in user' }, preHandler: requireUser },
    async (req) => {
      const user = currentUser(req);
      const orgs = await ctx.prisma.orgMember.findMany({
        where: { userId: user.id },
        include: { org: { select: { id: true, username: true, avatarUrl: true, fullName: true } } },
      });
      const unread = await ctx.prisma.notification.count({ where: { userId: user.id, status: 'unread' } });
      return {
        user: serializeUserPrivate(user),
        authKind: req.auth.kind,
        scopes: req.auth.kind === 'token' ? req.auth.scopes : null,
        // Always hand out a usable avatar URL (identicon fallback) like every other endpoint
        orgs: orgs.map((m) => ({
          id: m.org.id,
          username: m.org.username,
          fullName: m.org.fullName,
          avatarUrl: avatarFor(m.org),
          role: m.role,
        })),
        unreadNotifications: unread,
        twoFactorEnforced: ctx.config.security.two_factor.enforce && !user.twoFactorEnabled,
      };
    },
  );

  app.get(
    '/sessions',
    { schema: { tags: ['auth'], summary: 'List sessions' }, preHandler: requireUser },
    async (req) => {
      const user = currentUser(req);
      const sessions = await ctx.prisma.session.findMany({
        where: { userId: user.id, revokedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { lastUsedAt: 'desc' },
      });
      return sessions.map((s) => ({
        id: s.id,
        userAgent: s.userAgent,
        ip: s.ip,
        current: s.id === req.sessionId,
        createdAt: s.createdAt.toISOString(),
        lastUsedAt: s.lastUsedAt.toISOString(),
        expiresAt: s.expiresAt.toISOString(),
      }));
    },
  );

  app.delete(
    '/sessions/:id',
    {
      schema: { tags: ['auth'], summary: 'Revoke a session', params: z.object({ id: z.string() }) },
      preHandler: requireUser,
    },
    async (req) => {
      const user = currentUser(req);
      const res = await ctx.prisma.session.updateMany({
        where: { id: req.params.id, userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (res.count === 0) throw AppError.notFound('Session not found');
      return { ok: true };
    },
  );

  app.post(
    '/password',
    {
      schema: { tags: ['auth'], summary: 'Change password (revokes other sessions)', body: changePasswordSchema },
      preHandler: requireUser,
      config: loginLimit,
    },
    async (req) => {
      const user = currentUser(req);
      if (!(await verifyPassword(req.body.currentPassword, user.passwordHash))) {
        throw AppError.unauthorized('Current password is incorrect');
      }
      ctx.services.auth.validatePasswordStrength(req.body.newPassword);
      const hash = await hashPassword(req.body.newPassword, ctx.services.auth.passwordParams());
      await ctx.prisma.user.update({ where: { id: user.id }, data: { passwordHash: hash, mustChangePwd: false } });
      await ctx.services.auth.revokeAllSessions(user.id, req.sessionId);
      await ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.userPasswordChange,
        targetType: 'user',
        targetId: user.id,
      });
      return { ok: true };
    },
  );
};
