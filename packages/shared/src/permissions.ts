import {
  type PermissionLevel,
  type RepoUnit,
  type TokenScope,
  PERMISSION_RANK,
  maxPermission,
  permissionAtLeast,
} from './enums.js';

/** Unified authentication subject */
export type AuthSubject =
  | { kind: 'anonymous' }
  | { kind: 'user'; userId: string; isAdmin: boolean; via: 'cookie' | 'basic' }
  | {
      kind: 'token';
      userId: string;
      isAdmin: boolean;
      tokenId: string;
      scopes: TokenScope[];
    }
  | { kind: 'sshKey'; userId: string; isAdmin: boolean; keyId: string }
  | { kind: 'deployKey'; repoId: string; keyId: string; writable: boolean }
  | { kind: 'runner'; runnerId: string };

export function subjectUserId(s: AuthSubject): string | null {
  return s.kind === 'user' || s.kind === 'token' || s.kind === 'sshKey' ? s.userId : null;
}

export function subjectIsAdmin(s: AuthSubject): boolean {
  return (s.kind === 'user' || s.kind === 'token' || s.kind === 'sshKey') && s.isAdmin;
}

/** Unit → minimum scope required for read/write operations */
const UNIT_SCOPES: Record<RepoUnit, { read: TokenScope[]; write: TokenScope[] }> = {
  code: { read: ['repo:read'], write: ['repo:write'] },
  issues: { read: ['issue:read', 'repo:read'], write: ['issue:write', 'repo:write'] },
  pulls: { read: ['pull:read', 'repo:read'], write: ['pull:write', 'repo:write'] },
  wiki: { read: ['repo:read'], write: ['repo:write'] },
  releases: { read: ['repo:read'], write: ['repo:write'] },
  actions: { read: ['actions:read', 'repo:read'], write: ['actions:write', 'repo:write'] },
  packages: { read: ['package:read'], write: ['package:write'] },
  projects: { read: ['repo:read'], write: ['repo:write'] },
  settings: { read: ['repo:admin'], write: ['repo:admin'] },
};

/**
 * Whether the token scope allows the given unit/level.
 * Always true for non-token subjects (repository permissions decide upstream).
 */
export function scopeAllows(
  subject: AuthSubject,
  unit: RepoUnit,
  level: PermissionLevel,
): boolean {
  if (subject.kind !== 'token') return true;
  const scopes = new Set<string>(subject.scopes);
  if (scopes.has('admin:site')) return true;
  const map = UNIT_SCOPES[unit];
  if (PERMISSION_RANK[level] >= PERMISSION_RANK.admin) {
    return scopes.has('repo:admin');
  }
  if (PERMISSION_RANK[level] >= PERMISSION_RANK.write) {
    return map.write.some((s) => scopes.has(s)) || scopes.has('repo:admin');
  }
  return (
    map.read.some((s) => scopes.has(s)) ||
    map.write.some((s) => scopes.has(s)) ||
    scopes.has('repo:admin')
  );
}

export interface RepoPermissionInput {
  repo: {
    id: string;
    ownerId: string;
    isPrivate: boolean;
    isArchived: boolean;
    isMirror: boolean;
    enabledUnits: RepoUnit[];
  };
  /** Organization owner/admin role */
  orgRole: 'owner' | 'admin' | 'member' | null;
  /** Default permission for organization members (applies only to org repos when the subject is a member) */
  orgDefaultPermission: PermissionLevel;
  /** Permissions granted via teams (already maxed per unit) */
  teamPermissions: Partial<Record<RepoUnit, PermissionLevel>>;
  /** Direct collaborator permission */
  collaboratorPermission: PermissionLevel | null;
}

export interface RepoPermissionResult {
  level: PermissionLevel;
  units: Record<RepoUnit, PermissionLevel>;
}

const NONE_UNITS = (): Record<RepoUnit, PermissionLevel> => ({
  code: 'none',
  issues: 'none',
  pulls: 'none',
  wiki: 'none',
  releases: 'none',
  actions: 'none',
  packages: 'none',
  projects: 'none',
  settings: 'none',
});

