import { useCallback, useRef, useSyncExternalStore } from 'react';
import { store } from './app.js';
import type { StoreState } from './store.js';

const subscribe = (cb: () => void) => store.subscribe(cb);

/**
 * Select a slice of the app store. Re-renders when the selected value changes.
 * The result is cached per (state, selector), so selectors may return new objects or arrays.
 */
export function useStore<T>(selector: (s: StoreState) => T): T {
  const cache = useRef<{ state: StoreState; selector: (s: StoreState) => T; value: T } | null>(null);
  const getSnapshot = useCallback((): T => {
    const state = store.getState();
    const hit = cache.current;
    if (hit && hit.state === state && hit.selector === selector) return hit.value;
    const value = selector(state);
    cache.current = { state, selector, value };
    return value;
  }, [selector]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
