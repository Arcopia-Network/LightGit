'use client';

import { RouterProvider, Toast } from '@heroui/react';
import { ThemeProvider } from 'next-themes';
import { useRouter } from 'next/navigation';
import { SWRConfig } from 'swr';
import { MotionConfig } from 'motion/react';
import { Suspense, type ReactNode } from 'react';
import { api } from '@/lib/api';
import { SessionProvider } from '@/components/layout/session';
import { NavigationProgress } from '@/components/layout/navigation-progress';
import type { Me, Meta } from '@/lib/types';

declare module 'react-aria-components' {
  interface RouterConfig {
    routerOptions: NonNullable<Parameters<ReturnType<typeof useRouter>['push']>[1]>;
  }
}

/**
 * next-themes injects an inline script that applies the theme before first
 * paint. It must run from the server-rendered HTML, but when React creates the
 * element on the client (client-side navigation to a not-found page, for
 * example) the script can never execute and React 19 reports it as an error.
 * Marking it as a data block on the client keeps the server behaviour and
 * silences the false alarm (next-themes issue #385).
 */
const THEME_SCRIPT_PROPS = typeof window === 'undefined' ? undefined : ({ type: 'application/json' } as const);

/**
 * Client-side providers:
 *  - next-themes: light / dark / system with no flash (class on <html>)
 *  - React Aria RouterProvider: HeroUI components with href use client navigation
 *  - SWR: data fetching through the same-origin API client
 *  - Motion: respects the instance's ui.enable_animations and reduced-motion
 *  - HeroUI Toast region
 *  - Navigation progress bar
 */
export function Providers({ children, meta, me }: { children: ReactNode; meta: Meta; me: Me | null }) {
  const router = useRouter();
  return (
    <ThemeProvider attribute={['class', 'data-theme']} defaultTheme={meta.ui.defaultTheme} enableSystem disableTransitionOnChange scriptProps={THEME_SCRIPT_PROPS}>
      <RouterProvider navigate={(href, opts) => router.push(href, opts)}>
        <SWRConfig
          value={{
            fetcher: (path: string) => api.get(path),
            revalidateOnFocus: false,
            shouldRetryOnError: false,
            keepPreviousData: true,
          }}
        >
          <MotionConfig reducedMotion={meta.ui.enableAnimations ? 'user' : 'always'}>
            <SessionProvider meta={meta} me={me}>
              <Suspense fallback={null}>
                <NavigationProgress />
              </Suspense>
              {children}
              <Toast.Provider placement="bottom end" />
            </SessionProvider>
          </MotionConfig>
        </SWRConfig>
      </RouterProvider>
    </ThemeProvider>
  );
}
