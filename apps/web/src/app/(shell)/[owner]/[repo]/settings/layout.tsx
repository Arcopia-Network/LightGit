import type { ReactNode } from 'react';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { canAdmin, loadRepo } from '@/lib/repo';
import { SettingsNav } from '@/components/settings/settings-nav';

export default async function RepoSettingsLayout({ children, params }: { children: ReactNode; params: Promise<{ owner: string; repo: string }> }) {
  const { owner, repo: name } = await params;
  const repo = await loadRepo(owner, name);
  if (!canAdmin(repo)) notFound();
  const t = await getTranslations('repoSettings');
  const base = `/${owner}/${name}/settings`;
  return (
    <div className="grid grid-cols-1 gap-8 md:grid-cols-[13rem_minmax(0,1fr)]">
      <SettingsNav
        items={[
          { href: base, label: t('general') },
          { href: `${base}/collaborators`, label: t('collaborators') },
          { href: `${base}/branches`, label: t('branches') },
          { href: `${base}/webhooks`, label: t('webhooks') },
          { href: `${base}/keys`, label: t('deployKeys') },
          { href: `${base}/actions`, label: t('actions') },
        ]}
      />
      <div className="min-w-0">{children}</div>
    </div>
  );
}
