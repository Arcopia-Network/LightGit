import type { ReactNode } from 'react';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { getMe } from '@/lib/server';
import { SettingsNav } from '@/components/settings/settings-nav';

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const me = await getMe();
  if (!me?.user.isAdmin) notFound();
  const t = await getTranslations('admin');
  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-6" data-testid="admin-layout">
      <h1 className="mb-6 text-2xl font-semibold">{t('title')}</h1>
      <div className="grid grid-cols-1 gap-8 md:grid-cols-[13rem_minmax(0,1fr)]">
        <SettingsNav
          items={[
            { href: '/admin', label: t('dashboard') },
            { href: '/admin/users', label: t('users') },
            { href: '/admin/repositories', label: t('repositories') },
            { href: '/admin/runners', label: t('runners') },
            { href: '/admin/cron', label: t('cron') },
            { href: '/admin/queues', label: t('queues') },
            { href: '/admin/audit', label: t('auditLog') },
            { href: '/admin/storage', label: t('storage') },
            { href: '/admin/settings', label: t('settings') },
          ]}
        />
        <div className="min-w-0">{children}</div>
      </div>
    </div>
  );
}
