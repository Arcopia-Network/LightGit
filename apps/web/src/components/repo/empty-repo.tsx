import { getTranslations } from 'next-intl/server';
import { Card } from '@heroui/react';
import type { RepoDetail } from '@/lib/types';
import { CopyButton } from '@/components/ui/copy-button';
import { FadeIn } from '@/components/ui/motion';

export async function EmptyRepo({ repo, sshEnabled }: { repo: RepoDetail; sshEnabled: boolean }) {
  const t = await getTranslations('repo');
  const url = repo.cloneUrlHttp;
  const create = [`echo "# ${repo.name}" >> README.md`, 'git init', 'git add README.md', 'git commit -m "first commit"', `git branch -M ${repo.defaultBranch}`, `git remote add origin ${url}`, `git push -u origin ${repo.defaultBranch}`].join('\n');
  const existing = [`git remote add origin ${url}`, `git branch -M ${repo.defaultBranch}`, `git push -u origin ${repo.defaultBranch}`].join('\n');
  const block = (code: string) => (
    <div className="relative mt-2 rounded-xl border border-separator bg-[var(--lg-code-bg)]">
      <pre className="overflow-x-auto p-4 font-mono text-xs leading-6">{code}</pre>
      <div className="absolute right-2 top-2">
        <CopyButton value={code} />
      </div>
    </div>
  );
  return (
    <FadeIn>
      <Card className="p-2" data-testid="empty-repo">
        <Card.Header>
          <Card.Title>{t('emptyTitle')}</Card.Title>
          <Card.Description className="flex flex-col gap-1 font-mono text-xs">
            <span>{repo.cloneUrlHttp}</span>
            {sshEnabled ? <span>{repo.cloneUrlSsh}</span> : null}
          </Card.Description>
        </Card.Header>
        <Card.Content className="flex flex-col gap-6">
          <div>
            <p className="text-sm font-semibold">{t('emptyNew')}</p>
            {block(create)}
          </div>
          <div>
            <p className="text-sm font-semibold">{t('emptyBody')}</p>
            {block(existing)}
          </div>
        </Card.Content>
      </Card>
    </FadeIn>
  );
}
