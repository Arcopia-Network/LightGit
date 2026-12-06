import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { canWrite, loadRefs, loadRepo } from '@/lib/repo';
import { TagList } from '@/components/repo/tag-list';

export async function generateMetadata({ params }: { params: Promise<{ owner: string; repo: string }> }): Promise<Metadata> {
  const { owner, repo } = await params;
  return { title: `${(await getTranslations('branches'))('tagsTitle')} · ${owner}/${repo}` };
}

export default async function TagsPage({ params }: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const repo = await loadRepo(owner, name);
  const refs = repo.isEmpty ? { branches: [], tags: [] } : await loadRefs(owner, name);
  return <TagList owner={owner} repo={name} tags={refs.tags} branches={refs.branches.map((b) => b.name)} canWrite={canWrite(repo)} defaultBranch={repo.defaultBranch} />;
}
