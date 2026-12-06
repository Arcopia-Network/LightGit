'use client';

import { Alert, Button, Card, Checkbox, FieldError, Form, Input, InputOTP, Label, TextField } from '@heroui/react';
import NextLink from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { api, ApiError } from '@/lib/api';
import { FadeIn } from '@/components/ui/motion';

type LoginResponse = { twoFactorRequired: true; challengeToken: string } | { twoFactorRequired: false };

export function LoginForm({ next, allowRegistration, appName }: { next: string; allowRegistration: boolean; appName: string }) {
  const t = useTranslations('auth');
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState(false);

  const done = () => {
    router.push(next);
    router.refresh();
  };

  const onLogin = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    setPending(true);
    setError(null);
    try {
      const res = await api.post<LoginResponse>('/auth/login', {
        username: String(data.get('username') ?? ''),
        password: String(data.get('password') ?? ''),
        rememberMe: data.get('remember') === 'on',
      });
      if (res.twoFactorRequired) setChallenge(res.challengeToken);
      else done();
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? t('invalidCredentials') : err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  const onTwoFactor = async (value?: string) => {
    const c = (value ?? code).trim();
    if (!challenge || c.length < 6) return;
    setPending(true);
    setError(null);
    try {
      await api.post('/auth/login/2fa', { challengeToken: challenge, code: c });
      done();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setCode('');
    } finally {
      setPending(false);
    }
  };

  if (challenge) {
    return (
      <FadeIn>
        <Card className="p-2">
          <Card.Header>
            <Card.Title>{t('twoFactorTitle')}</Card.Title>
            <Card.Description>{t('twoFactorHelp')}</Card.Description>
          </Card.Header>
          <Card.Content className="flex flex-col gap-4">
            {error ? (
              <Alert status="danger">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Description>{error}</Alert.Description>
                </Alert.Content>
              </Alert>
            ) : null}
            {recovery ? (
              <TextField value={code} onChange={setCode} autoFocus>
                <Label>{t('recoveryCode')}</Label>
                <Input placeholder={t('recoveryPlaceholder')} />
              </TextField>
            ) : (
              <InputOTP
                maxLength={6}
                value={code}
                onChange={setCode}
                autoFocus
                aria-label={t('twoFactorTitle')}
                onComplete={(v) => void onTwoFactor(v)}
                data-testid="otp"
              >
                <InputOTP.Group>
                  {[0, 1, 2].map((i) => (
                    <InputOTP.Slot key={i} index={i} />
                  ))}
                </InputOTP.Group>
                <InputOTP.Separator />
                <InputOTP.Group>
                  {[3, 4, 5].map((i) => (
                    <InputOTP.Slot key={i} index={i} />
                  ))}
                </InputOTP.Group>
              </InputOTP>
            )}
            <Button fullWidth isPending={pending} onPress={() => void onTwoFactor()}>
              {t('verifyCode')}
            </Button>
            <button type="button" className="text-sm text-accent hover:underline" onClick={() => setRecovery((r) => !r)}>
              {t('useRecoveryCode')}
            </button>
          </Card.Content>
        </Card>
      </FadeIn>
    );
  }

  return (
    <FadeIn>
      <Card className="p-2">
        <Card.Header>
          <Card.Title className="text-xl">{t('signInTitle', { app: appName })}</Card.Title>
        </Card.Header>
        <Card.Content>
          <Form onSubmit={onLogin} className="flex flex-col gap-4" data-testid="login-form">
            {error ? (
              <Alert status="danger">
                <Alert.Indicator />
                <Alert.Content>
                  <Alert.Description>{error}</Alert.Description>
                </Alert.Content>
              </Alert>
            ) : null}
            <TextField name="username" isRequired autoFocus>
              <Label>{t('usernameOrEmail')}</Label>
              <Input autoComplete="username" />
              <FieldError />
            </TextField>
            <TextField name="password" type="password" isRequired>
              <Label>{t('password')}</Label>
              <Input autoComplete="current-password" />
              <FieldError />
            </TextField>
            <Checkbox name="remember">
              <Checkbox.Content>
                <Checkbox.Control>
                  <Checkbox.Indicator />
                </Checkbox.Control>
                {t('rememberMe')}
              </Checkbox.Content>
            </Checkbox>
            <Button type="submit" fullWidth isPending={pending} data-testid="login-submit">
              {pending ? t('signingIn') : t('signIn')}
            </Button>
          </Form>
        </Card.Content>
      </Card>
      <p className="mt-6 text-center text-sm text-muted">
        {allowRegistration ? (
          <>
            {t('noAccount')}{' '}
            <NextLink href="/register" className="text-accent hover:underline">
              {t('createAccount')}
            </NextLink>
          </>
        ) : (
          t('registrationClosed')
        )}
      </p>
    </FadeIn>
  );
}
