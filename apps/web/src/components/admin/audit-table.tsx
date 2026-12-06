'use client';

import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import type { Page } from '@/lib/types';
import { Pager } from '@/components/ui/pager';
import { RelativeTime } from '@/components/ui/time';

export interface AuditRow {
  id: string;
  actorId: string | null;
  actorName: string;
  action: string;
  targetType: string;
  targetId: string | null;
  targetName: string | null;
  result: string;
  ip: string;
  userAgent: string;
  createdAt: string;
}

const RESULTS = ['all', 'success', 'failure'] as const;

/** Audit log with an action filter and expandable details */
export function AuditTable({ initial }: { initial: Page<AuditRow> }) {
  const t = useTranslations('admin');
  const tc = useTranslations('common');
  const params = useSearchParams();
  const [rows] = useState(initial.data);
  const [open, setOpen] = useState<string | null>(null);
  const current = params.get('result') ?? 'all';
  const href = (result: string) => {
    const q = new URLSearchParams(params.toString());
    q.set('result', result);
    q.delete('page');
    return `/admin/audit?${q.toString()}`;
  };

  return (
    <div className="flex flex-col gap-4" data-testid="audit-log">
      <div className="flex flex-wrap items-center gap-2">
        <form action="/admin/audit" className="flex items-center gap-2">
          <input
            name="action"
            defaultValue={params.get('action') ?? ''}
            placeholder={t('action')}
            aria-label={t('action')}
            className="h-9 w-52 rounded-xl border border-separator bg-surface px-3 font-mono text-sm outline-none focus:border-accent"
          />
          <input
            name="actor"
            defaultValue={params.get('actor') ?? ''}
            placeholder={t('actor')}
            aria-label={t('actor')}
            className="h-9 w-40 rounded-xl border border-separator bg-surface px-3 text-sm outline-none focus:border-accent"
          />
          <input type="hidden" name="result" value={current} />
          <button type="submit" className="button button--secondary button--sm">
            {t('filter')}
          </button>
        </form>
        <div className="ml-auto flex gap-1">
          {RESULTS.map((r) => (
            <NextLink key={r} href={href(r)} aria-current={current === r ? 'page' : undefined} className={`rounded-lg px-2.5 py-1 text-sm ${current === r ? 'bg-default font-semibold' : 'text-muted hover:text-foreground'}`}>
              {r === 'all' ? tc('all') : r === 'success' ? t('succeeded') : t('failed')}
            </NextLink>
          ))}
        </div>
      </div>
      <div className="overflow-x-auto rounded-xl border border-separator">
        <table className="w-full text-sm">
          <thead className="bg-default/50 text-left text-xs text-muted">
            <tr>
              <th className="px-3 py-2 font-medium">{t('when')}</th>
              <th className="px-3 py-2 font-medium">{t('actor')}</th>
              <th className="px-3 py-2 font-medium">{t('action')}</th>
              <th className="px-3 py-2 font-medium">{t('target')}</th>
              <th className="px-3 py-2 font-medium">{t('ip')}</th>
            </tr>
          </thead>
          <tbody data-testid="audit-rows" data-raw-identifiers>
            {rows.map((a) => (
              <tr key={a.id} className="border-t border-separator align-top hover:bg-default/30" onClick={() => setOpen(open === a.id ? null : a.id)} data-result={a.result}>
                <td className="whitespace-nowrap px-3 py-2">
                  <RelativeTime date={a.createdAt} />
                </td>
                <td className="px-3 py-2">{a.actorName || '-'}</td>
                <td className="px-3 py-2 font-mono text-xs" data-raw-identifiers>
                  {a.action}
                  {a.result === 'failure' ? <span className="ml-2 rounded-full bg-danger/10 px-1.5 text-[11px] text-danger">{t('failed')}</span> : null}
                </td>
                <td className="px-3 py-2 text-xs text-muted">
                  {a.targetType}
                  {a.targetName ? `: ${a.targetName}` : ''}
                </td>
                <td className="px-3 py-2 font-mono text-xs text-muted">{a.ip}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {open ? (
        <pre className="max-h-64 overflow-auto rounded-xl bg-[var(--lg-code-bg)] p-3 font-mono text-xs">
          {JSON.stringify(rows.find((r) => r.id === open), null, 2)}
        </pre>
      ) : null}
      <Pager page={initial.page} total={initial.total} limit={initial.limit} />
    </div>
  );
}
