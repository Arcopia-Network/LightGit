import 'server-only';
import { cache } from 'react';
import { notFound } from 'next/navigation';
import { ApiError } from './api';
import { apiRepoPath } from './repo';
import { serverApi } from './server';
import type { PullRequest } from './types';

export const loadPull = cache(async (owner: string, repo: string, index: string): Promise<PullRequest & { reactions: PullRequest['reactions']; viewer: PullRequest['viewer'] }> => {
  if (!/^\d+$/.test(index)) notFound();
  const api = await serverApi();
  try {
    // The issue endpoint carries reactions + viewer permissions; the pull endpoint the PR fields
    const [pull, issue] = await Promise.all([api.get<PullRequest>(`${apiRepoPath(owner, repo)}/pulls/${index}`), api.get<PullRequest>(`${apiRepoPath(owner, repo)}/issues/${index}`)]);
    return { ...pull, reactions: issue.reactions, viewer: issue.viewer };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  }
});
