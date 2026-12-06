import type { FastifyRequest } from 'fastify';
import type { AuditAction } from '@lightgit/shared';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';

export interface AuditEntry {
  action: AuditAction | string;
  actorId?: string | null;
  actorName?: string;
  targetType?: string;
  targetId?: string;
  targetName?: string;
  result?: 'success' | 'failure';
  ip?: string;
  userAgent?: string;
  detail?: Record<string, unknown>;
}

const SENSITIVE_KEYS = /pass(word)?|secret|token|key|code|otp/i;

function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[depth]';
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEYS.test(k) && typeof v === 'string' ? '***' : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export class AuditService {
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'audit');
  }

  async log(entry: AuditEntry): Promise<void> {
    // Every audit event is also written to the application log
    const failed = entry.result === 'failure';
    this.logger[failed ? 'warn' : 'info'](
      {
        action: entry.action,
        actor: entry.actorName || entry.actorId || undefined,
        target: entry.targetName || entry.targetId || undefined,
        targetType: entry.targetType,
        ip: entry.ip,
        ...(entry.detail ? { detail: redact(entry.detail) } : {}),
      },
      `${entry.action}${failed ? ' (failed)' : ''}${entry.actorName ? ` by ${entry.actorName}` : ''}`,
    );
    if (!this.ctx.config.security.audit.enabled) return;
    try {
      await this.ctx.prisma.auditLog.create({
        data: {
          action: entry.action,
          actorId: entry.actorId ?? null,
          actorName: entry.actorName ?? '',
          targetType: entry.targetType ?? 'system',
          targetId: entry.targetId ?? '',
          targetName: entry.targetName ?? '',
          result: entry.result ?? 'success',
          ip: entry.ip ?? '',
          userAgent: (entry.userAgent ?? '').slice(0, 500),
          detailJson: JSON.stringify(redact(entry.detail ?? {})),
        },
      });
    } catch (err) {
      this.logger.error({ err, action: entry.action }, 'failed to write audit log');
    }
  }

  /** Auto-fill actor / ip / ua from the request context */
  async fromRequest(req: FastifyRequest, entry: Omit<AuditEntry, 'ip' | 'userAgent'>): Promise<void> {
    await this.log({
      actorId: req.user?.id ?? null,
      actorName: req.user?.username ?? '',
      ...entry,
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? '',
    });
  }
}
