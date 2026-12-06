import NextLink from 'next/link';
import { getTranslations } from 'next-intl/server';
import { Box, Lock } from '@gravity-ui/icons';
import { Chip } from '@heroui/react';
import type { PackageSummary } from '@/lib/types';
import { Empty } from '@/components/ui/empty';
import { RelativeTime } from '@/components/ui/time';

export async function PackageList({ owner, packages }: { owner: string; packages: PackageSummary[] }) {
  const t = await getTranslations('packages');
  if (packages.length === 0) return <Empty icon={<Box />} title={t('empty')} description={t('publishHelp')} />;
  return (
    <ul className="divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface" data-testid="package-list">
      {packages.map((p) => (
        <li key={p.id} className="flex items-center gap-3 px-4 py-3">
          <Box className="size-5 text-accent" />
          <div className="min-w-0 flex-1">
            <NextLink href={`/${owner}/-/packages/${p.type}/${encodeURIComponent(p.name)}`} className="font-semibold hover:text-accent" data-testid="package-link">
              {p.name}
            </NextLink>
            {p.description ? <p className="truncate text-xs text-muted">{p.description}</p> : null}
          </div>
          <Chip size="sm" variant="soft">
            {p.type}
          </Chip>
          {p.isPrivate ? <Lock className="size-4 text-muted" /> : null}
          <span className="text-xs text-muted">{t('versions', { count: p.numVersions })}</span>
          <span className="text-xs text-muted">{t('downloads', { count: p.numDownloads })}</span>
          <RelativeTime date={p.updatedAt} className="text-xs text-muted" />
        </li>
      ))}
    </ul>
  );
}
