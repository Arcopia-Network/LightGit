import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { ApiError } from '@/lib/api';
import { apiRepoPath, canWrite, loadRefs, loadRepo } from '@/lib/repo';
import { serverApiRaw, getMe } from '@/lib/server';
import type { Commit, Diff } from '@/lib/types';
import { ComparePicker } from '@/components/repo/compare-picker';
import { CreatePullForm } from '@/components/pulls/create-pull-form';
import { DiffView } from '@/components/code/diff-view';
import { Empty } from '@/components/ui/empty';
import { CodeCompare } from '@gravity-ui/icons';
import { CommitList } from '@/components/repo/commit-list';

type Params = Promise<{ owner: string; repo: string; spec?: string[] }>;

interface CompareResult {
  base: { ref: string; sha: string; repo: string };
  head: { ref: string; sha: string; repo: string };
  mergeBase: string | null;
  ahead: number;
  behind: number;
  mergeable: boolean;
  commits: Commit[];
  diff: Diff;
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { owner, repo } = await params;
  return { title: `${(await getTranslations('commits'))('compare')} · ${owner}/${repo}` };
}

export default async function ComparePage({ params }: { params: Params }) {
  const { owner, repo: name, spec } = await params;
  const t = await getTranslations('commits');
  const repo = await loadRepo(owner, name);
  const me = await getMe();
  if (repo.isEmpty) return <Empty icon={<CodeCompare />} title={t('nothingToCompare')} />;
  const refs = await loadRefs(owner, name);
  const raw = decodeURIComponent((spec ?? []).join('/'));
  const m = /^(.+?)\.\.\.(.+)$/.exec(raw);
  const baseRef = m?.[1] ?? repo.defaultBranch;
  const headRef = m?.[2] ?? '';

  let result: CompareResult | null = null;
  let error: string | null = null;
  if (headRef) {
    try {
      result = await (await serverApiRaw()).get<CompareResult>(`${apiRepoPath(owner, name)}/compare/${encodeURIComponent(`${baseRef}...${headRef}`)}`);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      error = err.message;
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold">{t('compare')}</h1>
        <p className="text-sm text-muted">{t('compareHelp')}</p>
      </div>
      <ComparePicker owner={owner} repo={name} base={baseRef} head={headRef} branches={refs.branches.map((b) => b.name)} />
      {error ? <p className="rounded-xl bg-danger/10 px-4 py-2 text-sm text-danger">{error}</p> : null}
      {result ? (
        <>
          <p className={`text-sm font-medium ${result.mergeable ? 'text-success' : 'text-warning'}`} data-testid="compare-mergeable">
            {result.ahead === 0 ? t('nothingToCompare') : result.mergeable ? t('ableToMerge') : t('cannotMerge')}
          </p>
          {result.ahead > 0 && me && repo.enabledUnits.includes('pulls') ? (
            <CreatePullForm owner={owner} repo={name} base={baseRef} head={headRef} defaultTitle={result.commits.length === 1 ? (result.commits[0]?.title ?? '') : headRef.replace(/^.*:/, '').replace(/[-_]/g, ' ')} defaultBody={result.commits.length === 1 ? (result.commits[0]?.body ?? '') : ''} canTriage={canWrite(repo, 'pulls')} />
          ) : null}
          {result.commits.length ? <CommitList owner={owner} repo={name} commits={result.commits} /> : null}
          {result.diff.files.length ? <DiffView diff={result.diff} /> : null}
        </>
      ) : null}
    </div>
  );
}
