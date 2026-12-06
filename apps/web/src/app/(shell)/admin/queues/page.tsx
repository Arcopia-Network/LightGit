import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { serverApi } from '@/lib/server';
import { AdminQueues } from '@/components/admin/admin-queues';

export interface QueueSnapshot {
  webhooks: { pending: number; retrying: number; failed: number; delivered?: number; queued?: number };
  actions: { queued: number; running: number; blocked: number; activeRuns: number; waitingRunners: number };
  tasks: Array<{ kind: string; status: string; count: number }>;
}

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('admin'))('queues') };
}

export default async function AdminQueuesPage() {
  const api = await serverApi();
  const [queues, webhooks, runs, tasks] = await Promise.all([
    api.get<QueueSnapshot>('/admin/queues'),
    api.page<{ id: string; deliveryId: string; event: string; status: string; attempt: number; responseStatus: number | null; errorMessage: string; createdAt: string }>('/admin/queues/webhooks', { limit: 20 }),
    api.page<{ id: string; number: number; title: string; status: string; repo: string; workflow: string; createdAt: string }>('/admin/queues/actions', { limit: 20 }),
    api.page<{ id: string; kind: string; status: string; progress: number; message: string; repo: string; createdAt: string }>('/admin/tasks', { limit: 20 }),
  ]);
  return <AdminQueues queues={queues} webhooks={webhooks} runs={runs} tasks={tasks} />;
}
