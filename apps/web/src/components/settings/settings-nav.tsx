'use client';

import NextLink from 'next/link';
import { usePathname } from 'next/navigation';
import { motion } from 'motion/react';
import { useTranslations } from 'next-intl';

export function SettingsNav({ items }: { items: Array<{ href: string; label: string }> }) {
  const pathname = usePathname();
  const t = useTranslations('common');
  // Longest matching prefix wins so /settings does not stay active on sub-pages
  const active = items.filter((i) => pathname === i.href || pathname.startsWith(`${i.href}/`)).sort((a, b) => b.href.length - a.href.length)[0]?.href;
  return (
    <nav className="flex flex-row gap-1 overflow-x-auto md:flex-col" aria-label={t('settingsNav')}>
      {items.map((i) => (
        <NextLink key={i.href} href={i.href} className={`relative rounded-lg px-3 py-2 text-sm hover:bg-default ${active === i.href ? 'font-semibold' : 'text-muted'}`} aria-current={active === i.href ? 'page' : undefined} data-testid="settings-nav">
          {active === i.href ? <motion.span layoutId="settings-active" className="absolute inset-0 -z-10 rounded-lg bg-default" /> : null}
          {i.label}
        </NextLink>
      ))}
    </nav>
  );
}
