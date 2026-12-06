'use client';

import { Button, Chip, toast } from '@heroui/react';
import { Play } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { Section } from '@/components/settings/section';
import { RelativeTime } from '@/components/ui/time';
import { formatDuration } from '@/lib/format';
import { StatusIcon } from '@/components/repo/status-icon';
import type { CronRow } from '@/app/(shell)/admin/cron/page';

/** Background job list with an on-demand trigger */
export function AdminCron({ initial }: { initial: CronRow[] }) {
  const t = useTranslations('admin');
  const tc = useTranslations('common');
  const [rows, setRows] = useState(initial);
  const [running, setRunning] = useState<string | null>(null);

  const run = async (name: string) => {
    setRunning(name);
    try {
      const st = await api.post<CronRow>(`/admin/cron/${encodeURIComponent(name)}/run`);
      setRows(rows.map((r) => (r.name === name ? { ...r, ...st } : r)));
      toast.success(tc('saved'));
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setRunning(null);
    }
  };

  return (
    <Section title={t('cron')}>
      <ul className="divide-y divide-separator rounded-xl border border-separator" data-testid="cron-rows">
        {rows.map((j) => (
          <li key={j.name} className="flex flex-wrap items-center gap-2 px-3 py-2" data-job={j.name}>
            <div className="min-w-0 flex-1">
              <div className="font-mono text-sm font-semibold">{j.name}</div>
              <div className="text-xs text-muted">
                {t('schedule')}: <span className="font-mono">{j.schedule || '-'}</span>
                {j.runs ? (
                  <>
                    {' '}
                    · {t('runs')}: {j.runs} ({t('failed')}: {j.failures})
                  </>
                ) : null}
              </div>
              {j.lastSummary ? <div className="truncate text-xs text-muted">{j.lastSummary}</div> : null}
            </div>
            {j.lastStatus ? (
              <span className="flex items-center gap-1 text-xs" data-testid="cron-status" data-status={j.lastStatus}>
                <StatusIcon status={j.lastStatus === 'success' ? 'success' : 'failure'} className="size-3.5" />
                {j.lastDurationMs ? formatDuration(j.lastDurationMs) : null}
              </span>
            ) : null}
            <span className="text-xs text-muted">{j.lastFinishedAt ? <RelativeTime date={j.lastFinishedAt} /> : t('never')}</span>
            {!j.enabled ? <Chip size="sm" variant="soft">{tc('disabled')}</Chip> : null}
            <Button size="sm" variant="secondary" isPending={running === j.name} isDisabled={j.running} data-testid={`run-${j.name}`} onPress={() => void run(j.name)}>
              <Play className="size-4" />
              {t('runNow')}
            </Button>
          </li>
        ))}
      </ul>
    </Section>
  );
}
