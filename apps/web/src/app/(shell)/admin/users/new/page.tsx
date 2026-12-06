import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { AdminNewUser } from '@/components/admin/admin-new-user';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('admin'))('newUser') };
}

export default async function AdminNewUserPage() {
  const t = await getTranslations('admin');
  return (
    <div className="max-w-lg" data-testid="admin-new-user-page">
      <h2 className="mb-4 text-lg font-semibold">{t('newUser')}</h2>
      <AdminNewUser />
    </div>
  );
}
