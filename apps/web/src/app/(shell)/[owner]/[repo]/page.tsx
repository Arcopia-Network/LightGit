import type { Metadata } from 'next';
import { loadRepo } from '@/lib/repo';
import { Browse } from '@/components/repo/browse';

export async function generateMetadata({ params }: { params: Promise<{ owner: string; repo: string }> }): Promise<Metadata> {
  const { owner, repo } = await params;
  const r = await loadRepo(owner, repo);
  return { title: r.description ? `${r.fullName}: ${r.description}` : r.fullName };
}

export default async function RepoHome({ params }: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const repo = await loadRepo(owner, name);
  return <Browse repo={repo} refName={repo.defaultBranch} path="" />;
}
