/**
 * Runtime schema management for all supported dialects.
 *
 *  - testConnection(): connect, read the server version, classify failures
 *  - createDatabase(): CREATE DATABASE via the server's maintenance database
 *  - syncSchema():
 *      fresh database  -> `prisma migrate diff --from-empty` DDL script + `db execute`
 *                         (fast, and never touches unrelated tables)
 *      schema changed  -> `prisma db push` (refuses destructive changes)
 *      unchanged       -> skipped (hash stored in system_settings)
 *
 * The Prisma CLI is spawned asynchronously so the HTTP server stays responsive
 * while the /setup wizard waits for the result.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createPrisma,
  isPrismaInitError,
  isPrismaKnownError,
  prismaCliPath,
  schemaHash,
  schemaPathFor,
  DB_PACKAGE_DIR,
  type DatabaseType,
  type DbClient,
} from './index.js';

const SCHEMA_HASH_KEY = 'schema.hash';

export interface MigrateLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function runPrismaCli(args: string[], env: Record<string, string>, timeoutMs = 10 * 60_000, stdin?: string): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(prismaCliPath(), args, {
      cwd: DB_PACKAGE_DIR,
      env: { ...process.env, CHECKPOINT_DISABLE: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + String(err) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

/* ------------------------------ Connection ------------------------------ */

export type ConnectionErrorCode =
  | 'unreachable'
  | 'auth_failed'
  | 'database_missing'
  | 'access_denied'
  | 'unsupported_version'
  | 'timeout'
  | 'unknown';

export type ConnectionResult =
  | { ok: true; version: string }
  | { ok: false; code: ConnectionErrorCode; message: string };

function classify(err: unknown): { code: ConnectionErrorCode; message: string } {
  const message = err instanceof Error ? err.message.split('\n').filter(Boolean).slice(-1)[0] ?? err.message : String(err);
  const code =
    (isPrismaInitError(err) && err.errorCode) || (isPrismaKnownError(err) && err.code) || '';
  switch (code) {
    case 'P1000':
      return { code: 'auth_failed', message: 'Authentication failed: check the user name and password.' };
    case 'P1001':
      return { code: 'unreachable', message: 'Cannot reach the database server: check host and port.' };
    case 'P1002':
    case 'P1008':
      return { code: 'timeout', message: 'The database server timed out.' };
    case 'P1003':
      return { code: 'database_missing', message: 'The database does not exist.' };
    case 'P1010':
      return { code: 'access_denied', message: 'Access denied for this user on the database.' };
    default:
      if (/does not exist|Unknown database/i.test(message)) {
        return { code: 'database_missing', message: 'The database does not exist.' };
      }
      return { code: 'unknown', message };
  }
}

async function serverVersion(prisma: DbClient, type: DatabaseType): Promise<string> {
  const sql =
    type === 'sqlite' ? 'SELECT sqlite_version() AS v' : type === 'postgres' ? 'SHOW server_version' : 'SELECT VERSION() AS v';
  const rows = (await prisma.$queryRawUnsafe(sql)) as Array<Record<string, unknown>>;
  const first = rows[0] ?? {};
  return String(Object.values(first)[0] ?? '');
}

/** MySQL needs 8.0.13+ (expression defaults on TEXT); MariaDB needs 10.5+ */
export function checkVersion(type: DatabaseType, version: string): string | null {
  const nums = (version.match(/\d+(\.\d+){1,2}/)?.[0] ?? '0').split('.').map(Number);
  const [maj = 0, min = 0, patch = 0] = nums;
  const at = (a: number, b: number, c: number) => maj > a || (maj === a && (min > b || (min === b && patch >= c)));
  if (type === 'mysql') {
    if (/mariadb/i.test(version)) return at(10, 5, 0) ? null : `MariaDB ${version} is not supported (10.5+ required).`;
    return at(8, 0, 13) ? null : `MySQL ${version} is not supported (8.0.13+ required).`;
  }
  if (type === 'postgres') return maj >= 12 ? null : `PostgreSQL ${version} is not supported (12+ required).`;
  return null;
}

