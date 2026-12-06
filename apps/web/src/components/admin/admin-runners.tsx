'use client';

import { Button, Chip, toast } from '@heroui/react';
import { Server, TrashBin, Key, ArrowRotateRight } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { Section } from '@/components/settings/section';
import { RelativeTime } from '@/components/ui/time';
import { Empty } from '@/components/ui/empty';
import { Confirm } from '@/components/ui/confirm';
import { CopyButton } from '@/components/ui/copy-button';
import type { RunnerRow } from '@/app/(shell)/admin/runners/page';

/** Registered runners with a site-wide registration token generator */
export function AdminRunners({ initial }: { initial: RunnerRow[] }) {
  const t = useTranslations('actions');
  const ta = useTranslations('admin');
  const tc = useTranslations('common');
  const [rows, setRows] = useState(initial);
  const [token, setToken] = useState<string | null>(null);

  const refresh = async () => {
    try {
      setRows(await api.get<RunnerRow[]>('/admin/runners'));
    } catch (err) {
      toast.danger(errorMessage(err));
    }
  };

  return (
    <div className="flex flex-col gap-4" data-testid="admin-runners">
      <Section
        title={ta('runners')}
        actions={
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" aria-label={tc('refresh')} data-testid="refresh-runners" onPress={() => void refresh()}>
              <ArrowRotateRight className="size-4" />
            </Button>
            <Button
              size="sm"
              variant="secondary"
              data-testid="site-registration-token"
              onPress={async () => {
                try {
                  setToken((await api.post<{ token: string }>('/admin/runners/registration-token')).token);
                } catch (err) {
                  toast.danger(errorMessage(err));
                }
              }}
            >
              <Key className="size-4" />
              {t('createToken')}
            </Button>
          </div>
        }
      >
        {token ? (
          <div className="mb-4 flex items-center gap-2 rounded-xl bg-[var(--lg-code-bg)] p-3 font-mono text-xs" data-testid="registration-token">
            <span className="flex-1 break-all">{token}</span>
            <CopyButton value={token} />
          </div>
        ) : null}
        {rows.length ? (
          <ul className="divide-y divide-separator rounded-xl border border-separator" data-testid="runner-rows">
            {rows.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <Server className="size-4 text-muted" />
                <span className="font-semibold">{r.name}</span>
                <Chip size="sm" variant="soft" color={r.status === 'offline' ? 'default' : r.status === 'active' ? 'warning' : 'success'}>
                  {r.status === 'offline' ? t('runnerOffline') : r.status === 'active' ? t('runnerActive') : t('runnerIdle')}
                </Chip>
                <span className="rounded-full bg-default px-2 py-0.5 text-xs">{r.scope}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-muted">
                  {r.executor} · {r.labels.join(', ')} · {r.os}/{r.arch} {r.version}
                </span>
                {r.lastSeenAt ? <RelativeTime date={r.lastSeenAt} className="text-xs text-muted" /> : null}
                <Confirm
                  trigger={
                    <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')} data-testid="delete-runner">
                      <TrashBin className="size-4 text-danger" />
                    </Button>
                  }
                  title={`${tc('delete')} ${r.name}?`}
                  confirmLabel={tc('delete')}
                  onConfirm={async () => {
                    await api.del(`/admin/runners/${r.id}`);
                    setRows(rows.filter((x) => x.id !== r.id));
                  }}
                />
              </li>
            ))}
          </ul>
        ) : (
          <Empty icon={<Server />} title={ta('runners')} className="py-8" />
        )}
      </Section>
    </div>
  );
}
