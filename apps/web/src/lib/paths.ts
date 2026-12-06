import { encodePath } from './api';

/** URL helpers shared by server and client components */
export function treeUrl(owner: string, repo: string, ref: string, path = ''): string {
  return `/${owner}/${repo}/src/${encodePath(ref)}${path ? `/${encodePath(path)}` : ''}`;
}

export function blameUrl(owner: string, repo: string, ref: string, path: string): string {
  return `/${owner}/${repo}/blame/${encodePath(ref)}/${encodePath(path)}`;
}

export function commitsUrl(owner: string, repo: string, ref: string, path = ''): string {
  return `/${owner}/${repo}/commits/${encodePath(ref)}${path ? `/${encodePath(path)}` : ''}`;
}

export function rawUrl(owner: string, repo: string, ref: string, path: string): string {
  return `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/raw/${encodePath(path)}?ref=${encodeURIComponent(ref)}`;
}

export function apiBase(owner: string, repo: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}
