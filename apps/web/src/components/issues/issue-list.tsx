'use client';

import { CircleCheck, CircleExclamation, CodePullRequest, CodeMerge, Comment as CommentIcon, Magnifier, CircleXmark } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent, type ReactNode } from 'react';
import type { Issue } from '@/lib/types';
import { RelativeTime } from '@/components/ui/time';
import { UserAvatar } from '@/components/ui/user-avatar';
import { Empty } from '@/components/ui/empty';
import { Stagger, StaggerItem } from '@/components/ui/motion';
import { LabelChip } from './label-chip';

export type IssueRow = Issue & { pull?: { state: string; isDraft: boolean; reviewState: string; head: string; base: string } | null };

export function IssueStateIcon({ issue, className = 'size-4' }: { issue: Pick<IssueRow, 'state' | 'isPull' | 'pull'>; className?: string }) {
  const t = useTranslations('common');
  if (issue.isPull) {
    const s = issue.pull?.state ?? issue.state;
    if (s === 'merged') return <CodeMerge className={`${className} text-[oklch(0.6_0.2_300)]`} role="img" aria-label={t('merged')} />;
    if (s === 'closed') return <CircleXmark className={`${className} text-danger`} role="img" aria-label={t('closed')} />;
    return <CodePullRequest className={`${className} ${issue.pull?.isDraft ? 'text-muted' : 'text-success'}`} role="img" aria-label={issue.pull?.isDraft ? t('draft') : t('open')} />;
  }
  return issue.state === 'open' ? (
    <CircleExclamation className={`${className} text-success`} role="img" aria-label={t('open')} />
  ) : (
    <CircleCheck className={`${className} text-[oklch(0.6_0.2_300)]`} role="img" aria-label={t('closed')} />
  );
}

interface Props {
  owner: string;
  repo: string;
  kind: 'issues' | 'pulls';
  rows: IssueRow[];
  openCount: number;
  closedCount: number;
  state: string;
  q: string;
  actions?: ReactNode;
}

export function IssueList({ owner, repo, kind, rows, openCount, closedCount, state, q, actions }: Props) {
  const t = useTranslations('issues');
  const tp = useTranslations('pulls');
  const tc = useTranslations('common');
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [query, setQuery] = useState(q);

  const go = (next: Record<string, string | null>) => {
    const p = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(next)) {
      if (v === null || v === '') p.delete(k);
      else p.set(k, v);
    }
    p.delete('page');
    router.push(`${pathname}?${p.toString()}`);
  };
  const onSearch = (e: FormEvent) => {
    e.preventDefault();
    go({ q: query });
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <form onSubmit={onSearch} className="relative min-w-64 flex-1" role="search">
          <Magnifier className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={kind === 'issues' ? t('searchPlaceholder') : 'is:open author:@me'}
            aria-label={tc('search')}
            className="h-9 w-full rounded-xl border border-separator bg-surface pl-9 pr-3 text-sm outline-none focus:border-accent"
            data-testid="issue-search"
          />
        </form>
        {actions}
      </div>
      <div className="overflow-hidden rounded-2xl border border-separator bg-surface">
        <div className="flex items-center gap-4 border-b border-separator bg-default/40 px-4 py-2.5 text-sm">
          <button type="button" onClick={() => go({ state: 'open' })} className={`flex items-center gap-1.5 ${state === 'open' ? 'font-semibold' : 'text-muted hover:text-foreground'}`} data-testid="filter-open">
            {kind === 'pulls' ? <CodePullRequest className="size-4" /> : <CircleExclamation className="size-4" />}
            {t('openCount', { count: openCount })}
          </button>
          <button type="button" onClick={() => go({ state: 'closed' })} className={`flex items-center gap-1.5 ${state === 'closed' ? 'font-semibold' : 'text-muted hover:text-foreground'}`} data-testid="filter-closed">
            <CircleCheck className="size-4" />
            {t('closedCount', { count: closedCount })}
          </button>
        </div>
        {rows.length === 0 ? (
          <div className="p-6">
            <Empty icon={kind === 'pulls' ? <CodePullRequest /> : <CircleExclamation />} title={kind === 'pulls' ? tp('empty') : q || state !== 'open' ? t('empty') : t('emptyOpen')} className="border-0" />
          </div>
        ) : (
          <Stagger>
            {rows.map((i) => (
              <StaggerItem key={i.id}>
                <div className="flex items-start gap-3 border-b border-separator px-4 py-3 last:border-b-0 hover:bg-default/40" data-testid="issue-row">
                  <IssueStateIcon issue={i} className="mt-0.5 size-4 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <NextLink href={`/${owner}/${repo}/${kind}/${i.number}`} className="font-semibold hover:text-accent">
                        {i.title}
                      </NextLink>
                      {i.labels.map((l) => (
                        <LabelChip key={l.id} label={l} />
                      ))}
                      {i.pull?.isDraft ? <span className="rounded-full border border-separator px-1.5 text-[10px] text-muted">{tc('draft')}</span> : null}
                    </div>
                    <div className="mt-1 text-xs text-muted">
                      #{i.number} · {i.author?.username ?? 'ghost'} · <RelativeTime date={i.createdAt} />
                      {i.milestone ? <span className="ml-2">⚑ {i.milestone.title}</span> : null}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-3 text-xs text-muted">
                    <div className="flex -space-x-1.5">
                      {i.assignees.slice(0, 3).map((a) => (
                        <UserAvatar key={a.id} user={a} px={20} className="ring-2 ring-surface" />
                      ))}
                    </div>
                    {i.numComments ? (
                      <span className="flex items-center gap-1">
                        <CommentIcon className="size-3.5" />
                        {i.numComments}
                      </span>
                    ) : null}
                  </div>
                </div>
              </StaggerItem>
            ))}
          </Stagger>
        )}
      </div>
    </div>
  );
}
