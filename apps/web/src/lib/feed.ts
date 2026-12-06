import 'server-only';
import type { Issue, Page } from '@/lib/types';
import { serverApi } from '@/lib/server';

export const MY_FILTERS = ['created', 'assigned', 'mentioned', 'review_requested'] as const;
export type MyFilter = (typeof MY_FILTERS)[number];

export type MyIssue = Issue & { repo: { owner: string; name: string; fullName: string }; pull?: { state: string; isDraft: boolean; reviewState: string; head: string; base: string } | null };

/** Issues or pull requests across repositories that involve the signed-in user */
export async function loadMyIssues(type: 'issues' | 'pulls', opts: { filter: MyFilter; state: 'open' | 'closed'; page: number }): Promise<Page<MyIssue> & { openCount: number; closedCount: number }> {
  return (await serverApi()).get<Page<MyIssue> & { openCount: number; closedCount: number }>('/user/issues', { type, filter: opts.filter, state: opts.state, page: opts.page, limit: 30 });
}
