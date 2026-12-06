import type { ReactNode } from 'react';
import { loadPull } from '@/lib/pull';
import { PullTabs } from '@/components/pulls/pull-header';

/**
 * Pull request shell: the sub-tabs (Conversation / Commits / Files) sit on top
 * of every PR page; the conversation page renders the full header itself.
 */
export default async function PullLayout({ children, params }: { children: ReactNode; params: Promise<{ owner: string; repo: string; index: string }> }) {
  const { owner, repo, index } = await params;
  const pull = await loadPull(owner, repo, index);
  return (
    <div className="flex flex-col gap-6">
      <PullTabs owner={owner} repo={repo} pull={pull} />
      {children}
    </div>
  );
}
