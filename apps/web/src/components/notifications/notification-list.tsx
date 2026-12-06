'use client';

import { Button, toast } from '@heroui/react';
import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { Notification, Page } from '@/lib/types';
import { RelativeTime } from '@/components/ui/time';
import { Empty } from '@/components/ui/empty';
import { Pager } from '@/components/ui/pager';
import { StatusIcon } from '@/components/repo/status-icon';

const STATUS_TABS = ['unread', 'read', 'pinned', 'all'] as const;

/** Notification inbox with per-row read/unread/pin toggles and a bulk action */
export function NotificationList({ initial, status, unread }: { initial: Page<Notification>; status: string; unread: number }) {
  const t = useTranslations('notifications');
  const params = useSearchParams();
  const [rows, setRows] = useState(initial.data);
  const [count, setCount] = useState(unread);

  const update = async (id: string, next: 'read' | 'unread' | 'pinned') => {
    try {
      const r = await api.patch<{ unread: number }>(`/notifications/${id}`, { status: next });
      setCount(r.unread);
      setRows(rows.map((n) => (n.id === id ? { ...n, status: next } : n)));
    } catch (err) {
      toast.danger(errorMessage(err));
    }
  };

  const markAll = async () => {
    try {
      const r = await api.post<{ unread: number }>('/notifications/read-all');
      setCount(r.unread);
      setRows(rows.map((n) => ({ ...n, status: n.status === 'pinned' ? 'pinned' : 'read' })));
    } catch (err) {
      toast.danger(errorMessage(err));
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 px-4 py-6" data-testid="notifications-page">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold">{t('title')}</h1>
        {count > 0 ? (
          <span className="rounded-full bg-accent px-2 py-0.5 text-xs font-semibold text-accent-foreground" data-testid="unread-count">
            {count}
          </span>
        ) : null}
        <Button size="sm" variant="secondary" className="ml-auto" onPress={() => void markAll()} isDisabled={count === 0} data-testid="mark-all-read">
          {t('markAllRead')}
        </Button>
      </div>
      <nav className="flex gap-1 border-b border-separator" aria-label={t('title')}>
        {STATUS_TABS.map((s) => {
          const q = new URLSearchParams(params.toString());
          q.set('status', s);
          return (
            <NextLink key={s} href={`/notifications?${q.toString()}`} aria-current={status === s ? 'page' : undefined} data-testid={`notif-tab-${s}`} className={`-mb-px border-b-2 px-3 py-2 text-sm ${status === s ? 'border-accent font-semibold' : 'border-transparent text-muted hover:text-foreground'}`}>
              {s === 'unread' ? t('unread') : s === 'all' ? t('all') : s === 'pinned' ? t('pin') : t('read')}
            </NextLink>
          );
        })}
      </nav>
      {rows.length ? (
        <ul className="divide-y divide-separator rounded-xl border border-separator bg-surface" data-testid="notification-rows">
          {rows.map((n) => (
            <li key={n.id} className="flex items-start gap-3 px-3 py-3" data-status={n.status} data-testid="notification-row">
              <StatusIcon status={n.status === 'unread' ? 'in_progress' : 'success'} className="mt-0.5 size-3.5" />
              <div className="min-w-0 flex-1">
                <NextLink href={n.url} className={`block hover:text-accent ${n.status === 'read' ? 'text-muted' : 'font-medium'}`}>
                  {n.title}
                </NextLink>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
                  {n.repo ? <span className="font-mono">{n.repo}</span> : null}
                  <span>{t(`reasons.${n.kind}` as 'reasons.mention')}</span>
                  <RelativeTime date={n.updatedAt} />
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button size="sm" variant="ghost" onPress={() => void update(n.id, n.status === 'unread' ? 'read' : 'unread')} data-testid="toggle-read">
                  {n.status === 'unread' ? t('markRead') : t('markUnread')}
                </Button>
                <Button size="sm" variant="ghost" onPress={() => void update(n.id, n.status === 'pinned' ? 'read' : 'pinned')} data-testid="toggle-pin">
                  {t('pin')}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <Empty title={t('empty')} />
      )}
      <Pager page={initial.page} total={initial.total} limit={initial.limit} />
    </div>
  );
}
