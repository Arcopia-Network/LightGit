import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { serverApi } from '@/lib/server';
import { Section } from '@/components/settings/section';
import { formatBytes, formatDuration } from '@/lib/format';

interface Dashboard {
  counts: Record<string, number>;
  system: {
    version: string;
    node: string;
    platform: string;
    uptimeSec: number;
    startedAt: string;
    loadAvg: number[];
    cpus: number;
    memory: { rss: number; heapUsed: number; heapTotal: number; systemTotal: number; systemFree: number };
    database: string | null;
  };
}

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('admin'))('dashboard') };
}

export default async function AdminDashboard() {
  const [t, tc, d] = await Promise.all([getTranslations('admin'), getTranslations('common'), (await serverApi()).get<Dashboard>('/admin/dashboard')]);
  const stats: Array<[string, string | number]> = [
    [tc('users'), d.counts.users ?? 0],
    [tc('organizations'), d.counts.orgs ?? 0],
    [t('repositories'), d.counts.repos ?? 0],
    [tc('private'), d.counts.privateRepos ?? 0],
    [t('issues'), d.counts.issues ?? 0],
    [t('pulls'), d.counts.openPulls ?? 0],
    [t('releases'), d.counts.releases ?? 0],
    [t('packages'), d.counts.packages ?? 0],
    [t('runners'), `${d.counts.activeRunners ?? 0}/${d.counts.runners ?? 0}`],
    [t('sessions'), d.counts.sessions ?? 0],
  ];
  return (
    <div className="flex flex-col gap-6" data-testid="admin-dashboard">
      <Section title={t('counts')}>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {stats.map(([label, value]) => (
            <div key={label} className="rounded-xl border border-separator px-3 py-2">
              <dt className="truncate text-xs text-muted">{label}</dt>
              <dd className="text-xl font-semibold tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      </Section>
      <Section title={t('system')}>
        <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
          <div className="flex justify-between gap-2 border-b border-separator py-1">
            <dt className="text-muted">{t('version')}</dt>
            <dd className="font-mono">{d.system.version}</dd>
          </div>
          <div className="flex justify-between gap-2 border-b border-separator py-1">
            <dt className="text-muted">{t('database')}</dt>
            <dd className="font-mono">{d.system.database ?? '-'}</dd>
          </div>
          <div className="flex justify-between gap-2 border-b border-separator py-1">
            <dt className="text-muted">{t('uptime')}</dt>
            <dd>{formatDuration(d.system.uptimeSec * 1000)}</dd>
          </div>
          <div className="flex justify-between gap-2 border-b border-separator py-1">
            <dt className="text-muted">{t('node')}</dt>
            <dd className="font-mono">{d.system.node}</dd>
          </div>
          <div className="flex justify-between gap-2 border-b border-separator py-1">
            <dt className="text-muted">{t('memory')}</dt>
            <dd>
              {formatBytes(d.system.memory.rss)} / {formatBytes(d.system.memory.systemTotal)}
            </dd>
          </div>
          <div className="flex justify-between gap-2 border-b border-separator py-1">
            <dt className="text-muted">{t('cpu')}</dt>
            <dd>
              {d.system.cpus} · {d.system.loadAvg.map((n) => n.toFixed(2)).join(' ')}
            </dd>
          </div>
          <div className="flex justify-between gap-2 py-1 sm:col-span-2">
            <dt className="text-muted">{t('platform')}</dt>
            <dd className="font-mono">{d.system.platform}</dd>
          </div>
        </dl>
      </Section>
    </div>
  );
}
