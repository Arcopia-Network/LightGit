import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';
import { Box, Persons, Star } from '@gravity-ui/icons';
import { getMe, serverApi } from '@/lib/server';
import { loadProfile } from '@/lib/profile';
import type { Activity, Heatmap, OrgMember, Profile, Repo, Team } from '@/lib/types';
import { ProfileHeader } from '@/components/profile/profile-header';
import { RepoCard } from '@/components/repo/repo-card';
import { ContributionGraph } from '@/components/ui/contribution-graph';
import { ActivityFeed } from '@/components/profile/activity-feed';
import { Empty } from '@/components/ui/empty';
import { Pager } from '@/components/ui/pager';
import { RelativeTime } from '@/components/ui/time';
import { UserAvatar } from '@/components/ui/user-avatar';

const TABS = ['repositories', 'activity', 'stars', 'members', 'teams', 'followers', 'following'] as const;
type Tab = (typeof TABS)[number];

export async function generateMetadata({ params }: { params: Promise<{ owner: string }> }): Promise<Metadata> {
  const { owner } = await params;
  try {
    const p = await loadProfile(owner);
    return { title: `${p.fullName || p.username} (@${p.username})`, description: p.bio || undefined };
  } catch {
    return { title: (await getTranslations('user'))('profile') };
  }
}

const PERMISSION_LABEL: Record<string, 'permRead' | 'permWrite' | 'permAdmin' | 'permOwner'> = { read: 'permRead', write: 'permWrite', admin: 'permAdmin', owner: 'permOwner' };

