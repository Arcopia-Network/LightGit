'use client';

import { Button, Checkbox, Form, Input, Label, TextField, toast } from '@heroui/react';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';

/** Create an account from the admin area */
export function AdminNewUser() {
  const t = useTranslations('admin');
  const tc = useTranslations('common');
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    setPending(true);
    try {
      await api.post('/admin/users', {
        username: String(d.get('username')),
        email: String(d.get('email')),
        password: String(d.get('password')),
        fullName: String(d.get('fullName') ?? ''),
        isAdmin: d.get('isAdmin') === 'on',
        mustChangePwd: d.get('mustChangePwd') === 'on',
      });
      toast.success(tc('saved'));
      router.push('/admin/users');
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };
  return (
    <Form onSubmit={submit} className="flex flex-col gap-4">
      <TextField name="username" isRequired>
        <Label>{tc('username')}</Label>
        <Input className="font-mono" data-testid="new-user-username" />
      </TextField>
      <TextField name="email" type="email" isRequired>
        <Label>{tc('email')}</Label>
        <Input data-testid="new-user-email" />
      </TextField>
      <TextField name="password" type="password" isRequired>
        <Label>{tc('password')}</Label>
        <Input autoComplete="new-password" data-testid="new-user-password" />
      </TextField>
      <TextField name="fullName">
        <Label>{tc('name')}</Label>
        <Input />
      </TextField>
      <Checkbox name="isAdmin">
        <Checkbox.Content>
          <Checkbox.Control>
            <Checkbox.Indicator />
          </Checkbox.Control>
          {t('makeAdmin')}
        </Checkbox.Content>
      </Checkbox>
      <Checkbox name="mustChangePwd">
        <Checkbox.Content>
          <Checkbox.Control>
            <Checkbox.Indicator />
          </Checkbox.Control>
          {t('mustChangePwd')}
        </Checkbox.Content>
      </Checkbox>
      <Button type="submit" className="self-start" isPending={pending} data-testid="create-user">
        {t('newUser')}
      </Button>
    </Form>
  );
}
