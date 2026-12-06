import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { apiRepoPath, canWrite, loadRepo } from '@/lib/repo';
import { serverApi } from '@/lib/server';
import type { Milestone } from '@/lib/types';
import { MilestoneManager } from '@/components/issues/milestone-manager';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('issues'))('milestones') };
}

export default async function MilestonesPage({ params, searchParams }: { params: Promise<{ owner: string; repo: string }>; searchParams: Promise<{ state?: string }> }) {
  const { owner, repo: name } = await params;
  const state = (await searchParams).state === 'closed' ? 'closed' : 'open';
  const repo = await loadRepo(owner, name);
  const milestones = await (await serverApi()).get<Milestone[]>(`${apiRepoPath(owner, name)}/milestones`, { state });
  return <MilestoneManager owner={owner} repo={name} initial={milestones} state={state} canEdit={canWrite(repo, 'issues')} />;
}
