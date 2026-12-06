import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';
import { getMe, serverApi } from '@/lib/server';
import { NewRepoForm } from '@/components/repo/new-repo-form';
import { Empty } from '@/components/ui/empty';

interface Templates {
  gitignore: string[];
  licenses: Array<{ id: string; name: string }>;
}

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('repo'))('newRepo') };
}

export default async function NewRepoPage() {
  const [t, tc, me] = await Promise.all([getTranslations('repo'), getTranslations('common'), getMe()]);
  if (!me) {
    return (
      <Empty title={t('newRepo')}>
        <NextLink href="/login?next=/new" className="button button--primary button--sm">
          {tc('signIn')}
        </NextLink>
      </Empty>
    );
  }
  const templates = await (await serverApi()).get<Templates>('/repos/templates/init');
  const orgs = me.orgs.map((o) => o.username);
  return (
    <div className="mx-auto w-full max-w-2xl px-4 py-8" data-testid="new-repo-page">
      <h1 className="mb-1 text-2xl font-semibold">{t('newRepo')}</h1>
      <p className="mb-6 text-sm text-muted">
        <NextLink href="/new/migrate" className="text-accent hover:underline">
          {t('migrate')}
        </NextLink>
      </p>
      <NewRepoForm orgs={orgs} templates={templates} />
    </div>
  );
}
