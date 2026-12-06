import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { serverApi } from '@/lib/server';
import { AdminSettings, type SiteSettings } from '@/components/admin/admin-settings';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('admin'))('settings') };
}

export default async function AdminSettingsPage() {
  const settings = await (await serverApi()).get<SiteSettings>('/admin/settings');
  return <AdminSettings settings={settings} />;
}
