import { cookies, headers } from 'next/headers';
import { getRequestConfig } from 'next-intl/server';
import { DEFAULT_LOCALE, LOCALE_COOKIE, isLocale, negotiateLocale, type AppLocale } from './config';
import en from '../../messages/en.json';

type Messages = typeof en;

/** Deep merge so a partially translated locale falls back to English per key */
function withFallback(base: Messages, override: Partial<Messages>): Messages {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    const b = (base as Record<string, unknown>)[k];
    out[k] = v && typeof v === 'object' && b && typeof b === 'object' ? withFallback(b as Messages, v as Partial<Messages>) : v;
  }
  return out as Messages;
}

async function load(locale: AppLocale): Promise<Messages> {
  if (locale === DEFAULT_LOCALE) return en;
  const mod = (await import(`../../messages/${locale}.json`)) as { default: Partial<Messages> };
  return withFallback(en, mod.default);
}

export default getRequestConfig(async () => {
  const jar = await cookies();
  const fromCookie = jar.get(LOCALE_COOKIE)?.value;
  const locale: AppLocale = isLocale(fromCookie) ? fromCookie : negotiateLocale((await headers()).get('accept-language'));
  return {
    locale,
    messages: await load(locale),
    timeZone: 'UTC',
    now: new Date(),
    onError(error) {
      // Missing keys fall back to English; anything else is a bug worth seeing
      if (error.code !== 'MISSING_MESSAGE') console.error(error);
    },
    getMessageFallback({ namespace, key }) {
      return namespace ? `${namespace}.${key}` : key;
    },
  };
});
