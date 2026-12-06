'use client';

import { Button, toast } from '@heroui/react';
import { ArrowRotateLeft, CodeCommit } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { api, errorMessage } from '@/lib/api';
import type { WikiRevision } from '@/lib/types';
import { RelativeTime } from '@/components/ui/time';
import { Confirm } from '@/components/ui/confirm';

export function WikiHistory({ owner, repo, slug, title, revisions, canRevert }: { owner: string; repo: string; slug: string; title: string; revisions: WikiRevision[]; canRevert: boolean }) {
  const t = useTranslations('wiki');
  const router = useRouter();
  const pageUrl = `/${owner}/${repo}/wiki/${encodeURIComponent(slug)}`;
  return (
    <div>
      <h1 className="mb-1 text-xl font-semibold">
        {t('history')}: <NextLink href={pageUrl} className="hover:text-accent">{title}</NextLink>
      </h1>
      <p className="mb-4 text-sm text-muted">{t('revisions', { count: revisions.length })}</p>
      <ul className="divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface" data-testid="wiki-revisions">
        {revisions.map((r, i) => (
          <li key={r.sha} className="flex items-center gap-3 px-4 py-3 text-sm" data-testid="wiki-revision">
            <CodeCommit className="size-4 text-muted" />
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{r.message}</div>
              <div className="text-xs text-muted">
                {r.author.name} · <RelativeTime date={r.date} />
              </div>
            </div>
            <code className="font-mono text-xs text-muted">{r.sha.slice(0, 7)}</code>
            <NextLink href={`${pageUrl}?rev=${r.sha}`} className="button button--ghost button--sm">
              {t('viewRevision')}
            </NextLink>
            {canRevert && i > 0 ? (
              <Confirm
                danger={false}
                trigger={
                  <Button size="sm" variant="secondary" data-testid="wiki-revert">
                    <ArrowRotateLeft className="size-4" />
                    {t('revert')}
                  </Button>
                }
                title={`${t('revert')} (${r.sha.slice(0, 7)})?`}
                confirmLabel={t('revert')}
                onConfirm={async () => {
                  try {
                    await api.post(`/repos/${owner}/${repo}/wiki/pages/${encodeURIComponent(slug)}/revert`, { rev: r.sha });
                    router.push(pageUrl);
                    router.refresh();
                  } catch (err) {
                    toast.danger(errorMessage(err));
                  }
                }}
              />
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
