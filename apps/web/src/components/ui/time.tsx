'use client';

import { useFormatter, useNow, useTranslations } from 'next-intl';
import { Tooltip } from '@heroui/react';

/** Relative time ("3 hours ago") with the absolute timestamp on hover; refreshes every minute */
export function RelativeTime({ date, className }: { date: string | Date | null | undefined; className?: string }) {
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const t = useTranslations('time');
  if (!date) return null;
  const d = typeof date === 'string' ? new Date(date) : date;
  const diff = Math.abs(now.getTime() - d.getTime());
  const label = diff < 45_000 ? t('justNow') : format.relativeTime(d, now);
  return (
    <Tooltip delay={600}>
      <Tooltip.Trigger>
        <time dateTime={d.toISOString()} className={className}>
          {label}
        </time>
      </Tooltip.Trigger>
      <Tooltip.Content>{format.dateTime(d, { dateStyle: 'medium', timeStyle: 'short' })}</Tooltip.Content>
    </Tooltip>
  );
}

export { formatBytes, formatDuration } from '@/lib/format';
