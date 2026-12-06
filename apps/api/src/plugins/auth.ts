/**
 * Auth plugin:
 *  1. Resolves an AuthSubject per request (Bearer PAT → Cookie JWT → refresh → anonymous)
 *  2. Enforces CSRF protection on write requests from cookie sessions (Origin / Sec-Fetch-Site checks)
 *  3. Provides requireUser / requireAdmin / requireScope guards
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { AppError, type TokenScope } from '@lightgit/shared';
import { REFRESH_COOKIE_SUFFIX } from '../services/auth.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function parseBasicAuth(header: string | undefined): { username: string; password: string } | null {
  if (!header?.startsWith('Basic ')) return null;
  try {
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx < 0) return null;
    return { username: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
  } catch {
    return null;
  }
}

export const authPlugin = fp(async (app: FastifyInstance) => {
  const { ctx } = app;
  const sec = ctx.config.security;
  const cookieName = sec.cookie_name;
  const allowedOrigins = new Set([
    new URL(ctx.config.server.base_url).origin,
    ...ctx.config.server.cors_origins.map((o) => {
      try {
        return new URL(o).origin;
      } catch {
        return o;
      }
    }),
  ]);

  app.decorateRequest('auth', null as never);
  app.decorateRequest('user', null);
  app.decorateRequest('sessionId', null);

  app.addHook('onRequest', async (req, reply) => {
    req.auth = { kind: 'anonymous' };
    req.user = null;
    req.sessionId = null;

    // Git protocol, LFS and internal hook routes authenticate themselves
    // (Basic + PAT, short-lived LFS tokens, shared hook secret)
    // Decided by the matched route's own declaration, never by URL string matching
    if (req.routeOptions.config?.selfAuth) return;
    const authz = req.headers.authorization;

    // 1) Bearer PAT / token <pat>
    if (authz && /^(Bearer|token)\s+/i.test(authz)) {
      const token = authz.replace(/^(Bearer|token)\s+/i, '').trim();
      const resolved = await ctx.services.auth.resolveAccessToken(token, req.ip);
      if (!resolved) throw AppError.unauthorized('Invalid or expired access token');
      req.auth = resolved.subject;
      req.user = resolved.user;
      return;
    }

    // 2) Basic (the API accepts a PAT as the password, e.g. curl -u user:token)
    if (authz?.startsWith('Basic ')) {
      const basic = parseBasicAuth(authz);
      if (basic) {
        const resolved = await ctx.services.auth.resolveBasicAuth(basic.username, basic.password, req.ip);
        if (!resolved) throw AppError.unauthorized('Authentication failed');
        req.auth = resolved.subject;
        req.user = resolved.user;
        return;
      }
    }

    // 3) Cookie session
    const access = req.cookies[cookieName];
    let userId: string | null = null;
    let sessionId: string | null = null;
    if (access) {
      const payload = ctx.sessionJwt.verify(access, 'access');
      if (payload) {
        userId = payload.sub;
        sessionId = payload.sid ?? null;
      }
    }
    // access expired → silently renew with refresh
    if (!userId) {
      const refreshCookie = req.cookies[cookieName + REFRESH_COOKIE_SUFFIX];
      if (refreshCookie) {
        const refreshed = await ctx.services.auth.refresh(refreshCookie);
        if (refreshed) {
          userId = refreshed.userId;
          sessionId = refreshed.sessionId;
          void reply.setCookie(cookieName, refreshed.accessToken, {
            httpOnly: true,
            secure: sec.cookie_secure,
            sameSite: sec.cookie_same_site,
            path: '/',
            maxAge: Math.floor(sec.refresh_token_ttl / 1000),
            ...(sec.cookie_domain ? { domain: sec.cookie_domain } : {}),
          });
        } else {
          ctx.services.auth.clearSessionCookies(reply);
        }
      }
    }
    if (!userId) return;

    const user = await ctx.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.isActive || user.deletedAt) {
      ctx.services.auth.clearSessionCookies(reply);
      return;
    }
    // Revoked session check (access tokens are short-lived; this also blocks signed-out sessions)
    if (sessionId) {
      const session = await ctx.prisma.session.findUnique({
        where: { id: sessionId },
        select: { revokedAt: true, expiresAt: true },
      });
      if (!session || session.revokedAt || session.expiresAt < new Date()) {
        ctx.services.auth.clearSessionCookies(reply);
        return;
      }
    }

    // CSRF: unsafe methods with cookie auth must be same-origin
    if (!SAFE_METHODS.has(req.method) && !req.routeOptions.config?.skipCsrf) {
      const origin = req.headers.origin;
      const fetchSite = req.headers['sec-fetch-site'];
      const sameOrigin =
        (origin && allowedOrigins.has(origin)) ||
        (!origin && (fetchSite === undefined || fetchSite === 'same-origin' || fetchSite === 'none'));
      if (!sameOrigin && fetchSite !== 'same-origin') {
        throw AppError.forbidden('Cross-site request rejected (CSRF)');
      }
    }

    req.auth = { kind: 'user', userId: user.id, isAdmin: user.isAdmin, via: 'cookie' };
    req.user = user;
    req.sessionId = sessionId;

    // Throttle last-active updates
    if (!user.lastActiveAt || Date.now() - user.lastActiveAt.getTime() > 5 * 60_000) {
      void ctx.prisma.user
        .update({ where: { id: user.id }, data: { lastActiveAt: new Date() } })
        .catch(() => undefined);
    }
  });

  // Maintenance mode: only admins and auth endpoints are accessible
  app.addHook('preHandler', async (req) => {
    if (!ctx.settings.maintenanceMode) return;
    if (req.user?.isAdmin) return;
    // Hook callbacks must keep working, otherwise admin pushes during maintenance would fail
    if (req.url.startsWith('/internal/')) return;
    if (req.url.startsWith('/api/v1/auth/') || req.url.startsWith('/api/v1/meta')) return;
    throw new AppError('service_unavailable', 'Site is under maintenance, please try again later');
  });
});

/* ----------------------------- Guards ----------------------------- */

export async function requireUser(req: FastifyRequest, _reply?: FastifyReply): Promise<void> {
  if (!req.user) throw AppError.unauthorized();
}

export async function requireAdmin(req: FastifyRequest): Promise<void> {
  if (!req.user) throw AppError.unauthorized();
  if (!req.user.isAdmin) throw AppError.forbidden('Site administrator permission required');
  if (req.auth.kind === 'token' && !req.auth.scopes.includes('admin:site')) {
    throw AppError.forbidden('Token is missing the admin:site scope');
  }
}

export function requireScope(...anyOf: TokenScope[]) {
  return async (req: FastifyRequest): Promise<void> => {
    if (!req.user) throw AppError.unauthorized();
    if (req.auth.kind !== 'token') return;
    const scopes = req.auth.scopes;
    if (scopes.includes('admin:site')) return;
    if (!anyOf.some((s) => scopes.includes(s))) {
      throw AppError.forbidden(`Token is missing scope: ${anyOf.join(' / ')}`);
    }
  };
}

export function currentUser(req: FastifyRequest) {
  if (!req.user) throw AppError.unauthorized();
  return req.user;
}
