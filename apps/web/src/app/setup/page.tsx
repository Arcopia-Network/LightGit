import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { serverApi } from '@/lib/server';
import { SetupWizard, type SetupState } from './wizard';

export const metadata: Metadata = { title: 'Setup' };

export default async function SetupPage() {
  const state = await (await serverApi()).get<SetupState>('/setup');
  if (!state.required) redirect('/');
  return <SetupWizard initial={state} />;
}
