/**
 * First-run setup service.
 *
 * Nothing is created automatically. A fresh instance boots in "setup mode"
 * and the /setup wizard walks the operator through:
 *
 *   1. Setup token   - proves the operator has access to the server logs or
 *                      config (admin.setup_token, or a random token printed at
 *                      startup). Prevents drive-by initialisation.
 *   2. Database      - sqlite / postgres / mysql. The connection is tested,
 *                      the database is created if missing, the schema is
 *                      synced and the [database] section is written to
 *                      config.toml. Skipped when the database is preset via
 *                      config.toml or environment variables.
 *   3. Admin account + basic site options.
 *
 * Completion is persisted in system_settings (key "setup") and /setup is then
 * permanently closed.
 */
import type { FastifyRequest } from 'fastify';
import type { User } from '@lightgit/db';
import { createDatabase, testConnection, type ConnectionResult } from '@lightgit/db';
import {
  DEFAULT_DB_PORTS,
  databaseSchema,
  resolveDatabase,
  writeConfigSections,
  type DatabaseInput,
  type DatabaseType,
  type ResolvedDatabase,
} from '@lightgit/config';
import { AppError } from '@lightgit/shared';
import path from 'node:path';
import type { AppContext } from '../context.js';
import { attachDatabase } from '../bootstrap.js';
import { randomBase62, safeEqual } from '../lib/crypto.js';
import { saveSettings } from './settings.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';

const SETUP_KEY = 'setup';

/** Database settings as submitted by the wizard */
export interface SetupDatabaseInput {
  type: DatabaseType;
  path?: string | undefined;
  host?: string | undefined;
  port?: number | undefined;
  name?: string | undefined;
  user?: string | undefined;
  password?: string | undefined;
  sslMode?: 'disable' | 'prefer' | 'require' | 'verify-full' | undefined;
  schema?: string | undefined;
  /** Create the database when it does not exist (postgres / mysql) */
  createIfMissing?: boolean | undefined;
}

export interface SetupInput {
  setupToken: string;
  admin: { username: string; email: string; password: string; fullName?: string | undefined };
  site: {
    appName?: string | undefined;
    allowRegistration?: boolean | undefined;
    requireEmailVerification?: boolean | undefined;
    disableOrgCreation?: boolean | undefined;
  };
}

export type DatabaseTestResult = ConnectionResult & { displayUrl: string; created?: boolean };

export type SetupPhase = 'database' | 'admin' | 'done';

export class SetupService {
  private completed = false;
  private readonly token: string;
  private readonly tokenFromConfig: boolean;
  /** Serialises mutating setup steps (database switch, admin creation) */
  private busy: Promise<unknown> | null = null;
  private readonly logger: AppLogger;

  constructor(
    private readonly ctx: AppContext,
    /** Database resolved from config.toml / env at startup (null = setup must configure it) */
    private presetDatabase: ResolvedDatabase | null,
  ) {
    this.logger = moduleLogger(ctx.logger, 'setup');
    this.tokenFromConfig = Boolean(ctx.config.admin.setup_token);
    this.token = ctx.config.admin.setup_token || randomBase62(32);
  }

  /** Load state at startup. An existing admin user counts as "set up" (legacy installs). */
  async init(): Promise<void> {
    await this.refresh();
    if (!this.completed) this.announce();
  }

  /** Re-read completion state from the active database */
  private async refresh(): Promise<void> {
    if (this.ctx.db) {
      const row = await this.ctx.prisma.systemSetting.findUnique({ where: { key: SETUP_KEY } });
      if (row) {
        this.completed = true;
        return;
      }
      const admin = await this.ctx.prisma.user.findFirst({
        where: { type: 'user', isAdmin: true, deletedAt: null },
        select: { id: true, username: true },
      });
      if (admin) {
        await this.markCompleted(admin.id, admin.username);
        this.logger.info({ admin: admin.username }, 'existing administrator found, setup marked as completed');
      }
    }
  }

  get isRequired(): boolean {
    return !this.completed;
  }

  /** Which wizard step is next */
  get phase(): SetupPhase {
    if (this.completed) return 'done';
    return this.ctx.db ? 'admin' : 'database';
  }

