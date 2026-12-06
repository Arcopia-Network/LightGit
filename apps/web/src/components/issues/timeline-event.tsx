'use client';

import { CircleCheck, CircleExclamation, Tag, Person, Flag, Pencil, Lock, LockOpen, Link as LinkIcon, CodeMerge, CodeCommit, Eye, ArrowUpFromLine, TrashBin, LayoutColumns3, CircleXmark } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import type { TimelineItem } from '@/lib/types';
import { RelativeTime } from '@/components/ui/time';
import { UserAvatar } from '@/components/ui/user-avatar';
import { rich } from '@/lib/rich';

const ICONS: Record<string, ReactNode> = {
  closed: <CircleCheck className="size-4 text-[oklch(0.6_0.2_300)]" />,
  reopened: <CircleExclamation className="size-4 text-success" />,
  labeled: <Tag className="size-4" />,
  unlabeled: <Tag className="size-4" />,
  assigned: <Person className="size-4" />,
  unassigned: <Person className="size-4" />,
  milestoned: <Flag className="size-4" />,
  demilestoned: <Flag className="size-4" />,
  renamed: <Pencil className="size-4" />,
  locked: <Lock className="size-4" />,
  unlocked: <LockOpen className="size-4" />,
  referenced: <LinkIcon className="size-4" />,
  commit_referenced: <CodeCommit className="size-4" />,
  merged: <CodeMerge className="size-4 text-[oklch(0.6_0.2_300)]" />,
  review_requested: <Eye className="size-4" />,
  pushed: <ArrowUpFromLine className="size-4" />,
  branch_deleted: <TrashBin className="size-4" />,
  moved_column: <LayoutColumns3 className="size-4" />,
  review_dismissed: <CircleXmark className="size-4" />,
  reviewed: <Eye className="size-4" />,
  ready_for_review: <Eye className="size-4" />,
  base_changed: <Pencil className="size-4" />,
};

/** One-line timeline entry for issue / PR events */
export function TimelineEvent({ item, owner, repo }: { item: TimelineItem; owner: string; repo: string }) {
  const t = useTranslations('issues.events');
  const e = item.event!;
  const p = e.payload as Record<string, string | number | undefined>;
  const time = <RelativeTime date={item.createdAt} />;
  const strong = (s: unknown) => <span className="font-semibold text-foreground">{String(s ?? '')}</span>;
  let text: ReactNode;
  switch (e.kind) {
    case 'closed':
    case 'reopened':
    case 'locked':
    case 'unlocked':
    case 'head_ref_force_pushed':
      text = rich(t, e.kind, { time: time });
      break;
    case 'labeled':
    case 'unlabeled':
      text = rich(t, e.kind, { label: strong(p.name), time: time });
      break;
    case 'assigned':
    case 'unassigned':
    case 'review_requested':
      text = rich(t, e.kind, { user: strong(p.user ?? p.reviewer ?? p.team), time: time });
      break;
    case 'milestoned':
    case 'demilestoned':
      text = rich(t, e.kind, { milestone: strong(p.title ?? p.milestone ?? ''), time: time });
      break;
    case 'renamed':
      text = rich(t, 'renamed', { from: <del>{String(p.from ?? '')}</del>, to: strong(p.to), time: time });
      break;
    case 'referenced':
      text = rich(t, 'referenced', {
        source: (p.url ? <NextLink href={String(p.url)} className="font-semibold text-foreground hover:text-accent">{String(p.title ?? p.source ?? p.url)}</NextLink> : strong(p.source ?? p.title)),
        time: time,
      });
      break;
    case 'commit_referenced':
      text = rich(t, 'committed', { time: time });
      break;
    case 'merged':
      text = rich(t, 'merged', { sha: <NextLink href={`/${owner}/${repo}/commit/${String(p.sha ?? '')}`} className="font-mono text-foreground hover:text-accent">{String(p.sha ?? '').slice(0, 7)}</NextLink>, base: strong(p.base), time: time });
      break;
    default:
      text = rich(t, 'other', { kind: e.kind.replace(/_/g, ' '), time: time });
  }
  return (
    <div className="relative flex items-center gap-3 py-2 pl-[3.25rem] text-sm text-muted" data-testid={`event-${e.kind}`}>
      <span className="absolute left-[1.05rem] flex size-7 items-center justify-center rounded-full border border-separator bg-background text-muted">{ICONS[e.kind] ?? <CircleExclamation className="size-4" />}</span>
      <UserAvatar user={e.actor ?? { username: 'ghost', avatarUrl: null }} px={18} link={Boolean(e.actor)} />
      <span className="font-semibold text-foreground">{e.actor?.username ?? 'ghost'}</span>
      <span>{text}</span>
    </div>
  );
}
