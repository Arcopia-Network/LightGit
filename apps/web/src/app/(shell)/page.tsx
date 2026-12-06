import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';
import { Box, Plus } from '@gravity-ui/icons';
import { getMe, getMeta, serverApi } from '@/lib/server';
import { loadMyIssues } from '@/lib/feed';
import type { Activity, Repo } from '@/lib/types';
import { RepoCard } from '@/components/repo/repo-card';
import { ActivityFeed } from '@/components/profile/activity-feed';
import { MyIssues } from '@/components/issues/my-issues';
import { Empty } from '@/components/ui/empty';
import { UserAvatar } from '@/components/ui/user-avatar';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('dashboard'))('title') };
}

export default async function HomePage() {
  const [t, tc, me, meta] = await Promise.all([getTranslations('dashboard'), getTranslations('common'), getMe(), getMeta()]);

  // Signed out: a short landing page pointing at explore and sign in
  if (!me) {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col items-center gap-4 px-4 py-20 text-center" data-testid="landing">
        <h1 className="text-3xl font-semibold">{meta.appName}</h1>
        <p className="max-w-xl text-muted">{tc('appTagline')}</p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <NextLink href="/explore" className="button button--primary button--sm">
            {tc('explore')}
          </NextLink>
          <NextLink href="/login" className="button button--secondary button--sm">
            {tc('signIn')}
          </NextLink>
          {meta.allowRegistration ? (
            <NextLink href="/register" className="button button--ghost button--sm">
              {tc('signUp')}
            </NextLink>
          ) : null}
        </div>
      </div>
    );
  }

  const api = await serverApi();
  const [repos, feed, issues, reviews] = await Promise.all([
    api.page<Repo>('/user/repos', { limit: 6, sort: 'updated', order: 'desc' }),
    api.page<Activity>('/user/feed', { limit: 20 }),
    loadMyIssues('issues', { filter: 'assigned', state: 'open', page: 1 }),
    loadMyIssues('pulls', { filter: 'review_requested', state: 'open', page: 1 }),
  ]);

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-6" data-testid="dashboard">
      <h1 className="mb-6 text-2xl font-semibold">{t('welcome', { name: me.user.fullName || me.user.username })}</h1>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-6">
          <section>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-lg font-semibold">{t('yourRepos')}</h2>
              <NextLink href="/explore" className="text-sm text-accent hover:underline">
                {t('findRepo')}
              </NextLink>
            </div>
            {repos.data.length ? (
              <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
                {repos.data.map((r) => (
                  <RepoCard key={r.id} repo={r} />
                ))}
              </div>
            ) : (
              <Empty icon={<Box />} title={t('noRepos')}>
                <NextLink href="/new" className="button button--primary button--sm">
                  <Plus className="size-4" />
                  {t('createFirst')}
                </NextLink>
              </Empty>
            )}
          </section>
          <section>
            <h2 className="mb-3 text-lg font-semibold">{t('feed')}</h2>
            {feed.data.length ? <ActivityFeed items={feed.data} /> : <Empty title={t('feedEmpty')} />}
          </section>
        </div>
        <aside className="flex min-w-0 flex-col gap-6">
          <section className="rounded-2xl border border-separator bg-surface p-4">
            <h2 className="mb-3 font-semibold">{t('assignedIssues')}</h2>
            <MyIssues type="issues" initial={issues} filter="assigned" state="open" open={issues.openCount} closed={issues.closedCount} />
          </section>
          <section className="rounded-2xl border border-separator bg-surface p-4">
            <h2 className="mb-3 font-semibold">{t('reviewRequests')}</h2>
            <MyIssues type="pulls" initial={reviews} filter="review_requested" state="open" open={reviews.openCount} closed={reviews.closedCount} />
          </section>
          {me.orgs.length ? (
            <section className="rounded-2xl border border-separator bg-surface p-4">
              <h2 className="mb-3 font-semibold">{tc('organizations')}</h2>
              <ul className="flex flex-col gap-2">
                {me.orgs.map((o) => (
                  <li key={o.id} className="flex items-center gap-2">
                    <UserAvatar user={o} px={24} />
                    <NextLink href={`/${o.username}`} className="truncate text-sm hover:text-accent">
                      {o.username}
                    </NextLink>
                    <span className="ml-auto text-xs text-muted">{o.role}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </aside>
      </div>
    </div>
  );
}
