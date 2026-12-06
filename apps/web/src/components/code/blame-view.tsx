'use client';

import NextLink from 'next/link';
import useSWR from 'swr';
import { api } from '@/lib/api';
import type { BlameRange } from '@/lib/types';
import { RelativeTime } from '@/components/ui/time';
import { UserAvatar } from '@/components/ui/user-avatar';
import { CodeSkeleton } from '@/components/ui/skeletons';

/** Blame: commit info per range, highlighted code per line */
export function BlameView({ owner, repo, ranges, language }: { owner: string; repo: string; ranges: BlameRange[]; language: string }) {
  const code = ranges.flatMap((r) => r.lines.map((l) => l.content)).join('\n');
  const { data } = useSWR(['blame-hl', code, language], () => api.post<{ lines: string[] }>('/highlight', { code, language }).then((r) => r.lines));
  if (!data) return <CodeSkeleton lines={16} />;
  let idx = 0;
  return (
    <div className="overflow-x-auto rounded-2xl border border-separator bg-surface" data-testid="blame-view">
      <table className="code-table hl">
        <tbody>
          {ranges.map((r, ri) =>
            r.lines.map((l, li) => {
              const html = data[idx] ?? '';
              idx += 1;
              return (
                <tr key={`${ri}-${li}`} className={li === 0 && ri > 0 ? 'border-t border-separator' : ''} data-testid={li === 0 ? 'blame-range' : undefined}>
                  <td className="w-72 max-w-72 border-r border-separator px-3 align-top text-xs">
                    {li === 0 ? (
                      <div className="flex items-center gap-2 py-1">
                        <UserAvatar user={r.author.user ?? { username: r.author.name, avatarUrl: null }} px={16} link={Boolean(r.author.user)} />
                        <NextLink href={`/${owner}/${repo}/commit/${r.sha}`} className="min-w-0 flex-1 truncate font-sans hover:text-accent hover:underline" title={r.summary}>
                          {r.summary}
                        </NextLink>
                        <RelativeTime date={r.author.date} className="shrink-0 text-muted" />
                      </div>
                    ) : null}
                  </td>
                  <td className="ln">{l.lineNo}</td>
                  <td className="code" dangerouslySetInnerHTML={{ __html: html || ' ' }} />
                </tr>
              );
            }),
          )}
        </tbody>
      </table>
    </div>
  );
}
