import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { getMe } from '@/lib/server';
import { NewOrgForm } from '@/components/orgs/new-org-form';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('orgs'))('newOrg') };
}

export default async function NewOrgPage() {
  const [me, t] = await Promise.all([getMe(), getTranslations('orgs')]);
  return (
    <div className="mx-auto w-full max-w-xl px-4 py-10">
      <h1 className="mb-6 text-2xl font-semibold">{t('newOrg')}</h1>
      <NewOrgForm signedIn={Boolean(me)} />
    </div>
  );
}
