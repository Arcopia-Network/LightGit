import type { Metadata } from 'next';
import NextLink from 'next/link';
import { getTranslations } from 'next-intl/server';
import { Plus, Tag, Flag } from '@gravity-ui/icons';
import { apiRepoPath, loadRepo } from '@/lib/repo';
import { serverApi, getMe } from '@/lib/server';
import type { Page } from '@/lib/types';
import { IssueList, type IssueRow } from '@/components/issues/issue-list';
import { Pager } from '@/components/ui/pager';

type Params = Promise<{ owner: string; repo: string }>;
type Search = Promise<{ state?: string; q?: string; page?: string; labels?: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { owner, repo } = await params;
  return { title: `${(await getTranslations('issues'))('title')} · ${owner}/${repo}` };
}

export default async function IssuesPage({ params, searchParams }: { params: Params; searchParams: Search }) {
  const { owner, repo: name } = await params;
  const sp = await searchParams;
  const t = await getTranslations('issues');
  await loadRepo(owner, name);
  const me = await getMe();
  const state = sp.state === 'closed' ? 'closed' : 'open';
  const page = Math.max(1, Number(sp.page ?? 1) || 1);
  const res = await (await serverApi()).get<Page<IssueRow> & { openCount: number; closedCount: number }>(`${apiRepoPath(owner, name)}/issues`, { state, q: sp.q ?? '', page, limit: 25, labels: sp.labels });
  return (
    <>
      <IssueList
        owner={owner}
        repo={name}
        kind="issues"
        rows={res.data}
        openCount={res.openCount}
        closedCount={res.closedCount}
        state={state}
        q={sp.q ?? ''}
        actions={
          <>
            <NextLink href={`/${owner}/${name}/labels`} className="button button--secondary button--sm">
              <Tag className="size-4" />
              {t('labels')}
            </NextLink>
            <NextLink href={`/${owner}/${name}/milestones`} className="button button--secondary button--sm">
              <Flag className="size-4" />
              {t('milestones')}
            </NextLink>
            {me ? (
              <NextLink href={`/${owner}/${name}/issues/new`} className="button button--primary button--sm" data-testid="new-issue">
                <Plus className="size-4" />
                {t('newIssue')}
              </NextLink>
            ) : null}
          </>
        }
      />
      <Pager page={page} total={res.total} limit={25} />
    </>
  );
}
