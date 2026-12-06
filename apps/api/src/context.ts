import type { AppConfig, LoadedConfig, ResolvedDatabase, ResolvedPaths } from '@lightgit/config';
import type { DbClient } from '@lightgit/db';
import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '@lightgit/shared';
import type { EventBus } from './events/bus.js';
import { JwtSigner } from './lib/jwt.js';
import { SecretBox, deriveKey } from './lib/crypto.js';
import type { ServiceRegistry } from './services/registry.js';

/**
 * Application context: the dependency-injection root shared by the HTTP app,
 * the SSH server and background workers.
 *
 * The instance can boot without a database ("setup mode"). In that case
 * `db` is null and `prisma` throws until the /setup wizard connects one via
 * `attachDatabase()`. Services always read `ctx.prisma` lazily, so they pick up
 * the connection without being rebuilt.
 */
export interface AppContext {
  config: AppConfig;
  paths: ResolvedPaths;
  /** Config file path; /setup writes the [database] section here */
  configPath: string;
  /** Resolved database connection; null while in setup mode */
  db: ResolvedDatabase | null;
  /** Where the database configuration came from */
  dbSource: LoadedConfig['databaseSource'];
  prisma: DbClient;
  logger: FastifyBaseLogger;
  events: EventBus;
  secrets: SecretBox;
  /** Session JWT signer */
  sessionJwt: JwtSigner;
  /** Short-lived purpose tokens (2FA challenge / LFS / internal git) */
  purposeJwt: JwtSigner;
  /** Shared secret for the internal API called by bare-repo hooks */
  internalToken: string;
  /** Runtime settings editable from the admin panel (overrides parts of config) */
  settings: RuntimeSettings;
  startedAt: Date;
  services: Services;
}

export interface MailerSettings {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
  fromName: string;
  fromAddress: string;
  timeoutMs: number;
}

export interface RuntimeSettings {
  appName: string;
  allowRegistration: boolean;
  requireEmailVerification: boolean;
  disableOrgCreation: boolean;
  maintenanceMode: boolean;
  siteNotice: string;
  mailer: MailerSettings;
}

export type Services = ServiceRegistry;

export function createCryptoContext(masterSecret: string) {
  return {
    secrets: new SecretBox(masterSecret),
    sessionJwt: new JwtSigner(deriveKey(masterSecret, 'jwt:session')),
    purposeJwt: new JwtSigner(deriveKey(masterSecret, 'jwt:purpose')),
    internalToken: deriveKey(masterSecret, 'internal:hooks').toString('hex'),
  };
}

/** Placeholder client used in setup mode: any access fails with 503 */
export function unconfiguredPrisma(): DbClient {
  return new Proxy({} as DbClient, {
    get(_target, prop) {
      if (prop === 'then') return undefined; // not a thenable
      if (prop === '$disconnect') return async () => undefined;
      throw new AppError('service_unavailable', 'The database is not configured yet. Complete /setup first.');
    },
  });
}
