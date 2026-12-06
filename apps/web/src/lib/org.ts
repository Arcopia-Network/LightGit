import 'server-only';
import type { OrgMember, Profile, Team } from '@/lib/types';
import { serverApi } from '@/lib/server';

/** Organization profile with the viewer's role, or 404 when it is not an org */
export async function loadOrg(org: string): Promise<Profile & { viewerRole: string | null }> {
  const p = await (await serverApi()).get<Profile>(`/users/${encodeURIComponent(org)}`);
  if (p.type !== 'org') throw new Error('not an organization');
  return p as Profile & { viewerRole: string | null };
}

export function canManageOrg(role: string | null | undefined, isAdmin?: boolean): boolean {
  return Boolean(isAdmin) || role === 'owner' || role === 'admin';
}

export async function loadOrgMembers(org: string): Promise<OrgMember[]> {
  return (await (await serverApi()).get<{ data: OrgMember[] }>(`/orgs/${encodeURIComponent(org)}/members`, { limit: 100 })).data;
}

export async function loadOrgTeams(org: string): Promise<Team[]> {
  return (await serverApi()).get<Team[]>(`/orgs/${encodeURIComponent(org)}/teams`);
}
