import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';
import { getMe, getMeta, serverApi } from '@/lib/server';
import { SettingsTabs } from '@/components/settings/user-settings';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('settings'))('title') };
}

const SECTIONS = ['profile', 'account', 'appearance', 'security', 'ssh', 'gpg', 'tokens', 'sessions'] as const;

/** Views whose data is only needed for that section */
async function loadSection(section: string) {
  const api = await serverApi();
  switch (section) {
    case 'account':
      return { emails: await api.get<unknown[]>('/user/emails') };
    case 'security':
      return { twoFactor: await api.get<{ enabled: boolean; recoveryCodesLeft: number }>('/user/2fa') };
    case 'ssh':
      return { sshKeys: await api.get<unknown[]>('/user/keys/ssh') };
    case 'gpg':
      return { gpgKeys: await api.get<unknown[]>('/user/keys/gpg') };
    case 'tokens':
      return { tokens: await api.get<unknown[]>('/user/tokens') };
    case 'sessions':
      return { sessions: await api.get<unknown[]>('/auth/sessions') };
    default:
      return {};
  }
}

export default async function UserSettingsPage({ searchParams }: { searchParams: Promise<{ section?: string }> }) {
  const sp = await searchParams;
  const section = (SECTIONS as readonly string[]).includes(sp.section ?? '') ? (sp.section as (typeof SECTIONS)[number]) : 'profile';
  const [me, meta, t, tc] = await Promise.all([getMe(), getMeta(), getTranslations('settings'), getTranslations('common')]);
  if (!me) {
    return (
      <div className="mx-auto w-full max-w-md px-4 py-16 text-center">
        <p className="mb-4 text-muted">{t('signInRequired')}</p>
        <NextLink href="/login?next=/settings" className="button button--primary button--sm">
          {tc('signIn')}
        </NextLink>
      </div>
    );
  }
  const data = await loadSection(section);
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-6" data-testid="user-settings">
      <h1 className="mb-6 text-2xl font-semibold">{t('title')}</h1>
      <SettingsTabs me={me} meta={meta} section={section} data={data as never} />
    </div>
  );
}
