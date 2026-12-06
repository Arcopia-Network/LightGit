'use client';

import { Button, Form, Input, TextArea, TextField, Label, toast } from '@heroui/react';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import NextLink from 'next/link';
import { api, errorMessage } from '@/lib/api';

/** Create an organization; the creator becomes its owner */
export function NewOrgForm({ signedIn }: { signedIn: boolean }) {
  const t = useTranslations('orgs');
  const tc = useTranslations('common');
  const router = useRouter();
  const [pending, setPending] = useState(false);
  if (!signedIn) {
    return (
      <p className="rounded-2xl border border-separator bg-surface p-4 text-sm">
        <NextLink href="/login?next=/orgs/new" className="text-accent hover:underline">
          {tc('signIn')}
        </NextLink>{' '}
        {t('signInToCreate')}
      </p>
    );
  }
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    setPending(true);
    try {
      const org = await api.post<{ username: string }>('/orgs', {
        username: String(d.get('username')),
        fullName: String(d.get('fullName') ?? ''),
        description: String(d.get('description') ?? ''),
        website: String(d.get('website') ?? ''),
      });
      router.push(`/${org.username}`);
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };
  return (
    <Form onSubmit={submit} className="flex flex-col gap-4 rounded-2xl border border-separator bg-surface p-6">
      <TextField name="username" isRequired>
        <Label>{t('orgName')}</Label>
        <Input autoFocus placeholder={t('orgNamePlaceholder')} pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]*" data-testid="org-username" />
      </TextField>
      <TextField name="fullName">
        <Label>{t('displayName')}</Label>
        <Input data-testid="org-fullname" />
      </TextField>
      <TextField name="website">
        <Label>{tc('website')}</Label>
        <Input type="url" />
      </TextField>
      <TextField name="description">
        <Label>{tc('description')}</Label>
        <TextArea rows={3} />
      </TextField>
      <Button type="submit" className="self-start" isPending={pending} data-testid="create-org">
        {t('createOrg')}
      </Button>
    </Form>
  );
}
