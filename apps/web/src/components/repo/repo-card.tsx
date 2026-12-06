import NextLink from 'next/link';
import { Chip } from '@heroui/react';
import { getTranslations } from 'next-intl/server';
import { Star, CodeFork, Lock, ClockArrowRotateLeft } from '@gravity-ui/icons';
import type { Repo } from '@/lib/types';
import { RelativeTime } from '@/components/ui/time';
import { UserAvatar } from '@/components/ui/user-avatar';

/** Repository summary used by explore, profile and search result lists */
export async function RepoCard({ repo }: { repo: Repo }) {
  const t = await getTranslations('repo');
  const tc = await getTranslations('common');
  return (
    <article className="flex flex-col gap-2 rounded-2xl border border-separator bg-surface p-4" data-testid="repo-card">
      <div className="flex items-start gap-2">
        <UserAvatar user={repo.owner} px={20} />
        <NextLink href={`/${repo.owner.username}/${repo.name}`} className="min-w-0 truncate text-base font-semibold text-accent hover:underline">
          {repo.owner.username}/{repo.name}
        </NextLink>
        {repo.isPrivate ? <Lock className="mt-1 size-3.5 shrink-0 text-muted" role="img" aria-label={t('private')} /> : null}
        {repo.isFork ? <Chip size="sm" variant="soft" className="ml-auto shrink-0">{tc('fork')}</Chip> : null}
        {repo.isArchived ? <Chip size="sm" variant="soft" color="warning" className="ml-auto shrink-0">{t('archived')}</Chip> : null}
      </div>
      {repo.description ? <p className="line-clamp-2 text-sm text-muted">{repo.description}</p> : null}
      <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
        <span className="flex items-center gap-1">
          <Star className="size-3.5" />
          {repo.numStars}
        </span>
        <span className="flex items-center gap-1">
          <CodeFork className="size-3.5" />
          {repo.numForks}
        </span>
        <span className="flex items-center gap-1">
          <ClockArrowRotateLeft className="size-3.5" />
          <RelativeTime date={repo.updatedAt} />
        </span>
      </div>
      {repo.topics.length ? (
        <div className="flex flex-wrap gap-1.5">
          {repo.topics.slice(0, 6).map((topic) => (
            <NextLink key={topic} href={`/explore?topic=${encodeURIComponent(topic)}`} className="rounded-full bg-default px-2 py-0.5 text-xs hover:bg-accent/10">
              {topic}
            </NextLink>
          ))}
        </div>
      ) : null}
    </article>
  );
}
