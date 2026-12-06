import { notFound } from 'next/navigation';
import { ApiError } from '@/lib/api';
import { apiRepoPath, canWrite, loadRefs, loadRepo } from '@/lib/repo';
import { serverApi } from '@/lib/server';
import type { Release } from '@/lib/types';
import { ReleaseForm } from '@/components/releases/release-form';

export default async function EditRelease({ params }: { params: Promise<{ owner: string; repo: string; id: string }> }) {
  const { owner, repo: name, id } = await params;
  const repo = await loadRepo(owner, name);
  if (!canWrite(repo, 'releases')) notFound();
  let release: Release;
  try {
    release = await (await serverApi()).get<Release>(`${apiRepoPath(owner, name)}/releases/${encodeURIComponent(id)}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  }
  const refs = await loadRefs(owner, name);
  return <ReleaseForm owner={owner} repo={name} defaultTarget={repo.defaultBranch} existingTags={refs.tags.map((t) => t.name)} release={release} />;
}
