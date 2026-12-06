import type { Metadata } from 'next';
import NextLink from 'next/link';
import { getTranslations } from 'next-intl/server';
import { Plus } from '@gravity-ui/icons';
import { apiRepoPath, loadRepo } from '@/lib/repo';
import { serverApi, getMe } from '@/lib/server';
import type { Issue, Page } from '@/lib/types';
import { IssueList, type IssueRow } from '@/components/issues/issue-list';
import { Pager } from '@/components/ui/pager';

type Params = Promise<{ owner: string; repo: string }>;
type Search = Promise<{ state?: string; q?: string; page?: string }>;
type PullRow = Issue & { state: string; isDraft: boolean; head: string; base: string; reviewState: string };

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { owner, repo } = await params;
  return { title: `${(await getTranslations('pulls'))('title')} · ${owner}/${repo}` };
}

export default async function PullsPage({ params, searchParams }: { params: Params; searchParams: Search }) {
  const { owner, repo: name } = await params;
  const sp = await searchParams;
  const t = await getTranslations('pulls');
  const repo = await loadRepo(owner, name);
  const me = await getMe();
  const state = sp.state === 'closed' ? 'closed' : 'open';
  const page = Math.max(1, Number(sp.page ?? 1) || 1);
  const res = await (await serverApi()).get<Page<PullRow> & { openCount: number; closedCount: number }>(`${apiRepoPath(owner, name)}/pulls`, { state, q: sp.q || undefined, page, limit: 25 });
  const rows: IssueRow[] = res.data.map((p) => ({ ...p, isPull: true, pull: { state: p.state, isDraft: p.isDraft, reviewState: p.reviewState, head: p.head, base: p.base } }));
  return (
    <>
      <IssueList
        owner={owner}
        repo={name}
        kind="pulls"
        rows={rows}
        openCount={res.openCount}
        closedCount={res.closedCount}
        state={state}
        q={sp.q ?? ''}
        actions={
          me && !repo.isEmpty ? (
            <NextLink href={`/${owner}/${name}/compare`} className="button button--primary button--sm" data-testid="new-pull">
              <Plus className="size-4" />
              {t('newPull')}
            </NextLink>
          ) : null
        }
      />
      <Pager page={page} total={res.total} limit={25} />
    </>
  );
}
