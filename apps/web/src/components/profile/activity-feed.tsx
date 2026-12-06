import NextLink from 'next/link';
import { getTranslations } from 'next-intl/server';
import type { Activity } from '@/lib/types';
import { rich } from '@/lib/rich';
import { RelativeTime } from '@/components/ui/time';
import { UserAvatar } from '@/components/ui/user-avatar';

/**
 * Timeline of domain activity. Each row renders through the `activity`
 * namespace, so an unknown kind still produces a readable sentence.
 */
export async function ActivityFeed({ items }: { items: Activity[] }) {
  const t = await getTranslations('activity');
  const kinds = new Set(['create_repo', 'fork', 'push', 'create_branch', 'create_tag', 'create_issue', 'close_issue', 'reopen_issue', 'create_pull', 'merge_pull', 'close_pull', 'comment', 'star', 'create_release', 'wiki_edit']);
  return (
    <ol className="flex flex-col" data-testid="activity-feed">
      {items.map((a) => {
        const payload = a.payload as Record<string, string | number | undefined>;
        const values = {
          repo: a.repo ? (
            <NextLink href={`/${a.repo.fullName}`} className="font-medium text-accent hover:underline">
              {a.repo.fullName}
            </NextLink>
          ) : (
            ''
          ),
          ref: String(payload.ref ?? a.refName ?? ''),
          count: Number(payload.count ?? 0),
          title: String(payload.title ?? ''),
          kind: a.kind,
        };
        return (
          <li key={a.id} className="flex items-start gap-3 border-b border-separator py-3 last:border-0">
            <UserAvatar user={a.actor} px={28} />
            <div className="min-w-0 flex-1 text-sm">
              <div>
                {a.actor ? (
                  <NextLink href={`/${a.actor.username}`} className="font-semibold hover:text-accent">
                    {a.actor.username}
                  </NextLink>
                ) : null}{' '}
                {rich(t, kinds.has(a.kind) ? (a.kind as 'push') : 'other', values)}
              </div>
              <RelativeTime date={a.createdAt} className="text-xs text-muted" />
            </div>
          </li>
        );
      })}
    </ol>
  );
}
