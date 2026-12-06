/**
 * Logging.
 *
 *  - Console: pretty (colored, single line) for development, JSON for production.
 *  - File (optional): JSON lines with size/time based rotation via pino-roll.
 *  - Every log line carries `module` (http, auth, setup, db, ssh, ...) so logs
 *    can be filtered per subsystem; HTTP logs also carry `reqId`.
 *  - Secrets (authorization, cookies, passwords, tokens) are redacted.
 *
 * Usage:
 *   const log = moduleLogger(ctx.logger, 'auth');
 *   log.info({ userId }, 'user signed in');
 */
import path from 'node:path';
import pino, { type Logger, type TransportTargetOptions } from 'pino';
import type { FastifyBaseLogger } from 'fastify';
import type { LogConfig } from '@lightgit/config';

export type AppLogger = FastifyBaseLogger;

/** Field paths whose values are never written to logs */
const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-runner-token"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.newPassword',
  '*.currentPassword',
  '*.setupToken',
  '*.token',
  '*.secret',
  'database.password',
  'body.password',
];

export function resolveFormat(format: LogConfig['format']): 'pretty' | 'json' {
  if (format !== 'auto') return format;
  return process.stdout.isTTY && process.env.NODE_ENV !== 'production' ? 'pretty' : 'json';
}

function rotationFrequency(f: LogConfig['rotate_frequency']): string | undefined {
  if (f === 'daily') return 'daily';
  if (f === 'hourly') return 'hourly';
  return undefined;
}

export interface LoggerOptions {
  log: LogConfig;
  /** Project root, used to resolve a relative log file path */
  rootDir: string;
}

export function createLogger({ log, rootDir }: LoggerOptions): AppLogger {
  const format = resolveFormat(log.format);
  const targets: TransportTargetOptions[] = [];

  targets.push(
    format === 'pretty'
      ? {
          target: 'pino-pretty',
          level: log.level,
          options: {
            colorize: true,
            translateTime: 'SYS:yyyy-mm-dd HH:MM:ss.l',
            ignore: 'pid,hostname,module',
            messageFormat: '{if module}[{module}] {end}{msg}',
            singleLine: true,
            destination: 1,
          },
        }
      : { target: 'pino/file', level: log.level, options: { destination: 1 } },
  );

  if (log.file) {
    const file = path.isAbsolute(log.file) ? log.file : path.resolve(rootDir, log.file);
    const frequency = rotationFrequency(log.rotate_frequency);
    targets.push({
      target: 'pino-roll',
      level: log.level,
      options: {
        file,
        mkdir: true,
        size: `${Math.max(1, Math.round(log.rotate_max_size / 1024 / 1024))}m`,
        ...(frequency ? { frequency, dateFormat: 'yyyy-MM-dd' } : {}),
        limit: { count: log.rotate_max_files },
      },
    });
  }

  const logger: Logger = pino(
    {
      level: log.level,
      base: { pid: process.pid },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: REDACT_PATHS, censor: '[redacted]' },
      serializers: {
        err: pino.stdSerializers.err,
        error: pino.stdSerializers.err,
      },
    },
    pino.transport({ targets }),
  );

  return logger as unknown as AppLogger;
}

/** Child logger tagged with a subsystem name */
export function moduleLogger(parent: AppLogger, module: string, bindings: Record<string, unknown> = {}): AppLogger {
  return parent.child({ module, ...bindings });
}

/** Startup-time logger used before the config is loaded (console only) */
export function bootstrapLogger(): AppLogger {
  return createLogger({
    log: {
      level: (process.env.LIGHTGIT__LOG__LEVEL as LogConfig['level'] | undefined) ?? 'info',
      format: (process.env.LIGHTGIT__LOG__FORMAT as LogConfig['format'] | undefined) ?? 'auto',
      file: '',
      rotate_max_size: 64 * 1024 * 1024,
      rotate_frequency: 'none',
      rotate_max_files: 1,
      log_requests: true,
      access_log_skip: [],
      slow_request_threshold: 2000,
      log_git_commands: false,
    },
    rootDir: process.cwd(),
  });
}
