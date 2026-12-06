import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { apiRepoPath, canWrite, loadRepo } from '@/lib/repo';
import { serverApi } from '@/lib/server';
import type { Label } from '@/lib/types';
import { LabelManager } from '@/components/issues/label-manager';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('issues'))('labels') };
}

export default async function LabelsPage({ params }: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const repo = await loadRepo(owner, name);
  const labels = await (await serverApi()).get<Array<Label & { scope: string }>>(`${apiRepoPath(owner, name)}/labels`);
  return <LabelManager owner={owner} repo={name} initial={labels} canEdit={canWrite(repo, 'issues')} />;
}
