'use client';

import { Button, Dropdown, Label } from '@heroui/react';
import { ChevronDown, FilePlus, ArrowUpFromLine } from '@gravity-ui/icons';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { encodePath } from '@/lib/api';

export function AddFileMenu({ owner, repo, refName, path }: { owner: string; repo: string; refName: string; path: string }) {
  const t = useTranslations('repo');
  const router = useRouter();
  const suffix = `${encodePath(refName)}${path ? `/${encodePath(path)}` : ''}`;
  return (
    <Dropdown>
      <Button size="sm" variant="secondary" data-testid="add-file">
        {t('addFile')}
        <ChevronDown className="size-3.5" />
      </Button>
      <Dropdown.Popover placement="bottom end">
        <Dropdown.Menu aria-label={t('addFile')} onAction={(k) => router.push(`/${owner}/${repo}/${String(k)}/${suffix}`)}>
          <Dropdown.Item id="new" textValue={t('newFile')}>
            <FilePlus className="size-4" />
            <Label>{t('newFile')}</Label>
          </Dropdown.Item>
          <Dropdown.Item id="upload" textValue={t('uploadFiles')}>
            <ArrowUpFromLine className="size-4" />
            <Label>{t('uploadFiles')}</Label>
          </Dropdown.Item>
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}
