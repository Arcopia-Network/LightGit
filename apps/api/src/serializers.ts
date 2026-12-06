/** Serialization of database entities → API DTOs */
import type { AccessToken, GpgKey, Repository, SshKey, User } from '@lightgit/db';
import { parseCsv } from '@lightgit/shared';
import type { AppConfig } from '@lightgit/config';

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

export function avatarFor(user: Pick<User, 'avatarUrl' | 'username'>): string {
  if (user.avatarUrl) return user.avatarUrl;
  return `/api/v1/avatars/${encodeURIComponent(user.username)}`;
}

export function serializeUserPublic(user: User) {
  return {
    id: user.id,
    type: user.type as 'user' | 'org',
    username: user.username,
    fullName: user.fullName,
    avatarUrl: avatarFor(user),
    bio: user.bio,
    website: user.website,
    location: user.location,
    company: user.company,
    isAdmin: user.isAdmin,
    visibility: user.visibility as 'public' | 'limited' | 'private',
    numRepos: user.numRepos,
    numFollowers: user.numFollowers,
    numFollowing: user.numFollowing,
    createdAt: user.createdAt.toISOString(),
  };
}

export function serializeUserPrivate(user: User) {
  return {
    ...serializeUserPublic(user),
    email: user.email,
    emailVerified: user.emailVerified,
    emailNotifications: user.emailNotifications,
    twoFactorEnabled: user.twoFactorEnabled,
    isActive: user.isActive,
    isRestricted: user.isRestricted,
    lastLoginAt: iso(user.lastLoginAt),
  };
}

export function serializeUserBrief(user: Pick<User, 'id' | 'username' | 'avatarUrl' | 'email' | 'fullName' | 'type'>) {
  return {
    id: user.id,
    username: user.username,
    fullName: user.fullName,
    avatarUrl: avatarFor(user),
    type: user.type as 'user' | 'org',
  };
}

export function serializeToken(t: AccessToken) {
  return {
    id: t.id,
    name: t.name,
    scopes: parseCsv(t.scopes),
    tokenLast8: t.tokenLast8,
    expiresAt: iso(t.expiresAt),
    lastUsedAt: iso(t.lastUsedAt),
    createdAt: t.createdAt.toISOString(),
  };
}

export function serializeSshKey(k: SshKey) {
  return {
    id: k.id,
    title: k.title,
    fingerprint: k.fingerprint,
    keyType: k.keyType,
    bits: k.bits,
    content: k.content,
    lastUsedAt: iso(k.lastUsedAt),
    createdAt: k.createdAt.toISOString(),
  };
}

export function serializeGpgKey(k: GpgKey) {
  return {
    id: k.id,
    keyId: k.keyId,
    fingerprint: k.fingerprint,
    emails: parseCsv(k.emails),
    canSign: k.canSign,
    verified: k.verified,
    expiresAt: iso(k.expiresAt),
    createdAt: k.createdAt.toISOString(),
  };
}

export function cloneUrls(config: AppConfig, ownerName: string, repoName: string, wiki = false) {
  const suffix = wiki ? '.wiki.git' : '.git';
  const http = `${config.server.base_url}/${ownerName}/${repoName}${suffix}`;
  const { user, domain, public_port: port } = config.ssh;
  const ssh =
    port === 22
      ? `${user}@${domain}:${ownerName}/${repoName}${suffix}`
      : `ssh://${user}@${domain}:${port}/${ownerName}/${repoName}${suffix}`;
  return { http, ssh };
}

export function serializeRepo(
  config: AppConfig,
  repo: Repository & { owner: User },
  permission?: string,
) {
  const urls = cloneUrls(config, repo.owner.username, repo.name);
  return {
    id: repo.id,
    owner: {
      id: repo.owner.id,
      username: repo.owner.username,
      avatarUrl: avatarFor(repo.owner),
      type: repo.owner.type as 'user' | 'org',
    },
    name: repo.name,
    fullName: `${repo.owner.username}/${repo.name}`,
    description: repo.description,
    website: repo.website,
    topics: parseCsv(repo.topics),
    isPrivate: repo.isPrivate,
    isArchived: repo.isArchived,
    isTemplate: repo.isTemplate,
    isEmpty: repo.isEmpty,
    isFork: repo.isFork,
    isMirror: repo.isMirror,
    forkFromId: repo.forkFromId,
    defaultBranch: repo.defaultBranch,
    enabledUnits: parseCsv(repo.enabledUnits),
    allowMerge: repo.allowMerge,
    allowSquash: repo.allowSquash,
    allowRebase: repo.allowRebase,
    deleteBranchOnMerge: repo.deleteBranchOnMerge,
    sizeBytes: Number(repo.sizeBytes),
    numStars: repo.numStars,
    numForks: repo.numForks,
    numWatches: repo.numWatches,
    numIssues: repo.numIssues - repo.numClosedIssues,
    numPulls: repo.numPulls - repo.numClosedPulls,
    numReleases: repo.numReleases,
    cloneUrlHttp: urls.http,
    cloneUrlSsh: urls.ssh,
    ...(permission ? { permission } : {}),
    lastPushedAt: iso(repo.lastPushedAt),
    createdAt: repo.createdAt.toISOString(),
    updatedAt: repo.updatedAt.toISOString(),
  };
}
