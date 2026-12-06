/**
 * Permission service: computes a subject's effective permissions on repositories / organizations from database relations
 */
import type { Repository, User } from '@lightgit/db';
import {
  AppError,
  type AuthSubject,
  type PermissionLevel,
  type RepoPermissionResult,
  type RepoUnit,
  PERMISSION_LEVELS,
  REPO_UNITS,
  computeRepoPermission,
  maxPermission,
  parseCsv,
  permissionAtLeast,
  subjectIsAdmin,
  subjectUserId,
} from '@lightgit/shared';
import type { AppContext } from '../context.js';

export type OrgRoleValue = 'owner' | 'admin' | 'member';

const validLevel = (v: string): PermissionLevel =>
  (PERMISSION_LEVELS as readonly string[]).includes(v) ? (v as PermissionLevel) : 'none';

export function repoUnits(repo: Pick<Repository, 'enabledUnits'>): RepoUnit[] {
  const valid = new Set<string>(REPO_UNITS);
  return parseCsv(repo.enabledUnits).filter((u): u is RepoUnit => valid.has(u));
}

export class PermissionService {
  constructor(private readonly ctx: AppContext) {}

  async orgRole(orgId: string, userId: string | null): Promise<OrgRoleValue | null> {
    if (!userId) return null;
    const m = await this.ctx.prisma.orgMember.findUnique({
      where: { orgId_userId: { orgId, userId } },
      select: { role: true },
    });
    return (m?.role as OrgRoleValue | undefined) ?? null;
  }

  async requireOrgRole(subject: AuthSubject, orgId: string, need: OrgRoleValue): Promise<OrgRoleValue> {
    if (subjectIsAdmin(subject)) return 'owner';
    if (subject.kind === 'token' && !subject.scopes.some((s) => s === 'org:admin' || s === 'admin:site')) {
      if (need !== 'member' || !subject.scopes.includes('org:read')) {
        throw AppError.forbidden('Token is missing the org:admin scope');
      }
    }
    const role = await this.orgRole(orgId, subjectUserId(subject));
    const rank: Record<OrgRoleValue, number> = { member: 1, admin: 2, owner: 3 };
    if (!role || rank[role] < rank[need]) throw AppError.forbidden('Organization admin permission required');
    return role;
  }

  /** Compute effective permissions on a single repository */
  async repoPermission(subject: AuthSubject, repo: Repository & { owner?: User }): Promise<RepoPermissionResult> {
    if (subject.kind === 'runner') {
      // Job tokens are only issued for (and verified against) one repository; they grant read on code
      const none = Object.fromEntries(REPO_UNITS.map((u) => [u, 'none'])) as RepoPermissionResult['units'];
      return { level: 'read', units: { ...none, code: 'read' } };
    }
    const userId = subjectUserId(subject);
    const owner =
      repo.owner ?? (await this.ctx.prisma.user.findUniqueOrThrow({ where: { id: repo.ownerId } }));

    let orgRole: OrgRoleValue | null = null;
    let collaboratorPermission: PermissionLevel | null = null;
    const teamPermissions: Partial<Record<RepoUnit, PermissionLevel>> = {};

    if (userId && !subjectIsAdmin(subject)) {
      const [collab, role] = await Promise.all([
        this.ctx.prisma.collaborator.findUnique({
          where: { repoId_userId: { repoId: repo.id, userId } },
          select: { permission: true },
        }),
        owner.type === 'org' ? this.orgRole(owner.id, userId) : Promise.resolve(null),
      ]);
      collaboratorPermission = collab ? validLevel(collab.permission) : null;
      orgRole = role;

      if (owner.type === 'org' && role) {
        const teams = await this.ctx.prisma.team.findMany({
          where: {
            orgId: owner.id,
            members: { some: { userId } },
            OR: [{ includesAllRepos: true }, { repos: { some: { repoId: repo.id } } }],
          },
          include: { units: true },
        });
        for (const team of teams) {
          const base = validLevel(team.permission);
          for (const unit of REPO_UNITS) {
            const override = team.units.find((u) => u.unit === unit);
            const lvl = override ? validLevel(override.permission) : base;
            teamPermissions[unit] = maxPermission(teamPermissions[unit] ?? 'none', lvl);
          }
        }
      }
    }

    // Restricted users: only explicit grants (collaborators/teams) allow access, even for public repositories
    const isRestricted =
      userId &&
      !subjectIsAdmin(subject) &&
      (await this.ctx.prisma.user.findUnique({ where: { id: userId }, select: { isRestricted: true } }))
        ?.isRestricted;

    const result = computeRepoPermission(subject, {
      repo: {
        id: repo.id,
        ownerId: repo.ownerId,
        isPrivate: repo.isPrivate || Boolean(isRestricted && !collaboratorPermission && !orgRole),
        isArchived: repo.isArchived,
        isMirror: repo.isMirror,
        enabledUnits: repoUnits(repo),
      },
      orgRole,
      orgDefaultPermission: validLevel(owner.orgDefaultRepoPerm),
      teamPermissions,
      collaboratorPermission,
    });

    // Org/user private visibility: hidden from non-members
    if (owner.visibility === 'private' && !subjectIsAdmin(subject) && !orgRole && owner.id !== userId) {
      if (!collaboratorPermission) {
        return { level: 'none', units: Object.fromEntries(REPO_UNITS.map((u) => [u, 'none'])) as RepoPermissionResult['units'] };
      }
    }
    return result;
  }

