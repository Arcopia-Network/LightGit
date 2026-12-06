/**
 * LightGit configuration schema (Zod).
 *
 * Mirrors config.example.toml one-to-one, provides every default and is
 * validated strictly at startup.
 * Load order: defaults -> config.toml -> LIGHTGIT__SECTION__KEY env vars -> parse
 */
import { z } from 'zod';
import { parseBytes, parseDuration } from './units.js';

/* ---------------------------- Scalars ---------------------------- */

const byteSize = (def: string | number) =>
  z
    .union([z.string(), z.number()])
    .default(def)
    .transform((v, ctx) => {
      try {
        return parseBytes(v);
      } catch (err) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: (err as Error).message });
        return z.NEVER;
      }
    });

const duration = (def: string | number) =>
  z
    .union([z.string(), z.number()])
    .default(def)
    .transform((v, ctx) => {
      try {
        return parseDuration(v);
      } catch (err) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: (err as Error).message });
        return z.NEVER;
      }
    });

const cronExpr = (def: string) =>
  z
    .string()
    .regex(/^(\S+\s+){4}\S+$/, 'must be a 5-field cron expression')
    .default(def);

const urlNoSlash = z
  .string()
  .url()
  .transform((v) => v.replace(/\/+$/, ''));

/* ---------------------------- Sections --------------------------- */

const serverSchema = z
  .object({
    app_name: z.string().min(1).default('LightGit'),
    base_url: urlNoSlash.default('http://localhost:3000'),
    host: z.string().default('0.0.0.0'),
    port: z.number().int().min(1).max(65535).default(3000),
    web_upstream: urlNoSlash.default('http://127.0.0.1:3001'),
    proxy_web: z.boolean().default(true),
    internal_url: urlNoSlash.default('http://127.0.0.1:3000'),
    trust_proxy: z.boolean().default(true),
    cors_origins: z.array(z.string()).default([]),
    max_body_size: byteSize('32MB'),
    shutdown_timeout: duration('15s'),
  })
  .strict();

const sshSchema = z
  .object({
    enabled: z.boolean().default(true),
    host: z.string().default('0.0.0.0'),
    port: z.number().int().min(1).max(65535).default(2222),
    domain: z.string().default('localhost'),
    public_port: z.number().int().min(1).max(65535).default(2222),
    user: z.string().default('git'),
    host_key_dir: z.string().default('data/ssh'),
    host_key_types: z.array(z.enum(['ed25519', 'rsa', 'ecdsa'])).min(1).default(['ed25519', 'rsa']),
    accepted_key_types: z
      .array(z.string())
      .min(1)
      .default(['ssh-ed25519', 'ecdsa-sha2-nistp256', 'rsa-sha2-256', 'rsa-sha2-512']),
    min_rsa_bits: z.number().int().min(1024).default(2048),
    idle_timeout: duration('60s'),
    auth_timeout: duration('20s'),
    max_connections_per_ip: z.number().int().positive().default(16),
    banner: z.string().default(''),
  })
  .strict();

export const DATABASE_TYPES = ['sqlite', 'postgres', 'mysql'] as const;
export type DatabaseType = (typeof DATABASE_TYPES)[number];

export const DEFAULT_DB_PORTS: Record<Exclude<DatabaseType, 'sqlite'>, number> = {
  postgres: 5432,
  mysql: 3306,
};

/**
 * Optional [database] section. When absent the instance is not configured yet
 * and the /setup wizard takes over.
 */
export const databaseSchema = z
  .object({
    type: z.enum(DATABASE_TYPES),
    // sqlite
    path: z.string().default('data/lightgit.db'),
    sqlite_wal: z.boolean().default(true),
    sqlite_busy_timeout: duration('5s'),
    // postgres / mysql
    host: z.string().default('127.0.0.1'),
    port: z.number().int().min(1).max(65535).optional(),
    name: z.string().regex(/^[A-Za-z0-9_$-]{1,64}$/, 'database name may only contain letters, digits, _ $ -').default('lightgit'),
    user: z.string().default(''),
    password: z.string().default(''),
    ssl_mode: z.enum(['disable', 'prefer', 'require', 'verify-full']).default('disable'),
    schema: z.string().regex(/^[A-Za-z0-9_]{1,63}$/).default('public'),
    // common
    url: z.string().default(''),
    pool_size: z.number().int().positive().max(500).default(10),
    connect_timeout: duration('10s'),
    auto_migrate: z.boolean().default(true),
    log_queries: z.boolean().default(false),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.url) {
      const ok =
        (v.type === 'sqlite' && v.url.startsWith('file:')) ||
        (v.type === 'postgres' && /^postgres(ql)?:\/\//.test(v.url)) ||
        (v.type === 'mysql' && /^(mysql|mariadb):\/\//.test(v.url));
      if (!ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['url'],
          message: `url does not match type="${v.type}"`,
        });
      }
      return;
    }
    if (v.type !== 'sqlite' && !v.user) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['user'], message: `user is required when type="${v.type}"` });
    }
  });

