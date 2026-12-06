'use client';

import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { Chip } from '@heroui/react';
import type { Issue, Page } from '@/lib/types';
import { IssueStateIcon } from '@/components/issues/issue-list';
import { LabelChip } from '@/components/issues/label-chip';
import { UserAvatar } from '@/components/ui/user-avatar';
import { RelativeTime } from '@/components/ui/time';
import { Empty } from '@/components/ui/empty';
import { Pager } from '@/components/ui/pager';

type Row = Issue & { repo: { owner: string; name: string; fullName: string }; pull?: { state: string; isDraft: boolean; reviewState: string; head: string; base: string } | null };

const FILTERS = ['created', 'assigned', 'mentioned', 'review_requested'] as const;

/**
 * Issues or pull requests across all repositories that involve the viewer.
 * Rendered from the server result; tab and state links keep the page working
 * without JavaScript.
 */
export function MyIssues({ type, initial, filter, state, open, closed }: { type: 'issues' | 'pulls'; initial: Page<Row>; filter: string; state: 'open' | 'closed'; open: number; closed: number }) {
  const t = useTranslations('dashboard');
  const ti = useTranslations('issues');
  const tc = useTranslations('common');
  const params = useSearchParams();
  const [rows] = useState(initial.data);
  const base = type === 'pulls' ? '/pulls' : '/issues';
  const href = (patch: Record<string, string>) => {
    const q = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(patch)) q.set(k, v);
    q.delete('page');
    return `${base}?${q.toString()}`;
  };
  const filters = type === 'pulls' ? (['created', 'review_requested', 'assigned', 'mentioned'] as const) : FILTERS;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex overflow-hidden rounded-xl border border-separator">
          {(['open', 'closed'] as const).map((s) => (
            <NextLink key={s} href={href({ state: s })} aria-current={state === s ? 'page' : undefined} data-testid={`my-${s}`} className={`px-3 py-1.5 text-sm ${state === s ? 'bg-default font-semibold' : 'text-muted hover:text-foreground'}`}>
              {s === 'open' ? ti('showOpen') : ti('showClosed')} <span className="tabular-nums">{s === 'open' ? open : closed}</span>
            </NextLink>
          ))}
        </div>
        <nav className="flex flex-wrap gap-1" aria-label={t('title')}>
          {filters.map((f) => (
            <NextLink key={f} href={href({ filter: f, state })} aria-current={filter === f ? 'page' : undefined} data-testid={`my-filter-${f}`} className={`rounded-lg px-2.5 py-1 text-sm ${filter === f ? 'bg-accent/10 font-semibold text-accent' : 'text-muted hover:text-foreground'}`}>
              {f === 'created' ? tc('created') : f === 'assigned' ? tc('assigned') : f === 'mentioned' ? tc('mentioned') : tc('reviewRequested')}
            </NextLink>
          ))}
        </nav>
      </div>
      {rows.length ? (
        <ul className="divide-y divide-separator rounded-xl border border-separator bg-surface" data-testid="my-issue-rows">
          {rows.map((i) => (
            <li key={i.id} className="flex items-start gap-3 px-4 py-3">
              <IssueStateIcon issue={i} className="mt-1 size-4" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <NextLink href={`/${i.repo.fullName}/${i.isPull ? 'pulls' : 'issues'}/${i.number}`} className="font-semibold hover:text-accent">
                    {i.title}
                  </NextLink>
                  {i.labels.slice(0, 3).map((l) => (
                    <LabelChip key={l.id} label={l} />
                  ))}
                </div>
                <div className="text-xs text-muted">
                  {i.repo.fullName} #{i.number} · <RelativeTime date={i.updatedAt} />
                </div>
              </div>
              {i.pull?.isDraft ? <Chip size="sm" variant="soft">{tc('draft')}</Chip> : null}
              {i.author ? <UserAvatar user={i.author} px={24} /> : null}
            </li>
          ))}
        </ul>
      ) : (
        <Empty title={type === 'pulls' ? ti('noPulls') : ti('noIssues')} />
      )}
      <Pager page={initial.page} total={initial.total} limit={initial.limit} />
    </div>
  );
}
