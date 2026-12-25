/** Device-local display preference. The default follows changes to the OS. */
export type Appearance = 'system' | 'light' | 'dark';
const KEY = 'aside-pocket:appearance';
let current: Appearance = 'system';
let media: MediaQueryList | undefined;
const listeners = new Set<() => void>();

function fromStorage(): Appearance {
  try {
    const value = localStorage.getItem(KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch { return 'system'; }
}

function apply() {
  document.documentElement.dataset.theme = current;
  const dark = current === 'dark' || (current === 'system' && media?.matches);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#111111' : '#ffffff');
  for (const notify of listeners) notify();
}

export function initAppearance() {
  if (media) return;
  media = window.matchMedia('(prefers-color-scheme: dark)');
  current = fromStorage();
  apply();
  media.addEventListener('change', apply);
  window.addEventListener('storage', e => {
    if (e.key === KEY || e.key === null) { current = fromStorage(); apply(); }
  });
}

export function chooseAppearance(value: Appearance) {
  current = value;
  try { localStorage.setItem(KEY, value); } catch { /* still works for this visit */ }
  apply();
}

export const getAppearance = () => current;
export function subscribeAppearance(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}
