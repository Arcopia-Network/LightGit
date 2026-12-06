import { loadRepo } from '@/lib/repo';
import { WebhooksSettings } from '@/components/settings/repo-webhooks';

export default async function Page({ params }: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const repo = await loadRepo(owner, name);
  return <WebhooksSettings owner={owner} repo={name} isOrg={repo.owner.type === 'org'} />;
}