export type DatabaseInput = z.input<typeof databaseSchema>;

const storageSchema = z
  .object({
    data_dir: z.string().default('data'),
    repo_root: z.string().default('data/repos'),
    wiki_root: z.string().default('data/wikis'),
    attachment_dir: z.string().default('data/attachments'),
    package_dir: z.string().default('data/packages'),
    avatar_dir: z.string().default('data/avatars'),
    temp_dir: z.string().default('data/tmp'),
    driver: z.enum(['local', 's3']).default('local'),
    max_attachment_size: byteSize('256MB'),
    max_editable_file_size: byteSize('1MB'),
    max_blob_preview_size: byteSize('8MB'),
    repo_quota: byteSize(0),
    user_quota: byteSize(0),
    s3: z
      .object({
        endpoint: z.string().default(''),
        region: z.string().default('us-east-1'),
        bucket: z.string().default(''),
        access_key: z.string().default(''),
        secret_key: z.string().default(''),
        force_path_style: z.boolean().default(true),
      })
      .strict()
      .default({}),
  })
  .strict();

const gitSchema = z
  .object({
    bin_path: z.string().default('git'),
    timeout: duration('180s'),
    max_push_size: byteSize('2GB'),
    default_branch: z.string().regex(/^[\w.\-/]+$/).default('main'),
    template_dir: z.string().default(''),
    auto_gc: z.boolean().default(true),
    gc_interval: duration('24h'),
    max_diff_files: z.number().int().positive().default(300),
    max_diff_lines: z.number().int().positive().default(20_000),
    max_diff_line_chars: z.number().int().positive().default(2000),
    enable_code_index: z.boolean().default(true),
  })
  .strict();

const lfsSchema = z
  .object({
    enabled: z.boolean().default(true),
    path: z.string().default('data/lfs'),
    max_file_size: byteSize('4GB'),
    token_ttl: duration('15m'),
    gc_interval: duration('72h'),
  })
  .strict();

const securitySchema = z
  .object({
    /** Empty = use <data_dir>/secret.key (generated on first start) */
    jwt_secret: z
      .string()
      .refine((v) => v === '' || v.length >= 32, 'jwt_secret must be at least 32 characters (try: openssl rand -hex 32)')
      .default(''),
    access_token_ttl: duration('15m'),
    refresh_token_ttl: duration('30d'),
    cookie_name: z.string().default('lightgit_session'),
    cookie_secure: z.boolean().default(false),
    cookie_same_site: z.enum(['lax', 'strict', 'none']).default('lax'),
    cookie_domain: z.string().default(''),
    password_hash: z.literal('argon2id').default('argon2id'),
    password_min_length: z.number().int().min(6).default(8),
    password_require_mixed: z.boolean().default(false),
    argon2_memory_cost: z.number().int().min(8192).default(19_456),
    argon2_time_cost: z.number().int().min(1).default(2),
    argon2_parallelism: z.number().int().min(1).default(1),
    allow_registration: z.boolean().default(true),
    require_email_verification: z.boolean().default(false),
    allowed_email_domains: z.array(z.string()).default([]),
    blocked_email_domains: z.array(z.string()).default([]),
    reserved_usernames: z.array(z.string()).default([]),

    two_factor: z
      .object({
        enabled: z.boolean().default(true),
        enforce: z.boolean().default(false),
        issuer: z.string().default('LightGit'),
        period: duration('30s'),
        skew: z.number().int().min(0).max(5).default(1),
        recovery_code_count: z.number().int().min(4).max(32).default(10),
      })
      .strict()
      .default({}),

    rate_limit: z
      .object({
        enabled: z.boolean().default(true),
        global_max: z.number().int().positive().default(1200),
        global_window: duration('1m'),
        login_max: z.number().int().positive().default(8),
        login_window: duration('5m'),
        lockout_threshold: z.number().int().positive().default(10),
        lockout_duration: duration('15m'),
        git_max: z.number().int().positive().default(300),
        git_window: duration('1m'),
        signup_max: z.number().int().positive().default(5),
        signup_window: duration('1h'),
      })
      .strict()
      .default({}),

    tokens: z
      .object({
        default_ttl: duration(0),
        max_ttl: duration('365d'),
        prefix: z.string().regex(/^[a-z]{2,8}$/).default('lgp'),
        max_per_user: z.number().int().positive().default(50),
        allow_password_over_http: z.boolean().default(false),
      })
      .strict()
      .default({}),

    gpg: z
      .object({
        enabled: z.boolean().default(true),
        show_unverified: z.boolean().default(true),
        default_signing_key: z.string().default(''),
      })
      .strict()
      .default({}),

    audit: z
      .object({
        enabled: z.boolean().default(true),
        retention: duration('365d'),
        log_read_actions: z.boolean().default(false),
      })
      .strict()
      .default({}),
  })
  .strict();

