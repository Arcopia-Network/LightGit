'use client';

import { Input, Label, TextField, Button } from '@heroui/react';
import { ArrowLeft } from '@gravity-ui/icons';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { encodePath } from '@/lib/api';

/** base ← head selector; head may be "owner:branch" for forks */
export function ComparePicker({ owner, repo, base, head, branches }: { owner: string; repo: string; base: string; head: string; branches: string[] }) {
  const t = useTranslations('commits');
  const router = useRouter();
  const [b, setB] = useState(base);
  const [h, setH] = useState(head);
  const go = () => {
    if (b && h) router.push(`/${owner}/${repo}/compare/${encodePath(b)}...${encodePath(h)}`);
  };
  return (
    <form
      className="flex flex-wrap items-end gap-3 rounded-2xl border border-separator bg-surface p-4"
      onSubmit={(e) => {
        e.preventDefault();
        go();
      }}
      data-testid="compare-picker"
    >
      <datalist id="compare-branches">
        {branches.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <TextField value={b} onChange={setB} className="w-56">
        <Label>{t('base')}</Label>
        <Input className="font-mono" list="compare-branches" name="base" />
      </TextField>
      <ArrowLeft className="mb-2.5 size-4 text-muted" />
      <TextField value={h} onChange={setH} className="w-64">
        <Label>{t('head')}</Label>
        <Input className="font-mono" list="compare-branches" name="head" placeholder={t('headPlaceholder')} />
      </TextField>
      <Button type="submit" variant="secondary">
        {t('compare')}
      </Button>
    </form>
  );
}
