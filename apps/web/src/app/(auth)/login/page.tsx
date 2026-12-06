import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { redirect } from 'next/navigation';
import { getMe, getMeta } from '@/lib/server';
import { LoginForm } from './login-form';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('nav'))('signIn') };
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const [{ next }, me, meta] = await Promise.all([searchParams, getMe(), getMeta()]);
  const safeNext = next && next.startsWith('/') && !next.startsWith('//') ? next : '/';
  if (me) redirect(safeNext);
  return <LoginForm next={safeNext} allowRegistration={meta.allowRegistration} appName={meta.appName} />;
}