export async function testConnection(type: DatabaseType, url: string): Promise<ConnectionResult> {
  const prisma = createPrisma({ type, url });
  try {
    await prisma.$connect();
    const version = await serverVersion(prisma, type);
    const unsupported = checkVersion(type, version);
    if (unsupported) return { ok: false, code: 'unsupported_version', message: unsupported };
    return { ok: true, version };
  } catch (err) {
    return { ok: false, ...classify(err) };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/* ------------------------------ Create DB ------------------------------- */

function maintenanceUrl(type: DatabaseType, url: string): string {
  const u = new URL(url);
  // MySQL: connect without a default database (Prisma refuses system schemas)
  u.pathname = type === 'postgres' ? '/postgres' : '/';
  u.searchParams.delete('schema');
  return u.toString();
}

function quoteIdent(type: DatabaseType, name: string): string {
  if (!/^[A-Za-z0-9_$-]{1,64}$/.test(name)) throw new Error(`Invalid database name: ${name}`);
  return type === 'mysql' ? `\`${name}\`` : `"${name}"`;
}

export async function createDatabase(type: DatabaseType, url: string, name: string): Promise<ConnectionResult> {
  if (type === 'sqlite') return { ok: true, version: '' };
  const sql =
    type === 'mysql'
      ? `CREATE DATABASE IF NOT EXISTS ${quoteIdent(type, name)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`
      : `CREATE DATABASE ${quoteIdent(type, name)} ENCODING 'UTF8';`;
  const res = await runPrismaCli(['db', 'execute', '--stdin', '--url', maintenanceUrl(type, url)], {}, 60_000, sql);
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout).trim().split('\n').filter(Boolean).slice(-3).join(' ');
    return { ok: false, code: /denied|permission/i.test(detail) ? 'access_denied' : 'unknown', message: `Failed to create database: ${detail}` };
  }
  return testConnection(type, url);
}

/* ------------------------------- Schema --------------------------------- */

async function tableExists(prisma: DbClient, type: DatabaseType, table: string): Promise<boolean> {
  const sql =
    type === 'sqlite'
      ? `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '${table}'`
      : type === 'postgres'
        ? `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = '${table}'`
        : `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '${table}'`;
  const rows = (await prisma.$queryRawUnsafe(sql)) as Array<{ n: number | bigint }>;
  return Number(rows[0]?.n ?? 0) > 0;
}

async function readStoredHash(
  prisma: DbClient,
  type: DatabaseType,
): Promise<{ state: 'fresh' | 'legacy' | 'tracked'; hash: string | null }> {
  if (!(await tableExists(prisma, type, 'system_settings'))) return { state: 'fresh', hash: null };
  const row = await prisma.systemSetting.findUnique({ where: { key: SCHEMA_HASH_KEY } });
  return row ? { state: 'tracked', hash: JSON.parse(row.valueJson) as string } : { state: 'legacy', hash: null };
}

async function storeHash(prisma: DbClient, hash: string): Promise<void> {
  const valueJson = JSON.stringify(hash);
  await prisma.systemSetting.upsert({
    where: { key: SCHEMA_HASH_KEY },
    create: { key: SCHEMA_HASH_KEY, valueJson },
    update: { valueJson },
  });
}

function cliError(step: string, res: CliResult): Error {
  const detail = (res.stderr || res.stdout).trim().split('\n').filter(Boolean).slice(-8).join('\n');
  return new Error(`${step} failed (exit ${res.code}):\n${detail}`);
}

export interface SyncResult {
  action: 'created' | 'updated' | 'unchanged';
  durationMs: number;
}

export async function syncSchema(type: DatabaseType, url: string, logger?: MigrateLogger): Promise<SyncResult> {
  const started = Date.now();
  const schema = schemaPathFor(type);
  const hash = schemaHash(type);
  const prisma = createPrisma({ type, url });

  try {
    await prisma.$connect();
    const stored = await readStoredHash(prisma, type);
    if (stored.state === 'tracked' && stored.hash === hash) {
      logger?.info({ hash: hash.slice(0, 12) }, 'schema hash unchanged, nothing to do');
      return { action: 'unchanged', durationMs: Date.now() - started };
    }
    logger?.info({ state: stored.state, from: stored.hash?.slice(0, 12) ?? null, to: hash.slice(0, 12) }, 'schema sync required');

    const env = { DATABASE_URL: url };
    let action: SyncResult['action'];

    if (stored.state === 'fresh') {
      logger?.info({ type }, 'empty database, generating DDL');
      const diff = await runPrismaCli(['migrate', 'diff', '--from-empty', '--to-schema-datamodel', schema, '--script'], env);
      if (diff.code !== 0) throw cliError('Schema diff', diff);
      const tmp = mkdtempSync(path.join(os.tmpdir(), 'lightgit-ddl-'));
      try {
        const file = path.join(tmp, 'schema.sql');
        writeFileSync(file, diff.stdout);
        const statements = (diff.stdout.match(/;\s*$/gm) ?? []).length;
        logger?.info({ statements }, `applying ${statements} DDL statements`);
        const exec = await runPrismaCli(['db', 'execute', '--file', file, '--schema', schema], env);
        if (exec.code !== 0) throw cliError('Schema creation', exec);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
      action = 'created';
    } else {
      logger?.info({ type }, 'existing database, running prisma db push');
      const push = await runPrismaCli(['db', 'push', '--skip-generate', '--schema', schema], env);
      if (push.code !== 0) throw cliError('Schema update', push);
      action = 'updated';
    }

    await storeHash(prisma, hash);
    return { action, durationMs: Date.now() - started };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}
