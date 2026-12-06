import { loadRepo } from '@/lib/repo';
import { KeysSettings } from '@/components/settings/repo-keys';

export default async function Page({ params }: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const repo = await loadRepo(owner, name);
  return <KeysSettings owner={owner} repo={name} isOrg={repo.owner.type === 'org'} />;
}
