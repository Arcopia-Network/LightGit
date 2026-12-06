import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { getMe, serverApi } from '@/lib/server';
import type { Notification } from '@/lib/types';
import { NotificationList } from '@/components/notifications/notification-list';
import { Empty } from '@/components/ui/empty';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('notifications'))('title') };
}

const STATUSES = ['unread', 'read', 'pinned', 'all'] as const;

export default async function NotificationsPage({ searchParams }: { searchParams: Promise<{ status?: string; page?: string }> }) {
  const [sp, me, t] = await Promise.all([searchParams, getMe(), getTranslations('notifications')]);
  if (!me) return <Empty title={t('title')} />;
  const status = (STATUSES as readonly string[]).includes(sp.status ?? '') ? (sp.status as (typeof STATUSES)[number]) : 'unread';
  const page = Math.max(1, Number(sp.page ?? 1) || 1);
  const api = await serverApi();
  const [list, counts] = await Promise.all([
    api.page<Notification>('/notifications', { status, page, limit: 30 }),
    api.get<{ unread: number }>('/notifications/count').catch(() => ({ unread: 0 })),
  ]);
  return <NotificationList initial={list} status={status} unread={counts.unread} />;
}
