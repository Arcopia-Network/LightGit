import { loadRepo } from '@/lib/repo';
import { ActionsSettings } from '@/components/settings/repo-actions';

export default async function Page({ params }: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const repo = await loadRepo(owner, name);
  return <ActionsSettings owner={owner} repo={name} isOrg={repo.owner.type === 'org'} />;
}
