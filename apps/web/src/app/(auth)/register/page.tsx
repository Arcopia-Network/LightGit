import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { redirect } from 'next/navigation';
import { getMe, getMeta } from '@/lib/server';
import { RegisterForm } from './register-form';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('nav'))('signUp') };
}

export default async function RegisterPage() {
  const [me, meta] = await Promise.all([getMe(), getMeta()]);
  if (me) redirect('/');
  return <RegisterForm allowRegistration={meta.allowRegistration} />;
}
