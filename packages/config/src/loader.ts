/**
 * Configuration loader.
 *
 *   loadConfig() -> read config.toml (optional) -> merge env overrides -> Zod validate
 *                -> resolve paths & database -> freeze
 *
 * A missing config file or missing [database] section is NOT an error: the
 * instance then boots into "setup mode" and the /setup wizard writes the
 * configuration back to disk.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { ZodError } from 'zod';
import { configSchema, type AppConfig } from './schema.js';
import { inferTypeFromUrl, resolveDatabase, type ResolvedDatabase } from './database.js';

export interface LoadOptions {
  /** Config file path; defaults to $LIGHTGIT_CONFIG or <root>/config.toml */
  configPath?: string;
  /** Project root used to resolve relative paths */
  rootDir?: string;
  /** Environment source */
  env?: NodeJS.ProcessEnv;
  /** Throw when the config file is missing (default: allowed, setup mode) */
  requireFile?: boolean;
}

export class ConfigError extends Error {
  readonly issues: string[];
  constructor(message: string, issues: string[] = []) {
    super(issues.length ? `${message}\n${issues.map((i) => `  - ${i}`).join('\n')}` : message);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** Walk up from `start` to find the workspace root (pnpm-workspace.yaml) */
export function findRootDir(start = process.cwd()): string {
  let dir = path.resolve(start);
  for (let i = 0; i < 8; i += 1) {
    if (
      existsSync(path.join(dir, 'pnpm-workspace.yaml')) ||
      existsSync(path.join(dir, 'config.example.toml'))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(start);
}

type PlainObject = Record<string, unknown>;

function isPlainObject(v: unknown): v is PlainObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepMerge(base: PlainObject, override: PlainObject): PlainObject {
  const out: PlainObject = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const prev = out[key];
    out[key] = isPlainObject(prev) && isPlainObject(value) ? deepMerge(prev, value) : value;
  }
  return out;
}

/** Convert "true" / "42" / "a,b" to a JS value, guided by the type at the same path */
function coerceEnvValue(raw: string, hint: unknown): unknown {
  const trimmed = raw.trim();
  if (Array.isArray(hint)) {
    if (trimmed === '') return [];
    if (trimmed.startsWith('[')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        /* fall through */
      }
    }
    return trimmed.split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (typeof hint === 'boolean') {
    if (/^(true|1|yes|on)$/i.test(trimmed)) return true;
    if (/^(false|0|no|off)$/i.test(trimmed)) return false;
    return trimmed;
  }
  if (typeof hint === 'number') {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : trimmed;
  }
  if (hint === undefined) {
    if (/^(true|false)$/i.test(trimmed)) return trimmed.toLowerCase() === 'true';
    if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  }
  return trimmed;
}

function lookup(obj: PlainObject, segments: string[]): unknown {
  let cur: unknown = obj;
  for (const seg of segments) {
    if (!isPlainObject(cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

/** Keys whose values must stay strings even if they look numeric/boolean */
const STRING_KEYS = new Set(['password', 'user', 'name', 'host', 'url', 'jwt_secret', 'setup_token', 'path']);

/**
 * Parse LIGHTGIT__SECTION__KEY overrides. Levels are separated by `__`,
 * keys are lower-cased (sections may contain single underscores, e.g. two_factor).
 */
export function envOverrides(env: NodeJS.ProcessEnv, current: PlainObject): PlainObject {
  const out: PlainObject = {};
  for (const [rawKey, rawValue] of Object.entries(env)) {
    if (rawValue === undefined || !rawKey.startsWith('LIGHTGIT__')) continue;
    const segments = rawKey
      .slice('LIGHTGIT__'.length)
      .split('__')
      .map((s) => s.toLowerCase())
      .filter(Boolean);
    if (segments.length === 0) continue;

    const leaf = segments[segments.length - 1] as string;
    const hint = STRING_KEYS.has(leaf) ? '' : lookup(current, segments);
    const value = coerceEnvValue(rawValue, hint);

    let cursor = out;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i] as string;
      if (!isPlainObject(cursor[seg])) cursor[seg] = {};
      cursor = cursor[seg] as PlainObject;
    }
    cursor[leaf] = value;
  }
  return out;
}

/** Convenience aliases commonly used in container setups */
function aliasOverrides(env: NodeJS.ProcessEnv): PlainObject {
  const out: PlainObject = {};
  const set = (section: string, key: string, value: unknown) => {
    const s = (out[section] as PlainObject | undefined) ?? {};
    s[key] = value;
    out[section] = s;
  };
  if (env.DATABASE_URL) {
    set('database', 'url', env.DATABASE_URL);
    const type = inferTypeFromUrl(env.DATABASE_URL);
    if (type) set('database', 'type', type);
  }
  if (env.PORT) set('server', 'port', Number(env.PORT));
  if (env.LIGHTGIT_BASE_URL) set('server', 'base_url', env.LIGHTGIT_BASE_URL);
  if (env.LIGHTGIT_SECRET) set('security', 'jwt_secret', env.LIGHTGIT_SECRET);
  return out;
}

/** Absolute paths derived from the configuration */
export interface ResolvedPaths {
  root: string;
  data: string;
  repos: string;
  wikis: string;
  attachments: string;
  packages: string;
  avatars: string;
  temp: string;
  lfs: string;
  sshKeys: string;
  actionLogs: string;
  actionArtifacts: string;
}

export interface LoadedConfig {
  config: AppConfig;
  paths: ResolvedPaths;
  /** Config file path (target for /setup writes) */
  configPath: string;
  /** Path of the file actually read; null when it does not exist */
  sourceFile: string | null;
  /** Resolved database connection; null = not configured (setup mode) */
  database: ResolvedDatabase | null;
  /** Where the database configuration came from */
  databaseSource: 'file' | 'env' | null;
  /** Master secret: security.jwt_secret or <data>/secret.key */
  masterSecret: string;
}

function resolvePaths(cfg: AppConfig, rootDir: string): ResolvedPaths {
  const abs = (p: string) => (path.isAbsolute(p) ? p : path.resolve(rootDir, p));
  return {
    root: rootDir,
    data: abs(cfg.storage.data_dir),
    repos: abs(cfg.storage.repo_root),
    wikis: abs(cfg.storage.wiki_root),
    attachments: abs(cfg.storage.attachment_dir),
    packages: abs(cfg.storage.package_dir),
    avatars: abs(cfg.storage.avatar_dir),
    temp: abs(cfg.storage.temp_dir),
    lfs: abs(cfg.lfs.path),
    sshKeys: abs(cfg.ssh.host_key_dir),
    actionLogs: abs(cfg.actions.log_dir),
    actionArtifacts: abs(cfg.actions.artifact_dir),
  };
}

export function ensureDirectories(paths: ResolvedPaths): void {
  for (const key of Object.keys(paths) as Array<keyof ResolvedPaths>) {
    if (key !== 'root') mkdirSync(paths[key], { recursive: true });
  }
}

function formatZodError(err: ZodError): string[] {
  return err.issues.map((issue) => `${issue.path.length ? issue.path.join('.') : '(root)'}: ${issue.message}`);
}

/** Default values of every section (used as type hints for env overrides) */
function schemaDefaults(): PlainObject {
  const parsed = configSchema.safeParse({});
  return parsed.success ? (JSON.parse(JSON.stringify(parsed.data)) as PlainObject) : {};
}

/** Read or create <data>/secret.key (64 hex chars, mode 0600) */
export function loadOrCreateSecretKey(dataDir: string): string {
  const file = path.join(dataDir, 'secret.key');
  if (existsSync(file)) {
    const key = readFileSync(file, 'utf8').trim();
    if (key.length >= 32) return key;
  }
  mkdirSync(dataDir, { recursive: true });
  const key = randomBytes(32).toString('hex');
  writeFileSync(file, `${key}\n`, { mode: 0o600 });
  return key;
}

export function loadConfig(options: LoadOptions = {}): LoadedConfig {
  const env = options.env ?? process.env;
  const rootDir = options.rootDir ?? findRootDir();
  const configPath = path.resolve(rootDir, options.configPath ?? env.LIGHTGIT_CONFIG ?? 'config.toml');

  let fileData: PlainObject = {};
  let sourceFile: string | null = null;

  if (existsSync(configPath)) {
    try {
      fileData = parseToml(readFileSync(configPath, 'utf8')) as PlainObject;
      sourceFile = configPath;
    } catch (err) {
      throw new ConfigError(`Failed to parse TOML config: ${configPath}`, [(err as Error).message]);
    }
  } else if (options.requireFile) {
    throw new ConfigError(`Config file not found: ${configPath}`, ['Run: cp config.example.toml config.toml']);
  }

  // Type hints for env coercion: values from the file, falling back to schema defaults
  const hints = deepMerge(schemaDefaults(), fileData);
  const envData = deepMerge(aliasOverrides(env), envOverrides(env, hints));
  const merged = deepMerge(fileData, envData);

  let config: AppConfig;
  try {
    config = configSchema.parse(merged);
  } catch (err) {
    if (err instanceof ZodError) throw new ConfigError('Invalid configuration', formatZodError(err));
    throw err;
  }

  const paths = resolvePaths(config, rootDir);
  const database = config.database ? resolveDatabase(config.database, rootDir) : null;
  const envDb = envData.database;
  const databaseSource: LoadedConfig['databaseSource'] = !config.database
    ? null
    : isPlainObject(envDb) && 'type' in envDb
      ? 'env'
      : 'file';

  return {
    config: Object.freeze(config),
    paths: Object.freeze(paths),
    configPath,
    sourceFile,
    database,
    databaseSource,
    masterSecret: config.security.jwt_secret || loadOrCreateSecretKey(paths.data),
  };
}
