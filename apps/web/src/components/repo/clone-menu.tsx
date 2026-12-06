'use client';

import { Button, Popover, Tabs } from '@heroui/react';
import { ArrowDownToLine, ChevronDown, Code } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { CopyButton } from '@/components/ui/copy-button';

export function CloneMenu({ http, ssh, sshEnabled, archiveBase, refName }: { http: string; ssh: string; sshEnabled: boolean; archiveBase: string; refName: string }) {
  const t = useTranslations('repo');
  const [tab, setTab] = useState<string>('http');
  const url = tab === 'ssh' ? ssh : http;
  return (
    <Popover>
      <Button size="sm" variant="primary" data-testid="clone-button">
        <Code className="size-4" />
        {t('clone')}
        <ChevronDown className="size-3.5" />
      </Button>
      <Popover.Content placement="bottom end" className="w-96">
        <Popover.Dialog aria-label={t('clone')}>
          <Tabs selectedKey={tab} onSelectionChange={(k) => setTab(String(k))} variant="secondary">
            <Tabs.ListContainer>
              <Tabs.List aria-label={t('clone')}>
                <Tabs.Tab id="http">
                  {t('cloneHttp')}
                  <Tabs.Indicator />
                </Tabs.Tab>
                {sshEnabled ? (
                  <Tabs.Tab id="ssh">
                    {t('cloneSsh')}
                    <Tabs.Indicator />
                  </Tabs.Tab>
                ) : null}
              </Tabs.List>
            </Tabs.ListContainer>
          </Tabs>
          <div className="mt-3 flex items-center gap-1 rounded-lg border border-separator bg-surface pl-2.5">
            <input readOnly value={url} className="h-8 flex-1 bg-transparent font-mono text-xs outline-none" onFocus={(e) => e.target.select()} data-testid="clone-url" />
            <CopyButton value={url} />
          </div>
          <div className="mt-3 flex flex-col gap-1 border-t border-separator pt-3 text-sm">
            <a className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-default" href={`${archiveBase}/${encodeURIComponent(refName)}.zip`}>
              <ArrowDownToLine className="size-4" />
              {t('downloadZip')}
            </a>
            <a className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-default" href={`${archiveBase}/${encodeURIComponent(refName)}.tar.gz`}>
              <ArrowDownToLine className="size-4" />
              {t('downloadTar')}
            </a>
          </div>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