  /** True when the database was preset by config.toml / env and the wizard must not change it */
  get databaseLocked(): boolean {
    return this.presetDatabase !== null;
  }

  private announce(): void {
    const url = `${this.ctx.config.server.base_url}/setup`;
    const line = '-'.repeat(64);
    const tokenText = this.tokenFromConfig ? '(from config: admin.setup_token)' : this.token;
    this.logger.warn(
      { url, tokenSource: this.tokenFromConfig ? 'config' : 'generated' },
      `setup required\n${line}\n` +
        `  LightGit is not set up yet. Open the following URL to continue:\n\n` +
        `    ${url}\n\n` +
        `  Setup token: ${tokenText}\n` +
        `${line}`,
    );
  }

  verifyToken(token: string): boolean {
    return safeEqual(token.trim(), this.token);
  }

  assertToken(token: string): void {
    if (this.completed) throw AppError.forbidden('Setup has already been completed');
    if (!this.verifyToken(token)) throw AppError.unauthorized('Invalid setup token');
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.busy) throw AppError.conflict('Another setup step is in progress');
    const p = fn();
    this.busy = p;
    try {
      return await p;
    } finally {
      this.busy = null;
    }
  }

  /* ------------------------------ Database ------------------------------ */

  /** Turn wizard input into a validated, resolved connection */
  resolveInput(input: SetupDatabaseInput): ResolvedDatabase {
    const raw: DatabaseInput = {
      type: input.type,
      ...(input.type === 'sqlite'
        ? { path: input.path?.trim() || 'data/lightgit.db' }
        : {
            host: input.host?.trim() || '127.0.0.1',
            port: input.port ?? DEFAULT_DB_PORTS[input.type],
            name: input.name?.trim() || 'lightgit',
            user: input.user ?? '',
            password: input.password ?? '',
            ssl_mode: input.sslMode ?? 'disable',
            ...(input.type === 'postgres' ? { schema: input.schema?.trim() || 'public' } : {}),
          }),
    };
    const parsed = databaseSchema.safeParse(raw);
    if (!parsed.success) {
      throw AppError.unprocessable('Invalid database settings', parsed.error.flatten().fieldErrors);
    }
    return resolveDatabase(parsed.data, this.ctx.paths.root);
  }

  /** Test a connection; optionally create the database when it is missing */
  async testDatabase(input: SetupDatabaseInput): Promise<DatabaseTestResult> {
    const db = this.resolveInput(input);
    this.logger.info({ type: db.type, url: db.displayUrl }, `testing ${db.type} connection`);
    let result = await testConnection(db.type, db.url);
    let created = false;
    if (!result.ok && result.code === 'database_missing' && input.createIfMissing && db.databaseName) {
      this.logger.info({ type: db.type, database: db.databaseName }, `creating database ${db.databaseName}`);
      result = await createDatabase(db.type, db.url, db.databaseName);
      created = result.ok;
    }
    if (!result.ok && input.password) {
      result = { ...result, message: result.message.split(input.password).join('***') };
    }
    if (result.ok) {
      this.logger.info({ type: db.type, version: result.version, created }, `${db.type} connection ok (server ${result.version})`);
    } else {
      this.logger.warn({ type: db.type, url: db.displayUrl, code: result.code }, `${db.type} connection failed: ${result.message}`);
    }
    return { ...result, displayUrl: db.displayUrl, ...(created ? { created } : {}) };
  }

  /**
   * Connect the database chosen in the wizard: test (and create), sync the
   * schema, switch the running context over and persist [database] to config.toml.
   */
  async configureDatabase(input: SetupDatabaseInput, req: FastifyRequest): Promise<{ type: DatabaseType; displayUrl: string; version: string }> {
    if (this.databaseLocked) {
      throw AppError.forbidden('The database is preset via config.toml or environment variables');
    }
    return this.exclusive(async () => {
      const db = this.resolveInput(input);
      const test = await this.testDatabase(input);
      if (!test.ok) throw AppError.unprocessable(test.message, { code: test.code });

      // An existing LightGit database is adopted as-is (schema is upgraded if needed)
      try {
        await attachDatabase(this.ctx, db, { migrate: true });
      } catch (err) {
        this.logger.error({ err }, 'failed to initialise database');
        throw AppError.unprocessable(`Failed to initialise the database schema: ${(err as Error).message}`);
      }

      this.persistDatabaseConfig(input, db);
      this.logger.info(
        { type: db.type, url: db.displayUrl, ip: req.ip, configFile: this.ctx.configPath },
        `database configured, [database] written to ${this.ctx.configPath}`,
      );

      // Existing data: if the chosen database already has an admin, setup is done
      await this.refresh();
      return { type: db.type, displayUrl: db.displayUrl, version: test.ok ? test.version : '' };
    });
  }

  private persistDatabaseConfig(input: SetupDatabaseInput, db: ResolvedDatabase): void {
    const values: Record<string, unknown> =
      db.type === 'sqlite'
        ? { type: 'sqlite', path: this.relativeToRoot(db.sqlite?.file ?? 'data/lightgit.db') }
        : {
            type: db.type,
            host: input.host?.trim() || '127.0.0.1',
            port: input.port ?? DEFAULT_DB_PORTS[db.type],
            name: input.name?.trim() || 'lightgit',
            user: input.user ?? '',
            password: input.password ?? '',
            ssl_mode: input.sslMode ?? 'disable',
            ...(db.type === 'postgres' ? { schema: input.schema?.trim() || 'public' } : {}),
          };
    try {
      writeConfigSections(
        this.ctx.configPath,
        [{ name: 'database', values, comment: 'Written by the /setup wizard' }],
        path.join(this.ctx.paths.root, 'config.example.toml'),
      );
    } catch (err) {
      this.logger.error({ err, path: this.ctx.configPath }, 'failed to write config file');
      throw AppError.internal(`Database connected, but writing ${this.ctx.configPath} failed: ${(err as Error).message}`);
    }
  }

  private relativeToRoot(file: string): string {
    const rel = path.relative(this.ctx.paths.root, file);
    return rel.startsWith('..') ? file : rel;
  }

  /* -------------------------------- Admin -------------------------------- */

  private async markCompleted(adminId: string, adminUsername: string): Promise<void> {
    const valueJson = JSON.stringify({ completedAt: new Date().toISOString(), adminId, adminUsername });
    await this.ctx.prisma.systemSetting.upsert({
      where: { key: SETUP_KEY },
      create: { key: SETUP_KEY, valueJson },
      update: { valueJson },
    });
    this.completed = true;
  }

  async complete(input: SetupInput, req: FastifyRequest): Promise<User> {
    if (this.completed) throw AppError.forbidden('Setup has already been completed');
    if (!this.verifyToken(input.setupToken)) {
      this.logger.warn({ ip: req.ip }, 'setup attempt with invalid token');
      throw AppError.unauthorized('Invalid setup token');
    }
    if (!this.ctx.db) throw AppError.unprocessable('Configure the database first');

    return this.exclusive(async () => {
      const existingAdmin = await this.ctx.prisma.user.count({ where: { type: 'user', isAdmin: true } });
      if (existingAdmin > 0) {
        this.completed = true;
        throw AppError.forbidden('Setup has already been completed');
      }

      const admin = await this.ctx.services.auth.createUser({
        username: input.admin.username,
        email: input.admin.email,
        password: input.admin.password,
        ...(input.admin.fullName ? { fullName: input.admin.fullName } : {}),
        isAdmin: true,
        emailVerified: true,
        skipDomainCheck: true,
      });

      await saveSettings(
        this.ctx.prisma,
        this.ctx.settings,
        {
          appName: input.site.appName,
          allowRegistration: input.site.allowRegistration,
          requireEmailVerification: input.site.requireEmailVerification,
          disableOrgCreation: input.site.disableOrgCreation,
        },
        this.ctx.secrets,
      );

      await this.markCompleted(admin.id, admin.username);
      await this.ctx.services.audit.log({
        action: 'system.setup_completed',
        actorId: admin.id,
        actorName: admin.username,
        targetType: 'system',
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? '',
        detail: { site: input.site, database: this.ctx.db?.type },
      });
      this.logger.info({ admin: admin.username, ip: req.ip }, `setup completed, administrator "${admin.username}" created`);
      return admin;
    });
  }
}
