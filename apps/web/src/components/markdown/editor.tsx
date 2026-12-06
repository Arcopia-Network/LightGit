'use client';

import { Tabs, TextArea } from '@heroui/react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { Markdown } from './markdown';

interface Props {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  context?: string;
  rows?: number;
  name?: string;
  autoFocus?: boolean;
  ariaLabel?: string;
  /** Ctrl/Cmd+Enter submits */
  onSubmit?: () => void;
}

/** Markdown editor with Write / Preview tabs */
export function MarkdownEditor({ value, onChange, placeholder, context, rows = 6, name, autoFocus, ariaLabel, onSubmit }: Props) {
  const t = useTranslations('common');
  const [tab, setTab] = useState<string>('write');
  return (
    <Tabs selectedKey={tab} onSelectionChange={(k) => setTab(String(k))} variant="secondary" className="w-full">
      <Tabs.ListContainer>
        <Tabs.List aria-label={t('markdownPreview')}>
          <Tabs.Tab id="write">
            {t('write')}
            <Tabs.Indicator />
          </Tabs.Tab>
          <Tabs.Tab id="preview">
            {t('markdownPreview')}
            <Tabs.Indicator />
          </Tabs.Tab>
        </Tabs.List>
      </Tabs.ListContainer>
      <Tabs.Panel id="write" className="pt-2">
        <TextArea
          name={name}
          aria-label={ariaLabel ?? t('write')}
          value={value}
          rows={rows}
          autoFocus={autoFocus}
          placeholder={placeholder}
          fullWidth
          className="min-h-28 font-mono text-sm"
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (onSubmit && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              onSubmit();
            }
          }}
        />
        <p className="mt-1 text-xs text-muted">{t('markdownSupported')}</p>
      </Tabs.Panel>
      <Tabs.Panel id="preview" className="min-h-28 pt-3">
        {value.trim() ? <Markdown text={value} context={context} /> : <p className="text-sm text-muted">{t('nothingToPreview')}</p>}
      </Tabs.Panel>
    </Tabs>
  );
}
