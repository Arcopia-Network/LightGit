import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';
import { getMe } from '@/lib/server';
import { MigrateForm } from '@/components/repo/migrate-form';
import { Empty } from '@/components/ui/empty';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('repo'))('migrate') };
}

export default async function MigratePage() {
  const [t, tc, me] = await Promise.all([getTranslations('repo'), getTranslations('common'), getMe()]);
  if (!me) {
    return (
      <Empty title={t('migrate')}>
        <NextLink href="/login?next=/new/migrate" className="button button--primary button--sm">
          {tc('signIn')}
        </NextLink>
      </Empty>
    );
  }
  return (
    <div className="mx-auto w-full max-w-2xl px-4 py-8" data-testid="migrate-page">
      <h1 className="mb-1 text-2xl font-semibold">{t('migrate')}</h1>
      <p className="mb-6 text-sm text-muted">{t('migrateHelp')}</p>
      <MigrateForm />
    </div>
  );
}
