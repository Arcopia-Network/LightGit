/**
 * Web frontend reverse proxy.
 *
 * The API process is the single public entry point (:3000). Everything that is
 * not handled by Fastify (API, git Smart HTTP, LFS, package registries,
 * internal hooks) is forwarded to the Next.js server (server.web_upstream,
 * :3001 by default), including WebSocket upgrades used by the dev server.
 *
 * Proxy failures are logged under [web] and answered with a small HTML page
 * (502) instead of a JSON error, since the client is a browser.
 */
import type { FastifyInstance } from 'fastify';
import proxy from '@fastify/http-proxy';
import { moduleLogger } from '../lib/logger.js';

export async function webProxyRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;
  const log = moduleLogger(ctx.logger, 'web');
  const upstream = ctx.config.server.web_upstream;

  await app.register(proxy, {
    upstream,
    prefix: '/',
    websocket: true,
    // Only browser-facing methods reach the frontend
    httpMethods: ['GET', 'HEAD', 'POST', 'OPTIONS'],
    // Next.js serves its own pages; never authenticate or CSRF-check proxied requests here
    config: { skipCsrf: true, selfAuth: true },
    // Streams (Server Components, file uploads to route handlers) pass through untouched
    preHandler: async (req, reply) => {
      // Unknown API / protocol paths keep their JSON 404 instead of reaching the frontend
      const path = req.url.split('?')[0] ?? '/';
      if (/^\/(api|internal)(\/|$)/.test(path) || /\.git(\/|$)/.test(path)) {
        return reply.status(404).send({ error: { code: 'not_found', message: `Route not found: ${req.method} ${path}`, requestId: req.id } });
      }
      req.raw.headers['x-forwarded-host'] = req.headers.host ?? '';
      req.raw.headers['x-forwarded-proto'] = req.protocol;
    },
    replyOptions: {
      onError: (reply, { error }) => {
        const err = error as Error & { code?: string };
        log.error({ upstream, url: reply.request.url, code: err.code, err: err.message }, 'web frontend unreachable');
        void reply
          .status(502)
          .type('text/html; charset=utf-8')
          .send(
            `<!doctype html><html><head><meta charset="utf-8"><title>${ctx.settings.appName}</title></head><body style="font-family:system-ui;padding:3rem;text-align:center"><h1>Web interface unavailable</h1><p>The ${ctx.settings.appName} frontend at ${upstream} did not respond. The API at <a href="/api/docs">/api/docs</a> and git access keep working.</p></body></html>`,
          );
      },
    },
  });
  log.info({ upstream }, `web frontend proxied to ${upstream}`);
}
