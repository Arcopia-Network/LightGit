import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { apiRepoPath, loadRefs, loadRepo, splitRefPath } from '@/lib/repo';
import { serverApi } from '@/lib/server';
import type { Commit, Page } from '@/lib/types';
import { CommitList } from '@/components/repo/commit-list';
import { RefSelector } from '@/components/repo/ref-selector';
import { Pager } from '@/components/ui/pager';
import { Empty } from '@/components/ui/empty';
import { CodeCommit } from '@gravity-ui/icons';

type Params = Promise<{ owner: string; repo: string; path: string[] }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { owner, repo } = await params;
  return { title: `${(await getTranslations('commits'))('title')} · ${owner}/${repo}` };
}

export default async function CommitsPage({ params, searchParams }: { params: Params; searchParams: Promise<{ page?: string }> }) {
  const { owner, repo: name, path } = await params;
  const page = Math.max(1, Number((await searchParams).page ?? 1) || 1);
  const t = await getTranslations('commits');
  const repo = await loadRepo(owner, name);
  if (repo.isEmpty) return <Empty icon={<CodeCommit />} title={t('title')} />;
  const refs = await loadRefs(owner, name);
  const { ref, path: p } = splitRefPath(path, refs, repo.defaultBranch);
  const res = await (await serverApi()).get<Page<Commit>>(`${apiRepoPath(owner, name)}/commits`, { ref, path: p || undefined, page, limit: 30 });
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <RefSelector current={ref} branches={refs.branches} tags={refs.tags} basePath={`/${owner}/${name}/commits`} path={p} />
        <h1 className="text-lg font-semibold">
          {t('title')}
          {p ? <span className="ml-2 font-mono text-sm text-muted">{p}</span> : null}
        </h1>
      </div>
      <CommitList owner={owner} repo={name} commits={res.data} />
      <Pager page={page} total={res.total} limit={30} />
    </div>
  );
}
