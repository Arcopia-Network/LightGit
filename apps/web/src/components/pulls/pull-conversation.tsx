'use client';

import { useRouter } from 'next/navigation';
import type { PullRequest, TimelineItem } from '@/lib/types';
import { IssueDetail } from '@/components/issues/issue-detail';
import { MergeBox } from './merge-box';
import { Reviewers } from './reviewers';
import { PullMeta } from './pull-header';

export function PullConversation({ owner, repo, pull, timeline, canMerge, deleteBranchDefault }: { owner: string; repo: string; pull: PullRequest; timeline: TimelineItem[]; canMerge: boolean; deleteBranchDefault: boolean }) {
  const router = useRouter();
  return (
    <IssueDetail
      owner={owner}
      repo={repo}
      initial={pull}
      initialTimeline={timeline}
      headerExtra={<PullMeta pull={pull} />}
      beforeComposer={<MergeBox owner={owner} repo={repo} pull={pull} canMerge={canMerge} deleteBranchDefault={deleteBranchDefault} />}
      hideStateButton={pull.merged}
      sidebarTop={<Reviewers owner={owner} repo={repo} pull={pull} canTriage={Boolean(pull.viewer?.canTriage)} onChange={() => router.refresh()} />}
    />
  );
}
