import 'server-only';
import { cache } from 'react';
import { serverApi } from './server';
import type { Branch, RepoDetail, Tag } from './types';

/** Load a repository once per request (shared by the layout and pages) */
export const loadRepo = cache(async (owner: string, repo: string): Promise<RepoDetail> => {
  return await (await serverApi()).get<RepoDetail>(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
});

export const loadRefs = cache(async (owner: string, repo: string): Promise<{ branches: Branch[]; tags: Tag[] }> => {
  const api = await serverApi();
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const [branches, tags] = await Promise.all([api.get<Branch[]>(`${base}/branches`), api.get<Tag[]>(`${base}/tags`)]);
  return { branches, tags };
});

/**
 * Split "<ref>/<path>" where the ref itself may contain slashes
 * (feature/x). The longest prefix that is a known branch / tag / sha wins.
 */
export function splitRefPath(segments: string[], refs: { branches: Branch[]; tags: Tag[] }, defaultBranch: string): { ref: string; path: string } {
  const decoded = segments.map((s) => decodeURIComponent(s));
  const known = new Set([...refs.branches.map((b) => b.name), ...refs.tags.map((t) => t.name)]);
  for (let i = decoded.length; i >= 1; i -= 1) {
    const candidate = decoded.slice(0, i).join('/');
    if (known.has(candidate) || /^[0-9a-f]{7,40}$/.test(candidate)) return { ref: candidate, path: decoded.slice(i).join('/') };
  }
  if (decoded.length === 0) return { ref: defaultBranch, path: '' };
  return { ref: decoded[0] ?? defaultBranch, path: decoded.slice(1).join('/') };
}

export function canWrite(repo: RepoDetail, unit = 'code'): boolean {
  const p = repo.permissions[unit];
  return p === 'write' || p === 'admin' || p === 'owner';
}

export function canAdmin(repo: RepoDetail): boolean {
  return repo.permission === 'admin' || repo.permission === 'owner';
}

export function repoPath(repo: { owner: { username: string }; name: string }): string {
  return `/${repo.owner.username}/${repo.name}`;
}

export function apiRepoPath(owner: string, repo: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}