  /** Assert repository unit permission; returns 404 without read access to avoid revealing private repositories */
  async assertRepo(
    subject: AuthSubject,
    repo: Repository & { owner?: User },
    unit: RepoUnit | readonly RepoUnit[],
    need: PermissionLevel,
  ): Promise<RepoPermissionResult> {
    const perm = await this.repoPermission(subject, repo);
    // Several units may be given for resources shared between features
    // (labels and milestones belong to both issues and pull requests): the best one counts.
    const units = (typeof unit === 'string' ? [unit] : unit) as readonly RepoUnit[];
    const best = units.reduce<PermissionLevel>((acc, u) => maxPermission(acc, perm.units[u]), 'none');
    if (!permissionAtLeast(best, 'read') && !permissionAtLeast(perm.level, 'read')) {
      throw AppError.notFound('Repository not found');
    }
    if (!permissionAtLeast(best, need)) {
      // A feature that is switched off does not exist for anyone, including owners
      const enabled = new Set<RepoUnit>([...repoUnits(repo), 'code', 'settings']);
      if (!units.some((u) => enabled.has(u))) {
        throw AppError.notFound(`The ${units.join(' / ')} feature is disabled for this repository`);
      }
      if (subject.kind === 'anonymous') throw AppError.unauthorized();
      if (repo.isArchived && permissionAtLeast(need, 'write')) {
        throw AppError.forbidden('Repository is archived and read-only');
      }
      throw AppError.forbidden(`${need} permission required on ${units.join(' / ')}`);
    }
    return perm;
  }

  /** Where clause for repositories visible to the subject (list filtering) */
  async visibleRepoWhere(subject: AuthSubject) {
    if (subjectIsAdmin(subject)) return { deletedAt: null };
    const userId = subjectUserId(subject);
    if (!userId) return { deletedAt: null, isPrivate: false, owner: { visibility: 'public' } };
    const orgIds = (
      await this.ctx.prisma.orgMember.findMany({ where: { userId }, select: { orgId: true } })
    ).map((m) => m.orgId);
    return {
      deletedAt: null,
      OR: [
        { isPrivate: false, owner: { visibility: { not: 'private' } } },
        { ownerId: userId },
        { ownerId: { in: orgIds } },
        { collaborators: { some: { userId } } },
      ],
    };
  }

  /** Whether the subject can create repositories under the owner */
  async canCreateRepoIn(subject: AuthSubject, owner: User): Promise<boolean> {
    if (subjectIsAdmin(subject)) return true;
    const userId = subjectUserId(subject);
    if (!userId) return false;
    if (subject.kind === 'token' && !subject.scopes.some((s) => s === 'repo:write' || s === 'repo:admin')) {
      return false;
    }
    if (owner.type === 'user') return owner.id === userId;
    const role = await this.orgRole(owner.id, userId);
    if (role === 'owner' || role === 'admin') return true;
    if (!role) return false;
    const team = await this.ctx.prisma.team.findFirst({
      where: { orgId: owner.id, canCreateOrgRepo: true, members: { some: { userId } } },
      select: { id: true },
    });
    return Boolean(team);
  }
}
