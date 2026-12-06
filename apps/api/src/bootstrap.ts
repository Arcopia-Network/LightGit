/**
 * Startup: build the AppContext, connect and migrate the database when it is
 * configured, otherwise boot into setup mode.
 */
import type { FastifyBaseLogger } from 'fastify';
import { ensureDirectories, loadConfig, type LoadOptions, type ResolvedDatabase } from '@lightgit/config';
import { createPrisma, syncSchema, testConnection, tunePrisma } from '@lightgit/db';
import { createCryptoContext, unconfiguredPrisma, type AppContext } from './context.js';
import { createEventBus } from './events/bus.js';
import { createLogger, moduleLogger } from './lib/logger.js';
import { AuditService } from './services/audit.js';
import { AuthService } from './services/auth.js';
import { PermissionService } from './services/permissions.js';
import { loadSettings, defaultSettings } from './services/settings.js';
import { SetupService } from './services/setup.js';
import { GitService } from './services/git.js';
import { RepoService } from './services/repos.js';
import { PushService } from './services/push.js';
import { KeyService } from './services/keys.js';
import { SignatureService } from './services/signatures.js';
import { ProtectionService } from './services/protection.js';
import { LfsService } from './services/lfs.js';
import { ReleaseService } from './services/releases.js';
import { ContributionService } from './services/contributions.js';
import { IssueService } from './services/issues.js';
import { PullService } from './services/pulls.js';
import { NotificationService } from './services/notifications.js';
import { MailerService } from './services/mailer.js';
import { BoardService } from './services/boards.js';
import { WikiService } from './services/wiki.js';
import { WebhookService } from './services/webhooks.js';
import { WebhookPayloadService } from './services/webhook-payloads.js';
import { registerSubscribers } from './events/subscribers.js';
import { ActionsService } from './actions/service.js';
import { PackageService } from './services/packages.js';
import { SearchService } from './services/search.js';
import type { ServiceRegistry } from './services/registry.js';

/**
 * Connect to `db`, optionally sync the schema, and make it the active
 * connection of the context. Used at startup and by the /setup wizard.
 */
export async function attachDatabase(ctx: AppContext, db: ResolvedDatabase, opts: { migrate: boolean }): Promise<void> {
  const log = moduleLogger(ctx.logger, 'db');
  if (opts.migrate) {
    log.info({ type: db.type }, 'checking database schema');
    const res = await syncSchema(db.type, db.url, log);
    const what = { created: 'schema created', updated: 'schema upgraded', unchanged: 'schema up to date' }[res.action];
    log.info({ type: db.type, action: res.action, durationMs: res.durationMs }, `${what} (${res.durationMs}ms)`);
  } else {
    log.info('auto_migrate disabled, skipping schema sync');
  }
  const prismaOpts = { type: db.type, url: db.url, logQueries: db.logQueries, sqlite: db.sqlite };
  const prisma = createPrisma(prismaOpts);
  await prisma.$connect();
  await tunePrisma(prisma, prismaOpts);

  const previous = ctx.prisma;
  ctx.prisma = prisma;
  ctx.db = db;
  await previous.$disconnect().catch(() => undefined);

  ctx.settings = await loadSettings(prisma, ctx.config, ctx.secrets);
  log.info({ type: db.type, url: db.displayUrl }, `connected to ${db.type}`);
}

const CONNECT_ATTEMPTS = 10;
const CONNECT_RETRY_MS = 3000;

/**
 * Probe a configured database, retrying transient failures (server still
 * starting, e.g. in docker-compose). Credential / permission errors fail fast.
 */
async function waitForDatabase(db: ResolvedDatabase, log: FastifyBaseLogger): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const probe = await testConnection(db.type, db.url);
    if (probe.ok) {
      log.info({ type: db.type, version: probe.version }, `${db.type} server ${probe.version}`);
      return;
    }
    const transient = probe.code === 'unreachable' || probe.code === 'timeout';
    if (!transient || attempt >= CONNECT_ATTEMPTS) {
      throw new Error(`Cannot connect to the ${db.type} database (${db.displayUrl}): ${probe.message}`);
    }
    log.warn(
      { type: db.type, attempt, maxAttempts: CONNECT_ATTEMPTS, code: probe.code },
      `database not reachable yet, retrying in ${CONNECT_RETRY_MS / 1000}s (${attempt}/${CONNECT_ATTEMPTS})`,
    );
    await new Promise((r) => setTimeout(r, CONNECT_RETRY_MS));
  }
}

export async function createContext(
  options: LoadOptions & { logger?: FastifyBaseLogger } = {},
): Promise<AppContext> {
  const loaded = loadConfig(options);
  const { config, paths } = loaded;
  const logger = options.logger ?? createLogger({ log: config.log, rootDir: paths.root });
  const log = moduleLogger(logger, 'boot');
  ensureDirectories(paths);
  log.info(
    { configFile: loaded.sourceFile, dataDir: paths.data, logLevel: config.log.level, logFile: config.log.file || null },
    loaded.sourceFile ? `loaded configuration from ${loaded.sourceFile}` : 'no config file found, using defaults and environment variables',
  );
  if (!config.security.jwt_secret) log.info({ file: `${paths.data}/secret.key` }, 'using master secret from data directory');

  const ctx: AppContext = {
    config,
    paths,
    configPath: loaded.configPath,
    db: null,
    dbSource: loaded.databaseSource,
    prisma: unconfiguredPrisma(),
    logger,
    events: createEventBus(logger),
    settings: defaultSettings(config),
    startedAt: new Date(),
    services: {} as ServiceRegistry,
    ...createCryptoContext(loaded.masterSecret),
  };
  ctx.services.audit = new AuditService(ctx);
  ctx.services.auth = new AuthService(ctx);
  ctx.services.perms = new PermissionService(ctx);
  ctx.services.setup = new SetupService(ctx, loaded.database);
  ctx.services.git = new GitService(ctx);
  ctx.services.repos = new RepoService(ctx);
  ctx.services.push = new PushService(ctx);
  ctx.services.keys = new KeyService(ctx);
  ctx.services.signatures = new SignatureService(ctx);
  ctx.services.protection = new ProtectionService(ctx);
  ctx.services.lfs = new LfsService(ctx);
  ctx.services.releases = new ReleaseService(ctx);
  ctx.services.contributions = new ContributionService(ctx);
  ctx.services.issues = new IssueService(ctx);
  ctx.services.pulls = new PullService(ctx);
  ctx.services.notifications = new NotificationService(ctx);
  ctx.services.mailer = new MailerService(ctx);
  ctx.services.boards = new BoardService(ctx);
  ctx.services.wiki = new WikiService(ctx);
  ctx.services.webhooks = new WebhookService(ctx);
  ctx.services.webhookPayloads = new WebhookPayloadService(ctx);
  ctx.services.actions = new ActionsService(ctx);
  ctx.services.packages = new PackageService(ctx);
  ctx.services.search = new SearchService(ctx);
  registerSubscribers(ctx);
  await ctx.services.git.startup();

  if (loaded.database) {
    const db = loaded.database;
    log.info({ type: db.type, url: db.displayUrl, source: loaded.databaseSource }, `connecting to ${db.type} database`);
    await waitForDatabase(db, log);
    await attachDatabase(ctx, db, { migrate: db.autoMigrate });
  } else {
    log.warn('no database configured, starting in setup mode');
  }

  await ctx.services.setup.init();
  return ctx;
}
