import type { Metadata } from 'next';
import { apiRepoPath, canWrite, loadRepo } from '@/lib/repo';
import { serverApi } from '@/lib/server';
import type { Release } from '@/lib/types';
import { ReleaseCard } from '@/components/releases/release-card';

type Params = Promise<{ owner: string; repo: string; tag: string[] }>;

async function load(owner: string, repo: string, tag: string) {
  return await (await serverApi()).get<Release>(`${apiRepoPath(owner, repo)}/releases/tags/${tag.split('/').map(encodeURIComponent).join('/')}`);
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { owner, repo, tag } = await params;
  const r = await load(owner, repo, tag.map(decodeURIComponent).join('/'));
  return { title: `${r.title} · ${owner}/${repo}` };
}

export default async function ReleaseByTag({ params }: { params: Params }) {
  const { owner, repo: name, tag } = await params;
  const repo = await loadRepo(owner, name);
  const r = await load(owner, name, tag.map(decodeURIComponent).join('/'));
  const api = await serverApi();
  const latest = await api.find<Release>(`${apiRepoPath(owner, name)}/releases/latest`);
  const html = r.body ? (await api.post<{ html: string }>('/markdown', { text: r.body, context: `${owner}/${name}` })).html : '';
  return <ReleaseCard owner={owner} repo={name} release={r} html={html} isLatest={latest?.id === r.id} canEdit={canWrite(repo, 'releases')} />;
}
