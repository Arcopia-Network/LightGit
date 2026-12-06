import { loadRepo } from '@/lib/repo';
import { CollaboratorsSettings } from '@/components/settings/repo-collaborators';

export default async function Page({ params }: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const repo = await loadRepo(owner, name);
  return <CollaboratorsSettings owner={owner} repo={name} isOrg={repo.owner.type === 'org'} />;
}
