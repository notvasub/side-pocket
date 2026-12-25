import { useSyncExternalStore } from 'react';

/**
 * A session rail takes 272px minimum. Only use it when there is enough width
 * for the detail and enough height to exclude phone landscape and windows
 * with very little usable space. No device or browsing-mode detection.
 */
export const WORKSPACE_QUERY = '(min-width: 768px) and (min-height: 640px)';

function subscribe(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(WORKSPACE_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

function currentLayout(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
    window.matchMedia(WORKSPACE_QUERY).matches;
}

export function useWorkspaceLayout(): boolean {
  return useSyncExternalStore(subscribe, currentLayout, () => false);
}
