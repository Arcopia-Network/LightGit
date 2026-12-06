'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { AnimatePresence, motion } from 'motion/react';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

const START_EVENT = 'lightgit:navigation-start';
/** Navigations faster than this never show the bar */
const SHOW_DELAY_MS = 150;
/** Safety net for navigations that end without a URL change */
const MAX_VISIBLE_MS = 15000;

/**
 * Thin progress bar under the header for client-side navigations. Pages are
 * rendered on the server without a streamed loading shell (so missing pages
 * return a real 404 and protected pages a real redirect); this bar gives the
 * immediate feedback instead.
 */
export function NavigationProgress() {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const [active, setActive] = useState(false);
  const t = useTranslations('common');

  useEffect(() => {
    let show: ReturnType<typeof setTimeout> | undefined;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    const onStart = () => {
      clearTimeout(show);
      clearTimeout(giveUp);
      show = setTimeout(() => setActive(true), SHOW_DELAY_MS);
      giveUp = setTimeout(() => setActive(false), MAX_VISIBLE_MS);
    };
    window.addEventListener(START_EVENT, onStart);
    return () => {
      // Runs when the URL changes (navigation finished) and on unmount
      window.removeEventListener(START_EVENT, onStart);
      clearTimeout(show);
      clearTimeout(giveUp);
      setActive(false);
    };
  }, [pathname, search]);

  return (
    <AnimatePresence>
      {active ? (
        <motion.div
          key="bar"
          role="progressbar"
          aria-busy="true"
          aria-label={t('loadingPage')}
          data-testid="navigation-progress"
          className="pointer-events-none fixed inset-x-0 top-0 z-[100] h-0.5 origin-left bg-accent"
          initial={{ scaleX: 0, opacity: 1 }}
          animate={{ scaleX: 0.9, transition: { duration: 8, ease: [0.1, 0.6, 0.2, 1] } }}
          exit={{ scaleX: 1, opacity: 0, transition: { duration: 0.25 } }}
        />
      ) : null}
    </AnimatePresence>
  );
}
