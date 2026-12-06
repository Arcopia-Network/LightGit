import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';
import { Magnifier } from '@gravity-ui/icons';
import { serverApi } from '@/lib/server';
import type { CodeHit, Profile, Repo } from '@/lib/types';
import { RepoCard } from '@/components/repo/repo-card';
import { Empty } from '@/components/ui/empty';
import { Pager } from '@/components/ui/pager';
import { UserAvatar } from '@/components/ui/user-avatar';
import { RelativeTime } from '@/components/ui/time';

type SearchIssue = { id: string; number: number; title: string; state: string; isPull: boolean; numComments: number; author: Profile | null; repo: { owner: string; name: string; fullName: string }; updatedAt: string };

const TYPES = ['repositories', 'code', 'issues', 'pulls', 'users', 'orgs'] as const;
type SearchType = (typeof TYPES)[number];

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('search'))('title') };
}

export default async function SearchPage({ searchParams }: { searchParams: Promise<{ q?: string; type?: string; page?: string; language?: string; state?: string }> }) {
  const sp = await searchParams;
  const [t, tc] = await Promise.all([getTranslations('search'), getTranslations('common')]);
  const q = (sp.q ?? '').trim();
  const type: SearchType = (TYPES as readonly string[]).includes(sp.type ?? '') ? (sp.type as SearchType) : 'repositories';
  const page = Math.max(1, Number(sp.page ?? 1) || 1);

  if (q.length < 2) {
    return (
      <div className="mx-auto w-full max-w-4xl px-4 py-10">
        <h1 className="mb-4 text-2xl font-semibold">{t('title')}</h1>
        <Empty icon={<Magnifier />} title={t('tooShort')} description={<SearchBox q={q} placeholder={t('placeholder')} action={tc('search')} />} />
      </div>
    );
  }

  const api = await serverApi();
  const totals = new Map<SearchType, number>();
  // One request for the selected tab, plus lightweight counts for the others
  const [main, ...counts] = await Promise.all([
    api.page<unknown>('/search', { type, q, page, limit: 20, language: sp.language, state: sp.state }),
    ...TYPES.filter((x) => x !== type).map((x) => api.page<unknown>('/search', { type: x, q, limit: 1 })),
  ]);
  totals.set(type, main.total);
  TYPES.filter((x) => x !== type).forEach((x, i) => totals.set(x, counts[i]?.total ?? 0));

  const href = (next: SearchType) => `/search?q=${encodeURIComponent(q)}&type=${next}${sp.language ? `&language=${encodeURIComponent(sp.language)}` : ''}`;

  let results: React.ReactNode = null;
  if (type === 'repositories') {
    const rows = main.data as Repo[];
    results = rows.length ? (
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        {rows.map((r) => (
          <RepoCard key={r.id} repo={r} />
        ))}
      </div>
    ) : (
      <Empty icon={<Magnifier />} title={t('results', { count: 0 })} />
    );
  } else if (type === 'code') {
    const rows = main.data as CodeHit[];
    results = rows.length ? (
      <ul className="flex flex-col gap-3">
        {rows.map((hit) => (
          <li key={`${hit.repo.fullName}:${hit.path}`} className="overflow-hidden rounded-xl border border-separator bg-surface" data-testid="code-hit">
            <div className="flex flex-wrap items-center gap-2 border-b border-separator px-3 py-2 text-sm">
              <NextLink href={`/${hit.repo.fullName}`} className="font-semibold text-accent hover:underline">
                {hit.repo.fullName}
              </NextLink>
              <NextLink href={`/${hit.repo.fullName}/src/${hit.path.split('/').map(encodeURIComponent).join('/')}`} className="truncate font-mono text-xs text-muted hover:text-foreground">
                {hit.path}
              </NextLink>
              <span className="ml-auto text-xs text-muted">{t('matches', { count: hit.totalMatches })}</span>
            </div>
            <ol className="divide-y divide-separator font-mono text-xs">
              {hit.matches.map((m) => (
                <li key={m.line}>
                  <NextLink href={`/${hit.repo.fullName}/src/${hit.path.split('/').map(encodeURIComponent).join('/')}#L${m.line}`} className="flex gap-3 px-3 py-1 hover:bg-default/50">
                    <span className="w-10 shrink-0 text-right text-muted">{m.line}</span>
                    <code className="min-w-0 overflow-hidden text-ellipsis whitespace-pre">{m.text}</code>
                  </NextLink>
                </li>
              ))}
            </ol>
          </li>
        ))}
      </ul>
    ) : (
      <Empty icon={<Magnifier />} title={t('results', { count: 0 })} />
    );
  } else if (type === 'issues' || type === 'pulls') {
    const rows = main.data as SearchIssue[];
    results = rows.length ? (
      <ul className="divide-y divide-separator rounded-xl border border-separator bg-surface" data-testid="search-issues">
        {rows.map((i) => (
          <li key={i.id} className="flex items-start gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <NextLink href={`/${i.repo.fullName}/${i.isPull ? 'pulls' : 'issues'}/${i.number}`} className="font-semibold hover:text-accent">
                {i.title}
              </NextLink>
              <div className="text-xs text-muted">
                {i.repo.fullName} #{i.number} · {i.state} · <RelativeTime date={i.updatedAt} />
              </div>
            </div>
            {i.author ? <UserAvatar user={i.author} px={24} /> : null}
          </li>
        ))}
      </ul>
    ) : (
      <Empty icon={<Magnifier />} title={t('results', { count: 0 })} />
    );
  } else {
    const rows = main.data as Profile[];
    results = rows.length ? (
      <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {rows.map((p) => (
          <li key={p.id} className="flex items-center gap-3 rounded-xl border border-separator bg-surface px-3 py-2">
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
    ) : (
      <Empty icon={<Magnifier />} title={t('results', { count: 0 })} />
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 px-4 py-6" data-testid="search-page">
      <SearchBox q={q} placeholder={t('placeholder')} action={tc('search')} />
      <nav className="flex flex-wrap gap-1 border-b border-separator" aria-label={t('title')}>
        {TYPES.map((x) => (
          <NextLink
            key={x}
            href={href(x)}
            aria-current={type === x ? 'page' : undefined}
            data-testid={`search-tab-${x}`}
            className={`-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm ${type === x ? 'border-accent font-semibold' : 'border-transparent text-muted hover:text-foreground'}`}
          >
            {t(x)}
            <span className="rounded-full bg-default px-1.5 text-xs tabular-nums">{totals.get(x) ?? 0}</span>
          </NextLink>
        ))}
      </nav>
      <p className="text-sm text-muted">{t('results', { count: main.total })}</p>
      {results}
      <Pager page={main.page} total={main.total} limit={main.limit} />
    </div>
  );
}

function SearchBox({ q, placeholder, action }: { q: string; placeholder: string; action: string }) {
  return (
    <form action="/search" className="flex items-center gap-2">
      <input type="hidden" name="type" value="repositories" />
      <input
        name="q"
        defaultValue={q}
        autoFocus
        placeholder={placeholder}
        aria-label={placeholder}
        className="h-10 w-full max-w-xl rounded-xl border border-separator bg-surface px-3 text-sm outline-none focus:border-accent"
        data-testid="search-input"
      />
      <button type="submit" className="button button--primary button--sm">
        {action}
      </button>
    </form>
  );
}
