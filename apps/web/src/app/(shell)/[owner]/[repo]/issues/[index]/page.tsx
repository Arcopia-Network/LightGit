import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { ApiError } from '@/lib/api';
import { apiRepoPath, loadRepo } from '@/lib/repo';
import { serverApi } from '@/lib/server';
import type { Issue, TimelineItem } from '@/lib/types';
import { IssueDetail } from '@/components/issues/issue-detail';

type Params = Promise<{ owner: string; repo: string; index: string }>;

async function load(owner: string, repo: string, index: string) {
  if (!/^\d+$/.test(index)) notFound();
  const api = await serverApi();
  try {
    const [issue, timeline] = await Promise.all([
      api.get<Issue>(`${apiRepoPath(owner, repo)}/issues/${index}`),
      api.get<TimelineItem[]>(`${apiRepoPath(owner, repo)}/issues/${index}/timeline`),
    ]);
    return { issue, timeline };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  }
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { owner, repo, index } = await params;
  const { issue } = await load(owner, repo, index);
  return { title: `${issue.title} · Issue #${issue.number} · ${owner}/${repo}` };
}

export default async function IssuePage({ params }: { params: Params }) {
  const { owner, repo: name, index } = await params;
  await loadRepo(owner, name);
  const { issue, timeline } = await load(owner, name, index);
  if (issue.isPull) redirect(`/${owner}/${name}/pulls/${issue.number}`);
  return <IssueDetail key={issue.id} owner={owner} repo={name} initial={issue} initialTimeline={timeline} />;
}
