import { EditorPage } from '@/lib/editor-page';

export default async function Page({ params }: { params: Promise<{ owner: string; repo: string; path?: string[] }> }) {
  const { owner, repo, path } = await params;
  return <EditorPage mode="new" owner={owner} name={repo} segments={path ?? []} />;
}
