/**
 * HTTP access log: one line per completed request.
 *
 *   info  GET /api/v1/auth/me 200 4.1ms  { reqId, method, url, status, durationMs, ip, user, ua }
 *   warn  for 4xx auth failures / slow requests, error for 5xx.
 *
 * Fastify's built-in request logging is disabled in favor of this plugin.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { moduleLogger } from '../lib/logger.js';

const SENSITIVE_QUERY = /^(token|access_token|private_token|password|secret|code|setup_token|sig|signature)$/i;

/** Strip credentials from query strings before logging */
export function redactUrl(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const params = new URLSearchParams(url.slice(q + 1));
  let changed = false;
  for (const key of Array.from(params.keys())) {
    if (SENSITIVE_QUERY.test(key)) {
      params.set(key, '[redacted]');
      changed = true;
    }
  }
  return changed ? `${url.slice(0, q)}?${params.toString()}` : url;
}

function levelFor(status: number, durationMs: number, slowMs: number): 'info' | 'warn' | 'error' {
  if (status === 503) return 'warn'; // setup mode / maintenance: expected, not a server fault
  if (status >= 500) return 'error';
  if (status === 401 || status === 403 || status === 429) return 'warn';
  if (slowMs > 0 && durationMs >= slowMs) return 'warn';
  return 'info';
}

function describeAuth(req: FastifyRequest): string | undefined {
  const a = req.auth;
  if (!a || a.kind === 'anonymous') return undefined;
  if (a.kind === 'deployKey') return `deploy-key:${a.keyId}`;
  if (a.kind === 'runner') return `runner:${a.runnerId}`;
  return req.user?.username ?? a.kind;
}

export const accessLogPlugin = fp(async (app: FastifyInstance) => {
  const { log } = app.ctx.config;
  if (!log.log_requests) return;

  const logger = moduleLogger(app.ctx.logger, 'http');
  const skip = log.access_log_skip;
  const slowMs = log.slow_request_threshold;

  app.addHook('onResponse', async (req: FastifyRequest, reply: FastifyReply) => {
    if (skip.some((p) => req.url.startsWith(p))) return;
    const url = redactUrl(req.url);
    const status = reply.statusCode;
    const durationMs = Math.round(reply.elapsedTime * 10) / 10;
    const level = levelFor(status, durationMs, slowMs);
    const user = describeAuth(req);
    logger[level](
      {
        reqId: req.id,
        method: req.method,
        url,
        status,
        durationMs,
        ip: req.ip,
        ...(user ? { user } : {}),
        ua: req.headers['user-agent'],
        ...(level === 'warn' && slowMs > 0 && durationMs >= slowMs ? { slow: true } : {}),
        ...(req.errorSummary ? { error: req.errorSummary.code } : {}),
      },
      `${req.method} ${url} ${status} ${durationMs}ms${req.errorSummary ? ` - ${req.errorSummary.message}` : ''}`,
    );
  });
});
