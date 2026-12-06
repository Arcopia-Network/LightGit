/**
 * Client instrumentation: announces the start of App Router navigations so
 * the shell can show a progress bar (see components/layout/navigation-progress).
 */
export const NAVIGATION_START_EVENT = 'lightgit:navigation-start';

export function onRouterTransitionStart(url: string): void {
  window.dispatchEvent(new CustomEvent(NAVIGATION_START_EVENT, { detail: { url } }));
}
