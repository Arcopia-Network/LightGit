import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { apiRepoPath, canWrite, loadRepo } from '@/lib/repo';
import { serverApi } from '@/lib/server';
import type { BoardSummary } from '@/lib/types';
import { BoardList } from '@/components/projects/board-list';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('projects'))('title') };
}

export default async function ProjectsPage({ params }: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const repo = await loadRepo(owner, name);
  const boards = await (await serverApi()).get<BoardSummary[]>(`${apiRepoPath(owner, name)}/boards`);
  return <BoardList owner={owner} repo={name} boards={boards} canEdit={canWrite(repo, 'projects')} />;
}
