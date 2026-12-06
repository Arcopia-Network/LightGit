import { notFound } from 'next/navigation';
import { canWrite, loadRefs, loadRepo } from '@/lib/repo';
import { ReleaseForm } from '@/components/releases/release-form';

export default async function NewRelease({ params, searchParams }: { params: Promise<{ owner: string; repo: string }>; searchParams: Promise<{ tag?: string }> }) {
  const { owner, repo: name } = await params;
  const { tag } = await searchParams;
  const repo = await loadRepo(owner, name);
  if (!canWrite(repo, 'releases') || repo.isEmpty) notFound();
  const refs = await loadRefs(owner, name);
  return <ReleaseForm owner={owner} repo={name} defaultTarget={repo.defaultBranch} existingTags={refs.tags.map((t) => t.name)} initialTag={tag} />;
}
