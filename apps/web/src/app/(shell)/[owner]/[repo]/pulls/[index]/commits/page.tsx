import type { Metadata } from 'next';
import { apiRepoPath } from '@/lib/repo';
import { loadPull } from '@/lib/pull';
import { serverApi } from '@/lib/server';
import type { Commit } from '@/lib/types';
import { CommitList } from '@/components/repo/commit-list';

export async function generateMetadata({ params }: { params: Promise<{ owner: string; repo: string; index: string }> }): Promise<Metadata> {
  const { owner, repo, index } = await params;
  const pull = await loadPull(owner, repo, index);
  return { title: `Commits · ${pull.title} · #${pull.number} · ${owner}/${repo}` };
}

export default async function PullCommits({ params }: { params: Promise<{ owner: string; repo: string; index: string }> }) {
  const { owner, repo, index } = await params;
  const pull = await loadPull(owner, repo, index);
  const commits = await (await serverApi()).get<Commit[]>(`${apiRepoPath(owner, repo)}/pulls/${pull.number}/commits`);
  return <CommitList owner={owner} repo={repo} commits={commits} />;
}
