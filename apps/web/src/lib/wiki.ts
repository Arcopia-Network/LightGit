import 'server-only';
import { notFound } from 'next/navigation';
import { apiRepoPath } from './repo';
import { serverApi } from './server';
import type { WikiPage, WikiPageMeta } from './types';

export async function loadWikiIndex(owner: string, repo: string) {
  return (await serverApi()).get<{ pages: WikiPageMeta[]; hasSidebar: boolean; hasFooter: boolean }>(`${apiRepoPath(owner, repo)}/wiki/pages`);
}

export async function loadWikiPage(owner: string, repo: string, slug: string, rev?: string): Promise<WikiPage | null> {
  return (await serverApi()).find<WikiPage>(`${apiRepoPath(owner, repo)}/wiki/pages/${encodeURIComponent(slug)}`, rev ? { rev } : undefined);
}

export async function requireWikiPage(owner: string, repo: string, slug: string, rev?: string): Promise<WikiPage> {
  const p = await loadWikiPage(owner, repo, slug, rev);
  if (!p) notFound();
  return p;
}
