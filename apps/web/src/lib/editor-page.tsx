import 'server-only';
import { notFound } from 'next/navigation';
import { apiRepoPath, canWrite, loadRefs, loadRepo, splitRefPath } from './repo';
import { serverApi } from './server';
import type { FileContent } from './types';
import { FileEditor } from '@/components/repo/file-editor';

/** Shared server loader for /new, /edit, /delete and /upload */
export async function EditorPage({ mode, owner, name, segments }: { mode: 'new' | 'edit' | 'delete' | 'upload'; owner: string; name: string; segments: string[] }) {
  const repo = await loadRepo(owner, name);
  if (!canWrite(repo)) notFound();
  if (repo.isEmpty && mode !== 'new' && mode !== 'upload') notFound();
  const refs = repo.isEmpty ? { branches: [], tags: [] } : await loadRefs(owner, name);
  const { ref, path } = segments.length ? splitRefPath(segments, refs, repo.defaultBranch) : { ref: repo.defaultBranch, path: '' };
  let file: FileContent | null = null;
  if (mode === 'edit' || mode === 'delete') {
    file = await (await serverApi()).get<FileContent>(`${apiRepoPath(owner, name)}/contents/${path.split('/').map(encodeURIComponent).join('/')}`, { ref });
    if (mode === 'edit' && (file.encoding !== 'utf-8' || file.content === null)) notFound();
  }
  return (
    <FileEditor
      mode={mode}
      owner={owner}
      repo={name}
      branch={ref}
      path={path}
      initialContent={file?.content ?? ''}
      sha={file?.sha}
      canPushToBranch={true}
    />
  );
}
