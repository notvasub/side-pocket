import { describe, expect, it } from 'vitest';
import type { StatusTransition } from '../../src/server/core/liveHub.js';
import {
  Deduper,
  dedupeKey,
  notificationFor,
  type PushPayload
} from '../../src/server/notify/rules.js';
import type { SessionStatus } from '../../src/shared/types.js';

function tr(partial: Partial<StatusTransition> & { from: SessionStatus; to: SessionStatus }): StatusTransition {
  return {
    sessionId: 'sess-1',
    parentId: null,
    updatedAt: 1000,
    ...partial
  };
}

describe('notificationFor', () => {
  it('notifies on top-level running -> idle as finished', () => {
    const p = notificationFor(tr({ from: 'running', to: 'idle' }));
    expect(p).toEqual({
      title: 'aside-pocket',
      body: 'A session finished',
      url: '/s/sess-1',
      tag: 's:sess-1'
    });
  });

  it('notifies on top-level -> errored as failed', () => {
    const p = notificationFor(tr({ from: 'running', to: 'errored' }));
    expect(p?.body).toBe('A session failed');
  });

  it('notifies on subagent -> suspended', () => {
    const p = notificationFor(tr({ sessionId: 'sub 1/x', parentId: 'root', from: 'running', to: 'suspended' }));
    expect(p).toEqual({
      title: 'aside-pocket',
      body: 'A session needs you',
      url: `/s/${encodeURIComponent('sub 1/x')}`,
      tag: 's:sub 1/x'
    });
  });

  it('notifies on top-level -> suspended', () => {
    const p = notificationFor(tr({ from: 'running', to: 'suspended' }));
    expect(p?.body).toBe('A session needs you');
  });

  it('does not notify on subagent running -> idle', () => {
    expect(notificationFor(tr({ parentId: 'root', from: 'running', to: 'idle' }))).toBeNull();
  });

  it('does not notify on subagent -> errored', () => {
    expect(notificationFor(tr({ parentId: 'root', from: 'running', to: 'errored' }))).toBeNull();
  });

  it('does not notify on idle -> running', () => {
    expect(notificationFor(tr({ from: 'idle', to: 'running' }))).toBeNull();
  });

  it('payload contains only the fixed fields and strings', () => {
    const p = notificationFor(
      tr({ sessionId: 'abc', from: 'running', to: 'idle', updatedAt: 55 })
    ) as PushPayload;
    expect(Object.keys(p).sort()).toEqual(['body', 'tag', 'title', 'url']);
    expect(p.body).toBe('A session finished');
    expect(p.title).toBe('aside-pocket');
    expect(p.tag).toBe('s:abc');
    expect(p.url).toBe('/s/abc');
  });
});

describe('dedupeKey', () => {
  it('combines sessionId, to and updatedAt', () => {
    expect(dedupeKey(tr({ sessionId: 'x', from: 'running', to: 'idle', updatedAt: 42 }))).toBe('x:idle:42');
  });
});

describe('Deduper', () => {
  it('returns true the first time and false for the same key', () => {
    const d = new Deduper();
    expect(d.firstTime('a')).toBe(true);
    expect(d.firstTime('a')).toBe(false);
    expect(d.firstTime('b')).toBe(true);
  });

  it('evicts the oldest beyond max', () => {
    const d = new Deduper({ max: 2 });
    expect(d.firstTime('a')).toBe(true);
    expect(d.firstTime('b')).toBe(true);
    expect(d.firstTime('c')).toBe(true);
    expect(d.firstTime('c')).toBe(false); // still retained
    expect(d.firstTime('a')).toBe(true); // evicted, so seen as new (evicts b)
    expect(d.firstTime('a')).toBe(false); // retained again
    expect(d.firstTime('b')).toBe(true); // evicted (evicts c)
    expect(d.firstTime('c')).toBe(true); // evicted as well
  });
});
