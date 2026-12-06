'use client';

import { Button, Checkbox, Form, Input, Label, TextArea, TextField, toast } from '@heroui/react';
import { Key, TrashBin } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import useSWR from 'swr';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import { Section } from './section';
import { Empty } from '@/components/ui/empty';
import { Confirm } from '@/components/ui/confirm';
import { RelativeTime } from '@/components/ui/time';

interface DeployKey {
  id: string;
  title: string;
  fingerprint: string;
  keyType: string;
  writable: boolean;
  lastUsedAt: string | null;
  createdAt: string;
}

export function KeysSettings({ owner, repo }: { owner: string; repo: string; isOrg: boolean }) {
  const t = useTranslations('repoSettings');
  const ts = useTranslations('settings');
  const tc = useTranslations('common');
  const base = `/repos/${owner}/${repo}/keys`;
  const { data, mutate } = useSWR<DeployKey[]>(base);
  const [pending, setPending] = useState(false);

  const add = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const d = new FormData(form);
    setPending(true);
    try {
      await api.post(base, { title: String(d.get('title')), content: String(d.get('content')), writable: d.get('writable') === 'on' });
      form.reset();
      await mutate();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <Section title={t('deployKeys')}>
        {!data?.length ? (
          <Empty icon={<Key />} title={t('deployKeys')} className="py-8" />
        ) : (
          <ul className="divide-y divide-separator rounded-xl border border-separator">
            {data.map((k) => (
              <li key={k.id} className="flex items-center gap-3 px-3 py-2.5" data-testid="deploy-key">
                <Key className="size-5 text-muted" />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold">{k.title}</div>
                  <div className="truncate font-mono text-xs text-muted">{k.fingerprint}</div>
                  <div className="text-xs text-muted">
                    {k.writable ? t('readWrite') : t('readOnly')} · {k.lastUsedAt ? <RelativeTime date={k.lastUsedAt} /> : tc('never')}
                  </div>
                </div>
                <Confirm
                  trigger={
                    <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')}>
                      <TrashBin className="size-4 text-danger" />
                    </Button>
                  }
                  title={`${tc('delete')} ${k.title}?`}
                  confirmLabel={tc('delete')}
                  onConfirm={async () => {
                    await api.del(`${base}/${k.id}`);
                    await mutate();
                  }}
                />
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title={t('newDeployKey')}>
        <Form onSubmit={add} className="flex flex-col gap-4">
          <TextField name="title" isRequired>
            <Label>{ts('keyTitle')}</Label>
            <Input />
          </TextField>
          <TextField name="content" isRequired>
            <Label>{ts('keyContent')}</Label>
            <TextArea rows={4} className="font-mono text-xs" placeholder="ssh-ed25519 AAAA…" />
          </TextField>
          <Checkbox name="writable">
            <Checkbox.Content>
              <Checkbox.Control>
                <Checkbox.Indicator />
              </Checkbox.Control>
              {t('allowWrite')}
            </Checkbox.Content>
          </Checkbox>
          <Button type="submit" className="self-start" isPending={pending}>
            {t('newDeployKey')}
          </Button>
        </Form>
      </Section>
    </div>
  );
}
