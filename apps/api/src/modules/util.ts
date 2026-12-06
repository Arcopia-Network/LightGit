import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '@lightgit/shared';
import type { AppContext } from '../context.js';

export interface PageQuery {
  page: number;
  limit: number;
}

export function pageArgs(q: Partial<PageQuery>, max = 100): { skip: number; take: number; page: number; limit: number } {
  const page = Math.max(1, Number(q.page) || 1);
  const limit = Math.min(max, Math.max(1, Number(q.limit) || 30));
  return { skip: (page - 1) * limit, take: limit, page, limit };
}

export function sendPage<T>(
  reply: FastifyReply,
  data: T[],
  total: number,
  page: number,
  limit: number,
) {
  void reply.header('X-Total-Count', String(total));
  return { data, page, limit, total };
}

/** Look up a user or organization by name; throws 404 if not found. */
export async function findOwner(ctx: AppContext, name: string) {
  const owner = await ctx.prisma.user.findUnique({ where: { usernameLower: name.toLowerCase() } });
  if (!owner || owner.deletedAt) throw AppError.notFound('User or organization not found');
  return owner;
}

export async function findOrg(ctx: AppContext, name: string) {
  const org = await findOwner(ctx, name);
  if (org.type !== 'org') throw AppError.notFound('Organization not found');
  return org;
}

export function clientInfo(req: FastifyRequest) {
  return { ip: req.ip, userAgent: req.headers['user-agent'] ?? '' };
}
