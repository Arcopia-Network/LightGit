import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { getMe } from '@/lib/server';
import { canManageOrg, loadOrg, loadOrgMembers, loadOrgTeams } from '@/lib/org';
import { OrgSettings } from '@/components/orgs/org-settings';

export async function generateMetadata({ params }: { params: Promise<{ org: string }> }): Promise<Metadata> {
  const { org } = await params;
  return { title: `${org} · ${(await getTranslations('orgs'))('settings')}` };
}

export default async function OrgSettingsPage({ params }: { params: Promise<{ org: string }> }) {
  const { org } = await params;
  const me = await getMe();
  // Organization settings are only reachable for members who can manage it
  const owner = await loadOrg(org).catch(() => null);
  if (!owner || !canManageOrg(owner.viewerRole, me?.user.isAdmin)) notFound();
  const [members, teams, t] = await Promise.all([loadOrgMembers(org), loadOrgTeams(org), getTranslations('orgs')]);
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6" data-testid="org-settings">
      <h1 className="mb-6 text-2xl font-semibold">
        {t('settings')} · {owner.username}
      </h1>
      <OrgSettings org={owner.username} profile={owner} members={members} teams={teams} isOwner={owner.viewerRole === 'owner' || Boolean(me?.user.isAdmin)} />
    </div>
  );
}
