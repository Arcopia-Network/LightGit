import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { loadRepo } from '@/lib/repo';
import { getMe } from '@/lib/server';
import { NewIssueForm } from '@/components/issues/new-issue-form';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('issues'))('newIssue') };
}

export default async function NewIssuePage({ params }: { params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const repo = await loadRepo(owner, name);
  const me = await getMe();
  if (!me) redirect(`/login?next=/${owner}/${name}/issues/new`);
  return <NewIssueForm owner={owner} repo={name} canTriage={['write', 'admin', 'owner'].includes(repo.permissions.issues ?? '')} />;
}
