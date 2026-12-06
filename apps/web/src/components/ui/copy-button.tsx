'use client';

import { Button, toast, Tooltip } from '@heroui/react';
import { Check, Copy } from '@gravity-ui/icons';
import { useState } from 'react';
import { useTranslations } from 'next-intl';

export function CopyButton({ value, label, size = 'sm' }: { value: string; label?: string; size?: 'sm' | 'md' }) {
  const t = useTranslations('common');
  const [done, setDone] = useState(false);
  return (
    <Tooltip delay={300}>
      <Button
        isIconOnly
        size={size}
        variant="ghost"
        aria-label={label ?? t('copy')}
        onPress={async () => {
          await navigator.clipboard.writeText(value);
          setDone(true);
          toast.success(t('copied'));
          setTimeout(() => setDone(false), 1500);
        }}
      >
        {done ? <Check className="size-4 text-success" /> : <Copy className="size-4" />}
      </Button>
      <Tooltip.Content>{label ?? t('copy')}</Tooltip.Content>
    </Tooltip>
  );
}
