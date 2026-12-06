import type { Metadata } from 'next';
import { apiRepoPath, canWrite, loadRepo } from '@/lib/repo';
import { loadPull } from '@/lib/pull';
import { serverApi, getMe } from '@/lib/server';
import type { Diff, ReviewThread } from '@/lib/types';
import { PullFiles } from '@/components/pulls/pull-files';

export async function generateMetadata({ params }: { params: Promise<{ owner: string; repo: string; index: string }> }): Promise<Metadata> {
  const { owner, repo, index } = await params;
  const pull = await loadPull(owner, repo, index);
  return { title: `Files · ${pull.title} · #${pull.number} · ${owner}/${repo}` };
}

export default async function PullFilesPage({ params }: { params: Promise<{ owner: string; repo: string; index: string }> }) {
  const { owner, repo: name, index } = await params;
  const [repo, pull, me] = await Promise.all([loadRepo(owner, name), loadPull(owner, name, index), getMe()]);
  const api = await serverApi();
  const [diff, threads] = await Promise.all([api.get<Diff>(`${apiRepoPath(owner, name)}/pulls/${pull.number}/files`), api.get<ReviewThread[]>(`${apiRepoPath(owner, name)}/pulls/${pull.number}/comments`)]);
  return <PullFiles owner={owner} repo={name} pull={pull} diff={diff} initialThreads={threads} canReview={Boolean(me)} isAuthor={me?.user.id === pull.author?.id} canResolve={canWrite(repo, 'pulls')} />;
}
