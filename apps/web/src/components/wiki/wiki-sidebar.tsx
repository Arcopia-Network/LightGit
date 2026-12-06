import NextLink from 'next/link';
import { getTranslations } from 'next-intl/server';
import { FileText } from '@gravity-ui/icons';
import type { WikiPageMeta } from '@/lib/types';
import { CopyButton } from '@/components/ui/copy-button';

export async function WikiSidebar({ owner, repo, pages, current, sidebarHtml, cloneUrl }: { owner: string; repo: string; pages: WikiPageMeta[]; current: string; sidebarHtml: string | null; cloneUrl: string }) {
  const t = await getTranslations('wiki');
  return (
    <aside className="flex flex-col gap-6 text-sm" data-testid="wiki-sidebar">
      {sidebarHtml ? <div className="markdown-body rounded-2xl border border-separator bg-surface p-4 text-sm" dangerouslySetInnerHTML={{ __html: sidebarHtml }} /> : null}
      <section>
        <h2 className="mb-2 text-xs font-semibold text-muted">
          {t('pages')} · {pages.length}
        </h2>
        <ul className="flex flex-col gap-0.5">
          {pages.map((p) => (
            <li key={p.slug}>
              <NextLink href={`/${owner}/${repo}/wiki/${encodeURIComponent(p.slug)}`} className={`flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-default ${p.slug === current ? 'bg-default font-semibold' : ''}`} data-testid="wiki-page-link">
                <FileText className="size-4 shrink-0 text-muted" />
                <span className="truncate">{p.title}</span>
              </NextLink>
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h2 className="mb-2 text-xs font-semibold text-muted">{t('cloneWiki')}</h2>
        <div className="flex items-center gap-1 rounded-lg border border-separator bg-surface pl-2">
          <input readOnly value={cloneUrl} className="h-8 min-w-0 flex-1 bg-transparent font-mono text-xs outline-none" />
          <CopyButton value={cloneUrl} />
        </div>
      </section>
    </aside>
  );
}
