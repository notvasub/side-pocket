import { api } from './api.js';
import { LiveClient } from './live.js';
import { Store } from './store.js';
import { createSync } from './sync.js';

/** App-wide singletons. Screens import from here instead of constructing their own. */

export const store = new Store();
export const live = new LiveClient();
export const sync = createSync({ live, store, api });
export { api };

let started = false;

/** Start live sync once. Safe to call more than once. */
export function startApp(): void {
  if (started) return;
  started = true;
  sync.start();
}

/**
 * Reconnect the live socket, e.g. after pairing sets the auth cookie.
 * Restarts sync (which stops then starts the live client) so the session list is refetched too.
 */
export function restartLive(): void {
  sync.stop();
  started = true;
  sync.start();
}
