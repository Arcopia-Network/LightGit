/**
 * Shared helpers for repository-scoped routes.
 */
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { PermissionLevel, RepoPermissionResult, RepoUnit } from '@lightgit/shared';
import type { AppContext } from '../../context.js';
import type { RepoWithOwner } from '../../services/repos.js';

export const repoParams = z.object({ owner: z.string().min(1).max(100), repo: z.string().min(1).max(100) });

export interface LoadedRepo {
  repo: RepoWithOwner;
  perm: RepoPermissionResult;
}

/** Units whose items carry labels, milestones and assignees */
export const TRACKER_UNITS = ['issues', 'pulls'] as const;

/** Load `:owner/:repo` and assert the caller has `level` on `unit` (or the best of several units); 404 when unreadable or disabled */
export async function loadRepo(
  ctx: AppContext,
  req: FastifyRequest,
  params: { owner: string; repo: string },
  unit: RepoUnit | readonly RepoUnit[] = 'code',
  level: PermissionLevel = 'read',
): Promise<LoadedRepo> {
  const repo = await ctx.services.repos.get(params.owner, params.repo);
  const perm = await ctx.services.perms.assertRepo(req.auth, repo, unit, level);
  return { repo, perm };
}

/** Identity used for commits made through the web UI */
export function webAuthor(req: FastifyRequest): { name: string; email: string } {
  const u = req.user;
  if (!u) return { name: 'LightGit', email: 'noreply@lightgit.local' };
  return { name: u.fullName || u.username, email: u.email ?? `${u.username}@users.noreply.lightgit` };
}

/** Split a wildcard route param "ref/path..." when the ref itself may contain slashes */
export async function splitRefPath(
  candidates: string[],
  exists: (ref: string) => Promise<boolean>,
  rest: string,
): Promise<{ ref: string; path: string } | null> {
  const parts = rest.split('/').filter(Boolean);
  // Longest prefix that is a valid ref wins (branches like "feature/x")
  for (let i = parts.length; i >= 1; i -= 1) {
    const ref = parts.slice(0, i).join('/');
    if (candidates.includes(ref) || (await exists(ref))) return { ref, path: parts.slice(i).join('/') };
  }
  return null;
}
