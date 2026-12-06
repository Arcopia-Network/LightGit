import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { apiRepoPath, canWrite, loadRepo } from '@/lib/repo';
import { requireWikiPage } from '@/lib/wiki';
import { serverApi } from '@/lib/server';
import type { WikiRevision } from '@/lib/types';
import { WikiHistory } from '@/components/wiki/wiki-history';

type Params = Promise<{ owner: string; repo: string; slug: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { slug } = await params;
  return { title: `${(await getTranslations('wiki'))('history')} · ${decodeURIComponent(slug)}` };
}

export default async function WikiHistoryPage({ params }: { params: Params }) {
  const { owner, repo: name, slug: raw } = await params;
  const slug = decodeURIComponent(raw);
  const repo = await loadRepo(owner, name);
  const page = await requireWikiPage(owner, name, slug);
  const revisions = await (await serverApi()).get<WikiRevision[]>(`${apiRepoPath(owner, name)}/wiki/pages/${encodeURIComponent(slug)}/revisions`);
  return <WikiHistory owner={owner} repo={name} slug={slug} title={page.title} revisions={revisions} canRevert={canWrite(repo, 'wiki')} />;
}
