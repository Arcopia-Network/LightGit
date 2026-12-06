import { NextResponse, type NextRequest } from 'next/server';

/**
 * Exposes the requested path to Server Components (they cannot read it
 * otherwise) so an unauthenticated visitor can be sent to /login and returned
 * to the page they asked for.
 */
export function proxy(request: NextRequest) {
  const headers = new Headers(request.headers);
  headers.set('x-lightgit-path', `${request.nextUrl.pathname}${request.nextUrl.search}`);
  return NextResponse.next({ request: { headers } });
}

export const config = {
  // Pages only: skip Next.js internals and files with an extension
  matcher: ['/((?!_next/|api/|.*\\.[a-zA-Z0-9]+$).*)'],
};
