/**
 * First-run setup routes (the wizard UI lives at /setup in the web app).
 *
 *   GET  /api/v1/setup                 state: phase, defaults, whether the database is preset
 *   POST /api/v1/setup/verify          check the setup token
 *   POST /api/v1/setup/database/test   test a connection (optionally create the database)
 *   POST /api/v1/setup/database        connect + migrate + write [database] to config.toml
 *   POST /api/v1/setup                 create the admin account, apply site options, sign in
 */
import path from 'node:path';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { DATABASE_TYPES, DEFAULT_DB_PORTS } from '@lightgit/config';
import { nameSchema } from '@lightgit/shared';
import { serializeUserPrivate } from '../../serializers.js';

const tokenField = z.string().min(1).max(200);

const databaseInputSchema = z.object({
  type: z.enum(DATABASE_TYPES),
  path: z.string().max(1024).optional(),
  host: z.string().max(255).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  name: z.string().max(64).optional(),
  user: z.string().max(128).optional(),
  password: z.string().max(512).optional(),
  sslMode: z.enum(['disable', 'prefer', 'require', 'verify-full']).optional(),
  schema: z.string().max(63).optional(),
  createIfMissing: z.boolean().default(true),
});

const setupBodySchema = z.object({
  setupToken: tokenField,
  admin: z.object({
    username: nameSchema,
    email: z.string().email(),
    password: z.string().min(8).max(200),
    fullName: z.string().max(100).optional(),
  }),
  site: z
    .object({
      appName: z.string().min(1).max(100).optional(),
      allowRegistration: z.boolean().optional(),
      requireEmailVerification: z.boolean().optional(),
      disableOrgCreation: z.boolean().optional(),
    })
    .default({}),
});

export const setupRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const setup = ctx.services.setup;
  // Tight limit: makes brute-forcing the setup token impractical
  const limit = { rateLimit: { max: 20, timeWindow: 10 * 60_000 } };

  app.get('/setup', { schema: { tags: ['setup'], summary: 'Get first-run setup state' } }, async () => ({
    required: setup.isRequired,
    phase: setup.phase,
    tokenSource: ctx.config.admin.setup_token ? 'config' : 'log',
    database: {
      configured: ctx.db !== null,
      locked: setup.databaseLocked,
      type: ctx.db?.type ?? null,
      displayUrl: ctx.db?.displayUrl ?? null,
      supportedTypes: DATABASE_TYPES,
      defaultPorts: DEFAULT_DB_PORTS,
      // Relative to the storage data directory, not the process working directory,
      defaultSqlitePath: path.join(ctx.paths.data, 'lightgit.db'),
    },
    defaults: {
      appName: ctx.settings.appName,
      allowRegistration: ctx.settings.allowRegistration,
      requireEmailVerification: ctx.settings.requireEmailVerification,
      disableOrgCreation: ctx.settings.disableOrgCreation,
      baseUrl: ctx.config.server.base_url,
      sshEnabled: ctx.config.ssh.enabled,
      sshPort: ctx.config.ssh.public_port,
    },
  }));

  app.post(
    '/setup/verify',
    {
      schema: { tags: ['setup'], summary: 'Verify the setup token', body: z.object({ setupToken: tokenField }) },
      config: limit,
    },
    async (req) => {
      setup.assertToken(req.body.setupToken);
      return { ok: true, phase: setup.phase };
    },
  );

  app.post(
    '/setup/database/test',
    {
      schema: {
        tags: ['setup'],
        summary: 'Test a database connection',
        body: z.object({ setupToken: tokenField, database: databaseInputSchema }),
      },
      config: limit,
    },
    async (req) => {
      setup.assertToken(req.body.setupToken);
      // A pure test never creates anything; creation happens on submit
      return setup.testDatabase({ ...req.body.database, createIfMissing: false });
    },
  );

  app.post(
    '/setup/database',
    {
      schema: {
        tags: ['setup'],
        summary: 'Connect the database, create the schema and save it to config.toml',
        body: z.object({ setupToken: tokenField, database: databaseInputSchema }),
      },
      config: limit,
    },
    async (req) => {
      setup.assertToken(req.body.setupToken);
      const result = await setup.configureDatabase(req.body.database, req);
      return { ...result, phase: setup.phase };
    },
  );

  app.post(
    '/setup',
    {
      schema: { tags: ['setup'], summary: 'Create the administrator account and finish setup', body: setupBodySchema },
      config: limit,
    },
    async (req, reply) => {
      const admin = await setup.complete(req.body, req);
      const tokens = await ctx.services.auth.createSession(admin, req, { twoFactorOk: false });
      ctx.services.auth.setSessionCookies(reply, tokens);
      return reply.status(201).send({ user: serializeUserPrivate(admin) });
    },
  );
};
