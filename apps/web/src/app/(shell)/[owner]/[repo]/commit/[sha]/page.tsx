import type { Metadata } from 'next';
import NextLink from 'next/link';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { ApiError } from '@/lib/api';
import { apiRepoPath, loadRepo } from '@/lib/repo';
import { serverApi } from '@/lib/server';
import type { CommitDetail } from '@/lib/types';
import { treeUrl } from '@/lib/paths';
import { DiffView } from '@/components/code/diff-view';
import { UserAvatar } from '@/components/ui/user-avatar';
import { RelativeTime } from '@/components/ui/time';
import { SignatureBadge } from '@/components/repo/signature-badge';
import { StatusIcon } from '@/components/repo/status-icon';
import { CopyButton } from '@/components/ui/copy-button';

type Params = Promise<{ owner: string; repo: string; sha: string }>;

async function load(owner: string, repo: string, sha: string) {
  try {
    return await (await serverApi()).get<CommitDetail>(`${apiRepoPath(owner, repo)}/commits/${encodeURIComponent(sha)}`);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 422)) notFound();
    throw err;
  }
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { owner, repo, sha } = await params;
  const c = await load(owner, repo, sha);
  return { title: `${c.title} · ${owner}/${repo}@${c.sha.slice(0, 7)}` };
}

export default async function CommitPage({ params }: { params: Params }) {
  const { owner, repo: name, sha } = await params;
  const t = await getTranslations('commits');
  await loadRepo(owner, name);
  const c = await load(owner, name, sha);
  return (
    <div className="flex flex-col gap-6">
      <div className="rounded-2xl border border-separator bg-surface">
        <div className="flex flex-wrap items-start gap-3 px-5 py-4">
          <div className="min-w-0 flex-1">
            <h1 className="text-xl font-semibold" data-testid="commit-title">
              {c.title}
            </h1>
            {c.body ? <pre className="mt-3 whitespace-pre-wrap font-sans text-sm text-muted">{c.body}</pre> : null}
          </div>
          <div className="flex items-center gap-2">
            {c.statuses.length ? (
              <span className="flex items-center gap-1" title={c.statuses.map((s) => `${s.context}: ${s.state}`).join('\n')}>
                <StatusIcon status={c.statuses.some((s) => s.state === 'failure' || s.state === 'error') ? 'failure' : c.statuses.every((s) => s.state === 'success') ? 'success' : 'in_progress'} />
              </span>
            ) : null}
            <NextLink href={treeUrl(owner, name, c.sha)} className="button button--secondary button--sm">
              {t('browseFiles')}
            </NextLink>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-separator bg-default/40 px-5 py-2.5 text-sm">
          <UserAvatar user={c.author.user ?? { username: c.author.name, avatarUrl: null }} px={20} link={Boolean(c.author.user)} />
          <span className="font-semibold">{c.author.user?.username ?? c.author.name}</span>
          <span className="text-muted">
            <RelativeTime date={c.committer.date} />
          </span>
          <SignatureBadge signature={c.signature} />
          {c.branches.length ? <span className="text-xs text-muted">{t('onBranches', { branches: c.branches.join(', ') })}</span> : null}
          <span className="ml-auto flex items-center gap-2 text-xs text-muted">
            {t('parent', { count: c.parents.length })}{' '}
            {c.parents.map((p) => (
              <NextLink key={p} href={`/${owner}/${name}/commit/${p}`} className="font-mono hover:text-accent">
                {p.slice(0, 7)}
              </NextLink>
            ))}
            <span className="font-mono text-foreground" data-testid="commit-sha">
              {c.sha}
            </span>
            <CopyButton value={c.sha} />
          </span>
        </div>
      </div>
      <DiffView diff={c.diff} />
    </div>
  );
}
