import 'server-only';
import pino from 'pino';

/**
 * Structured logger of the web server process ([web] module). JSON lines in
 * production so they can be shipped together with the API logs; level from
 * LIGHTGIT_WEB_LOG_LEVEL (default info). Cookies and authorization headers
 * are never logged.
 */
export const logger = pino({
  name: 'lightgit-web',
  level: process.env.LIGHTGIT_WEB_LOG_LEVEL ?? 'info',
  base: { module: 'web', pid: process.pid },
  redact: { paths: ['cookie', 'authorization', 'headers.cookie', 'headers.authorization', '*.password', '*.token'], censor: '[redacted]' },
  timestamp: pino.stdTimeFunctions.isoTime,
});
