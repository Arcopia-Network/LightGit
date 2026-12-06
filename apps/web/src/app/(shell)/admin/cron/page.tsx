import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { serverApi } from '@/lib/server';
import { AdminCron } from '@/components/admin/admin-cron';

export interface CronRow {
  name: string;
  schedule: string;
  enabled: boolean;
  running: boolean;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastStatus: string | null;
  lastSummary: string;
  lastDurationMs: number;
  runs: number;
  failures: number;
}

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('admin'))('cron') };
}

export default async function AdminCronPage() {
  const jobs = await (await serverApi()).get<CronRow[]>('/admin/cron');
  return <AdminCron initial={jobs} />;
}
