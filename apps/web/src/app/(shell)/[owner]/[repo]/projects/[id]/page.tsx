import type { Metadata } from 'next';
import { apiRepoPath, canWrite, loadRepo } from '@/lib/repo';
import { serverApi } from '@/lib/server';
import type { Board } from '@/lib/types';
import { KanbanBoard } from '@/components/projects/kanban-board';

type Params = Promise<{ owner: string; repo: string; id: string }>;

async function load(owner: string, repo: string, id: string) {
  return await (await serverApi()).get<Board>(`${apiRepoPath(owner, repo)}/boards/${encodeURIComponent(id)}`);
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { owner, repo, id } = await params;
  return { title: `${(await load(owner, repo, id)).title} · ${owner}/${repo}` };
}

export default async function BoardPage({ params }: { params: Params }) {
  const { owner, repo: name, id } = await params;
  const repo = await loadRepo(owner, name);
  const board = await load(owner, name, id);
  return <KanbanBoard owner={owner} repo={name} initial={board} canEdit={canWrite(repo, 'projects')} />;
}
