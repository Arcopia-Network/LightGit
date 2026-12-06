'use client';

import { Tooltip } from '@heroui/react';
import { useTranslations } from 'next-intl';
import type { Heatmap } from '@/lib/types';

const LEVEL_CLASS = ['bg-default', 'bg-accent/20', 'bg-accent/40', 'bg-accent/70', 'bg-accent'];

type Cell = { day: string; total: number; level: number } | null;

/**
 * Contribution calendar: one column per week (Sunday first, newest on the
 * right). The API returns a range plus only the days that have contributions,
 * so the grid is rebuilt from the range and filled from the sparse data.
 */
export function ContributionGraph({ data }: { data: Heatmap }) {
  const t = useTranslations('user');
  const byDay = new Map(data.days.map((d) => [d.day, d]));
  const start = new Date(`${data.from}T00:00:00Z`);
  const end = new Date(`${data.to}T00:00:00Z`);

  const cells: Cell[] = [];
  // Leading blanks keep the first column starting on a Sunday
  for (let i = 0; i < start.getUTCDay(); i++) cells.push(null);
  for (let d = start.getTime(); d <= end.getTime(); d += 86400000) {
    const iso = new Date(d).toISOString().slice(0, 10);
    const hit = byDay.get(iso);
    cells.push({ day: iso, total: hit?.total ?? 0, level: hit?.level ?? 0 });
  }
  const weeks: Cell[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));

  const monthOf = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', timeZone: 'UTC' });
  const formatDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' });

  return (
    <div className="flex flex-col gap-2" data-testid="contribution-graph">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
        <span>{t('contributions', { count: data.total })}</span>
        <div className="flex items-center gap-1">
          <span>{t('less')}</span>
          {LEVEL_CLASS.map((c, i) => (
            <span key={i} className={`size-2.5 rounded-[3px] ${c}`} />
          ))}
          <span>{t('more')}</span>
        </div>
      </div>
      <div className="overflow-x-auto pb-1">
        <div className="flex gap-[3px]" role="img" aria-label={t('contributions', { count: data.total })}>
          {weeks.map((week, wi) => {
            const first = week.find(Boolean);
            const prevFirst = weeks[wi - 1]?.find(Boolean);
            const showMonth = first && (!prevFirst || monthOf(first.day) !== monthOf(prevFirst.day));
            return (
              <div key={wi} className="flex flex-col gap-[3px]">
                <span className="h-3 text-[10px] leading-3 text-muted">{showMonth ? monthOf(first.day) : ''}</span>
                {week.map((cell, ci) =>
                  cell ? (
                    <Tooltip key={ci} delay={200}>
                      <Tooltip.Trigger>
                        <span
                          className={`size-2.5 rounded-[3px] ${LEVEL_CLASS[cell.level] ?? LEVEL_CLASS[0]}`}
                          data-testid="contribution-day"
                          data-day={cell.day}
                          data-level={cell.level}
                        />
                      </Tooltip.Trigger>
                      <Tooltip.Content>{t('contributionsOn', { count: cell.total, date: formatDay(cell.day) })}</Tooltip.Content>
                    </Tooltip>
                  ) : (
                    <span key={ci} className="size-2.5" />
                  ),
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
