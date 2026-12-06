import type { ReactNode } from 'react';
import { loadRepo } from '@/lib/repo';
import { getMeta } from '@/lib/server';
import { RepoHeader } from '@/components/repo/repo-header';

export default async function RepoLayout({ children, params }: { children: ReactNode; params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const [repo, meta] = await Promise.all([loadRepo(owner, name), getMeta()]);
  return (
    <div>
      <RepoHeader repo={repo} features={meta.features} />
      <div className="mx-auto w-full max-w-[1280px] px-4 py-6">{children}</div>
    </div>
  );
}
