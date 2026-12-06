import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { apiRepoPath, canWrite, loadRepo } from '@/lib/repo';
import { serverApi } from '@/lib/server';
import type { ActionRun } from '@/lib/types';
import { RunView } from '@/components/actions/run-view';

type Params = Promise<{ owner: string; repo: string; run: string }>;

async function load(owner: string, repo: string, run: string) {
  if (!/^\d+$/.test(run)) notFound();
  return await (await serverApi()).get<ActionRun>(`${apiRepoPath(owner, repo)}/actions/runs/${run}`);
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { owner, repo, run } = await params;
  const r = await load(owner, repo, run);
  return { title: `${r.name} #${r.number} · ${owner}/${repo}` };
}

export default async function RunPage({ params, searchParams }: { params: Params; searchParams: Promise<{ job?: string }> }) {
  const { owner, repo: name, run } = await params;
  const { job } = await searchParams;
  const repo = await loadRepo(owner, name);
  const r = await load(owner, name, run);
  return <RunView owner={owner} repo={name} initial={r} canControl={canWrite(repo, 'actions')} initialJob={job ?? null} />;
}
