import 'server-only';
import { cookies, headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { createClient, ApiError, type RequestOptions } from './api';
import type { Me, Meta, Page } from './types';
import { logger } from './logger';

/**
 * API client for Server Components / route handlers. Calls the API process
 * directly (not through the public proxy) and forwards the user's cookies
 * and client address so authentication, permissions and access logs see the
 * real user.
 */
const INTERNAL = (process.env.LIGHTGIT_API_INTERNAL_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');

/** Request header set by src/proxy.ts with the path and query of the page being rendered */
export const PATH_HEADER = 'x-lightgit-path';

async function rawClient() {
  const jar = await cookies();
  const h = await headers();
  const cookie = jar
    .getAll()
    .map((c) => `${c.name}=${encodeURIComponent(c.value)}`)
    .join('; ');
  const forwarded = h.get('x-forwarded-for') ?? '';
  const ua = h.get('user-agent') ?? 'lightgit-web';
  return createClient(
    INTERNAL,
    async (url, init) => {
      const started = Date.now();
      try {
        const res = await fetch(url, init);
        logger.debug({ module: 'web-api', method: init.method, url: url.replace(INTERNAL, ''), status: res.status, durationMs: Date.now() - started }, 'api request');
        return res;
      } catch (err) {
        logger.error({ module: 'web-api', method: init.method, url: url.replace(INTERNAL, ''), err: (err as Error).message }, 'api request failed');
        throw err;
      }
    },
    () => ({
      ...(cookie ? { cookie } : {}),
      ...(forwarded ? { 'x-forwarded-for': forwarded } : {}),
      'user-agent': ua,
    }),
  );
}

/**
 * Turns an API failure during rendering into the matching page outcome:
 *  - 401: the visitor must sign in, so redirect to /login and come back afterwards
 *  - 403 / 404: render the not-found page with a real 404 status. Forbidden is
 *    deliberately indistinguishable from missing so private resources do not leak.
 * Everything else is rethrown and reaches the error boundary.
 */
async function interrupt(err: unknown): Promise<never> {
  if (err instanceof ApiError) {
    if (err.status === 401) {
      const path = (await headers()).get(PATH_HEADER) ?? '/';
      redirect(`/login?next=${encodeURIComponent(path)}`);
    }
    if (err.status === 403 || err.status === 404) notFound();
  }
  throw err;
}

/**
 * API client for Server Components. Reads (`get`, `page`) translate 401 / 403 / 404
 * into a login redirect or the not-found page, so pages do not need their own
 * error handling for the common cases. Use `find` when a missing resource is an
 * expected state, and `serverApiRaw()` when the caller handles every error itself.
 */
export async function serverApi() {
  const client = await rawClient();
  return {
    ...client,
    get: <T>(path: string, query?: RequestOptions['query']) => client.get<T>(path, query).catch(interrupt) as Promise<T>,
    page: <T>(path: string, query?: RequestOptions['query']) => client.page<T>(path, query).catch(interrupt) as Promise<Page<T>>,
    /** Like `get`, but resolves to null when the resource does not exist (404) */
    find: async <T>(path: string, query?: RequestOptions['query']): Promise<T | null> => {
      try {
        return await client.get<T>(path, query);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        return interrupt(err);
      }
    },
  };
}

/** API client without error translation: every failure surfaces as an ApiError */
export const serverApiRaw = rawClient;

export async function getMeta(): Promise<Meta> {
  return (await rawClient()).get<Meta>('/meta');
}

/** The signed-in user, or null for anonymous visitors */
export async function getMe(): Promise<Me | null> {
  try {
    return await (await rawClient()).get<Me>('/auth/me');
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) return null;
    throw err;
  }
}
