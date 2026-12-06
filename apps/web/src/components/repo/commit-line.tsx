import NextLink from 'next/link';
import type { Commit } from '@/lib/types';
import { UserAvatar } from '@/components/ui/user-avatar';
import { RelativeTime } from '@/components/ui/time';
import { SignatureBadge } from './signature-badge';

/** Compact "latest commit" row (avatar, author, title, sha, time) */
export function CommitLine({ owner, repo, commit, count, historyHref, historyLabel }: { owner: string; repo: string; commit: Commit; count?: number; historyHref?: string; historyLabel?: string }) {
  const author = commit.author.user ?? { username: commit.author.name, avatarUrl: null };
  return (
    <div className="flex items-center gap-3 rounded-t-2xl bg-default/50 px-4 py-2.5 text-sm" data-testid="latest-commit">
      <UserAvatar user={author} px={22} link={Boolean(commit.author.user)} />
      <span className="font-semibold">{commit.author.user?.username ?? commit.author.name}</span>
      <NextLink href={`/${owner}/${repo}/commit/${commit.sha}`} className="min-w-0 flex-1 truncate text-muted hover:text-accent hover:underline">
        {commit.title}
      </NextLink>
      <SignatureBadge signature={commit.signature} />
      <NextLink href={`/${owner}/${repo}/commit/${commit.sha}`} className="font-mono text-xs text-muted hover:text-accent">
        {commit.shortSha}
      </NextLink>
      <RelativeTime date={commit.committer.date} className="whitespace-nowrap text-xs text-muted" />
      {historyHref ? (
        <NextLink href={historyHref} className="whitespace-nowrap text-xs font-semibold hover:text-accent">
          {historyLabel ?? (count !== undefined ? String(count) : '')}
        </NextLink>
      ) : null}
    </div>
  );
}
