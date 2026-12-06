import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { loadRefs, loadRepo } from '@/lib/repo';
import { getMe } from '@/lib/server';
import { GeneralSettings } from '@/components/settings/repo-general';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('repo'))('settings') };
}

export default async function RepoSettings({ params }: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const repo = await loadRepo(owner, name);
  const refs = repo.isEmpty ? { branches: [], tags: [] } : await loadRefs(owner, name);
  const me = await getMe();
  return <GeneralSettings repo={repo} branches={refs.branches.map((b) => b.name)} orgs={(me?.orgs ?? []).filter((o) => o.role === 'owner' || o.role === 'admin').map((o) => o.username)} />;
}
