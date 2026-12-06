'use client';

import { Button, Chip } from '@heroui/react';
import { ChevronDown, ChevronRight, Plus, Comment as CommentIcon } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import useSWR from 'swr';
import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { api } from '@/lib/api';
import type { Diff, DiffFile, DiffLine } from '@/lib/types';
import { Collapse } from '@/components/ui/motion';

export interface LineAnchor {
  path: string;
  side: 'LEFT' | 'RIGHT';
  line: number;
}

interface Props {
  diff: Diff;
  /** Link target for file names (e.g. blob at head commit) */
  fileHref?: (f: DiffFile) => string | null;
  /** Inline thread / composer rendering after a given line */
  renderAfterLine?: (anchor: LineAnchor) => ReactNode;
  /** Enable the "+" comment button on lines */
  onLineComment?: (anchor: LineAnchor) => void;
  /** Number of review threads per file (badge) */
  threadCount?: (path: string) => number;
}

function lineKey(f: DiffFile) {
  return f.newPath || f.oldPath;
}

/** Highlight the code of all lines of a file in one request (keyed by file content) */
function useHighlightedLines(file: DiffFile) {
  const lang = useMemo(() => {
    const p = file.newPath || file.oldPath;
    const ext = p.slice(p.lastIndexOf('.') + 1).toLowerCase();
    return ext && ext !== p ? ext : null;
  }, [file.newPath, file.oldPath]);
  const flat = useMemo(() => file.hunks.flatMap((h) => h.lines.filter((l) => l.type !== 'meta').map((l) => l.content)), [file.hunks]);
  const { data } = useSWR(lang && flat.length && flat.length < 4000 ? ['diff-hl', lineKey(file), lang, flat.join('\n')] : null, () =>
    api.post<{ lines: string[] }>('/highlight', { code: flat.join('\n'), language: lang }).then((r) => r.lines),
  );
  return data ?? null;
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const STATUS_COLOR: Record<string, 'success' | 'danger' | 'accent' | 'warning' | 'default'> = {
  added: 'success',
  deleted: 'danger',
  renamed: 'accent',
  copied: 'accent',
  modified: 'warning',
  type_changed: 'default',
};

function FileDiff({ file, props }: { file: DiffFile; props: Props }) {
  const t = useTranslations('commits');
  const [open, setOpen] = useState(file.additions + file.deletions < 1500);
  const hl = useHighlightedLines(file);
  const path = lineKey(file);
  const href = props.fileHref?.(file) ?? null;
  const threads = props.threadCount?.(path) ?? 0;
  let hlIndex = 0;

  const row = (l: DiffLine, i: number, hunkIdx: number) => {
    if (l.type === 'meta') return null;
    const html = hl ? (hl[hlIndex] ?? escapeHtml(l.content)) : escapeHtml(l.content);
    hlIndex += 1;
    const side: 'LEFT' | 'RIGHT' = l.type === 'del' ? 'LEFT' : 'RIGHT';
    const lineNo = side === 'LEFT' ? l.oldLine : l.newLine;
    const anchor: LineAnchor | null = lineNo ? { path, side, line: lineNo } : null;
    return (
      <Fragment key={`${hunkIdx}-${i}`}>
        <tr className={l.type === 'add' ? 'add' : l.type === 'del' ? 'del' : ''} data-line={`${side}:${lineNo ?? ''}`}>
          <td className="ln relative">
            {props.onLineComment && anchor ? (
              <button
                type="button"
                className="comment-btn absolute -right-2.5 top-0.5 z-10 flex size-5 items-center justify-center rounded-md bg-accent text-accent-foreground opacity-0 transition-opacity focus:opacity-100"
                aria-label={t('compare')}
                data-testid="add-line-comment"
                onClick={() => props.onLineComment?.(anchor)}
              >
                <Plus className="size-3.5" />
              </button>
            ) : null}
            {l.oldLine ?? ''}
          </td>
          <td className="ln">{l.newLine ?? ''}</td>
          <td className="marker text-muted">{l.type === 'add' ? '+' : l.type === 'del' ? '−' : ' '}</td>
          <td className="code hl" dangerouslySetInnerHTML={{ __html: html || ' ' }} />
        </tr>
        {anchor && props.renderAfterLine ? (
          (() => {
            const extra = props.renderAfterLine(anchor);
            return extra ? (
              <tr>
                <td colSpan={4} className="border-y border-separator bg-background p-0">
                  {extra}
                </td>
              </tr>
            ) : null;
          })()
        ) : null}
      </Fragment>
    );
  };

  return (
    <section className="overflow-hidden rounded-2xl border border-separator bg-surface" id={`diff-${encodeURIComponent(path)}`} data-testid="diff-file" data-path={path}>
      <header className="flex items-center gap-2 border-b border-separator bg-surface px-3 py-2 text-sm">
        <Button isIconOnly size="sm" variant="ghost" aria-label={path} onPress={() => setOpen(!open)}>
          {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        </Button>
        <Chip size="sm" variant="soft" color={STATUS_COLOR[file.status] ?? 'default'}>
          {file.status}
        </Chip>
        {href ? (
          <NextLink href={href} className="min-w-0 truncate font-mono text-xs hover:text-accent hover:underline">
            {path}
          </NextLink>
        ) : (
          <span className="min-w-0 truncate font-mono text-xs">{path}</span>
        )}
        {file.status === 'renamed' && file.oldPath !== file.newPath ? <span className="truncate text-xs text-muted">{t('renamedFrom', { path: file.oldPath })}</span> : null}
        <span className="ml-auto flex items-center gap-2 font-mono text-xs">
          {threads ? (
            <span className="flex items-center gap-1 text-muted">
              <CommentIcon className="size-3.5" />
              {threads}
            </span>
          ) : null}
          <span className="text-success">+{file.additions}</span>
          <span className="text-danger">−{file.deletions}</span>
        </span>
      </header>
      <Collapse open={open}>
        {file.isBinary ? (
          <p className="p-6 text-center text-sm text-muted">{t('binaryChanged')}</p>
        ) : file.truncated ? (
          <p className="p-6 text-center text-sm text-muted">{t('fileTruncated')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="diff-table">
              <colgroup>
                <col className="w-12" />
                <col className="w-12" />
                <col className="w-5" />
                <col />
              </colgroup>
              <tbody>
                {file.hunks.map((h, hi) => (
                  <Fragment key={hi}>
                    <tr className="hunk">
                      <td colSpan={4} className="px-3 font-mono text-xs">
                        {h.header}
                      </td>
                    </tr>
                    {h.lines.map((l, i) => row(l, i, hi))}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Collapse>
    </section>
  );
}

/** Full diff: summary + per-file collapsible sections with syntax highlighting */
export function DiffView(props: Props) {
  const t = useTranslations('commits');
  const { diff } = props;
  return (
    <div className="flex flex-col gap-4" data-testid="diff-view">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="font-semibold">{t('filesChanged', { count: diff.files.length })}</span>
        <span className="text-success">{t('additions', { count: diff.totalAdditions })}</span>
        <span className="text-danger">{t('deletions', { count: diff.totalDeletions })}</span>
      </div>
      {diff.truncated ? <p className="rounded-xl bg-warning/10 px-4 py-2 text-sm">{t('showingTruncated')}</p> : null}
      {diff.files.map((f) => (
        <FileDiff key={`${f.oldPath}->${f.newPath}`} file={f} props={props} />
      ))}
    </div>
  );
}
