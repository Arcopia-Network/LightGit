import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { canWrite, loadRepo } from '@/lib/repo';
import { requireWikiPage } from '@/lib/wiki';
import { WikiEditor } from '@/components/wiki/wiki-editor';

type Params = Promise<{ owner: string; repo: string; slug: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { slug } = await params;
  const t = await getTranslations('wiki');
  return { title: slug === '_new' ? t('newPage') : `${t('editPage')} · ${decodeURIComponent(slug)}` };
}

export default async function WikiEdit({ params }: { params: Params }) {
  const { owner, repo: name, slug: raw } = await params;
  const slug = decodeURIComponent(raw);
  const repo = await loadRepo(owner, name);
  if (!canWrite(repo, 'wiki')) notFound();
  if (slug === '_new') return <WikiEditor owner={owner} repo={name} />;
  const page = await requireWikiPage(owner, name, slug);
  return <WikiEditor owner={owner} repo={name} page={page} />;
}
