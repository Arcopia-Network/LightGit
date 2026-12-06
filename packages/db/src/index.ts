/**
 * @lightgit/db - Prisma client factory for SQLite / PostgreSQL / MySQL.
 *
 * One Prisma Client is generated per dialect (generated/<type>) and the right
 * one is picked at runtime. All three share an identical model structure, so
 * the SQLite client's types are used at compile time.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PrismaClient as SqliteClient } from '../generated/sqlite/index.js';

export type * from '../generated/sqlite/index.js';

export type DatabaseType = 'sqlite' | 'postgres' | 'mysql';
export type DbClient = SqliteClient;
export type DbTransaction = Parameters<Parameters<DbClient['$transaction']>[0]>[0];

export interface PrismaOptions {
  type: DatabaseType;
  url: string;
  logQueries?: boolean;
  sqlite?: { wal: boolean; busyTimeoutMs: number } | null;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

export const DB_PACKAGE_DIR = path.resolve(here, '..');

export function schemaPathFor(type: DatabaseType): string {
  const file = type === 'sqlite' ? 'schema.prisma' : `schema.${type}.prisma`;
  return path.join(DB_PACKAGE_DIR, 'prisma', file);
}

export function prismaCliPath(): string {
  const local = path.join(DB_PACKAGE_DIR, 'node_modules', '.bin', 'prisma');
  return existsSync(local) ? local : 'prisma';
}

/**
 * Hash of a dialect schema's structure (used to skip no-op schema syncs).
 * Comments and blank lines are stripped so documentation-only edits do not
 * trigger a (slow) `prisma db push` on the next start.
 */
export function schemaHash(type: DatabaseType): string {
  const normalized = readFileSync(schemaPathFor(type), 'utf8')
    .split('\n')
    .map((line) => line.replace(/\s*\/\/.*$/, '').trimEnd())
    .filter((line) => line.trim() !== '')
    .join('\n');
  return createHash('sha256').update(normalized).digest('hex');
}

type ClientCtor = new (opts: Record<string, unknown>) => DbClient;

function loadClientCtor(type: DatabaseType): ClientCtor {
  const dir = path.join(DB_PACKAGE_DIR, 'generated', type);
  if (!existsSync(path.join(dir, 'index.js'))) {
    throw new Error(`Prisma Client (${type}) has not been generated. Run: pnpm db:generate`);
  }
  const mod = require(dir) as { PrismaClient: ClientCtor };
  return mod.PrismaClient;
}

export function createPrisma(options: PrismaOptions): DbClient {
  const Ctor = loadClientCtor(options.type);
  return new Ctor({
    log: options.logQueries ? ['query', 'warn', 'error'] : ['warn', 'error'],
    datasources: { db: { url: options.url } },
  });
}

/** Dialect-specific tuning after connecting */
export async function tunePrisma(prisma: DbClient, options: PrismaOptions): Promise<void> {
  if (options.type === 'sqlite') {
    const busy = Math.max(1000, options.sqlite?.busyTimeoutMs ?? 5000);
    // PRAGMA statements return rows, so $queryRaw is required
    await prisma.$queryRawUnsafe(`PRAGMA busy_timeout = ${busy};`);
    if (options.sqlite?.wal !== false) await prisma.$queryRawUnsafe('PRAGMA journal_mode = WAL;');
    await prisma.$queryRawUnsafe('PRAGMA synchronous = NORMAL;');
    await prisma.$queryRawUnsafe('PRAGMA foreign_keys = ON;');
  }
}

/** Prisma known request error (duck-typed: there are several generated clients) */
export function isPrismaKnownError(err: unknown): err is { code: string; meta?: Record<string, unknown>; message: string } {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: string }).name === 'PrismaClientKnownRequestError' &&
    typeof (err as { code?: unknown }).code === 'string'
  );
}

export function isPrismaInitError(err: unknown): err is { errorCode?: string; message: string } {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'PrismaClientInitializationError';
}

export * from './migrate.js';
