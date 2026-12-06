import type { ReactNode } from 'react';
import { redirect } from 'next/navigation';
import { Header, Footer } from '@/components/layout/header';
import { getMeta } from '@/lib/server';

export default async function ShellLayout({ children }: { children: ReactNode }) {
  const meta = await getMeta();
  if (meta.setupRequired) redirect('/setup');
  return (
    <div className="flex min-h-dvh flex-col">
      <Header />
      <main id="main" className="flex-1">
        {children}
      </main>
      <Footer />
    </div>
  );
}
