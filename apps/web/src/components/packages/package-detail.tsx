'use client';

import { Button, Chip, toast } from '@heroui/react';
import { Box, TrashBin, Lock, Tag } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { api, errorMessage } from '@/lib/api';
import type { PackageSummary } from '@/lib/types';
import { CopyButton } from '@/components/ui/copy-button';
import { RelativeTime } from '@/components/ui/time';
import { Confirm } from '@/components/ui/confirm';
import { formatBytes } from '@/lib/format';

export interface PackageDetailData {
  repository: string | null;
  usage: Record<string, string>;
  versions: Array<{ version: string; isPrerelease: boolean; numDownloads: number; createdAt: string; metadata: Record<string, unknown>; files: Array<{ name: string; size: number; sha256: string; numDownloads: number }> }>;
}

export function PackageDetail({ owner, pkg, canDelete }: { owner: string; pkg: PackageSummary & PackageDetailData; canDelete: boolean }) {
  const t = useTranslations('packages');
  const tc = useTranslations('common');
  const router = useRouter();
  return (
    <div className="flex flex-col gap-6" data-testid="package-detail">
      <header className="flex flex-wrap items-center gap-3">
        <Box className="size-8 text-accent" />
        <div>
          <h1 className="text-2xl font-semibold">{pkg.name}</h1>
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
            <Chip size="sm" variant="soft">
              {pkg.type}
            </Chip>
            {pkg.isPrivate ? (
              <span className="flex items-center gap-1">
                <Lock className="size-3.5" />
                {tc('private')}
              </span>
            ) : null}
            <span>{t('downloads', { count: pkg.numDownloads })}</span>
            {pkg.repository ? (
              <NextLink href={`/${pkg.repository}`} className="text-accent hover:underline">
                {pkg.repository}
              </NextLink>
            ) : null}
          </div>
        </div>
      </header>
      {pkg.description ? <p className="text-sm">{pkg.description}</p> : null}
      <section className="rounded-2xl border border-separator bg-surface p-4">
        <h2 className="mb-3 text-sm font-semibold">{t('install')}</h2>
        <div className="flex flex-col gap-2">
          {Object.entries(pkg.usage).map(([k, v]) => (
            <div key={k} className="flex items-center gap-2">
              <span className="w-20 shrink-0 text-xs text-muted">{k}</span>
              <code className="flex-1 overflow-x-auto rounded-lg bg-[var(--lg-code-bg)] px-3 py-2 font-mono text-xs" data-testid={`usage-${k}`}>
                {v}
              </code>
              <CopyButton value={v} />
            </div>
          ))}
        </div>
      </section>
      {Object.keys(pkg.distTags).length ? (
        <section>
          <h2 className="mb-2 text-sm font-semibold">{t('distTags')}</h2>
          <div className="flex flex-wrap gap-2">
            {Object.entries(pkg.distTags).map(([tag, v]) => (
              <Chip key={tag} variant="soft" color="accent">
                <Tag className="size-3" />
                {tag}: {v}
              </Chip>
            ))}
          </div>
        </section>
      ) : null}
      <section>
        <h2 className="mb-2 text-sm font-semibold">{t('versionHistory')}</h2>
        <ul className="divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface">
          {pkg.versions.map((v) => (
            <li key={v.version} className="px-4 py-3" data-testid="package-version">
              <div className="flex items-center gap-2">
                <span className="font-mono font-semibold">{v.version}</span>
                {v.isPrerelease ? (
                  <Chip size="sm" color="warning" variant="soft">
                    pre
                  </Chip>
                ) : null}
                <span className="text-xs text-muted">{t('downloads', { count: v.numDownloads })}</span>
                <RelativeTime date={v.createdAt} className="ml-auto text-xs text-muted" />
                {canDelete ? (
                  <Confirm
                    trigger={
                      <Button isIconOnly size="sm" variant="ghost" aria-label={t('deleteVersion')}>
                        <TrashBin className="size-4 text-danger" />
                      </Button>
                    }
                    title={`${t('deleteVersion')} ${pkg.name}@${v.version}?`}
                    confirmLabel={tc('delete')}
                    onConfirm={async () => {
                      try {
                        await api.del(`/packages/${owner}/${pkg.type}/${encodeURIComponent(pkg.name)}/versions/${encodeURIComponent(v.version)}`);
                        if (pkg.versions.length <= 1) router.push(`/${owner}?tab=packages`);
                        router.refresh();
                      } catch (err) {
                        toast.danger(errorMessage(err));
                      }
                    }}
                  />
                ) : null}
              </div>
              <ul className="mt-2 flex flex-col gap-1 text-xs text-muted">
                {v.files.map((f) => (
                  <li key={f.name} className="flex items-center gap-2 font-mono">
                    {pkg.type === 'generic' ? (
                      <a className="text-accent hover:underline" href={`/api/packages/${owner}/generic/${encodeURIComponent(pkg.name)}/${encodeURIComponent(v.version)}/${encodeURIComponent(f.name)}`}>
                        {f.name}
                      </a>
                    ) : (
                      <span>{f.name}</span>
                    )}
                    <span>{formatBytes(f.size)}</span>
                    <span className="truncate opacity-70">sha256:{f.sha256.slice(0, 16)}…</span>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