const ALL_UNITS = (level: PermissionLevel): Record<RepoUnit, PermissionLevel> => ({
  code: level,
  issues: level,
  pulls: level,
  wiki: level,
  releases: level,
  actions: level,
  packages: level,
  projects: level,
  settings: level,
});

/**
 * Compute the subject's effective permission for each unit of a repository.
 *
 * Rule precedence (highest wins):
 *   site admin → owner
 *   repository owner → owner
 *   org owner/admin → owner/admin
 *   team permission / collaborator permission / org member default permission
 *   anonymous on public repository → read
 * Post-constraints:
 *   - disabled units → none
 *   - archived repository / pull mirror: write downgraded to read
 *   - deploy key: code unit only
 *   - narrowed by token scope
 */
export function computeRepoPermission(
  subject: AuthSubject,
  input: RepoPermissionInput,
): RepoPermissionResult {
  const { repo } = input;

  // Deploy key: applies only to the code unit of its bound repository
  if (subject.kind === 'deployKey') {
    const units = NONE_UNITS();
    if (subject.repoId === repo.id) {
      const lvl: PermissionLevel = subject.writable && !repo.isArchived ? 'write' : 'read';
      units.code = lvl;
      return { level: lvl, units };
    }
    return { level: 'none', units };
  }

  if (subject.kind === 'runner') {
    const units = NONE_UNITS();
    units.code = 'read';
    units.actions = 'write';
    return { level: 'read', units };
  }

  if (subjectIsAdmin(subject)) {
    return finalize(subject, repo, ALL_UNITS('owner'));
  }

  const userId = subjectUserId(subject);
  let base: PermissionLevel = 'none';

  if (userId && repo.ownerId === userId) {
    base = 'owner';
  } else {
    if (input.orgRole === 'owner') base = maxPermission(base, 'owner');
    else if (input.orgRole === 'admin') base = maxPermission(base, 'admin');
    else if (input.orgRole === 'member') base = maxPermission(base, input.orgDefaultPermission);

    if (input.collaboratorPermission) {
      base = maxPermission(base, input.collaboratorPermission);
    }
    if (!repo.isPrivate) {
      base = maxPermission(base, 'read');
    }
  }

  const units = ALL_UNITS(base);
  for (const [unit, lvl] of Object.entries(input.teamPermissions)) {
    if (!lvl) continue;
    const u = unit as RepoUnit;
    units[u] = maxPermission(units[u], lvl);
  }

  return finalize(subject, repo, units);
}

function finalize(
  subject: AuthSubject,
  repo: RepoPermissionInput['repo'],
  units: Record<RepoUnit, PermissionLevel>,
): RepoPermissionResult {
  const enabled = new Set<RepoUnit>(repo.enabledUnits);
  enabled.add('code');
  enabled.add('settings');

  const out = NONE_UNITS();
  let level: PermissionLevel = 'none';

  for (const key of Object.keys(units) as RepoUnit[]) {
    let lvl = units[key];
    if (!enabled.has(key)) {
      out[key] = 'none';
      continue;
    }
    // Archived repos and pull mirrors are read-only; the settings unit is kept (to unarchive / change mirror config)
    const readOnlyRepo = repo.isArchived || repo.isMirror;
    if (readOnlyRepo && key !== 'settings' && PERMISSION_RANK[lvl] > PERMISSION_RANK.read) {
      lvl = 'read';
    }
    if (!scopeAllows(subject, key, lvl)) {
      // Downgrade to the highest level the scope allows
      if (scopeAllows(subject, key, 'write')) lvl = 'write';
      else if (scopeAllows(subject, key, 'read')) lvl = 'read';
      else lvl = 'none';
    }
    out[key] = lvl;
    level = maxPermission(level, lvl);
  }

  return { level, units: out };
}

export function canRead(result: RepoPermissionResult, unit: RepoUnit): boolean {
  return permissionAtLeast(result.units[unit], 'read');
}

export function canWrite(result: RepoPermissionResult, unit: RepoUnit): boolean {
  return permissionAtLeast(result.units[unit], 'write');
}

export function canAdmin(result: RepoPermissionResult): boolean {
  return permissionAtLeast(result.units.settings, 'admin');
}
