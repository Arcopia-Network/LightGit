import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';
import { getMe } from '@/lib/server';
import { loadMyIssues, MY_FILTERS, type MyFilter } from '@/lib/feed';
import { MyIssues } from '@/components/issues/my-issues';
import { Empty } from '@/components/ui/empty';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('nav'))('issues') };
}

export default async function IssuesDashboard({ searchParams }: { searchParams: Promise<{ filter?: string; state?: string; page?: string }> }) {
  const sp = await searchParams;
  const [t, tc, me] = await Promise.all([getTranslations('issues'), getTranslations('common'), getMe()]);
  if (!me) {
    return (
      <Empty title={t('title')}>
        <NextLink href="/login?next=/issues" className="button button--primary button--sm">
          {tc('signIn')}
        </NextLink>
      </Empty>
    );
  }
  const filter: MyFilter = (MY_FILTERS as readonly string[]).includes(sp.filter ?? '') ? (sp.filter as MyFilter) : 'created';
  const state = sp.state === 'closed' ? 'closed' : 'open';
  const page = Math.max(1, Number(sp.page ?? 1) || 1);
  const list = await loadMyIssues('issues', { filter, state, page });
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6" data-testid="issues-dashboard">
      <h1 className="mb-4 text-2xl font-semibold">{t('title')}</h1>
      <MyIssues type="issues" initial={list} filter={filter} state={state} open={list.openCount} closed={list.closedCount} />
    </div>
  );
}
