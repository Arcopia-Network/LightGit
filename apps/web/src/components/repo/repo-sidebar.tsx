import { Chip } from '@heroui/react';
import { Globe, Star, Eye, CodeFork, Tag, BranchesDown } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { getTranslations } from 'next-intl/server';
import { serverApi } from '@/lib/server';
import { apiRepoPath } from '@/lib/repo';
import type { RepoDetail } from '@/lib/types';
import { formatBytes } from '@/lib/format';

const LANG_COLORS: Record<string, string> = {
  typescript: '#3178c6', javascript: '#f1e05a', tsx: '#3178c6', jsx: '#f1e05a', python: '#3572A5', go: '#00ADD8', rust: '#dea584', java: '#b07219',
  kotlin: '#A97BFF', ruby: '#701516', php: '#4F5D95', c: '#555555', cpp: '#f34b7d', csharp: '#178600', bash: '#89e051', html: '#e34c26',
  css: '#563d7c', scss: '#c6538c', markdown: '#083fa1', json: '#292929', yaml: '#cb171e', toml: '#9c4221', vue: '#41b883', svelte: '#ff3e00', dockerfile: '#384d54',
};

export async function RepoSidebar({ repo, tagsCount, branchesCount }: { repo: RepoDetail; tagsCount: number; branchesCount: number }) {
  const t = await getTranslations('repo');
  const languages = (await (await serverApi()).find<Record<string, number>>(`${apiRepoPath(repo.owner.username, repo.name)}/languages`)) ?? {};
  for (const k of ['gitignore', 'text']) delete languages[k];
  const total = Object.values(languages).reduce((a, b) => a + b, 0);
  const langs = Object.entries(languages)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([lang, bytes]) => ({ lang, pct: total ? (bytes / total) * 100 : 0 }));
  const base = `/${repo.owner.username}/${repo.name}`;
  return (
    <aside className="flex flex-col gap-6 text-sm" data-testid="repo-sidebar">
      <section>
        <h2 className="mb-2 font-semibold">{t('about')}</h2>
        <p className={repo.description ? '' : 'italic text-muted'}>{repo.description || t('noDescription')}</p>
        {repo.website ? (
          <a href={repo.website} target="_blank" rel="noopener noreferrer nofollow" className="mt-2 flex items-center gap-1.5 truncate font-semibold text-accent hover:underline">
            <Globe className="size-4" />
            {repo.website.replace(/^https?:\/\//, '')}
          </a>
        ) : null}
        {repo.topics.length ? (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {repo.topics.map((topic) => (
              <NextLink key={topic} href={`/explore?topic=${encodeURIComponent(topic)}`}>
                <Chip size="sm" color="accent" variant="soft">
                  {topic}
                </Chip>
              </NextLink>
            ))}
          </div>
        ) : null}
        <ul className="mt-4 flex flex-col gap-2 text-muted">
          <li className="flex items-center gap-2">
            <Star className="size-4" />
            <NextLink href={`${base}/stars`} className="hover:text-accent">
              {repo.numStars} {t('star').toLowerCase()}
            </NextLink>
          </li>
          <li className="flex items-center gap-2">
            <Eye className="size-4" />
            {repo.numWatches} {t('watch').toLowerCase()}
          </li>
          <li className="flex items-center gap-2">
            <CodeFork className="size-4" />
            {repo.numForks} {t('fork').toLowerCase()}
          </li>
          <li className="flex items-center gap-2">
            <BranchesDown className="size-4" />
            <NextLink href={`${base}/branches`} className="hover:text-accent">
              {t('branches', { count: branchesCount })}
            </NextLink>
          </li>
          <li className="flex items-center gap-2">
            <Tag className="size-4" />
            <NextLink href={`${base}/tags`} className="hover:text-accent">
              {t('tags', { count: tagsCount })}
            </NextLink>
          </li>
          <li className="text-xs">{formatBytes(repo.sizeBytes)}</li>
        </ul>
      </section>
      {langs.length ? (
        <section>
          <h2 className="mb-2 font-semibold">{t('languages')}</h2>
          <div className="flex h-2 overflow-hidden rounded-full bg-default">
            {langs.map((l) => (
              <span key={l.lang} style={{ width: `${l.pct}%`, backgroundColor: LANG_COLORS[l.lang] ?? 'var(--muted)' }} title={l.lang} />
            ))}
          </div>
          <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 text-xs">
            {langs.map((l) => (
              <li key={l.lang} className="flex items-center gap-1.5">
                <span className="size-2 rounded-full" style={{ backgroundColor: LANG_COLORS[l.lang] ?? 'var(--muted)' }} />
                <span className="font-semibold capitalize">{l.lang}</span>
                <span className="text-muted">{l.pct.toFixed(1)}%</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </aside>
  );
}
