import type { ReactNode } from 'react';
import NextLink from 'next/link';
import { redirect } from 'next/navigation';
import { getMeta } from '@/lib/server';
import { ThemeMenu } from '@/components/layout/header';

export default async function AuthLayout({ children }: { children: ReactNode }) {
  const meta = await getMeta();
  if (meta.setupRequired) redirect('/setup');
  return (
    <div className="relative flex min-h-dvh flex-col items-center justify-center overflow-hidden px-4 py-12">
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(60rem_30rem_at_50%_-10%,color-mix(in_oklch,var(--accent)_22%,transparent),transparent)]" />
      <div className="absolute right-4 top-4">
        <ThemeMenu />
      </div>
      <NextLink href="/" className="mb-8 flex items-center gap-2 text-lg font-semibold">
        <img src="/favicon.svg" alt="" className="size-9" />
        {meta.appName}
      </NextLink>
      <main id="main" className="w-full max-w-sm">
        {children}
      </main>
    </div>
  );
}
