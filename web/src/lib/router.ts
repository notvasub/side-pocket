import { useSyncExternalStore } from 'react';

/** Tiny History API router (no hash routing). */

export type Route =
  | { name: 'pair' }
  | { name: 'sessions' }
  | { name: 'new' }
  | { name: 'session'; id: string }
  | { name: 'browser'; id: string }
  | { name: 'settings' }
  | { name: 'notFound' };

function decodeSegment(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment);
    return decoded === '' ? null : decoded;
  } catch {
    return null;
  }
}

/** Map a pathname (query and hash are ignored) to a route. */
export function matchRoute(path: string): Route {
  let pathname = path.split(/[?#]/, 1)[0] ?? '';
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');
  if (pathname === '') pathname = '/';

  if (pathname === '/') return { name: 'sessions' };
  if (pathname === '/pair') return { name: 'pair' };
  if (pathname === '/new') return { name: 'new' };
  if (pathname === '/settings') return { name: 'settings' };

  const parts = pathname.split('/').slice(1);
  if (parts[0] === 's' && (parts.length === 2 || (parts.length === 3 && parts[2] === 'browser'))) {
    const id = decodeSegment(parts[1] ?? '');
    if (id === null) return { name: 'notFound' };
    return parts.length === 2 ? { name: 'session', id } : { name: 'browser', id };
  }
  return { name: 'notFound' };
}

const listeners = new Set<() => void>();
let popstateBound = false;

function notify(): void {
  for (const cb of [...listeners]) cb();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  if (!popstateBound && typeof window !== 'undefined') {
    window.addEventListener('popstate', notify);
    popstateBound = true;
  }
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0 && popstateBound && typeof window !== 'undefined') {
      window.removeEventListener('popstate', notify);
      popstateBound = false;
    }
  };
}

function currentPath(): string {
  return typeof location === 'undefined' ? '/' : location.pathname;
}

/** Go to an in-app path. `replace` swaps the current history entry instead of pushing. */
export function navigate(to: string, opts: { replace?: boolean } = {}): void {
  const current = `${location.pathname}${location.search}${location.hash}`;
  const next = matchRoute(to);
  const older = matchRoute(current);
  const depth = older.name === 'sessions' ? 0 : stepsToSessions();
  // A state marker is written only for entries with a known Sessions screen
  // in the same app history. A direct deep link or an auth change has no marker.
  const state = next.name === 'sessions' || next.name === 'pair' || next.name === 'notFound' ||
    depth === null || (opts.replace && depth === 0)
    ? null
    : { pocketSessionsDepth: depth + (opts.replace ? 0 : 1) };
  if (opts.replace) {
    history.replaceState(state, '', to);
  } else if (to !== current) {
    history.pushState(state, '', to);
  }
  notify();
}

function stepsToSessions(): number | null {
  const depth: unknown = history.state?.pocketSessionsDepth;
  return typeof depth === 'number' && Number.isSafeInteger(depth) && depth > 0 && depth < history.length
    ? depth : null;
}

/** Close the detail without leaving a new Home entry in front of it. */
export function goBackToSessions(): void {
  if (matchRoute(location.pathname).name === 'sessions') return;
  const depth = stepsToSessions();
  if (depth !== null) history.go(-depth);
  else navigate('/', { replace: true });
}

/** Current `location.pathname`, re-rendering on navigate() and back/forward. */
export function usePath(): string {
  return useSyncExternalStore(subscribe, currentPath, () => '/');
}

/** Current route derived from usePath(). */
export function useRoute(): Route {
  return matchRoute(usePath());
}

/** View-only parameters can change without remounting the session or its draft. */
export function useSearch(): string {
  return useSyncExternalStore(subscribe, () => typeof location === 'undefined' ? '' : location.search, () => '');
}
