'use client';

import { Button, Form, Switch, TextArea, TextField, Label, toast } from '@heroui/react';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import { Section } from '@/components/settings/section';

export interface SiteSettings {
  allowRegistration: boolean;
  requireEmailVerification: boolean;
  disableOrgCreation: boolean;
  maintenanceMode: boolean;
  siteNotice: string;
}

/** Instance-wide switches and the site notice shown on every page */
export function AdminSettings({ settings }: { settings: SiteSettings }) {
  const t = useTranslations('admin');
  const tc = useTranslations('common');
  const router = useRouter();
  const [state, setState] = useState<SiteSettings>(settings);
  const [pending, setPending] = useState(false);
  const set = <K extends keyof SiteSettings>(key: K, value: SiteSettings[K]) => setState({ ...state, [key]: value });

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setPending(true);
    try {
      const updated = await api.patch<SiteSettings>('/admin/settings', state);
      setState(updated);
      toast.success(tc('saved'));
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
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
      <Button type="submit" className="self-start" isPending={pending} data-testid="save-admin-settings">
        {tc('save')}
      </Button>
    </Form>
  );
}
