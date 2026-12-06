import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { apiRepoPath, canWrite, loadRepo } from '@/lib/repo';
import { serverApi } from '@/lib/server';
import type { ActionRun, Page, Workflow } from '@/lib/types';
import { RunList } from '@/components/actions/run-list';
import { Pager } from '@/components/ui/pager';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('actions'))('title') };
}

export default async function ActionsPage({ params, searchParams }: { params: Promise<{ owner: string; repo: string }>; searchParams: Promise<{ workflow?: string; page?: string; status?: string }> }) {
  const { owner, repo: name } = await params;
  const sp = await searchParams;
  const page = Math.max(1, Number(sp.page ?? 1) || 1);
  const repo = await loadRepo(owner, name);
  const api = await serverApi();
  const [workflows, runs] = await Promise.all([
    api.get<Workflow[]>(`${apiRepoPath(owner, name)}/actions/workflows`),
    api.get<Page<ActionRun>>(`${apiRepoPath(owner, name)}/actions/runs`, { workflow: sp.workflow, status: sp.status, page, limit: 25 }),
  ]);
  return (
    <>
      <RunList owner={owner} repo={name} workflows={workflows} runs={runs.data} total={runs.total} selected={sp.workflow ?? null} canDispatch={canWrite(repo, 'actions')} defaultBranch={repo.defaultBranch} />
      <Pager page={page} total={runs.total} limit={25} />
    </>
  );
}
