/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.head.innerHTML = '';
  document.documentElement.removeAttribute('data-theme');
});

describe('local appearance preference', () => {
  it('follows the OS, persists choices, survives blocked storage and syncs browser chrome', async () => {
    document.head.innerHTML = '<meta name="theme-color" content="#ffffff">';
    let dark = false;
    const media = new EventTarget();
    Object.defineProperty(media, 'matches', { get: () => dark });
    vi.stubGlobal('matchMedia', () => media);
    localStorage.setItem('aside-pocket:appearance', 'dark');
    const { initAppearance, chooseAppearance, getAppearance, subscribeAppearance } = await import('../../web/src/lib/appearance.js');
    const color = () => document.querySelector('meta[name="theme-color"]')?.getAttribute('content');
    initAppearance();
    expect(getAppearance()).toBe('dark');
    expect(color()).toBe('#111111');
    const changed = vi.fn(), off = subscribeAppearance(changed);
    chooseAppearance('system');
    expect(color()).toBe('#ffffff');
    dark = true;
    media.dispatchEvent(new Event('change'));
    expect(color()).toBe('#111111');
    chooseAppearance('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(localStorage.getItem('aside-pocket:appearance')).toBe('light');
    expect(color()).toBe('#ffffff');
    off();
    const calls = changed.mock.calls.length;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    chooseAppearance('dark');
    expect(color()).toBe('#111111');
    expect(changed).toHaveBeenCalledTimes(calls);
  });
});
