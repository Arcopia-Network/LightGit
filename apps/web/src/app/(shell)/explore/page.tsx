import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';
import { Box, Persons, OfficeBadge } from '@gravity-ui/icons';
import { serverApi } from '@/lib/server';
import type { Profile, Repo } from '@/lib/types';
import { RepoCard } from '@/components/repo/repo-card';
import { Empty } from '@/components/ui/empty';
import { Pager } from '@/components/ui/pager';
import { UserAvatar } from '@/components/ui/user-avatar';

const SORTS = { stars: 'sortStars', updated: 'sortUpdated', created: 'sortNewest', name: 'sortName' } as const;
type Sort = keyof typeof SORTS;

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('explore'))('title') };
}

export default async function ExplorePage({ searchParams }: { searchParams: Promise<{ q?: string; sort?: string; topic?: string; tab?: string; page?: string }> }) {
  const sp = await searchParams;
  const [t, tc] = await Promise.all([getTranslations('explore'), getTranslations('common')]);
  const api = await serverApi();
  const page = Math.max(1, Number(sp.page ?? 1) || 1);
  const sort: Sort = (Object.keys(SORTS) as Sort[]).includes((sp.sort ?? 'updated') as Sort) ? ((sp.sort ?? 'updated') as Sort) : 'updated';
  const tab = sp.tab === 'users' || sp.tab === 'organizations' ? sp.tab : 'repositories';
  const searchPlaceholder = tab === 'users' ? t('searchUsers') : tab === 'organizations' ? t('searchOrgs') : t('searchRepos');

  const repos = tab === 'repositories' ? await api.page<Repo>('/repos', { page, limit: 20, sort: sort === 'stars' ? 'stars' : sort === 'created' ? 'created' : sort === 'name' ? 'name' : 'updated', q: sp.q, topic: sp.topic }) : null;
  const people = tab === 'repositories' ? null : await api.page<Profile>('/search', { type: tab === 'users' ? 'users' : 'orgs', q: sp.q ?? '', page, limit: 20 });

  const tabHref = (next: string) => `/explore?tab=${next}${sp.q ? `&q=${encodeURIComponent(sp.q)}` : ''}`;
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-4 py-6" data-testid="explore-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">{t('title')}</h1>
        <form action="/explore" className="flex items-center gap-2">
          <input type="hidden" name="tab" value={tab} />
          <input
            name="q"
            defaultValue={sp.q ?? ''}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            className="h-9 w-64 rounded-xl border border-separator bg-surface px-3 text-sm outline-none focus:border-accent"
            data-testid="explore-search"
          />
          <button type="submit" className="button button--primary button--sm">
            {tc('search')}
          </button>
        </form>
      </div>
      <nav className="flex flex-wrap gap-1 border-b border-separator" aria-label={t('title')}>
        {(['repositories', 'users', 'organizations'] as const).map((x) => (
          <NextLink key={x} href={tabHref(x)} aria-current={tab === x ? 'page' : undefined} data-testid={`explore-tab-${x}`} className={`-mb-px border-b-2 px-3 py-2 text-sm ${tab === x ? 'border-accent font-semibold' : 'border-transparent text-muted hover:text-foreground'}`}>
            {t(x)}
          </NextLink>
        ))}
        {tab === 'repositories' ? (
          <div className="ml-auto flex items-center gap-1 pb-1">
            {(Object.keys(SORTS) as Sort[]).map((s) => (
              <NextLink key={s} href={`/explore?sort=${s}${sp.q ? `&q=${encodeURIComponent(sp.q)}` : ''}${sp.topic ? `&topic=${encodeURIComponent(sp.topic)}` : ''}`} aria-current={sort === s ? 'true' : undefined} className={`rounded-lg px-2 py-1 text-xs ${sort === s ? 'bg-default font-semibold' : 'text-muted hover:text-foreground'}`}>
                {t(SORTS[s])}
              </NextLink>
            ))}
          </div>
        ) : null}
      </nav>
      {repos ? (
        repos.data.length ? (
          <>
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {repos.data.map((r) => (
                <RepoCard key={r.id} repo={r} />
              ))}
            </div>
            <Pager page={repos.page} total={repos.total} limit={repos.limit} />
          </>
        ) : (
          <Empty icon={<Box />} title={t('noRepos')} />
        )
      ) : people && people.data.length ? (
        <>
          <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {people.data.map((p) => (
              <li key={p.id} className="flex items-center gap-3 rounded-xl border border-separator bg-surface px-3 py-2" data-testid="explore-person">
                <UserAvatar user={p} px={36} />
                <div className="min-w-0">
                  <NextLink href={`/${p.username}`} className="block truncate font-semibold hover:text-accent">
                    {p.username}
                  </NextLink>
                  {p.fullName ? <span className="block truncate text-xs text-muted">{p.fullName}</span> : null}
                </div>
              </li>
            ))}
          </ul>
          <Pager page={people.page} total={people.total} limit={people.limit} />
        </>
      ) : (
        <Empty icon={tab === 'users' ? <Persons /> : <OfficeBadge />} title={t('noUsers')} />
      )}
    </div>
  );
}
