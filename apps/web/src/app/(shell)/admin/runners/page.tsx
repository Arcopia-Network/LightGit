import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { serverApi } from '@/lib/server';
import { AdminRunners } from '@/components/admin/admin-runners';

export interface RunnerRow {
  id: string;
  name: string;
  labels: string[];
  executor: string;
  status: string;
  version: string;
  os: string;
  arch: string;
  scope: string;
  lastSeenAt: string | null;
  createdAt: string;
}

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('admin'))('runners') };
}

export default async function AdminRunnersPage() {
  const runners = await (await serverApi()).get<RunnerRow[]>('/admin/runners');
  return <AdminRunners initial={runners} />;
}
