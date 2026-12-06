'use client';

import { Button, Form, Input, Label, Switch, TextArea, TextField, toast } from '@heroui/react';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import { Section } from '@/components/settings/section';

export interface MailerSettings {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  hasPassword: boolean;
  fromName: string;
  fromAddress: string;
  timeoutMs: number;
}

export interface SiteSettings {
  allowRegistration: boolean;
  requireEmailVerification: boolean;
  disableOrgCreation: boolean;
  maintenanceMode: boolean;
  siteNotice: string;
  mailer?: MailerSettings;
}

const DEFAULT_MAILER: MailerSettings = {
  enabled: false,
  host: '',
  port: 587,
  secure: false,
  username: '',
  hasPassword: false,
  fromName: 'LightGit',
  fromAddress: 'no-reply@example.com',
  timeoutMs: 20_000,
};

/** Instance-wide switches, site notice, and SMTP mailer configuration */
export function AdminSettings({ settings }: { settings: SiteSettings }) {
  const t = useTranslations('admin');
  const tc = useTranslations('common');
  const router = useRouter();
  const [state, setState] = useState<SiteSettings>(() => ({
    ...settings,
    mailer: { ...DEFAULT_MAILER, ...settings.mailer },
  }));
  const [mailerPassword, setMailerPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);
  const [testRecipient, setTestRecipient] = useState('');
  const [pending, setPending] = useState(false);
  const [testing, setTesting] = useState(false);

  const set = <K extends keyof SiteSettings>(key: K, value: SiteSettings[K]) => setState({ ...state, [key]: value });
  const mailer = state.mailer ?? DEFAULT_MAILER;
  const setMailer = <K extends keyof MailerSettings>(key: K, value: MailerSettings[K]) =>
    setState({ ...state, mailer: { ...mailer, [key]: value } });

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setPending(true);
    try {
      const updated = await api.patch<SiteSettings>('/admin/settings', {
        allowRegistration: state.allowRegistration,
        requireEmailVerification: state.requireEmailVerification,
        disableOrgCreation: state.disableOrgCreation,
        maintenanceMode: state.maintenanceMode,
        siteNotice: state.siteNotice,
        mailer: {
          enabled: mailer.enabled,
          host: mailer.host,
          port: Number(mailer.port) || 587,
          secure: mailer.secure,
          username: mailer.username,
          ...(clearPassword ? { clearPassword: true } : mailerPassword ? { password: mailerPassword } : {}),
          fromName: mailer.fromName,
          fromAddress: mailer.fromAddress,
          timeoutMs: Number(mailer.timeoutMs) || 20_000,
        },
      });
      setState({ ...updated, mailer: { ...DEFAULT_MAILER, ...updated.mailer } });
      setMailerPassword('');
      setClearPassword(false);
      toast.success(tc('saved'));
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  const sendTest = async () => {
    const to = testRecipient.trim();
    if (!to) return;
    setTesting(true);
    try {
      await api.post('/admin/mailer/test', { to });
      toast.success(t('mailerTestSent', { email: to }));
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <Form onSubmit={submit} className="flex flex-col gap-6" data-testid="admin-settings">
        <Section title={t('settings')}>
          <div className="flex flex-col gap-4">
            {(
              [
                ['allowRegistration', t('allowRegistration')],
                ['requireEmailVerification', t('requireEmailVerification')],
                ['disableOrgCreation', t('disableOrgCreation')],
                ['maintenanceMode', t('maintenance')],
              ] as const
            ).map(([key, label]) => (
              <Switch key={key} isSelected={state[key]} onChange={(v) => set(key, v)}>
                <Switch.Content>
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                  {label}
                </Switch.Content>
              </Switch>
            ))}
            <TextField value={state.siteNotice} onChange={(v) => set('siteNotice', v)}>
              <Label>{t('siteNotice')}</Label>
              <TextArea rows={3} data-testid="site-notice" />
            </TextField>
          </div>
        </Section>

        <Section title={t('mailer')} description={t('mailerDescription')}>
          <div className="flex flex-col gap-4">
            <Switch isSelected={mailer.enabled} onChange={(v) => setMailer('enabled', v)} data-testid="mailer-enabled">
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
                {t('mailerEnabled')}
              </Switch.Content>
            </Switch>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <TextField value={mailer.host} onChange={(v) => setMailer('host', v)}>
                <Label>{t('mailerHost')}</Label>
                <Input placeholder={t('mailerHostPlaceholder')} data-testid="mailer-host" />
              </TextField>
              <TextField
                value={String(mailer.port)}
                onChange={(v) => {
                  const n = Number(v);
                  setMailer('port', Number.isFinite(n) && n > 0 ? Math.min(65535, Math.trunc(n)) : 587);
                }}
              >
                <Label>{t('mailerPort')}</Label>
                <Input type="number" min={1} max={65535} data-testid="mailer-port" />
              </TextField>
            </div>

            <Switch isSelected={mailer.secure} onChange={(v) => setMailer('secure', v)} data-testid="mailer-secure">
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
                {t('mailerSecure')}
              </Switch.Content>
            </Switch>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <TextField value={mailer.username} onChange={(v) => setMailer('username', v)}>
                <Label>{t('mailerUsername')}</Label>
                <Input autoComplete="off" data-testid="mailer-username" />
              </TextField>
              <div className="flex flex-col gap-2">
                <TextField
                  value={mailerPassword}
                  onChange={(v) => {
                    setMailerPassword(v);
                    if (v) setClearPassword(false);
                  }}
                >
                  <Label>{t('mailerPassword')}</Label>
                  <Input
                    type="password"
                    autoComplete="new-password"
                    placeholder={mailer.hasPassword && !clearPassword ? t('mailerPasswordSet') : ''}
                    data-testid="mailer-password"
                  />
                </TextField>
                {mailer.hasPassword ? (
                  <label className="flex items-center gap-2 text-xs text-muted">
                    <input
                      type="checkbox"
                      checked={clearPassword}
                      onChange={(e) => {
                        setClearPassword(e.target.checked);
                        if (e.target.checked) setMailerPassword('');
                      }}
                    />
                    {t('mailerClearPassword')}
                  </label>
                ) : null}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <TextField value={mailer.fromName} onChange={(v) => setMailer('fromName', v)}>
                <Label>{t('mailerFromName')}</Label>
                <Input data-testid="mailer-from-name" />
              </TextField>
              <TextField value={mailer.fromAddress} onChange={(v) => setMailer('fromAddress', v)}>
                <Label>{t('mailerFromAddress')}</Label>
                <Input type="email" data-testid="mailer-from-address" />
              </TextField>
              <TextField
                value={String(mailer.timeoutMs)}
                onChange={(v) => {
                  const n = Number(v);
                  setMailer('timeoutMs', Number.isFinite(n) && n >= 1000 ? Math.min(120_000, Math.trunc(n)) : 20_000);
                }}
              >
                <Label>{t('mailerTimeoutMs')}</Label>
                <Input type="number" min={1000} max={120000} data-testid="mailer-timeout" />
              </TextField>
            </div>
          </div>
        </Section>

        <Button type="submit" className="self-start" isPending={pending} data-testid="save-admin-settings">
          {tc('save')}
        </Button>
      </Form>

      <Section title={t('mailerTest')} description={t('mailerTestHelp')}>
        <div className="flex flex-wrap items-end gap-3">
          <TextField value={testRecipient} onChange={setTestRecipient} className="w-full sm:w-80">
            <Label>{t('mailerTestRecipient')}</Label>
            <Input type="email" placeholder={t('mailerTestPlaceholder')} data-testid="mailer-test-recipient" />
          </TextField>
          <Button
            variant="secondary"
            isPending={testing}
            isDisabled={!testRecipient.trim() || !mailer.enabled || !mailer.host.trim()}
            onPress={() => void sendTest()}
            data-testid="mailer-send-test"
          >
            {t('mailerSendTest')}
          </Button>
        </div>
      </Section>
    </div>
  );
}