const repositorySchema = z
  .object({
    default_visibility: z.enum(['public', 'private']).default('public'),
    allow_public_repos: z.boolean().default(true),
    max_repos_per_user: z.number().int().min(0).default(0),
    default_units: z
      .array(
        z.enum(['code', 'issues', 'pulls', 'releases', 'wiki', 'actions', 'packages', 'projects']),
      )
      .default(['code', 'issues', 'pulls', 'releases', 'wiki', 'actions', 'packages', 'projects']),
    allow_fork: z.boolean().default(true),
    allow_mirror: z.boolean().default(true),
    allow_template: z.boolean().default(true),
    mirror_default_interval: duration('8h'),
    mirror_allowed_schemes: z
      .array(z.enum(['http', 'https', 'git', 'ssh']))
      .default(['http', 'https']),
    allowed_merge_styles: z
      .array(z.enum(['merge', 'squash', 'rebase']))
      .min(1)
      .default(['merge', 'squash', 'rebase']),
    default_merge_style: z.enum(['merge', 'squash', 'rebase']).default('merge'),
    require_name_confirm_on_delete: z.boolean().default(true),
    trash_retention: duration(0),
  })
  .strict();

const webhookSchema = z
  .object({
    enabled: z.boolean().default(true),
    concurrency: z.number().int().positive().max(64).default(8),
    queue_size: z.number().int().positive().default(10_000),
    timeout: duration('15s'),
    max_retries: z.number().int().min(0).max(20).default(5),
    retry_backoff: duration('30s'),
    history_limit: z.number().int().positive().default(50),
    signature_header: z.string().default('X-LightGit-Signature-256'),
    event_header: z.string().default('X-LightGit-Event'),
    delivery_header: z.string().default('X-LightGit-Delivery'),
    block_private_address: z.boolean().default(true),
    allowed_hosts: z.array(z.string()).default([]),
    blocked_hosts: z.array(z.string()).default([]),
    allowed_schemes: z.array(z.enum(['http', 'https'])).default(['http', 'https']),
    skip_tls_verify: z.boolean().default(false),
  })
  .strict();

const actionsSchema = z
  .object({
    enabled: z.boolean().default(true),
    workflow_dirs: z.array(z.string()).min(1).default(['.workflows']),
    runner_registration_token: z.string().default(''),
    runner_heartbeat_timeout: duration('90s'),
    job_timeout: duration('60m'),
    max_concurrent_jobs_per_repo: z.number().int().positive().default(4),
    log_dir: z.string().default('data/actions/logs'),
    max_log_size: byteSize('64MB'),
    log_retention: duration('30d'),
    artifact_dir: z.string().default('data/actions/artifacts'),
    max_artifact_size: byteSize('1GB'),
    artifact_retention: duration('30d'),
    default_executor: z.enum(['shell', 'docker']).default('shell'),
    default_image: z.string().default('node:22-bookworm-slim'),
    docker_host: z.string().default('unix:///var/run/docker.sock'),
    docker_network: z.string().default('bridge'),
    allow_fork_pr_run: z.boolean().default(false),
    max_secrets_per_repo: z.number().int().positive().default(100),
  })
  .strict();

const packagesSchema = z
  .object({
    enabled: z.boolean().default(true),
    enabled_types: z
      .array(z.enum(['generic', 'npm', 'docker', 'pypi', 'maven']))
      .default(['generic', 'npm']),
    max_file_size: byteSize('1GB'),
    quota: byteSize(0),
    allow_overwrite: z.boolean().default(false),
    keep_versions: z.number().int().min(0).default(0),
  })
  .strict();

