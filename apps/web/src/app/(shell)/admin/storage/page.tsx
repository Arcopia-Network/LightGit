import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';
import { serverApi } from '@/lib/server';
import { Section } from '@/components/settings/section';
import { formatBytes } from '@/lib/format';

interface Storage {
  breakdown: Record<string, number>;
  total: number;
  topRepos: Array<{ id: string; ownerName: string; name: string; sizeBytes: number; lfsSizeBytes: number }>;
}

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('admin'))('storage') };
}

export default async function AdminStoragePage() {
  const [t, s] = await Promise.all([getTranslations('admin'), (await serverApi()).get<Storage>('/admin/storage')]);
  const entries = Object.entries(s.breakdown).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...entries.map(([, v]) => v));
  return (
    <div className="flex flex-col gap-6" data-testid="admin-storage">
      <Section title={t('storageBreakdown')}>
        <p className="mb-4 text-2xl font-semibold tabular-nums">{formatBytes(s.total)}</p>
        <ul className="flex flex-col gap-2">
          {entries.map(([k, v]) => (
            <li key={k} className="flex items-center gap-3 text-sm">
              <span className="w-28 shrink-0 font-mono text-xs text-muted">{k}</span>
              <span className="h-2 rounded-full bg-accent" style={{ width: `${Math.max(2, (v / max) * 100)}%` }} />
              <span className="ml-auto tabular-nums">{formatBytes(v)}</span>
            </li>
          ))}
        </ul>
      </Section>
      <Section title={t('topRepos')}>
        <ul className="divide-y divide-separator rounded-xl border border-separator">
          {s.topRepos.map((r) => (
            <li key={r.id} className="flex items-center gap-2 px-3 py-2 text-sm">
              <NextLink href={`/${r.ownerName}/${r.name}`} className="min-w-0 flex-1 truncate hover:text-accent">
                {r.ownerName}/{r.name}
              </NextLink>
              <span className="tabular-nums text-muted">{formatBytes(r.sizeBytes)}</span>
              {r.lfsSizeBytes ? <span className="tabular-nums text-xs text-muted">LFS {formatBytes(r.lfsSizeBytes)}</span> : null}
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}
