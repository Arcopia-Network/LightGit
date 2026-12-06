'use client';

import { Button, Form, Input, Label, ListBox, Select, TextArea, TextField, toast } from '@heroui/react';
import { useTranslations } from 'next-intl';
import NextLink from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { useTheme } from 'next-themes';
import { api, errorMessage } from '@/lib/api';
import { LOCALES, LOCALE_COOKIE, LOCALE_NAMES, type AppLocale } from '@/i18n/config';
import type { Me, Meta, Profile } from '@/lib/types';
import { Section } from './section';
import { AvatarManager } from './avatar-manager';
import { SecuritySection } from './user-security';
import { KeysSection } from './user-keys';

const SECTIONS = ['profile', 'account', 'appearance', 'security', 'ssh', 'gpg', 'tokens', 'sessions'] as const;
type SectionKey = (typeof SECTIONS)[number];

const LABELS: Record<SectionKey, string> = {
  profile: 'profile',
  account: 'account',
  appearance: 'appearance',
  security: 'security',
  ssh: 'sshKeys',
  gpg: 'gpgKeys',
  tokens: 'tokens',
  sessions: 'sessions',
};

export interface SettingsData {
  emails?: Array<{ id: string; email: string; isPrimary: boolean; isVerified: boolean; isPublic: boolean }>;
  twoFactor?: { enabled: boolean; activatedAt: string | null; recoveryCodesRemaining: number; enforced: boolean };
  sshKeys?: Array<{ id: string; title: string; fingerprint: string; keyType: string; bits: number; lastUsedAt: string | null; createdAt: string }>;
  gpgKeys?: Array<{ id: string; keyId: string; fingerprint: string; emails: string[]; canSign: boolean; verified: boolean; createdAt: string }>;
  tokens?: Array<{ id: string; name: string; scopes: string[]; tokenLast8: string; expiresAt: string | null; lastUsedAt: string | null; createdAt: string }>;
  sessions?: Array<{ id: string; userAgent: string; ip: string; current: boolean; createdAt: string; lastUsedAt: string; expiresAt: string }>;
}

export function SettingsTabs({ me, meta, section, data }: { me: Me; meta: Meta; section: SectionKey; data: SettingsData }) {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const user = me.user as unknown as Profile & { email: string | null; emailVerified: boolean; twoFactorEnabled: boolean };
  return (
    <div className="grid grid-cols-1 gap-6 md:grid-cols-[12rem_minmax(0,1fr)]">
      <nav className="flex flex-row gap-1 overflow-x-auto md:flex-col" aria-label={t('title')}>
        {SECTIONS.map((s) => (
          <NextLink key={s} href={`/settings?section=${s}`} aria-current={section === s ? 'page' : undefined} data-testid={`settings-${s}`} className={`rounded-lg px-3 py-2 text-sm ${section === s ? 'bg-default font-semibold' : 'text-muted hover:bg-default'}`}>
            {t(LABELS[s] as 'profile')}
          </NextLink>
        ))}
        <NextLink href="/orgs/new" className="rounded-lg px-3 py-2 text-sm text-muted hover:bg-default">
          {t('organizations')}
        </NextLink>
      </nav>
      <div className="min-w-0">
        {section === 'profile' ? <ProfileSection user={user} /> : null}
        {section === 'appearance' ? <AppearanceSection meta={meta} /> : null}
        {section === 'account' ? <SecuritySection data={data} mode="account" emailNotifications={me.user.emailNotifications} /> : null}
        {section === 'security' ? <SecuritySection data={data} mode="security" /> : null}
        {section === 'ssh' || section === 'gpg' || section === 'tokens' || section === 'sessions' ? <KeysSection section={section} data={data} scopes={meta.tokenScopes} /> : null}
      </div>
      <p className="sr-only">{tc('settings')}</p>
    </div>
  );
}

