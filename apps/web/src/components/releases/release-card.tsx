import NextLink from 'next/link';
import { getTranslations } from 'next-intl/server';
import { Chip } from '@heroui/react';
import { ArrowDownToLine, Box, Pencil, Tag, CodeCommit } from '@gravity-ui/icons';
import type { Release } from '@/lib/types';
import { formatBytes } from '@/lib/format';
import { encodePath } from '@/lib/api';
import { UserAvatar } from '@/components/ui/user-avatar';
import { RelativeTime } from '@/components/ui/time';
import { FadeIn } from '@/components/ui/motion';

export async function ReleaseCard({ owner, repo, release: r, html, isLatest, canEdit }: { owner: string; repo: string; release: Release; html: string; isLatest: boolean; canEdit: boolean }) {
  const t = await getTranslations('releases');
  const tc = await getTranslations('common');
  return (
    <FadeIn>
      <article className="grid grid-cols-1 gap-4 md:grid-cols-[12rem_minmax(0,1fr)]" data-testid="release" data-tag={r.tagName}>
        <aside className="flex flex-row flex-wrap gap-3 text-sm md:flex-col">
          <span className="text-muted">
            <RelativeTime date={r.publishedAt ?? r.createdAt} />
          </span>
          <NextLink href={`/${owner}/${repo}/src/${encodePath(r.tagName)}`} className="flex items-center gap-1.5 font-mono text-xs hover:text-accent">
            <Tag className="size-3.5" />
            {r.tagName}
          </NextLink>
          {r.sha ? (
            <NextLink href={`/${owner}/${repo}/commit/${r.sha}`} className="flex items-center gap-1.5 font-mono text-xs text-muted hover:text-accent">
              <CodeCommit className="size-3.5" />
              {r.sha.slice(0, 7)}
            </NextLink>
          ) : null}
        </aside>
        <div className="overflow-hidden rounded-2xl border border-separator bg-surface">
          <header className="flex flex-wrap items-center gap-2 border-b border-separator px-5 py-4">
            <NextLink href={`/${owner}/${repo}/releases/tag/${encodePath(r.tagName)}`} className="text-xl font-semibold hover:text-accent">
              {r.title}
            </NextLink>
            {isLatest ? (
              <Chip size="sm" color="success" variant="soft">
                {t('latest')}
              </Chip>
            ) : null}
            {r.isPrerelease ? (
              <Chip size="sm" color="warning" variant="soft">
                {t('prerelease')}
              </Chip>
            ) : null}
            {r.isDraft ? (
              <Chip size="sm" variant="soft">
                {t('draft')}
              </Chip>
            ) : null}
            {canEdit ? (
              <NextLink href={`/${owner}/${repo}/releases/edit/${r.id}`} className="button button--ghost button--sm button--icon-only ml-auto" aria-label={tc('edit')}>
                <Pencil className="size-4" />
              </NextLink>
            ) : null}
          </header>
          <div className="px-5 py-4">
            {r.author ? (
              <div className="mb-3 flex items-center gap-2 text-sm text-muted">
                <UserAvatar user={r.author} px={20} />
                {t('releasedBy', { author: r.author.username })}
              </div>
            ) : null}
            {html ? <div className="markdown-body" dangerouslySetInnerHTML={{ __html: html }} /> : null}
          </div>
          <section className="border-t border-separator px-5 py-3">
            <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold">
              <Box className="size-4" />
              {t('assets')} <span className="rounded-full bg-default px-1.5 text-xs">{r.assets.length + (r.archives ? 2 : 0)}</span>
            </h3>
            <ul className="flex flex-col divide-y divide-separator rounded-xl border border-separator text-sm">
              {r.assets.map((a) => (
                <li key={a.id} className="flex items-center gap-3 px-3 py-2" data-testid="release-asset">
                  <ArrowDownToLine className="size-4 text-muted" />
                  <a href={a.downloadUrl} className="min-w-0 flex-1 truncate font-medium hover:text-accent hover:underline">
                    {a.name}
                  </a>
                  <span className="text-xs text-muted">{formatBytes(a.size)}</span>
                  <span className="text-xs text-muted">{t('downloads', { count: a.downloads })}</span>
                </li>
              ))}
              {r.archives ? (
                <>
                  <li className="flex items-center gap-3 px-3 py-2">
                    <ArrowDownToLine className="size-4 text-muted" />
                    <a href={r.archives.zip} className="flex-1 hover:text-accent hover:underline">
                      {t('sourceZip')}
                    </a>
                  </li>
                  <li className="flex items-center gap-3 px-3 py-2">
                    <ArrowDownToLine className="size-4 text-muted" />
                    <a href={r.archives.tarGz} className="flex-1 hover:text-accent hover:underline">
                      {t('sourceTar')}
                    </a>
                  </li>
                </>
              ) : null}
            </ul>
          </section>
        </div>
      </article>
    </FadeIn>
  );
}
