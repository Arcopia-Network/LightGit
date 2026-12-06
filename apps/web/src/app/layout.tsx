import type { Metadata, Viewport } from 'next';
import { GeistSans } from 'geist/font/sans';
import { GeistMono } from 'geist/font/mono';
import { NextIntlClientProvider } from 'next-intl';
import { getLocale, getTranslations } from 'next-intl/server';
import type { CSSProperties, ReactNode } from 'react';
import { getMe, getMeta } from '@/lib/server';
import { Providers } from './providers';
import './globals.css';

export async function generateMetadata(): Promise<Metadata> {
  const meta = await getMeta();
  return {
    title: { default: meta.appName, template: `%s · ${meta.appName}` },
    description: (await getTranslations('common'))('appDescription'),
    icons: { icon: '/favicon.svg' },
  };
}

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f7f7f8' },
    { media: '(prefers-color-scheme: dark)', color: '#18181b' },
  ],
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const [meta, locale] = await Promise.all([getMeta(), getLocale()]);
  const me = meta.setupRequired ? null : await getMe();
  return (
    <html
      lang={locale}
      suppressHydrationWarning
      className={`${GeistSans.variable} ${GeistMono.variable}`}
      style={{ '--lg-primary': meta.ui.primaryColor } as CSSProperties}
    >
      <body className="min-h-dvh bg-background font-sans text-foreground">
        <NextIntlClientProvider>
          <Providers meta={meta} me={me}>
            {children}
          </Providers>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
