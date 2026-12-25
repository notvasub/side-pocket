/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { navigate } from '../../web/src/lib/router.js';
import { WORKSPACE_QUERY } from '../../web/src/lib/useWorkspaceLayout.js';

vi.mock('../../web/src/lib/app.js', () => ({ api: { me: async () => ({}) } }));
vi.mock('../../web/src/screens/Sessions.js', () => ({
  Sessions: ({ sidebar, selectedId, composing, composeTo }: {
    sidebar: boolean; selectedId: string; composing: boolean; composeTo: string;
  }) =>
    <div role={sidebar ? 'region' : 'main'} aria-label="Test session rail">
      <input aria-label="Search sessions" />
      <span data-selection="">{selectedId ?? ''}</span>
      <button onClick={() => navigate(composeTo)}>New session</button>
      {composing && <div role="dialog" aria-label="New session" />}
    </div>
}));
vi.mock('../../web/src/screens/Session.js', () => ({
  Session: ({ id }: { id: string }) => {
    const [draft, setDraft] = useState('');
    return <main><h1>Thread {id}</h1><textarea aria-label="Message" value={draft} onChange={e => setDraft(e.target.value)} /></main>;
  }
}));
vi.mock('../../web/src/screens/Browser.js', () => ({ Browser: () => <main><h1>Browser</h1></main> }));
vi.mock('../../web/src/screens/Settings.js', () => ({ Settings: () => <main><h1>Settings</h1></main> }));

import { App } from '../../web/src/App.js';

function viewport(width: number, height: number): void {
  act(() => {
    replies.matches = width >= 768 && height >= 640;
    for (const cb of listeners) cb();
  });
}

const replies = { matches: false };
const listeners = new Set<() => void>();

beforeEach(() => {
  history.replaceState(null, '', '/');
  window.scrollTo = vi.fn();
  vi.stubGlobal('matchMedia', vi.fn((query: string) => {
    if (query === '(prefers-reduced-motion: reduce)') {
      return { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    }
    expect(query).toBe(WORKSPACE_QUERY);
    return {
      get matches() { return replies.matches; },
      addEventListener: (_event: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_event: string, fn: () => void) => listeners.delete(fn)
    };
  }));
  replies.matches = false;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  listeners.clear();
});

describe('responsive Pocket workspace', () => {
  it('shows only the session list on compact home, not a hidden welcome landmark', async () => {
    viewport(390, 844);
    render(<App />);
    await screen.findByRole('main', { name: 'Test session rail' });
    expect(screen.queryByRole('heading', { name: 'Select a session' })).toBeNull();
  });

  it('uses both panes at iPad sizes, and keeps the draft and search across rotation and multitasking', async () => {
    viewport(820, 1180);
    history.replaceState(null, '', '/s/demo');
    render(<App />);
    const rail = await screen.findByRole('region', { name: 'Test session rail' });
    const search = screen.getByRole<HTMLInputElement>('textbox', { name: 'Search sessions' });
    const message = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
    fireEvent.change(search, { target: { value: 'Search stays' } });
    fireEvent.change(message, { target: { value: 'Draft stays' } });
    expect(rail.querySelector('[data-selection]')?.textContent).toBe('demo');
    viewport(1180, 820);
    expect(screen.getByRole('textbox', { name: 'Message' })).toBe(message);
    viewport(560, 820);
    expect(screen.queryByRole('region', { name: 'Test session rail' })).toBeNull();
    expect(message.value).toBe('Draft stays');
    viewport(820, 1180);
    expect(screen.getByRole('textbox', { name: 'Search sessions' })).toBe(search);
    expect(search.value).toBe('Search stays');
    expect(message.value).toBe('Draft stays');
  });

  it('opens the tablet composer over the existing thread and keeps the thread when browser Back closes it', async () => {
    viewport(820, 1180);
    history.replaceState(null, '', '/s/demo?view=agents');
    render(<App />);
    await screen.findByRole('region', { name: 'Test session rail' });
    const message = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
    fireEvent.change(message, { target: { value: 'Retain this draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    await screen.findByRole('dialog', { name: 'New session' });
    expect(location.pathname).toBe('/s/demo');
    expect(location.search).toBe('?view=agents&compose=new');
    act(() => history.back());
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New session' })).toBeNull());
    expect(screen.getByRole('textbox', { name: 'Message' })).toBe(message);
    expect(message.value).toBe('Retain this draft');
    expect(location.search).toBe('?view=agents');
  });

  it('keeps wide phone landscape in compact mode and keeps tablet routing available', async () => {
    viewport(852, 393);
    history.replaceState(null, '', '/s/demo/browser');
    render(<App />);
    await screen.findByRole('heading', { name: 'Browser' });
    expect(screen.queryByRole('region', { name: 'Test session rail' })).toBeNull();
    viewport(810, 1080);
    expect(screen.getByRole('region', { name: 'Test session rail' }).querySelector('[data-selection]')?.textContent).toBe('demo');
    act(() => navigate('/settings'));
    await screen.findByRole('heading', { name: 'Settings' });
    expect(screen.getByRole('region', { name: 'Test session rail' })).toBeTruthy();
    act(() => navigate('/new'));
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'New session' })).toBeTruthy());
    expect(screen.getByRole('heading', { name: 'Select a session' })).toBeTruthy();
  });
});
