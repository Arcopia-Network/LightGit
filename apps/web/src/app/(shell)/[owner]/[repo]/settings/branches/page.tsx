import { loadRepo } from '@/lib/repo';
import { BranchesSettings } from '@/components/settings/repo-branches';

export default async function Page({ params }: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const repo = await loadRepo(owner, name);
  return <BranchesSettings owner={owner} repo={name} isOrg={repo.owner.type === 'org'} />;
}
