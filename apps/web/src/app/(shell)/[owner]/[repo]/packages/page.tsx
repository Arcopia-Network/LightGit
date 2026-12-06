import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { apiRepoPath, loadRepo } from '@/lib/repo';
import { serverApi } from '@/lib/server';
import type { PackageSummary } from '@/lib/types';
import { PackageList } from '@/components/packages/package-list';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('packages'))('title') };
}

export default async function RepoPackages({ params }: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  await loadRepo(owner, name);
  const pkgs = await (await serverApi()).get<PackageSummary[]>(`${apiRepoPath(owner, name)}/packages`);
  return <PackageList owner={owner} packages={pkgs} />;
}
