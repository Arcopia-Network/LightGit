import type { Metadata } from 'next';
import NextLink from 'next/link';
import { getTranslations } from 'next-intl/server';
import { ClockArrowRotateLeft, Pencil, Plus } from '@gravity-ui/icons';
import { canWrite, loadRepo } from '@/lib/repo';
import { loadWikiIndex, loadWikiPage, requireWikiPage } from '@/lib/wiki';
import { serverApi } from '@/lib/server';
import { WikiSidebar } from '@/components/wiki/wiki-sidebar';
import { RelativeTime } from '@/components/ui/time';
import { FadeIn } from '@/components/ui/motion';
import { rich } from '@/lib/rich';

type Params = Promise<{ owner: string; repo: string; slug: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { owner, repo, slug } = await params;
  const p = await loadWikiPage(owner, repo, decodeURIComponent(slug));
  return { title: `${p?.title ?? slug} · Wiki · ${owner}/${repo}` };
}

async function render(text: string, owner: string, repo: string) {
  return (await (await serverApi()).post<{ html: string }>('/markdown', { text, context: `${owner}/${repo}` })).html;
}

export default async function WikiPageView({ params, searchParams }: { params: Params; searchParams: Promise<{ rev?: string }> }) {
  const { owner, repo: name, slug: raw } = await params;
  const { rev } = await searchParams;
  const slug = decodeURIComponent(raw);
  const t = await getTranslations('wiki');
  const repo = await loadRepo(owner, name);
  const [page, index] = await Promise.all([requireWikiPage(owner, name, slug, rev), loadWikiIndex(owner, name)]);
  const [sidebar, footer] = await Promise.all([index.hasSidebar ? loadWikiPage(owner, name, '_Sidebar') : null, index.hasFooter ? loadWikiPage(owner, name, '_Footer') : null]);
  const [html, sidebarHtml, footerHtml] = await Promise.all([render(page.content, owner, name), sidebar ? render(sidebar.content, owner, name) : null, footer ? render(footer.content, owner, name) : null]);
  const editable = canWrite(repo, 'wiki');
  return (
    <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_16rem]">
      <FadeIn className="min-w-0">
        <header className="mb-6 flex flex-wrap items-start gap-3 border-b border-separator pb-4">
          <div className="min-w-0 flex-1">
            <h1 className="text-3xl font-semibold" data-testid="wiki-title">
              {page.title}
            </h1>
            {page.commit ? (
              <div className="mt-1 text-sm text-muted">
                {rich(t, 'lastEdited', { author: page.commit.author.name, time: <RelativeTime date={page.commit.author.date} /> })}
              </div>
            ) : null}
            {rev ? <p className="mt-1 font-mono text-xs text-warning">@ {rev.slice(0, 10)}</p> : null}
          </div>
          <div className="flex gap-2">
            <NextLink href={`/${owner}/${name}/wiki/${encodeURIComponent(slug)}/history`} className="button button--secondary button--sm" data-testid="wiki-history">
              <ClockArrowRotateLeft className="size-4" />
              {t('history')}
            </NextLink>
            {editable ? (
              <>
                <NextLink href={`/${owner}/${name}/wiki/${encodeURIComponent(slug)}/edit`} className="button button--secondary button--sm" data-testid="wiki-edit">
                  <Pencil className="size-4" />
                  {t('editPage')}
                </NextLink>
                <NextLink href={`/${owner}/${name}/wiki/_new/edit`} className="button button--primary button--sm" data-testid="wiki-new">
                  <Plus className="size-4" />
                  {t('newPage')}
                </NextLink>
              </>
            ) : null}
          </div>
        </header>
        <article className="markdown-body" data-testid="wiki-content" dangerouslySetInnerHTML={{ __html: html }} />
        {footerHtml ? <footer className="markdown-body mt-10 border-t border-separator pt-4 text-sm text-muted" dangerouslySetInnerHTML={{ __html: footerHtml }} /> : null}
      </FadeIn>
      <WikiSidebar owner={owner} repo={name} pages={index.pages} current={slug} sidebarHtml={sidebarHtml} cloneUrl={repo.cloneUrlHttp.replace(/\.git$/, '.wiki.git')} />
    </div>
  );
}
