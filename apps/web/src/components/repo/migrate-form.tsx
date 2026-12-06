'use client';

import { Button, Checkbox, Form, Input, Label, TextArea, TextField, toast } from '@heroui/react';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';

/** Import an external repository, optionally as a pull mirror */
export function MigrateForm() {
  const t = useTranslations('repo');
  const tc = useTranslations('common');
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    const body = {
      cloneUrl: String(d.get('cloneUrl')),
      name: String(d.get('name')),
      description: String(d.get('description') ?? ''),
      isPrivate: d.get('isPrivate') === 'on',
      isMirror: d.get('isMirror') === 'on',
      ...(d.get('mirrorInterval') ? { mirrorInterval: String(d.get('mirrorInterval')) } : {}),
      ...(d.get('authUsername') ? { authUsername: String(d.get('authUsername')) } : {}),
      ...(d.get('authPassword') ? { authPassword: String(d.get('authPassword')) } : {}),
      syncWiki: d.get('syncWiki') === 'on',
      syncLfs: d.get('syncLfs') === 'on',
    };
    setPending(true);
    try {
      const repo = await api.post<{ owner: { username: string }; name: string }>('/repos/migrate', body);
      router.push(`/${repo.owner.username}/${repo.name}`);
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };
  return (
    <Form onSubmit={submit} className="flex flex-col gap-4">
      <TextField name="cloneUrl" isRequired>
        <Label>{t('cloneUrl')}</Label>
        <Input type="url" placeholder={t('cloneUrlPlaceholder')} data-testid="clone-url" />
      </TextField>
      <TextField name="name" isRequired>
        <Label>{t('repoName')}</Label>
        <Input className="font-mono" data-testid="migrate-name" />
      </TextField>
      <TextField name="description">
        <Label>{tc('description')}</Label>
        <TextArea rows={2} />
      </TextField>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <TextField name="authUsername">
          <Label>{t('authUsername')}</Label>
          <Input autoComplete="off" />
        </TextField>
        <TextField name="authPassword" type="password">
          <Label>{t('authPassword')}</Label>
          <Input autoComplete="new-password" />
        </TextField>
      </div>
      <Checkbox name="isMirror">
        <Checkbox.Content>
          <Checkbox.Control>
            <Checkbox.Indicator />
          </Checkbox.Control>
          {t('mirror')}
        </Checkbox.Content>
      </Checkbox>
      <TextField name="mirrorInterval">
        <Label>{t('mirrorInterval')}</Label>
        <Input className="font-mono" placeholder={t('mirrorIntervalPlaceholder')} />
      </TextField>
      <Checkbox name="isPrivate">
        <Checkbox.Content>
          <Checkbox.Control>
            <Checkbox.Indicator />
          </Checkbox.Control>
          {t('makePrivate')}
        </Checkbox.Content>
      </Checkbox>
      <Checkbox name="syncWiki">
        <Checkbox.Content>
          <Checkbox.Control>
            <Checkbox.Indicator />
          </Checkbox.Control>
          {t('syncWiki')}
        </Checkbox.Content>
      </Checkbox>
      <Checkbox name="syncLfs">
        <Checkbox.Content>
          <Checkbox.Control>
            <Checkbox.Indicator />
          </Checkbox.Control>
          {t('syncLfs')}
        </Checkbox.Content>
      </Checkbox>
      <Button type="submit" className="self-start" isPending={pending} data-testid="start-import">
        {t('import')}
      </Button>
    </Form>
  );
}
