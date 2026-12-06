import type { Metadata } from 'next';
import { loadRefs, loadRepo, splitRefPath } from '@/lib/repo';
import { Browse } from '@/components/repo/browse';

type Params = Promise<{ owner: string; repo: string; path: string[] }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { owner, repo, path } = await params;
  const r = await loadRepo(owner, repo);
  const { path: p, ref } = r.isEmpty ? { path: '', ref: r.defaultBranch } : splitRefPath(path, await loadRefs(owner, repo), r.defaultBranch);
  return { title: p ? `${p} at ${ref} · ${r.fullName}` : r.fullName };
}

export default async function SrcPage({ params }: { params: Params }) {
  const { owner, repo: name, path } = await params;
  const repo = await loadRepo(owner, name);
  if (repo.isEmpty) return <Browse repo={repo} refName={repo.defaultBranch} path="" />;
  const { ref, path: p } = splitRefPath(path, await loadRefs(owner, name), repo.defaultBranch);
  return <Browse repo={repo} refName={ref} path={p} />;
}
