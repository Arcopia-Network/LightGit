/**
 * Database connection resolution:
 *   [database] fields / url / DATABASE_URL -> ResolvedDatabase (incl. Prisma URL)
 */
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { DEFAULT_DB_PORTS, type DatabaseConfig, type DatabaseType } from './schema.js';

export interface ResolvedDatabase {
  type: DatabaseType;
  /** Connection URL passed to Prisma */
  url: string;
  /** Password-redacted URL for logs and UI */
  displayUrl: string;
  poolSize: number;
  connectTimeoutMs: number;
  autoMigrate: boolean;
  logQueries: boolean;
  sqlite: { file: string; wal: boolean; busyTimeoutMs: number } | null;
  /** Target database name for network databases (used for create-if-missing) */
  databaseName: string | null;
}

export function inferTypeFromUrl(url: string): DatabaseType | null {
  if (url.startsWith('file:')) return 'sqlite';
  if (/^postgres(ql)?:\/\//.test(url)) return 'postgres';
  if (/^(mysql|mariadb):\/\//.test(url)) return 'mysql';
  return null;
}

export function redactUrl(url: string): string {
  try {
    if (url.startsWith('file:')) return url;
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return url.replace(/:\/\/([^:@/]+):[^@/]*@/, '://$1:***@');
  }
}

function sslParam(type: DatabaseType, mode: DatabaseConfig['ssl_mode']): [string, string] | null {
  if (mode === 'disable') return type === 'postgres' ? ['sslmode', 'disable'] : null;
  if (type === 'postgres') return ['sslmode', mode === 'verify-full' ? 'verify-full' : mode];
  // Prisma MySQL: sslaccept=strict|accept_invalid_certs
  if (mode === 'verify-full') return ['sslaccept', 'strict'];
  return ['sslaccept', 'accept_invalid_certs'];
}

/** Build a connection URL from discrete fields */
export function buildDatabaseUrl(db: DatabaseConfig, rootDir: string): string {
  if (db.type === 'sqlite') {
    const file = path.isAbsolute(db.path) ? db.path : path.resolve(rootDir, db.path);
    return `file:${file}`;
  }
  const port = db.port ?? DEFAULT_DB_PORTS[db.type];
  const scheme = db.type === 'postgres' ? 'postgresql' : 'mysql';
  const auth = `${encodeURIComponent(db.user)}${db.password ? `:${encodeURIComponent(db.password)}` : ''}@`;
  const host = db.host.includes(':') && !db.host.startsWith('[') ? `[${db.host}]` : db.host;
  const params = new URLSearchParams();
  if (db.type === 'postgres') params.set('schema', db.schema);
  const ssl = sslParam(db.type, db.ssl_mode);
  if (ssl) params.set(ssl[0], ssl[1]);
  return `${scheme}://${auth}${host}:${port}/${encodeURIComponent(db.name)}?${params.toString()}`;
}

/** Append pool/timeout params unless the user already set them */
function withPoolParams(url: string, type: DatabaseType, poolSize: number, timeoutMs: number): string {
  if (type === 'sqlite') return url;
  try {
    const u = new URL(url);
    if (!u.searchParams.has('connection_limit')) u.searchParams.set('connection_limit', String(poolSize));
    if (!u.searchParams.has('connect_timeout')) {
      u.searchParams.set('connect_timeout', String(Math.max(1, Math.round(timeoutMs / 1000))));
    }
    if (type === 'mysql' && u.protocol === 'mariadb:') u.protocol = 'mysql:';
    return u.toString();
  } catch {
    return url;
  }
}

function sqliteFileFromUrl(url: string, rootDir: string): string {
  const raw = url.slice('file:'.length).split('?')[0] ?? '';
  return path.isAbsolute(raw) ? raw : path.resolve(rootDir, raw);
}

export function resolveDatabase(db: DatabaseConfig, rootDir: string): ResolvedDatabase {
  let url = db.url || buildDatabaseUrl(db, rootDir);
  let sqlite: ResolvedDatabase['sqlite'] = null;
  let databaseName: string | null = null;

  if (db.type === 'sqlite') {
    const file = sqliteFileFromUrl(url, rootDir);
    mkdirSync(path.dirname(file), { recursive: true });
    url = `file:${file}`;
    sqlite = { file, wal: db.sqlite_wal, busyTimeoutMs: db.sqlite_busy_timeout };
  } else {
    try {
      databaseName = decodeURIComponent(new URL(url).pathname.replace(/^\//, '')) || null;
    } catch {
      databaseName = db.name;
    }
  }

  url = withPoolParams(url, db.type, db.pool_size, db.connect_timeout);
  return {
    type: db.type,
    url,
    displayUrl: redactUrl(url),
    poolSize: db.pool_size,
    connectTimeoutMs: db.connect_timeout,
    autoMigrate: db.auto_migrate,
    logQueries: db.log_queries,
    sqlite,
    databaseName,
  };
}
