/**
 * Fastify application assembly
 */
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { AppContext } from './context.js';
import './types.js';
import { errorHandlerPlugin } from './plugins/error-handler.js';
import { authPlugin } from './plugins/auth.js';
import { authRoutes } from './modules/auth/routes.js';
import { userRoutes } from './modules/users/routes.js';
import { orgRoutes } from './modules/orgs/routes.js';
import { adminRoutes } from './modules/admin/routes.js';
import { metaRoutes } from './modules/meta/routes.js';
import { setupRoutes } from './modules/setup/routes.js';
import { setupGuardPlugin } from './plugins/setup-guard.js';
import { accessLogPlugin } from './plugins/access-log.js';

export interface BuildOptions {
  /** Extra /api/v1 route modules (registered by later phases) */
  extraApiModules?: Array<(app: FastifyInstance) => Promise<void>>;
  /** Root-level modules (Git Smart HTTP, LFS, ...) outside /api/v1 */
  rootModules?: Array<(app: FastifyInstance) => Promise<void>>;
}

export async function buildApp(ctx: AppContext, opts: BuildOptions = {}): Promise<FastifyInstance> {
  const { config } = ctx;

  const app = Fastify({
    loggerInstance: ctx.logger,
    trustProxy: config.server.trust_proxy,
    bodyLimit: config.server.max_body_size,
    // Request logging is done by plugins/access-log.ts (one structured line per request)
    logController: new LogController({ disableRequestLogging: true }),
    genReqId: () => crypto.randomUUID(),
    requestIdHeader: 'x-request-id',
    routerOptions: { maxParamLength: 1000 },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate('ctx', ctx);

  app.addHook('onSend', async (req, reply, payload) => {
    void reply.header('x-request-id', req.id);
    return payload;
  });

  await app.register(accessLogPlugin);
  await app.register(errorHandlerPlugin);
  await app.register(setupGuardPlugin);
  await app.register(cookie);
  await app.register(cors, {
    origin: config.server.cors_origins.length > 0 ? config.server.cors_origins : false,
    credentials: true,
  });

  if (config.security.rate_limit.enabled) {
    await app.register(rateLimit, {
      global: true,
      max: config.security.rate_limit.global_max,
      timeWindow: config.security.rate_limit.global_window,
      // Per user when signed in, per IP otherwise
      keyGenerator: (req) => (req.user ? `u:${req.user.id}` : `ip:${req.ip}`),
      allowList: (req) =>
        req.url.startsWith('/_next/') || req.url.startsWith('/api/v1/actions/runner/') || req.url.startsWith('/internal/hooks/'),
      errorResponseBuilder: (_req, context) => ({
        statusCode: 429,
        message: `Too many requests, retry in ${Math.ceil(context.ttl / 1000)}s`,
      }),
    });
  }

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: `${config.server.app_name} API`,
        description: 'REST API of the LightGit self-hosted Git platform',
        version: '1.0.0',
      },
      servers: [{ url: config.server.base_url }],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', description: 'Personal Access Token' },
          cookieAuth: { type: 'apiKey', in: 'cookie', name: config.security.cookie_name },
        },
      },
      security: [{ bearerAuth: [] }, { cookieAuth: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/api/docs' });
  app.get('/api/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  await app.register(multipart, {
    limits: { fileSize: config.storage.max_attachment_size, files: 20, fields: 50 },
    // Stream uploads; nothing is buffered in memory
    attachFieldsToBody: false,
  });

  await app.register(authPlugin);

  await app.register(
    async (api) => {
      await api.register(metaRoutes);
      await api.register(setupRoutes);
      await api.register(authRoutes, { prefix: '/auth' });
      await api.register(userRoutes);
      await api.register(orgRoutes);
      await api.register(adminRoutes, { prefix: '/admin' });
      for (const mod of opts.extraApiModules ?? []) await api.register(mod);
    },
    { prefix: '/api/v1' },
  );

  for (const mod of opts.rootModules ?? []) await app.register(mod);

  return app;
}
