import type { Metadata } from 'next';
import { apiRepoPath, canWrite, loadRepo } from '@/lib/repo';
import { loadPull } from '@/lib/pull';
import { serverApi } from '@/lib/server';
import type { TimelineItem } from '@/lib/types';
import { PullConversation } from '@/components/pulls/pull-conversation';

type Params = Promise<{ owner: string; repo: string; index: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { owner, repo, index } = await params;
  const pull = await loadPull(owner, repo, index);
  return { title: `${pull.title} · Pull Request #${pull.number} · ${owner}/${repo}` };
}

export default async function PullPage({ params }: { params: Params }) {
  const { owner, repo: name, index } = await params;
  const [repo, pull] = await Promise.all([loadRepo(owner, name), loadPull(owner, name, index)]);
  const timeline = await (await serverApi()).get<TimelineItem[]>(`${apiRepoPath(owner, name)}/issues/${pull.number}/timeline`);
  return <PullConversation key={`${pull.id}-${pull.head.sha}-${pull.state}`} owner={owner} repo={name} pull={pull} timeline={timeline} canMerge={canWrite(repo)} deleteBranchDefault={repo.deleteBranchOnMerge} />;
}
