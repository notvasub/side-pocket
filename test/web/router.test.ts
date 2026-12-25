// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { goBackToSessions, matchRoute, navigate, usePath, useRoute } from '../../web/src/lib/router.js';

describe('matchRoute', () => {
  it('matches every app route', () => {
    expect(matchRoute('/')).toEqual({ name: 'sessions' });
    expect(matchRoute('/pair')).toEqual({ name: 'pair' });
    expect(matchRoute('/new')).toEqual({ name: 'new' });
    expect(matchRoute('/settings')).toEqual({ name: 'settings' });
    expect(matchRoute('/s/abc123')).toEqual({ name: 'session', id: 'abc123' });
    expect(matchRoute('/s/abc123/browser')).toEqual({ name: 'browser', id: 'abc123' });
  });

  it('ignores trailing slashes, query and hash', () => {
    expect(matchRoute('/pair/')).toEqual({ name: 'pair' });
    expect(matchRoute('/pair#code=XYZ')).toEqual({ name: 'pair' });
    expect(matchRoute('/settings?x=1')).toEqual({ name: 'settings' });
    expect(matchRoute('/s/abc/')).toEqual({ name: 'session', id: 'abc' });
    expect(matchRoute('')).toEqual({ name: 'sessions' });
  });

  it('decodes session ids', () => {
    expect(matchRoute('/s/a%20b')).toEqual({ name: 'session', id: 'a b' });
    expect(matchRoute('/s/a%2Fb/browser')).toEqual({ name: 'browser', id: 'a/b' });
  });

  it('returns notFound for anything else', () => {
    for (const path of ['/s', '/s/', '/s/abc/other', '/s/abc/browser/x', '/pairs', '/nope', '/s/%E0%A4%A', '/settings/x']) {
      expect(matchRoute(path), path).toEqual({ name: 'notFound' });
    }
  });
});

describe('navigate / usePath', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('updates usePath and useRoute subscribers', () => {
    const path = renderHook(() => usePath());
    const route = renderHook(() => useRoute());
    expect(path.result.current).toBe('/');
    expect(route.result.current).toEqual({ name: 'sessions' });

    act(() => navigate('/settings'));
    expect(window.location.pathname).toBe('/settings');
    expect(path.result.current).toBe('/settings');
    expect(route.result.current).toEqual({ name: 'settings' });

    act(() => navigate('/s/xyz/browser'));
    expect(path.result.current).toBe('/s/xyz/browser');
    expect(route.result.current).toEqual({ name: 'browser', id: 'xyz' });

    path.unmount();
    route.unmount();
  });

  it('pushes by default and replaces when asked', () => {
    const start = window.history.length;
    act(() => navigate('/new'));
    expect(window.history.length).toBe(start + 1);

    act(() => navigate('/pair', { replace: true }));
    expect(window.history.length).toBe(start + 1);
    expect(window.location.pathname).toBe('/pair');
  });

  it('does not push a duplicate entry for the current path', () => {
    act(() => navigate('/new'));
    const len = window.history.length;
    act(() => navigate('/new'));
    expect(window.history.length).toBe(len);
  });

  it('follows back/forward (popstate)', () => {
    const { result, unmount } = renderHook(() => usePath());
    act(() => {
      window.history.pushState(null, '', '/s/abc');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(result.current).toBe('/s/abc');
    unmount();
  });
});

describe('returning to Sessions', () => {
  it('goes to the existing home instead of adding a page in front of the recently dismissed thread', async () => {
    history.replaceState(null, '', '/');
    const { result, unmount } = renderHook(() => usePath());
    act(() => {
      navigate('/s/demo');
      navigate('/s/demo/browser');
      navigate('/s/demo');
    });
    expect(result.current).toBe('/s/demo');
    const length = history.length;
    act(goBackToSessions);
    await waitFor(() => expect(result.current).toBe('/'));
    expect(history.length).toBe(length);
    unmount();
  });

  it('replaces a direct deep link rather than putting Home just in front of that thread', () => {
    history.replaceState(null, '', '/s/demo');
    const length = history.length;
    const { result, unmount } = renderHook(() => usePath());
    act(goBackToSessions);
    expect(result.current).toBe('/');
    expect(history.length).toBe(length);
    unmount();
  });
});
