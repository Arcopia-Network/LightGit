'use client';

import { Button, Popover, Tabs } from '@heroui/react';
import { BranchesDown, Check, Tag as TagIcon } from '@gravity-ui/icons';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useMemo, useState } from 'react';
import type { Branch, Tag } from '@/lib/types';
import { encodePath } from '@/lib/api';

interface Props {
  current: string;
  branches: Branch[];
  tags: Tag[];
  /** URL prefix before the ref (e.g. /owner/repo/src) */
  basePath: string;
  /** Path after the ref (kept when switching refs) */
  path?: string;
}

/** Branch / tag switcher with filtering (keyboard friendly) */
export function RefSelector({ current, branches, tags, basePath, path = '' }: Props) {
  const hrefFor = (ref: string) => `${basePath}/${encodePath(ref)}${path ? `/${encodePath(path)}` : ''}`;
  const t = useTranslations('repo');
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [tab, setTab] = useState<string>(tags.some((tg) => tg.name === current) ? 'tags' : 'branches');
  const items = useMemo(() => {
    const list = tab === 'branches' ? branches.map((b) => ({ name: b.name, isDefault: b.isDefault })) : tags.map((tg) => ({ name: tg.name, isDefault: false }));
    const needle = q.toLowerCase();
    return list.filter((i) => i.name.toLowerCase().includes(needle)).slice(0, 100);
  }, [tab, branches, tags, q]);
  const isTag = tags.some((tg) => tg.name === current);
  const label = /^[0-9a-f]{40}$/.test(current) ? current.slice(0, 7) : current;

  return (
    <Popover isOpen={open} onOpenChange={setOpen}>
      <Button size="sm" variant="secondary" className="max-w-56" data-testid="ref-selector">
        {isTag ? <TagIcon className="size-4" /> : <BranchesDown className="size-4" />}
        <span className="truncate font-mono text-xs">{label}</span>
      </Button>
      <Popover.Content placement="bottom start" className="w-80 p-0">
        <Popover.Dialog aria-label={t('switchBranch')} className="p-0">
          <div className="border-b border-separator p-3">
            <div className="mb-2 text-sm font-semibold">{t('switchBranch')}</div>
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t('findBranch')}
              className="h-8 w-full rounded-lg border border-separator bg-surface px-2.5 text-sm outline-none focus:border-accent"
            />
          </div>
          <Tabs selectedKey={tab} onSelectionChange={(k) => setTab(String(k))} variant="secondary">
            <Tabs.ListContainer className="px-2">
              <Tabs.List aria-label={t('switchBranch')}>
                <Tabs.Tab id="branches">
                  {t('branchesTab')}
                  <Tabs.Indicator />
                </Tabs.Tab>
                <Tabs.Tab id="tags">
                  {t('tagsTab')}
                  <Tabs.Indicator />
                </Tabs.Tab>
              </Tabs.List>
            </Tabs.ListContainer>
          </Tabs>
          <ul className="max-h-72 overflow-y-auto py-1" role="listbox" aria-label={tab}>
            {items.map((i) => (
              <li key={i.name}>
                <button
                  type="button"
                  role="option"
                  aria-selected={i.name === current}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-default"
                  onClick={() => {
                    setOpen(false);
                    router.push(hrefFor(i.name));
                  }}
                >
                  <Check className={`size-4 shrink-0 ${i.name === current ? 'opacity-100' : 'opacity-0'}`} />
                  <span className="truncate font-mono text-xs">{i.name}</span>
                  {i.isDefault ? <span className="ml-auto rounded-full border border-separator px-1.5 text-[10px] text-muted">{t('defaultBranch')}</span> : null}
                </button>
              </li>
            ))}
            {items.length === 0 ? <li className="px-3 py-4 text-center text-sm text-muted">—</li> : null}
          </ul>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
