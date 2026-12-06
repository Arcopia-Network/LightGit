import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { canWrite, loadRefs, loadRepo } from '@/lib/repo';
import { BranchList } from '@/components/repo/branch-list';

export async function generateMetadata({ params }: { params: Promise<{ owner: string; repo: string }> }): Promise<Metadata> {
  const { owner, repo } = await params;
  return { title: `${(await getTranslations('branches'))('title')} · ${owner}/${repo}` };
}

export default async function BranchesPage({ params }: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const repo = await loadRepo(owner, name);
  const refs = repo.isEmpty ? { branches: [], tags: [] } : await loadRefs(owner, name);
  return <BranchList owner={owner} repo={name} branches={refs.branches} canWrite={canWrite(repo)} defaultBranch={repo.defaultBranch} />;
}
