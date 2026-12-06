/**
 * Typed fetch wrapper for the LightGit API.
 *
 * In the browser requests go to the same origin (`/api/v1/...`), cookies are
 * sent automatically and the API's CSRF check is satisfied by the Origin
 * header. On the server (Server Components) `serverApi()` in ./server.ts
 * forwards the incoming cookies to LIGHTGIT_API_INTERNAL_URL.
 */
import type { ApiErrorBody, Page } from './types';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Return the raw Response (downloads, plain text) */
  raw?: boolean;
}

export function buildQuery(query?: RequestOptions['query']): string {
  if (!query) return '';
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}

async function toError(res: Response): Promise<ApiError> {
  let body: ApiErrorBody | null = null;
  try {
    body = (await res.json()) as ApiErrorBody;
  } catch {
    body = null;
  }
  const e = body?.error;
  return new ApiError(res.status, e?.code ?? `http_${res.status}`, e?.message ?? res.statusText, e?.details, e?.requestId);
}

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export function createClient(base: string, fetcher: Fetcher, extraHeaders: () => Record<string, string> = () => ({})) {
  async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    const url = `${base}/api/v1${path}${buildQuery(opts.query)}`;
    const headers: Record<string, string> = { accept: 'application/json', ...extraHeaders(), ...opts.headers };
    let body: BodyInit | undefined;
    if (opts.body instanceof FormData || opts.body instanceof Blob) body = opts.body;
    else if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers['content-type'] = 'application/json';
    }
    const res = await fetcher(url, { method: opts.method ?? 'GET', headers, body, signal: opts.signal, credentials: 'same-origin', cache: 'no-store' });
    if (!res.ok) throw await toError(res);
    if (opts.raw) return res as unknown as T;
    if (res.status === 204) return undefined as T;
    const type = res.headers.get('content-type') ?? '';
    return (type.includes('application/json') ? await res.json() : await res.text()) as T;
  }

  return {
    request,
    get: <T>(path: string, query?: RequestOptions['query']) => request<T>(path, { query }),
    post: <T>(path: string, body?: unknown) => request<T>(path, { method: 'POST', body: body ?? {} }),
    put: <T>(path: string, body?: unknown) => request<T>(path, { method: 'PUT', body: body ?? {} }),
    patch: <T>(path: string, body?: unknown) => request<T>(path, { method: 'PATCH', body: body ?? {} }),
    del: <T>(path: string, body?: unknown) => request<T>(path, { method: 'DELETE', ...(body !== undefined ? { body } : {}) }),
    page: <T>(path: string, query?: RequestOptions['query']) => request<Page<T>>(path, { query }),
  };
}

export type ApiClient = ReturnType<typeof createClient>;

/** Browser client (same origin) */
export const api = createClient('', (url, init) => fetch(url, init));

/** Encode each path segment but keep the slashes (file paths, refs with "/") */
export function encodePath(p: string): string {
  return p
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}
