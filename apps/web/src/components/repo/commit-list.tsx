import NextLink from 'next/link';
import { getFormatter, getTranslations } from 'next-intl/server';
import { CodeCommit } from '@gravity-ui/icons';
import type { Commit } from '@/lib/types';
import { UserAvatar } from '@/components/ui/user-avatar';
import { RelativeTime } from '@/components/ui/time';
import { CopyButton } from '@/components/ui/copy-button';
import { SignatureBadge } from './signature-badge';
import { treeUrl } from '@/lib/paths';

/** Commits grouped by day */
export async function CommitList({ owner, repo, commits }: { owner: string; repo: string; commits: Commit[] }) {
  const t = await getTranslations('commits');
  const format = await getFormatter();
  const groups = new Map<string, Commit[]>();
  for (const c of commits) {
    const day = c.committer.date.slice(0, 10);
    groups.set(day, [...(groups.get(day) ?? []), c]);
  }
  return (
    <div className="flex flex-col gap-6" data-testid="commit-list">
      {[...groups.entries()].map(([day, list]) => (
        <section key={day}>
          <h3 className="mb-2 flex items-center gap-2 text-sm text-muted">
            <CodeCommit className="size-4" />
            {t('commitsOn', { date: format.dateTime(new Date(day), { dateStyle: 'medium', timeZone: 'UTC' }) })}
          </h3>
          <ul className="divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface">
            {list.map((c) => (
              <li key={c.sha} className="flex items-center gap-3 px-4 py-3 hover:bg-default/40">
                <div className="min-w-0 flex-1">
                  <NextLink href={`/${owner}/${repo}/commit/${c.sha}`} className="block truncate font-medium hover:text-accent hover:underline">
                    {c.title}
                  </NextLink>
                  <div className="mt-1 flex items-center gap-1.5 text-xs text-muted">
                    <UserAvatar user={c.author.user ?? { username: c.author.name, avatarUrl: null }} px={16} link={Boolean(c.author.user)} />
                    <span className="font-semibold text-foreground">{c.author.user?.username ?? c.author.name}</span>
                    <RelativeTime date={c.committer.date} />
                  </div>
                </div>
                <SignatureBadge signature={c.signature} />
                <div className="flex items-center rounded-lg border border-separator">
                  <NextLink href={`/${owner}/${repo}/commit/${c.sha}`} className="px-2 py-1 font-mono text-xs hover:text-accent">
                    {c.shortSha.slice(0, 7)}
                  </NextLink>
                  <CopyButton value={c.sha} />
                </div>
                <NextLink href={treeUrl(owner, repo, c.sha)} className="button button--ghost button--sm hidden md:inline-flex" aria-label={t('browseFiles')}>
                  {'<>'}
                </NextLink>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
