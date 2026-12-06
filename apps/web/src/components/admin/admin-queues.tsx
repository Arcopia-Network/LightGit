'use client';

import { Button, Chip, toast } from '@heroui/react';
import { ArrowRotateRight, CircleXmark } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import NextLink from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { Page } from '@/lib/types';
import { Section } from '@/components/settings/section';
import { RelativeTime } from '@/components/ui/time';
import { Empty } from '@/components/ui/empty';
import { StatusIcon } from '@/components/repo/status-icon';
import type { QueueSnapshot } from '@/app/(shell)/admin/queues/page';

interface Delivery {
  id: string;
  deliveryId: string;
  event: string;
  status: string;
  attempt: number;
  responseStatus: number | null;
  errorMessage: string;
  createdAt: string;
}

interface Run {
  id: string;
  number: number;
  title: string;
  status: string;
  repo: string;
  workflow: string;
  createdAt: string;
}

interface Task {
  id: string;
  kind: string;
  status: string;
  progress: number;
  message: string;
  repo: string;
  createdAt: string;
}

/** Webhook, Actions and repository task queues with retry and cancel actions */
export function AdminQueues({ queues, webhooks, runs, tasks }: { queues: QueueSnapshot; webhooks: Page<Delivery>; runs: Page<Run>; tasks: Page<Task> }) {
  const t = useTranslations('admin');
  const ta = useTranslations('actions');
  const tc = useTranslations('common');
  const router = useRouter();
  const [deliveries, setDeliveries] = useState(webhooks.data);
  const [activeRuns, setActiveRuns] = useState(runs.data);

  return (
    <div className="flex flex-col gap-6" data-testid="admin-queues">
      <Section title={t('queues')}>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="queue-stats">
          {(
            [
              [t('webhooks') + ' · ' + ta('queuePending'), queues.webhooks.pending],
              [t('webhooks') + ' · ' + ta('queueRetrying'), queues.webhooks.retrying],
              [t('webhooks') + ' · ' + ta('queueFailed'), queues.webhooks.failed],
              [ta('queueWorkflowRuns') + ' · ' + ta('queueQueued'), queues.actions.queued],
              [ta('queueWorkflowRuns') + ' · ' + ta('queueRunning'), queues.actions.running],
              [ta('queueWorkflowRuns') + ' · ' + ta('queueBlocked'), queues.actions.blocked],
              [ta('queueActive'), queues.actions.activeRuns],
              [ta('queueWaiting'), queues.actions.waitingRunners],
            ] as Array<[string, number]>
          ).map(([label, value]) => (
            <div key={label} className="rounded-xl border border-separator px-3 py-2">
              <dt className="truncate text-xs text-muted">{label}</dt>
              <dd className="text-lg font-semibold tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      </Section>

      <Section title={ta('runListTitle')}>
        {activeRuns.length ? (
          <ul className="divide-y divide-separator rounded-xl border border-separator" data-testid="queue-runs">
            {activeRuns.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <StatusIcon status={r.status} />
                <NextLink href={`/${r.repo}/actions/runs/${r.id}`} className="min-w-0 flex-1 truncate font-semibold hover:text-accent">
                  {r.title || r.workflow}
                </NextLink>
                <span className="text-xs text-muted">{r.repo}</span>
                <RelativeTime date={r.createdAt} className="text-xs text-muted" />
                {r.status === 'queued' || r.status === 'in_progress' ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    data-testid="cancel-run"
                    onPress={async () => {
                      try {
                        await api.post(`/admin/queues/actions/runs/${r.id}/cancel`);
                        setActiveRuns(activeRuns.map((x) => (x.id === r.id ? { ...x, status: 'cancelled' } : x)));
                        router.refresh();
                      } catch (err) {
                        toast.danger(errorMessage(err));
                      }
                    }}
                  >
                    <CircleXmark className="size-4" />
                    {ta('cancel')}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <Empty title={ta('noRuns')} className="py-8" />
        )}
      </Section>

      <Section title={t('webhooks')}>
        {deliveries.length ? (
          <ul className="divide-y divide-separator rounded-xl border border-separator" data-testid="queue-deliveries">
            {deliveries.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <StatusIcon status={d.status === 'success' ? 'success' : d.status === 'failed' ? 'failure' : 'in_progress'} />
                <code className="font-mono text-xs">{d.deliveryId.slice(0, 8)}</code>
                <Chip size="sm" variant="soft">
                  {d.event}
                </Chip>
                <span className="text-xs text-muted">
                  {d.responseStatus ?? d.errorMessage}
                  {d.attempt > 1 ? ` · attempt ${d.attempt}` : ''}
                </span>
                <RelativeTime date={d.createdAt} className="ml-auto text-xs text-muted" />
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid="redeliver"
                  onPress={async () => {
                    try {
                      await api.post(`/admin/queues/webhooks/${d.id}/redeliver`);
                      setDeliveries(deliveries.map((x) => (x.id === d.id ? { ...x, status: 'pending' } : x)));
                      toast.success(tc('saved'));
                    } catch (err) {
                      toast.danger(errorMessage(err));
                    }
                  }}
                >
                  <ArrowRotateRight className="size-4" />
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <Empty title={t('queues')} className="py-8" />
        )}
      </Section>

      <Section title={t('tasks')}>
        {tasks.data.length ? (
          <ul className="divide-y divide-separator rounded-xl border border-separator" data-testid="queue-tasks">
            {tasks.data.map((task) => (
              <li key={task.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
                <Chip size="sm" variant="soft">
                  {task.kind}
                </Chip>
                <StatusIcon status={task.status === 'done' ? 'success' : task.status === 'failed' ? 'failure' : 'in_progress'} />
                <span className="min-w-0 flex-1 truncate text-xs text-muted">
                  {task.repo} · {task.message}
                </span>
                <span className="text-xs tabular-nums text-muted">{task.progress}%</span>
                <RelativeTime date={task.createdAt} className="text-xs text-muted" />
              </li>
            ))}
          </ul>
        ) : (
          <Empty title={t('tasks')} className="py-8" />
        )}
      </Section>
    </div>
  );
}
