import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';
import { Book } from '@gravity-ui/icons';
import { canWrite, loadRepo } from '@/lib/repo';
import { loadWikiIndex } from '@/lib/wiki';
import { Empty } from '@/components/ui/empty';

export default async function WikiHome({ params }: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const t = await getTranslations('wiki');
  const repo = await loadRepo(owner, name);
  const index = await loadWikiIndex(owner, name);
  const home = index.pages.find((p) => p.slug.toLowerCase() === 'home') ?? index.pages[0];
  if (home) redirect(`/${owner}/${name}/wiki/${encodeURIComponent(home.slug)}`);
  return (
    <Empty icon={<Book />} title={t('empty')}>
      {canWrite(repo, 'wiki') ? (
        <NextLink href={`/${owner}/${name}/wiki/_new/edit`} className="button button--primary button--sm" data-testid="wiki-create-first">
          {t('createFirst')}
        </NextLink>
      ) : null}
    </Empty>
  );
}
