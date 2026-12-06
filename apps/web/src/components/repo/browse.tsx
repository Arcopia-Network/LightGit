import { Breadcrumbs } from '@heroui/react';
import { ClockArrowRotateLeft, File } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { getTranslations } from 'next-intl/server';
import { ApiError } from '@/lib/api';
import { serverApi, serverApiRaw, getMeta } from '@/lib/server';
import { apiRepoPath, canWrite, loadRefs } from '@/lib/repo';
import { commitsUrl, rawUrl, treeUrl, blameUrl } from '@/lib/paths';
import type { FileContent, RepoDetail, Tree } from '@/lib/types';
import { FileTree } from './file-tree';
import { CommitLine } from './commit-line';
import { RefSelector } from './ref-selector';
import { CloneMenu } from './clone-menu';
import { FileView } from './file-view';
import { EmptyRepo } from './empty-repo';
import { RepoSidebar } from './repo-sidebar';
import { AddFileMenu } from './add-file-menu';
import { notFound } from 'next/navigation';

/** Code tab: directory listing (with README) or a single file */
export async function Browse({ repo, refName, path }: { repo: RepoDetail; refName: string; path: string }) {
  const t = await getTranslations('repo');
  const meta = await getMeta();
  const owner = repo.owner.username;
  const name = repo.name;
  if (repo.isEmpty) return <EmptyRepo repo={repo} sshEnabled={meta.ssh.enabled} />;

  const api = await serverApi();
  const base = apiRepoPath(owner, name);
  const refs = await loadRefs(owner, name);

  let tree: Tree | null = null;
  let file: FileContent | null = null;
  const raw = await serverApiRaw();
  try {
    tree = await raw.get<Tree>(`${base}/tree/${path.split('/').map(encodeURIComponent).join('/')}`, { ref: refName, lastCommits: true });
  } catch (err) {
    // 422: the path is a file, not a directory. Anything else is a missing ref or path.
    if (!(err instanceof ApiError)) throw err;
    if (err.status !== 422) {
      if (err.status === 404 || err.status === 403) notFound();
      throw err;
    }
  }
  if (!tree) file = await api.get<FileContent>(`${base}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, { ref: refName });

  const segments = path ? path.split('/') : [];
  const crumbs = (
    <Breadcrumbs className="min-w-0 text-sm" data-testid="breadcrumbs">
      <Breadcrumbs.Item href={treeUrl(owner, name, refName)}>
        <span className="font-semibold">{name}</span>
      </Breadcrumbs.Item>
      {segments.map((s, i) => (
        <Breadcrumbs.Item key={i} href={i < segments.length - 1 ? treeUrl(owner, name, refName, segments.slice(0, i + 1).join('/')) : undefined}>
          {s}
        </Breadcrumbs.Item>
      ))}
    </Breadcrumbs>
  );

  const toolbar = (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <RefSelector current={refName} branches={refs.branches} tags={refs.tags} basePath={`/${owner}/${name}/src`} path={file ? '' : path} />
      {crumbs}
      <div className="ml-auto flex items-center gap-2">
        {!file && canWrite(repo) ? <AddFileMenu owner={owner} repo={name} refName={refName} path={path} /> : null}
        {!path ? (
          <NextLink href={`/${owner}/${name}/branches`} className="button button--ghost button--sm hidden sm:inline-flex">
            {t('branches', { count: refs.branches.length })}
          </NextLink>
        ) : null}
        {!file ? <CloneMenu http={repo.cloneUrlHttp} ssh={repo.cloneUrlSsh} sshEnabled={meta.ssh.enabled} archiveBase={`/api/v1${base}/archive`} refName={refName} /> : null}
      </div>
    </div>
  );

  if (file) {
    return (
      <div>
        {toolbar}
        <FileView
          repo={repo}
          refName={refName}
          file={file}
          canEdit={canWrite(repo) && refs.branches.some((b) => b.name === refName)}
          links={{ raw: rawUrl(owner, name, refName, file.path), blame: blameUrl(owner, name, refName, file.path), history: commitsUrl(owner, name, refName, file.path) }}
        />
      </div>
    );
  }

  const t2 = tree!;
  let readme: { text: string; path: string } | null = null;
  if (t2.readme) {
    const r = await api.find<FileContent>(`${base}/contents/${t2.readme.split('/').map(encodeURIComponent).join('/')}`, { ref: refName });
    if (r?.content && r.encoding === 'utf-8') readme = { text: r.content, path: r.path };
  }

  const listing = (
    <div className="flex flex-col gap-6">
      <div className="rounded-2xl border border-separator bg-surface">
        {t2.latestCommit ? (
          <CommitLine owner={owner} repo={name} commit={t2.latestCommit} count={t2.commitCount} historyHref={commitsUrl(owner, name, refName, path)} historyLabel={t('commits', { count: t2.commitCount })} />
        ) : null}
        <FileTree owner={owner} repo={name} refName={refName} path={path} entries={t2.entries} />
      </div>
      {readme ? (
        <section className="rounded-2xl border border-separator bg-surface" aria-label={t('readme')}>
          <header className="flex items-center gap-2 border-b border-separator px-4 py-2.5 text-sm font-semibold">
            <File className="size-4" />
            {readme.path.split('/').pop()}
            <NextLink href={commitsUrl(owner, name, refName, readme.path)} className="ml-auto text-muted hover:text-foreground" aria-label={t('history')}>
              <ClockArrowRotateLeft className="size-4" />
            </NextLink>
          </header>
          <div className="p-6">
            <ReadmeBody text={readme.text} owner={owner} repo={name} refName={refName} path={readme.path} />
          </div>
        </section>
      ) : null}
    </div>
  );

  return (
    <div>
      {toolbar}
      {path ? (
        listing
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
          {listing}
          <RepoSidebar repo={repo} tagsCount={refs.tags.length} branchesCount={refs.branches.length} />
        </div>
      )}
    </div>
  );
}

/** README rendered on the server (no client round trip) */
async function ReadmeBody({ text, owner, repo, refName, path }: { text: string; owner: string; repo: string; refName: string; path: string }) {
  const api = await serverApi();
  const { html } = await api.post<{ html: string }>('/markdown', { text, context: `${owner}/${repo}`, ref: refName, path });
  return <div className="markdown-body" data-testid="readme" dangerouslySetInnerHTML={{ __html: html }} />;
}