export default async function ProfilePage({ params, searchParams }: { params: Promise<{ owner: string }>; searchParams: Promise<{ tab?: string; page?: string; topic?: string }> }) {
  const [{ owner }, sp] = await Promise.all([params, searchParams]);
  const profile = await loadProfile(owner);
  const [t, tc, me] = await Promise.all([getTranslations('user'), getTranslations('common'), getMe()]);
  const api = await serverApi();
  const tab: Tab = (TABS as readonly string[]).includes(sp.tab ?? '') ? (sp.tab as Tab) : 'repositories';
  const page = Math.max(1, Number(sp.page ?? 1) || 1);
  const canEdit = me?.user.id === profile.id;
  const isOrg = profile.type === 'org';

  const href = (next: Tab) => `/${encodeURIComponent(owner)}?tab=${next}`;
  const tabs = (isOrg ? (['repositories', 'activity', 'members', 'teams'] as Tab[]) : (['repositories', 'activity', 'stars', 'followers', 'following'] as Tab[])).filter(
    (x) => x !== 'members' || profile.orgMembersVisible || Boolean(profile.viewerRole) || Boolean(me?.user.isAdmin),
  );

  let body: React.ReactNode = null;
  if (tab === 'repositories') {
    const repos = await api.page<Repo>(`/users/${encodeURIComponent(owner)}/repos`, { page, limit: 12, sort: 'updated', order: 'desc' });
    body = (
      <>
        {repos.data.length ? (
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {repos.data.map((r) => (
              <RepoCard key={r.id} repo={r} />
            ))}
          </div>
        ) : (
          <Empty icon={<Box />} title={t('noRepos')} />
        )}
        <Pager page={repos.page} total={repos.total} limit={repos.limit} />
      </>
    );
  } else if (tab === 'activity') {
    const feed = await api.page<Activity>(`/users/${encodeURIComponent(owner)}/activity`, { page, limit: 30 });
    body = feed.data.length ? (
      <>
        <ActivityFeed items={feed.data} />
        <Pager page={feed.page} total={feed.total} limit={feed.limit} />
      </>
    ) : (
      <Empty title={t('activityEmpty')} />
    );
  } else if (tab === 'stars') {
    const repos = await api.page<Repo>(`/users/${encodeURIComponent(owner)}/starred`, { page, limit: 12 });
    body = repos.data.length ? (
      <>
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {repos.data.map((r) => (
            <RepoCard key={r.id} repo={r} />
          ))}
        </div>
        <Pager page={repos.page} total={repos.total} limit={repos.limit} />
      </>
    ) : (
      <Empty icon={<Star />} title={t('noRepos')} />
    );
  } else if (tab === 'members') {
    const members = await api.page<OrgMember>(`/orgs/${encodeURIComponent(owner)}/members`, { page, limit: 30 });
    body = members.data.length ? (
      <>
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3" data-testid="org-members">
          {members.data.map((m) => (
            <li key={m.id} className="flex items-center gap-2 rounded-xl border border-separator bg-surface px-3 py-2">
              <UserAvatar user={m} px={32} />
              <div className="min-w-0">
                <NextLink href={`/${m.username}`} className="block truncate font-semibold hover:text-accent">
                  {m.fullName || m.username}
                </NextLink>
                <span className="text-xs text-muted">{m.role}</span>
              </div>
            </li>
          ))}
        </ul>
        <Pager page={members.page} total={members.total} limit={members.limit} />
      </>
    ) : (
      <Empty icon={<Persons />} title={t('members')} />
    );
  } else if (tab === 'teams') {
    const teams = await api.get<Team[]>(`/orgs/${encodeURIComponent(owner)}/teams`);
    body = teams.length ? (
      <ul className="flex flex-col gap-2" data-testid="org-teams">
        {teams.map((team) => (
          <li key={team.id} className="rounded-xl border border-separator bg-surface px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">{team.name}</span>
              <span className="rounded-full bg-default px-2 py-0.5 text-xs">{PERMISSION_LABEL[team.permission] ?? team.permission}</span>
              {team.includesAllRepos ? <span className="rounded-full bg-accent/10 px-2 py-0.5 text-xs text-accent">{tc('allRepos')}</span> : null}
            </div>
            {team.description ? <p className="mt-1 text-sm text-muted">{team.description}</p> : null}
            <p className="mt-1 text-xs text-muted">
              {t('membersCount', { count: team.numMembers })} · {team.numRepos} {tc('tabRepositories').toLowerCase()}
            </p>
          </li>
        ))}
      </ul>
    ) : (
      <Empty title={t('teams')} />
    );
  } else if (tab === 'followers' || tab === 'following') {
    const list = await api.page<Profile>(`/users/${encodeURIComponent(owner)}/${tab}`, { page, limit: 30 });
    body = list.data.length ? (
      <>
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {list.data.map((u) => (
            <li key={u.id} className="flex items-center gap-2 rounded-xl border border-separator bg-surface px-3 py-2">
              <UserAvatar user={u} px={32} />
              <NextLink href={`/${u.username}`} className="min-w-0 truncate font-semibold hover:text-accent">
                {u.username}
              </NextLink>
            </li>
          ))}
        </ul>
        <Pager page={list.page} total={list.total} limit={list.limit} />
      </>
    ) : (
      <Empty icon={<Persons />} title={tab === 'followers' ? t('followers', { count: 0 }) : t('following')} />
    );
  }

  // Contributions are shown on the overview next to the activity of a user profile
  let heatmap: Heatmap | null = null;
  if (!isOrg && tab === 'repositories') {
    heatmap = await api.get<Heatmap>(`/users/${encodeURIComponent(owner)}/heatmap`);
  }

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6" data-testid="profile-page">
      <ProfileHeader profile={profile} canEdit={Boolean(canEdit)} />
      {heatmap ? (
        <section className="rounded-2xl border border-separator bg-surface p-4">
          <ContributionGraph data={heatmap} />
        </section>
      ) : null}
      <nav className="flex gap-1 overflow-x-auto border-b border-separator" aria-label={t('profile')}>
        {tabs.map((x) => (
          <NextLink
            key={x}
            href={href(x)}
            data-testid={`profile-tab-${x}`}
            aria-current={x === tab ? 'page' : undefined}
            className={`-mb-px border-b-2 px-3 py-2 text-sm ${x === tab ? 'border-accent font-semibold' : 'border-transparent text-muted hover:text-foreground'}`}
          >
            {x === 'repositories' ? t('repositories') : x === 'stars' ? t('stars') : x === 'activity' ? t('activity') : x === 'followers' ? t('followers', { count: profile.numFollowers }) : x === 'following' ? t('followingTab') : x === 'members' ? t('members') : t('teams')}
          </NextLink>
        ))}
      </nav>
      <div className="min-h-40">{body}</div>
      {canEdit && isOrg ? (
        <div className="text-sm text-muted">
          <RelativeTime date={profile.createdAt} /> · <NextLink href={`/orgs/${owner}/settings`} className="text-accent hover:underline" data-testid="org-settings-link">
            {tc('settings')}
          </NextLink>
        </div>
      ) : null}
    </div>
  );
}
