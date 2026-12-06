'use client';

import { Button, ListBox, Select, Label, toast } from '@heroui/react';
import { TrashBin, PersonPlus } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import useSWR from 'swr';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { UserBrief } from '@/lib/types';
import { UserAvatar } from '@/components/ui/user-avatar';
import { Section } from './section';
import { Empty } from '@/components/ui/empty';

type Collaborator = UserBrief & { permission: string; addedAt: string };
const PERMS = ['read', 'write', 'admin'] as const;

function PermSelect({ value, onChange, label, ariaLabel }: { value: string; onChange: (v: string) => void; label: (p: string) => string; ariaLabel: string }) {
  return (
    <Select aria-label={ariaLabel} value={value} className="w-32" onChange={(v) => onChange(String(v))}>
      <Select.Trigger>
        <Select.Value />
        <Select.Indicator />
      </Select.Trigger>
      <Select.Popover>
        <ListBox>
          {PERMS.map((p) => (
            <ListBox.Item key={p} id={p} textValue={label(p)}>
              {label(p)}
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}

export function CollaboratorsSettings({ owner, repo }: { owner: string; repo: string; isOrg: boolean }) {
  const t = useTranslations('repoSettings');
  const to = useTranslations('orgs');
  const base = `/repos/${owner}/${repo}/collaborators`;
  const { data, mutate } = useSWR<Collaborator[]>(base);
  const [username, setUsername] = useState('');
  const [perm, setPerm] = useState<string>('write');
  const { data: suggestions } = useSWR<UserBrief[]>(username.length >= 1 ? `/users/search?q=${encodeURIComponent(username)}&limit=8` : null);
  const label = (p: string) => to(p === 'read' ? 'permRead' : p === 'write' ? 'permWrite' : 'permAdmin');

  const put = async (name: string, permission: string) => {
    try {
      await api.put(`${base}/${encodeURIComponent(name)}`, { permission });
      await mutate();
      return true;
    } catch (err) {
      toast.danger(errorMessage(err));
      return false;
    }
  };

  return (
    <Section title={t('collaborators')}>
      <div className="mb-5 flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">{t('collaboratorUsername')}</span>
          <input value={username} onChange={(e) => setUsername(e.target.value)} list="collab-suggest" className="h-9 w-56 rounded-xl border border-separator bg-surface px-3 text-sm outline-none focus:border-accent" data-testid="collaborator-input" />
          <datalist id="collab-suggest">
            {(suggestions ?? []).map((u) => (
              <option key={u.id} value={u.username} />
            ))}
          </datalist>
        </label>
        <div className="flex flex-col gap-1 text-sm">
          <Label>{to('permission')}</Label>
          <PermSelect value={perm} onChange={setPerm} label={label} ariaLabel={to('permission')} />
        </div>
        <Button
          isDisabled={!username}
          onPress={async () => {
            if (await put(username, perm)) setUsername('');
          }}
          data-testid="add-collaborator"
        >
          <PersonPlus className="size-4" />
          {t('addCollaborator')}
        </Button>
      </div>
      {!data?.length ? (
        <Empty title={t('collaborators')} className="py-8" />
      ) : (
        <ul className="divide-y divide-separator rounded-xl border border-separator">
          {data.map((c) => (
            <li key={c.id} className="flex items-center gap-3 px-3 py-2" data-testid="collaborator-row">
              <UserAvatar user={c} px={28} />
              <span className="flex-1 font-semibold">{c.username}</span>
              <PermSelect value={c.permission} onChange={(v) => void put(c.username, v)} label={label} ariaLabel={to('permission')} />
              <Button
                isIconOnly
                size="sm"
                variant="ghost"
                aria-label={to('removeMember')}
                data-testid="remove-collaborator"
                onPress={async () => {
                  try {
                    await api.del(`${base}/${encodeURIComponent(c.username)}`);
                    await mutate();
                  } catch (err) {
                    toast.danger(errorMessage(err));
                  }
                }}
              >
                <TrashBin className="size-4 text-danger" />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
