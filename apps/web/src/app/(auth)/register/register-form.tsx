'use client';

import { Alert, Button, Card, Description, FieldError, Form, Input, Label, TextField } from '@heroui/react';
import NextLink from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { api, ApiError } from '@/lib/api';
import { FadeIn } from '@/components/ui/motion';

export function RegisterForm({ allowRegistration }: { allowRegistration: boolean }) {
  const t = useTranslations('auth');
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);

  if (!allowRegistration) {
    return (
      <Alert status="warning">
        <Alert.Indicator />
        <Alert.Content>
          <Alert.Description>{t('registrationClosed')}</Alert.Description>
        </Alert.Content>
      </Alert>
    );
  }

  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    setPending(true);
    setError(null);
    setFieldErrors({});
    try {
      await api.post('/auth/register', {
        username: String(d.get('username') ?? ''),
        email: String(d.get('email') ?? ''),
        password: String(d.get('password') ?? ''),
        fullName: String(d.get('fullName') ?? '') || undefined,
      });
      router.push('/');
      router.refresh();
    } catch (err) {
      if (err instanceof ApiError && err.details && typeof err.details === 'object') {
        const issues = (err.details as { issues?: Array<{ path: string[]; message: string }> }).issues ?? [];
        setFieldErrors(Object.fromEntries(issues.map((i) => [i.path.join('.'), i.message])));
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <FadeIn>
      <Card className="p-2">
        <Card.Header>
          <Card.Title className="text-xl">{t('signUpTitle')}</Card.Title>
        </Card.Header>
        <Card.Content>
          <Form onSubmit={onSubmit} validationErrors={fieldErrors} className="flex flex-col gap-4">
            {error ? (
              <Alert status="danger">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Description>{error}</Alert.Description>
                </Alert.Content>
              </Alert>
            ) : null}
            <TextField name="username" isRequired autoFocus>
              <Label>{t('username')}</Label>
              <Input autoComplete="username" pattern="[A-Za-z0-9][A-Za-z0-9._\-]{0,98}" />
              <FieldError />
            </TextField>
            <TextField name="email" type="email" isRequired>
              <Label>{t('email')}</Label>
              <Input autoComplete="email" />
              <FieldError />
            </TextField>
            <TextField name="fullName">
              <Label>{t('fullName')}</Label>
              <Input autoComplete="name" />
            </TextField>
            <TextField name="password" type="password" isRequired minLength={8}>
              <Label>{t('password')}</Label>
              <Input autoComplete="new-password" />
              <Description>{t('passwordHint')}</Description>
              <FieldError />
            </TextField>
            <Button type="submit" fullWidth isPending={pending}>
              {pending ? t('signingUp') : t('signUp')}
            </Button>
          </Form>
        </Card.Content>
      </Card>
      <p className="mt-6 text-center text-sm text-muted">
        {t('haveAccount')}{' '}
        <NextLink href="/login" className="text-accent hover:underline">
          {t('signIn')}
        </NextLink>
      </p>
    </FadeIn>
  );
}
