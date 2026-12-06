import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { ApiError } from '@/lib/api';
import { apiRepoPath, loadRefs, loadRepo, splitRefPath } from '@/lib/repo';
import { serverApi } from '@/lib/server';
import type { BlameRange } from '@/lib/types';
import { BlameView } from '@/components/code/blame-view';
import { RefSelector } from '@/components/repo/ref-selector';
import NextLink from 'next/link';
import { treeUrl } from '@/lib/paths';

type Params = Promise<{ owner: string; repo: string; path: string[] }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { owner, repo, path } = await params;
  return { title: `Blame ${path.slice(1).join('/')} · ${owner}/${repo}` };
}

export default async function BlamePage({ params }: { params: Params }) {
  const { owner, repo: name, path } = await params;
  const t = await getTranslations('repo');
  const repo = await loadRepo(owner, name);
  const refs = await loadRefs(owner, name);
  const { ref, path: p } = splitRefPath(path, refs, repo.defaultBranch);
  let data: { ref: string; sha: string; path: string; language: string; ranges: BlameRange[] };
  try {
    data = await (await serverApi()).get(`${apiRepoPath(owner, name)}/blame/${p.split('/').map(encodeURIComponent).join('/')}`, { ref });
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  }
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <RefSelector current={ref} branches={refs.branches} tags={refs.tags} basePath={`/${owner}/${name}/blame`} path={p} />
        <h1 className="font-mono text-sm">{p}</h1>
        <NextLink href={treeUrl(owner, name, ref, p)} className="button button--ghost button--sm ml-auto">
          {t('code')}
        </NextLink>
      </div>
      <BlameView owner={owner} repo={name} ranges={data.ranges} language={data.language} />
    </div>
  );
}