const mailerSchema = z
  .object({
    enabled: z.boolean().default(false),
    host: z.string().default(''),
    port: z.number().int().min(1).max(65535).default(587),
    secure: z.boolean().default(false),
    username: z.string().default(''),
    password: z.string().default(''),
    from_name: z.string().default('LightGit'),
    from_address: z.string().default('no-reply@example.com'),
    timeout: duration('20s'),
  })
  .strict();

const uiSchema = z
  .object({
    default_theme: z.enum(['system', 'light', 'dark']).default('system'),
    primary_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#6366f1'),
    code_theme_light: z.string().default('github-light'),
    code_theme_dark: z.string().default('github-dark-dimmed'),
    page_size: z.number().int().positive().max(200).default(30),
    max_page_size: z.number().int().positive().max(500).default(100),
    enable_animations: z.boolean().default(true),
    contribution_window: duration('365d'),
    custom_footer: z.string().default(''),
  })
  .strict();

const logSchema = z
  .object({
    level: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),
    format: z.enum(['auto', 'pretty', 'json']).default('auto'),
    file: z.string().default(''),
    rotate_max_size: byteSize('64MB'),
    rotate_frequency: z.enum(['daily', 'hourly', 'none']).default('daily'),
    rotate_max_files: z.number().int().positive().default(7),
    log_requests: z.boolean().default(true),
    access_log_skip: z.array(z.string()).default(['/_next/', '/favicon', '/api/v1/healthz']),
    slow_request_threshold: duration('2s'),
    log_git_commands: z.boolean().default(false),
  })
  .strict();

const adminSchema = z
  .object({
    /** One-time setup token; empty = random token printed to the log at startup */
    setup_token: z
      .string()
      .refine((v) => v === '' || v.length >= 16, 'setup_token must be at least 16 characters')
      .default(''),
    site_notice: z.string().default(''),
    disable_org_creation: z.boolean().default(false),
    maintenance_mode: z.boolean().default(false),
    enable_metrics: z.boolean().default(false),
    metrics_token: z.string().default(''),
  })
  .strict();

const cronSchema = z
  .object({
    enabled: z.boolean().default(true),
    mirror_sync: cronExpr('*/30 * * * *'),
    cleanup_tokens: cronExpr('0 3 * * *'),
    cleanup_audit: cronExpr('0 4 * * *'),
    repo_gc: cronExpr('0 5 * * 0'),
    stats_refresh: cronExpr('0 * * * *'),
    code_index: cronExpr('*/15 * * * *'),
    package_cleanup: cronExpr('30 3 * * *'),
  })
  .strict();

/* ------------------------------ Root ------------------------------ */

export const configSchema = z
  .object({
    server: serverSchema.default({}),
    ssh: sshSchema.default({}),
    database: databaseSchema.optional(),
    storage: storageSchema.default({}),
    git: gitSchema.default({}),
    lfs: lfsSchema.default({}),
    security: securitySchema.default({}),
    repository: repositorySchema.default({}),
    webhook: webhookSchema.default({}),
    actions: actionsSchema.default({}),
    packages: packagesSchema.default({}),
    mailer: mailerSchema.default({}),
    ui: uiSchema.default({}),
    log: logSchema.default({}),
    admin: adminSchema.default({}),
    cron: cronSchema.default({}),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (!cfg.repository.allowed_merge_styles.includes(cfg.repository.default_merge_style)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['repository', 'default_merge_style'],
        message: 'default_merge_style must be one of allowed_merge_styles',
      });
    }
    if (cfg.ui.page_size > cfg.ui.max_page_size) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ui', 'page_size'],
        message: 'page_size must not exceed max_page_size',
      });
    }
    if (cfg.mailer.enabled && !cfg.mailer.host) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mailer', 'host'],
        message: 'host is required when the mailer is enabled',
      });
    }
    if (cfg.storage.driver === 's3' && !cfg.storage.s3.bucket) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['storage', 's3', 'bucket'],
        message: 'bucket is required when driver="s3"',
      });
    }
  });

export type AppConfig = z.infer<typeof configSchema>;
export type ServerConfig = AppConfig['server'];
export type SshConfig = AppConfig['ssh'];
export type DatabaseConfig = NonNullable<AppConfig['database']>;
export type StorageConfig = AppConfig['storage'];
export type GitConfig = AppConfig['git'];
export type SecurityConfig = AppConfig['security'];
export type ActionsConfig = AppConfig['actions'];
export type WebhookConfig = AppConfig['webhook'];
export type LogConfig = AppConfig['log'];
