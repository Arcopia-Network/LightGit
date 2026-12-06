'use client';

import { Button, Chip, Form, Input, Label, Switch, TextField, toast } from '@heroui/react';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import { Section } from './section';
import { Confirm } from '@/components/ui/confirm';

interface Data {
  emails?: Array<{ id: string; email: string; isPrimary: boolean; isVerified: boolean; isPublic: boolean }>;
  twoFactor?: { enabled: boolean; activatedAt: string | null; recoveryCodesRemaining: number; enforced: boolean };
}

/** Account (emails, notification preferences) and security (password, two-factor) settings */
export function SecuritySection({
  data,
  mode,
  emailNotifications = true,
}: {
  data: Data;
  mode: 'account' | 'security';
  emailNotifications?: boolean;
}) {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const router = useRouter();
  const [emails, setEmails] = useState(data.emails ?? []);
  const [newEmail, setNewEmail] = useState('');
  const [emailNotifs, setEmailNotifs] = useState(emailNotifications);
  const [savingNotifs, setSavingNotifs] = useState(false);

  if (mode === 'account') {
    const add = async () => {
      try {
        // Use the created record so the list is correct without a full reload
        const created = await api.post<{ id: string; email: string; isPrimary: boolean; isVerified: boolean }>('/user/emails', { email: newEmail });
        setEmails([...emails, { ...created, isPublic: true }]);
        setNewEmail('');
        toast.success(tc('saved'));
      } catch (err) {
        toast.danger(errorMessage(err));
      }
    };
    const toggleEmailNotifs = async (next: boolean) => {
      const prev = emailNotifs;
      setEmailNotifs(next);
      setSavingNotifs(true);
      try {
        await api.patch('/user', { emailNotifications: next });
        toast.success(tc('saved'));
        router.refresh();
      } catch (err) {
        setEmailNotifs(prev);
        toast.danger(errorMessage(err));
      } finally {
        setSavingNotifs(false);
      }
    };
    return (
      <div className="flex flex-col gap-6">
        <Section title={t('emails')}>
          <ul className="divide-y divide-separator rounded-xl border border-separator" data-testid="email-rows">
            {emails.map((e) => (
              <li key={e.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <span className="min-w-0 flex-1 truncate font-mono text-sm">{e.email}</span>
                {e.isPrimary ? <Chip size="sm" variant="soft">{t('primary')}</Chip> : null}
                <Chip size="sm" variant="soft" color={e.isVerified ? 'success' : 'warning'}>
                  {e.isVerified ? t('verified') : t('unverified')}
                </Chip>
                {!e.isPrimary ? (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      onPress={async () => {
                        try {
                          await api.post(`/user/emails/${e.id}/primary`);
                          router.refresh();
                        } catch (err) {
                          toast.danger(errorMessage(err));
                        }
                      }}
                    >
                      {t('makePrimary')}
                    </Button>
                    <Confirm
                      trigger={
                        <Button size="sm" variant="ghost" aria-label={tc('delete')} data-testid="delete-email">
                          {tc('delete')}
                        </Button>
                      }
                      title={`${tc('delete')} ${e.email}?`}
                      confirmLabel={tc('delete')}
                      onConfirm={async () => {
                        await api.del(`/user/emails/${e.id}`);
                        setEmails(emails.filter((x) => x.id !== e.id));
                        router.refresh();
                      }}
                    />
                  </>
                ) : null}
              </li>
            ))}
          </ul>
          <div className="mt-4 flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium">{t('addEmail')}</span>
              <input
                type="email"
                value={newEmail}
                onChange={(ev) => setNewEmail(ev.target.value)}
                className="h-9 w-64 rounded-xl border border-separator bg-surface px-3 text-sm outline-none focus:border-accent"
                data-testid="new-email"
              />
            </label>
            <Button isDisabled={!newEmail} onPress={() => void add()} data-testid="add-email">
              {t('addEmail')}
            </Button>
          </div>
        </Section>
        <Section title={t('emailNotificationsTitle')}>
          <div className="flex flex-col gap-2">
            <Switch
              isSelected={emailNotifs}
              isDisabled={savingNotifs}
              onChange={(v) => void toggleEmailNotifs(v)}
              data-testid="email-notifications-switch"
            >
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
                {t('emailNotifications')}
              </Switch.Content>
            </Switch>
            <p className="text-xs text-muted">{t('emailNotificationsHelp')}</p>
          </div>
        </Section>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <PasswordSection />
      <TwoFactorSection twoFactor={data.twoFactor} />
    </div>
  );
}

function PasswordSection() {
  const t = useTranslations('settings');
  const [pending, setPending] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const d = new FormData(form);
    setPending(true);
    try {
      await api.post('/password', { currentPassword: String(d.get('currentPassword')), newPassword: String(d.get('newPassword')) });
      form.reset();
      toast.success(t('passwordChanged'));
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };
  return (
    <Section title={t('changePassword')}>
      <Form onSubmit={submit} className="flex max-w-md flex-col gap-4">
        <TextField name="currentPassword" type="password" isRequired>
          <Label>{t('currentPassword')}</Label>
          <Input autoComplete="current-password" data-testid="current-password" />
        </TextField>
        <TextField name="newPassword" type="password" isRequired>
          <Label>{t('newPassword')}</Label>
          <Input autoComplete="new-password" data-testid="new-password" />
        </TextField>
        <Button type="submit" className="self-start" isPending={pending} data-testid="change-password">
          {t('changePassword')}
        </Button>
      </Form>
    </Section>
  );
}

function TwoFactorSection({ twoFactor }: { twoFactor?: Data['twoFactor'] }) {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const router = useRouter();
  const [setup, setSetup] = useState<{ secret: string; qrDataUrl: string } | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [pending, setPending] = useState(false);
  const enabled = Boolean(twoFactor?.enabled);

  const begin = async () => {
    setPending(true);
    try {
      setSetup(await api.post<{ secret: string; qrDataUrl: string }>('/user/2fa/setup'));
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  const enable = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setPending(true);
    try {
      const r = await api.post<{ recoveryCodes: string[] }>('/user/2fa/enable', { code: String(new FormData(e.currentTarget).get('code')) });
      setCodes(r.recoveryCodes);
      setSetup(null);
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  const disable = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    setPending(true);
    try {
      await api.post('/user/2fa/disable', { password: String(d.get('password')), ...(d.get('code') ? { code: String(d.get('code')) } : {}) });
      toast.success(tc('saved'));
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Section title={t('twoFactor')}>
      <p className="mb-3 text-sm text-muted" data-testid="2fa-state">
        {enabled ? t('twoFactorEnabled') : t('twoFactorDisabled')}
      </p>
      {enabled ? (
        <div className="flex flex-col gap-3">
          {codes ? <RecoveryCodes codes={codes} /> : null}
          <Form onSubmit={disable} className="flex max-w-md flex-col gap-3">
            <TextField name="password" type="password" isRequired>
              <Label>{t('currentPassword')}</Label>
              <Input autoComplete="current-password" data-testid="2fa-disable-password" />
            </TextField>
            <Button type="submit" variant="danger-soft" className="self-start" isPending={pending} data-testid="disable-2fa">
              {t('disable2fa')}
            </Button>
          </Form>
        </div>
      ) : setup ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm">{t('scanQr')}</p>
          {/* QR code comes from the API as a data URL */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={setup.qrDataUrl} alt={t('twoFactor')} width={220} height={220} className="rounded-xl border border-separator bg-white p-2" data-testid="2fa-qr" />
          <p className="font-mono text-sm">{t('manualKey', { secret: setup.secret })}</p>
          <Form onSubmit={enable} className="flex max-w-sm flex-col gap-3">
            <TextField name="code" isRequired>
              <Label>{t('verificationCode')}</Label>
              <Input inputMode="numeric" autoComplete="one-time-code" data-testid="2fa-code" />
            </TextField>
            <Button type="submit" className="self-start" isPending={pending} data-testid="enable-2fa">
              {t('enable2fa')}
            </Button>
          </Form>
        </div>
      ) : (
        <Button className="self-start" onPress={() => void begin()} isPending={pending} data-testid="start-2fa">
          {t('enable2fa')}
        </Button>
      )}
      {enabled && codes ? (
        <p className="mt-2 text-sm text-muted" data-testid="2fa-recovery-remaining">
          {t('recoveryCodesHelp')}
        </p>
      ) : null}
    </Section>
  );
}

function RecoveryCodes({ codes }: { codes: string[] }) {
  const t = useTranslations('settings');
  return (
    <div className="rounded-xl border border-warning/40 bg-warning/5 p-3" data-testid="recovery-codes">
      <div className="mb-2 text-sm font-semibold">{t('recoveryCodes')}</div>
      <ul className="grid grid-cols-2 gap-1 font-mono text-sm sm:grid-cols-3">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-muted">{t('recoveryCodesHelp')}</p>
    </div>
  );
}
