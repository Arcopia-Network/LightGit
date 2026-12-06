import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';
import { serverApi } from '@/lib/server';
import type { Repo } from '@/lib/types';
import { Pager } from '@/components/ui/pager';
import { RelativeTime } from '@/components/ui/time';
import { formatBytes } from '@/lib/format';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('admin'))('repositories') };
}

export default async function AdminReposPage({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  const sp = await searchParams;
  const page = Math.max(1, Number(sp.page ?? 1) || 1);
  const list = await (await serverApi()).page<Repo>('/admin/repos', { q: sp.q, page, limit: 30 });
  const [t, tc] = await Promise.all([getTranslations('admin'), getTranslations('common')]);
  return (
    <div className="flex flex-col gap-4" data-testid="admin-repos">
      <form action="/admin/repositories" className="flex items-center gap-2">
        <input
          name="q"
          defaultValue={sp.q ?? ''}
          placeholder={t('search')}
          aria-label={t('search')}
          className="h-9 w-64 rounded-xl border border-separator bg-surface px-3 text-sm outline-none focus:border-accent"
        />
        <button type="submit" className="button button--secondary button--sm">
          {tc('search')}
        </button>
      </form>
      <ul className="divide-y divide-separator rounded-xl border border-separator bg-surface" data-testid="admin-repo-rows">
        {list.data.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
            <NextLink href={`/${r.fullName}`} className="min-w-0 flex-1 truncate font-semibold hover:text-accent">
              {r.fullName}
            </NextLink>
            {r.isPrivate ? <span className="rounded-full bg-default px-2 py-0.5 text-xs">{tc('private')}</span> : null}
            {r.isArchived ? <span className="rounded-full bg-warning/10 px-2 py-0.5 text-xs text-warning">{t('archived')}</span> : null}
            <span className="text-xs text-muted">{formatBytes(r.sizeBytes)}</span>
            <span className="text-xs text-muted">
              <RelativeTime date={r.updatedAt} />
            </span>
          </li>
        ))}
      </ul>
      <Pager page={list.page} total={list.total} limit={list.limit} />
    </div>
  );
}
