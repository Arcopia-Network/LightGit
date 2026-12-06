/**
 * Setup guard. While the instance is not set up:
 *   - allowed: /api/v1/setup*, /api/v1/meta, /api/v1/healthz, API docs,
 *     web assets and the /setup page itself
 *   - browser page navigations (Accept: text/html) -> 302 to /setup
 *   - every other API / git request -> 503 setup_required
 * Once set up, GET /setup redirects to the home page.
 */
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';

const ALLOW_PREFIXES = [
  '/api/v1/setup',
  '/api/v1/meta',
  '/api/v1/healthz',
  '/api/docs',
  '/api/openapi.json',
  '/setup',
  '/_next',
  '/__nextjs',
  '/favicon',
];

function isAllowed(path: string): boolean {
  return ALLOW_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
}

export const setupGuardPlugin = fp(async (app: FastifyInstance) => {
  const setup = app.ctx.services.setup;

  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0] ?? '/';

    if (!setup.isRequired) {
      if (path === '/setup' && req.method === 'GET') return reply.redirect('/', 302);
      return;
    }

    if (isAllowed(path)) return;
    // Static assets (non-API paths with a file extension, but not git URLs)
    if (!path.startsWith('/api/') && /\.[a-z0-9]{2,5}$/i.test(path) && !path.endsWith('.git')) return;

    const acceptsHtml = (req.headers.accept ?? '').includes('text/html');
    if (req.method === 'GET' && acceptsHtml && !path.startsWith('/api/')) {
      return reply.redirect('/setup', 302);
    }
    return reply.status(503).send({
      error: {
        code: 'setup_required',
        message: 'This instance is not set up yet. Visit /setup to finish the installation.',
        requestId: req.id,
      },
    });
  });
});
