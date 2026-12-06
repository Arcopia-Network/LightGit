'use client';

import { Button, Chip, Tooltip, toast } from '@heroui/react';
import { Book, BookOpen, CodeFork, CodePullRequest, Eye, EyeSlash, Gear, LayoutColumns3, Lock, Box, Play, Star, StarFill, Tag, Code, CircleExclamation, Archive } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState, type ComponentType, type SVGProps } from 'react';
import { motion } from 'motion/react';
import { api, errorMessage } from '@/lib/api';
import type { Meta, RepoDetail } from '@/lib/types';
import { useSession } from '@/components/layout/session';
import { rich } from '@/lib/rich';

interface TabDef {
  key: string;
  href: string;
  label: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  count?: number;
  unit?: string;
  match: (p: string) => boolean;
}

export function RepoHeader({ repo, features }: { repo: RepoDetail; features: Meta['features'] }) {
  const t = useTranslations('repo');
  const tc = useTranslations('common');
  const pathname = usePathname();
  const router = useRouter();
  const { user } = useSession();
  const base = `/${repo.owner.username}/${repo.name}`;
  const [starred, setStarred] = useState(repo.viewer.starred);
  const [stars, setStars] = useState(repo.numStars);
  const [watching, setWatching] = useState(repo.viewer.watching === 'watching');
  const [busy, setBusy] = useState(false);
  const apiBase = `/repos/${repo.owner.username}/${repo.name}`;
  const units = new Set(repo.enabledUnits);
  const isAdmin = repo.permission === 'admin' || repo.permission === 'owner';

  const sub = pathname.slice(base.length);
  const tabs: TabDef[] = [
    { key: 'code', href: base, label: t('code'), icon: Code, unit: 'code', match: (p: string) => p === '' || /^\/(src|blame|commits?|branches|tags|compare|new|edit|delete|upload|search)(\/|$)/.test(p) },
    { key: 'issues', href: `${base}/issues`, label: t('issues'), icon: CircleExclamation, count: repo.numIssues, unit: 'issues', match: (p: string) => /^\/(issues|labels|milestones)/.test(p) },
    { key: 'pulls', href: `${base}/pulls`, label: t('pulls'), icon: CodePullRequest, count: repo.numPulls, unit: 'pulls', match: (p: string) => p.startsWith('/pulls') },
    ...(features.actions ? [{ key: 'actions', href: `${base}/actions`, label: t('actions'), icon: Play, unit: 'actions', match: (p: string) => p.startsWith('/actions') }] : []),
    { key: 'projects', href: `${base}/projects`, label: t('projects'), icon: LayoutColumns3, unit: 'projects', match: (p: string) => p.startsWith('/projects') },
    { key: 'wiki', href: `${base}/wiki`, label: t('wiki'), icon: Book, unit: 'wiki', match: (p: string) => p.startsWith('/wiki') },
    { key: 'releases', href: `${base}/releases`, label: t('releases'), icon: Tag, count: repo.numReleases, unit: 'releases', match: (p: string) => p.startsWith('/releases') },
    ...(features.packages ? [{ key: 'packages', href: `${base}/packages`, label: t('packages'), icon: Box, unit: 'packages', match: (p: string) => p.startsWith('/packages') }] : []),
    ...(isAdmin ? [{ key: 'settings', href: `${base}/settings`, label: t('settings'), icon: Gear, match: (p: string) => p.startsWith('/settings') }] : []),
  ].filter((tab) => !tab.unit || units.has(tab.unit as never) || tab.unit === 'code');

  const toggleStar = async () => {
    if (!user) return router.push(`/login?next=${encodeURIComponent(pathname)}`);
    setBusy(true);
    try {
      if (starred) await api.del(`${apiBase}/star`);
      else await api.put(`${apiBase}/star`);
      setStars((n) => n + (starred ? -1 : 1));
      setStarred(!starred);
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleWatch = async () => {
    if (!user) return router.push(`/login?next=${encodeURIComponent(pathname)}`);
    setBusy(true);
    try {
      if (watching) await api.put(`${apiBase}/subscription`, { mode: 'ignoring' });
      else await api.put(`${apiBase}/subscription`, { mode: 'watching' });
      setWatching(!watching);
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border-b border-separator bg-surface/40">
      <div className="mx-auto max-w-[1280px] px-4 pt-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2 text-lg">
              {repo.isPrivate ? <Lock className="size-4 text-muted" /> : <BookOpen className="size-4 text-muted" />}
              <NextLink href={`/${repo.owner.username}`} className="text-accent hover:underline">
                {repo.owner.username}
              </NextLink>
              <span className="text-muted">/</span>
              <NextLink href={base} className="font-semibold hover:underline" data-testid="repo-name">
                {repo.name}
              </NextLink>
              <Chip size="sm" variant="secondary">
                {repo.isPrivate ? tc('private') : tc('public')}
              </Chip>
              {repo.isArchived ? (
                <Chip size="sm" color="warning" variant="soft">
                  <Archive className="size-3" />
                  {tc('archived')}
                </Chip>
              ) : null}
              {repo.isTemplate ? (
                <Chip size="sm" variant="soft">
                  {tc('template')}
                </Chip>
              ) : null}
              {repo.isMirror ? (
                <Chip size="sm" variant="soft">
                  {tc('mirror')}
                </Chip>
              ) : null}
            </div>
            {repo.parent ? (
              <div className="mt-0.5 text-xs text-muted">
                {rich(t, 'forkedFrom', { repo: <NextLink className="text-accent hover:underline" href={`/${repo.parent!.fullName}`}>{repo.parent!.fullName}</NextLink> })}
              </div>
            ) : null}
            {repo.mirror ? <div className="mt-0.5 truncate text-xs text-muted">{t('mirrorOf', { url: repo.mirror.remoteUrl })}</div> : null}
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" onPress={() => void toggleWatch()} isDisabled={busy} data-testid="watch-button">
              {watching ? <EyeSlash className="size-4" /> : <Eye className="size-4" />}
              {watching ? t('unwatch') : t('watch')}
            </Button>
            {features.fork ? (
              <Tooltip delay={500}>
                <NextLink href={`${base}/fork`} className="button button--secondary button--sm" data-testid="fork-button">
                  <CodeFork className="size-4" />
                  {t('fork')}
                  <span className="rounded-full bg-default px-1.5 text-xs tabular-nums">{repo.numForks}</span>
                </NextLink>
                <Tooltip.Content>{t('fork')}</Tooltip.Content>
              </Tooltip>
            ) : null}
            <Button size="sm" variant="secondary" onPress={() => void toggleStar()} isDisabled={busy} data-testid="star-button" aria-pressed={starred}>
              <motion.span key={String(starred)} initial={{ scale: 0.6 }} animate={{ scale: 1 }} transition={{ type: 'spring', stiffness: 400, damping: 15 }} className="inline-flex">
                {starred ? <StarFill className="size-4 text-warning" /> : <Star className="size-4" />}
              </motion.span>
              {starred ? t('unstar') : t('star')}
              <span className="rounded-full bg-default px-1.5 text-xs tabular-nums" data-testid="star-count">
                {stars}
              </span>
            </Button>
          </div>
        </div>
        <nav className="-mb-px mt-4 flex gap-1 overflow-x-auto" aria-label={tc('repoNav')}>
          {tabs.map((tab) => {
            const active = tab.match(sub);
            const Icon = tab.icon;
            return (
              <NextLink
                key={tab.key}
                href={tab.href}
                className={`relative flex shrink-0 items-center gap-2 rounded-t-lg px-3 py-2.5 text-sm transition-colors ${active ? 'font-semibold text-foreground' : 'text-muted hover:text-foreground'}`}
                aria-current={active ? 'page' : undefined}
                data-testid={`repo-tab-${tab.key}`}
              >
                <Icon className="size-4" />
                {tab.label}
                {tab.count ? <span className="rounded-full bg-default px-1.5 text-xs tabular-nums">{tab.count}</span> : null}
                {active ? <motion.span layoutId="repo-tab-underline" className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-accent" /> : null}
              </NextLink>
            );
          })}
        </nav>
      </div>
      {repo.isArchived ? <div className="border-t border-separator bg-warning/10 px-4 py-2 text-center text-sm">{t('archivedNotice')}</div> : null}
    </div>
  );
}
