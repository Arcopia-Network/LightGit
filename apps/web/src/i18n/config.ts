/**
 * Locales shipped with the web UI. Messages live in /messages/<locale>.json;
 * English is the source of truth and the fallback for missing keys.
 * Adding a language = add the JSON file and its code here.
 */
export const LOCALES = ['en'] as const;
export type AppLocale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: AppLocale = 'en';
export const LOCALE_COOKIE = 'lightgit_locale';

export const LOCALE_NAMES: Record<AppLocale, string> = {
  en: 'English',
};

export function isLocale(value: string | undefined | null): value is AppLocale {
  return Boolean(value) && (LOCALES as readonly string[]).includes(value as string);
}

/** Pick the best supported locale from an Accept-Language header */
export function negotiateLocale(acceptLanguage: string | null): AppLocale {
  if (!acceptLanguage) return DEFAULT_LOCALE;
  const wanted = acceptLanguage
    .split(',')
    .map((part) => {
      const [tag = '', q] = part.trim().split(';q=');
      return { tag: tag.toLowerCase(), q: q ? Number(q) : 1 };
    })
    .sort((a, b) => b.q - a.q);
  for (const { tag } of wanted) {
    if (isLocale(tag)) return tag;
    const base = tag.split('-')[0];
    if (isLocale(base)) return base;
  }
  return DEFAULT_LOCALE;
}
