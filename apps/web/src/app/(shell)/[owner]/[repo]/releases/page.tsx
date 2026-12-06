import type { Metadata } from 'next';
import NextLink from 'next/link';
import { getTranslations } from 'next-intl/server';
import { Plus, Tag } from '@gravity-ui/icons';
import { apiRepoPath, canWrite, loadRepo } from '@/lib/repo';
import { serverApi } from '@/lib/server';
import type { Page, Release } from '@/lib/types';
import { ReleaseCard } from '@/components/releases/release-card';
import { Empty } from '@/components/ui/empty';
import { Pager } from '@/components/ui/pager';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('releases'))('title') };
}

export default async function ReleasesPage({ params, searchParams }: { params: Promise<{ owner: string; repo: string }>; searchParams: Promise<{ page?: string }> }) {
  const { owner, repo: name } = await params;
  const page = Math.max(1, Number((await searchParams).page ?? 1) || 1);
  const t = await getTranslations('releases');
  const repo = await loadRepo(owner, name);
  const api = await serverApi();
  const res = await api.get<Page<Release>>(`${apiRepoPath(owner, name)}/releases`, { page, limit: 10 });
  const latest = await api.find<Release>(`${apiRepoPath(owner, name)}/releases/latest`);
  const writable = canWrite(repo, 'releases');
  const html = await Promise.all(res.data.map((r) => (r.body ? api.post<{ html: string }>('/markdown', { text: r.body, context: `${owner}/${name}` }).then((x) => x.html) : Promise.resolve(''))));
  return (
    <div>
      <div className="mb-6 flex items-center justify-between">
        <h1 className="text-xl font-semibold">{t('title')}</h1>
        <div className="flex gap-2">
          <NextLink href={`/${owner}/${name}/tags`} className="button button--secondary button--sm">
            <Tag className="size-4" />
            Tags
          </NextLink>
          {writable ? (
            <NextLink href={`/${owner}/${name}/releases/new`} className="button button--primary button--sm" data-testid="new-release">
              <Plus className="size-4" />
              {t('newRelease')}
            </NextLink>
          ) : null}
        </div>
      </div>
      {res.data.length === 0 ? (
        <Empty icon={<Tag />} title={t('empty')} />
      ) : (
        <div className="flex flex-col gap-6">
          {res.data.map((r, i) => (
            <ReleaseCard key={r.id} owner={owner} repo={name} release={r} html={html[i] ?? ''} isLatest={latest?.id === r.id} canEdit={writable} />
          ))}
        </div>
      )}
      <Pager page={page} total={res.total} limit={10} />
    </div>
  );
}