function ProfileSection({ user }: { user: Profile }) {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    setPending(true);
    try {
      await api.patch('/user', {
        fullName: String(d.get('fullName') ?? ''),
        bio: String(d.get('bio') ?? ''),
        website: String(d.get('website') ?? ''),
        location: String(d.get('location') ?? ''),
        company: String(d.get('company') ?? ''),
        visibility: String(d.get('visibility') ?? 'public'),
      });
      toast.success(t('profileUpdated'));
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="flex flex-col gap-6">
      <AvatarManager target={user} uploadUrl="/user/avatar" deleteUrl="/user/avatar" title={t('avatar')} />
      <Form onSubmit={save} className="flex flex-col gap-4">
        <Section title={t('publicProfile')}>
          <div className="flex flex-col gap-4">
            <TextField name="fullName" defaultValue={user.fullName}>
              <Label>{tc('name')}</Label>
              <Input data-testid="profile-fullname" />
            </TextField>
            <TextField name="bio" defaultValue={user.bio}>
              <Label>{t('bio')}</Label>
              <TextArea rows={3} data-testid="profile-bio-input" />
            </TextField>
            <TextField name="website" defaultValue={user.website}>
              <Label>{t('website')}</Label>
              <Input type="url" />
            </TextField>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <TextField name="location" defaultValue={user.location}>
                <Label>{t('location')}</Label>
                <Input />
              </TextField>
              <TextField name="company" defaultValue={user.company}>
                <Label>{t('company')}</Label>
                <Input />
              </TextField>
            </div>
            <Select name="visibility" defaultValue={user.visibility} className="w-full sm:w-80">
              <Label>{t('profileVisibility')}</Label>
              <Select.Trigger>
                <Select.Value />
                <Select.Indicator />
              </Select.Trigger>
              <Select.Popover>
                <ListBox>
                  <ListBox.Item id="public" textValue={t('visibilityPublic')}>
                    {t('visibilityPublic')}
                  </ListBox.Item>
                  <ListBox.Item id="limited" textValue={t('visibilityLimited')}>
                    {t('visibilityLimited')}
                  </ListBox.Item>
                  <ListBox.Item id="private" textValue={t('visibilityPrivate')}>
                    {t('visibilityPrivate')}
                  </ListBox.Item>
                </ListBox>
              </Select.Popover>
            </Select>
          </div>
        </Section>
        <Button type="submit" className="self-start" isPending={pending} data-testid="save-profile">
          {t('updateProfile')}
        </Button>
      </Form>
    </div>
  );
}

function AppearanceSection({ meta }: { meta: Meta }) {
  const t = useTranslations('settings');
  const tn = useTranslations('nav');
  const { theme, setTheme } = useTheme();
  const [locale, setLocale] = useState<AppLocale>(LOCALES.find((l) => l === document.documentElement.lang) ?? LOCALES[0]);
  const chooseLocale = async (next: AppLocale) => {
    document.cookie = `${LOCALE_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`;
    setLocale(next);
    // Reload so the server renders the new locale
    window.location.reload();
  };
  return (
    <div className="flex flex-col gap-6">
      <Section title={t('theme')}>
        <div className="flex flex-wrap gap-2" data-testid="theme-choices">
          {(['light', 'dark', 'system'] as const).map((th) => (
            <Button key={th} variant={theme === th ? 'primary' : 'secondary'} size="sm" onPress={() => setTheme(th)} data-testid={`theme-${th}`}>
              {th === 'light' ? tn('themeLight') : th === 'dark' ? tn('themeDark') : tn('themeSystem')}
            </Button>
          ))}
        </div>
        <p className="mt-3 text-sm text-muted">{t('codeTheme')}</p>
      </Section>
      <Section title={t('language')}>
        <Select value={locale} onChange={(v) => void chooseLocale(String(v) as AppLocale)} className="w-60">
          <Select.Trigger>
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox>
              {LOCALES.map((l) => (
                <ListBox.Item key={l} id={l} textValue={LOCALE_NAMES[l]}>
                  {LOCALE_NAMES[l]}
                </ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
        </Select>
        <p className="mt-3 text-sm text-muted">{meta.appName}</p>
      </Section>
    </div>
  );
}
