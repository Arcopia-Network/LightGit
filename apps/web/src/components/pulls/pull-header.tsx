'use client';

import NextLink from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Comment as CommentIcon, CodeCommit, FileText } from '@gravity-ui/icons';
import { motion } from 'motion/react';
import type { PullRequest } from '@/lib/types';
import { CopyButton } from '@/components/ui/copy-button';
import { rich } from '@/lib/rich';

/** "X wants to merge N commits into base from head" + PR sub-tabs */
export function PullMeta({ pull }: { pull: PullRequest }) {
  const t = useTranslations('pulls');
  const ref = (s: string) => <code className="rounded-md bg-accent/10 px-1.5 py-0.5 font-mono text-xs text-accent">{s}</code>;
  const headLabel = pull.head.repo && pull.head.repo !== pull.base.repo ? `${pull.head.repo.split('/')[0]}:${pull.head.ref}` : pull.head.ref;
  return (
    <span className="flex flex-wrap items-center gap-1" data-testid="pull-meta">
      {rich(t, pull.merged ? 'mergedInto' : 'wantsToMerge', {
        author: <span className="font-semibold text-foreground">{pull.author?.username ?? 'ghost'}</span>,
        count: pull.numCommits,
        base: ref(pull.base.ref),
        head: ref(headLabel),
      })}
      <CopyButton value={headLabel} />
    </span>
  );
}

export function PullTabs({ owner, repo, pull }: { owner: string; repo: string; pull: PullRequest }) {
  const t = useTranslations('pulls');
  const pathname = usePathname();
  const base = `/${owner}/${repo}/pulls/${pull.number}`;
  const tabs = [
    { href: base, label: t('conversation'), icon: CommentIcon, count: pull.numComments, active: pathname === base },
    { href: `${base}/commits`, label: t('commits'), icon: CodeCommit, count: pull.numCommits, active: pathname === `${base}/commits` },
    { href: `${base}/files`, label: t('files'), icon: FileText, count: pull.numFilesChanged, active: pathname === `${base}/files` },
  ];
  return (
    <nav className="flex items-center gap-1 border-b border-separator" aria-label={t('title')}>
      {tabs.map((tab) => (
        <NextLink key={tab.href} href={tab.href} className={`relative flex items-center gap-2 px-3 py-2.5 text-sm ${tab.active ? 'font-semibold' : 'text-muted hover:text-foreground'}`} aria-current={tab.active ? 'page' : undefined} data-testid={`pull-tab-${tab.href.split('/').pop()}`}>
          <tab.icon className="size-4" />
          {tab.label}
          <span className="rounded-full bg-default px-1.5 text-xs tabular-nums">{tab.count}</span>
          {tab.active ? <motion.span layoutId="pull-tab" className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-accent" /> : null}
        </NextLink>
      ))}
      <span className="ml-auto font-mono text-xs">
        <span className="text-success">+{pull.additions}</span> <span className="text-danger">−{pull.deletions}</span>
      </span>
    </nav>
  );
}
