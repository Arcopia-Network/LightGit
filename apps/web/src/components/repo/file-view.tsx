'use client';

import { Button, ButtonGroup, Tooltip } from '@heroui/react';
import { ArrowDownToLine, ClockArrowRotateLeft, Pencil, TrashBin, Person, Code, Eye } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import useSWR from 'swr';
import { useState } from 'react';
import { api } from '@/lib/api';
import type { FileContent, RepoDetail } from '@/lib/types';
import { CodeView } from '@/components/code/code-view';
import { CodeSkeleton } from '@/components/ui/skeletons';
import { Markdown } from '@/components/markdown/markdown';
import { CopyButton } from '@/components/ui/copy-button';
import { formatBytes } from '@/lib/format';
import { encodePath } from '@/lib/api';

export function FileView({ repo, refName, file, canEdit, links }: { repo: RepoDetail; refName: string; file: FileContent; canEdit: boolean; links: { raw: string; blame: string; history: string } }) {
  const t = useTranslations('repo');
  const [mode, setMode] = useState<'preview' | 'code'>(file.isMarkdown ? 'preview' : 'code');
  const owner = repo.owner.username;
  const text = file.encoding === 'utf-8' && file.content !== null ? file.content : null;
  const { data: lines, isLoading } = useSWR(
    text !== null && mode === 'code' ? ['hl', file.sha, file.language] : null,
    () => api.post<{ lines: string[] }>('/highlight', { code: text, language: file.language }).then((r) => {
      const out = r.lines;
      // A trailing newline produces an empty last line that editors don't show
      if (out.length > 1 && out[out.length - 1] === '') out.pop();
      return out;
    }),
  );
  const editUrl = `/${owner}/${repo.name}/edit/${encodePath(refName)}/${encodePath(file.path)}`;
  const deleteUrl = `/${owner}/${repo.name}/delete/${encodePath(refName)}/${encodePath(file.path)}`;

  return (
    <div className="flex flex-col gap-4">
      {file.lastCommit ? (
        <div className="flex items-center gap-2 rounded-2xl border border-separator bg-surface px-4 py-2.5 text-sm">
          <Person className="size-4 text-muted" />
          <span className="font-semibold">{file.lastCommit.author}</span>
          <NextLink href={`/${owner}/${repo.name}/commit/${file.lastCommit.sha}`} className="min-w-0 flex-1 truncate text-muted hover:text-accent hover:underline">
            {file.lastCommit.title}
          </NextLink>
          <NextLink href={links.history} className="flex items-center gap-1 text-xs font-semibold hover:text-accent">
            <ClockArrowRotateLeft className="size-3.5" />
            {t('history')}
          </NextLink>
        </div>
      ) : null}
      <div className="overflow-hidden rounded-2xl border border-separator bg-surface">
        <div className="flex flex-wrap items-center gap-3 border-b border-separator px-4 py-2 text-xs text-muted">
          {file.isMarkdown && text !== null ? (
            <ButtonGroup size="sm" variant="secondary">
              <Button aria-pressed={mode === 'preview'} variant={mode === 'preview' ? 'primary' : 'secondary'} onPress={() => setMode('preview')}>
                <Eye className="size-3.5" />
                {t('readme')}
              </Button>
              <Button aria-pressed={mode === 'code'} variant={mode === 'code' ? 'primary' : 'secondary'} onPress={() => setMode('code')}>
                <Code className="size-3.5" />
                Code
              </Button>
            </ButtonGroup>
          ) : null}
          {file.lines !== undefined && text !== null ? <span>{t('lines', { count: file.lines })}</span> : null}
          <span>{formatBytes(file.size)}</span>
          {file.isLfs ? <span className="rounded-full border border-separator px-1.5">{t('lfsFile')}</span> : null}
          <div className="ml-auto flex items-center gap-1">
            <a href={links.raw} className="button button--ghost button--sm" data-testid="raw-link">
              {t('raw')}
            </a>
            {text !== null ? (
              <NextLink href={links.blame} className="button button--ghost button--sm" data-testid="blame-link">
                {t('blame')}
              </NextLink>
            ) : null}
            {text !== null ? <CopyButton value={text} /> : null}
            <Tooltip delay={300}>
              <a href={`${links.raw}&download=1`} className="button button--ghost button--sm button--icon-only" aria-label={t('downloadZip')}>
                <ArrowDownToLine className="size-4" />
              </a>
              <Tooltip.Content>{file.name}</Tooltip.Content>
            </Tooltip>
            {canEdit && text !== null ? (
              <NextLink href={editUrl} className="button button--ghost button--sm button--icon-only" aria-label={t('editFile')} data-testid="edit-file">
                <Pencil className="size-4" />
              </NextLink>
            ) : null}
            {canEdit ? (
              <NextLink href={deleteUrl} className="button button--ghost button--sm button--icon-only text-danger" aria-label={t('deleteFile')}>
                <TrashBin className="size-4" />
              </NextLink>
            ) : null}
          </div>
        </div>
        {file.tooLarge ? (
          <p className="p-8 text-center text-sm text-muted">
            {t('tooLarge')}{' '}
            <a href={links.raw} className="text-accent hover:underline">
              {t('viewRaw')}
            </a>
          </p>
        ) : file.isLfs && !file.lfs?.stored ? (
          <p className="p-8 text-center text-sm text-muted">{t('lfsMissing')}</p>
        ) : file.isImage ? (
          <div className="flex justify-center bg-[repeating-conic-gradient(var(--default)_0%_25%,transparent_0%_50%)] bg-[length:20px_20px] p-6">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={links.raw} alt={file.name} className="max-h-[70vh] max-w-full" />
          </div>
        ) : text === null ? (
          <p className="p-8 text-center text-sm text-muted">
            {t('binaryFile')}{' '}
            <a href={links.raw} className="text-accent hover:underline">
              {t('viewRaw')}
            </a>
          </p>
        ) : mode === 'preview' ? (
          <div className="p-6">
            <Markdown text={text} context={`${owner}/${repo.name}`} ref={refName} path={file.path} />
          </div>
        ) : isLoading || !lines ? (
          <CodeSkeleton lines={Math.min(file.lines ?? 12, 24)} />
        ) : (
          <CodeView lines={lines} className="py-2" />
        )}
      </div>
    </div>
  );
}
