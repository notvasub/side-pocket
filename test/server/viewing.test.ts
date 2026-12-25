import { describe, expect, it } from 'vitest';
import { ViewingTracker } from '../../src/server/core/viewing.js';

describe('ViewingTracker', () => {
  it('reports a device viewing a session after set', () => {
    const tracker = new ViewingTracker({ now: () => 1000 });
    expect(tracker.isViewing('dev1', 'sess1')).toBe(false);

    tracker.set('dev1', 'sock1', 'sess1');
    expect(tracker.isViewing('dev1', 'sess1')).toBe(true);
    expect(tracker.isViewing('dev1', 'sess2')).toBe(false);
    expect(tracker.isViewing('dev2', 'sess1')).toBe(false);
  });

  it('expires an entry after ttlMs (30000 default) has elapsed', () => {
    let t = 0;
    const tracker = new ViewingTracker({ now: () => t });

    tracker.set('dev1', 'sock1', 'sess1');
    t = 30000;
    expect(tracker.isViewing('dev1', 'sess1')).toBe(true);

    t = 30001;
    expect(tracker.isViewing('dev1', 'sess1')).toBe(false);
    expect(tracker.viewers('sess1')).toEqual([]);
  });

  it('refresh on re-set extends freshness', () => {
    let t = 0;
    const tracker = new ViewingTracker({ now: () => t });

    tracker.set('dev1', 'sock1', 'sess1');
    t = 20000;
    tracker.set('dev1', 'sock1', 'sess1');
    t = 40000; // 40s since first set, 20s since refresh
    expect(tracker.isViewing('dev1', 'sess1')).toBe(true);

    t = 50001; // 30.001s since refresh
    expect(tracker.isViewing('dev1', 'sess1')).toBe(false);
  });

  it('clearSocket, set(null), and clearDevice remove entries', () => {
    let t = 0;
    const tracker = new ViewingTracker({ now: () => t });

    tracker.set('dev1', 'sock1', 'sess1');
    tracker.set('dev2', 'sock2', 'sess1');
    tracker.set('dev2', 'sock3', 'sess2');

    tracker.clearSocket('sock1');
    expect(tracker.isViewing('dev1', 'sess1')).toBe(false);
    expect(tracker.isViewing('dev2', 'sess1')).toBe(true);

    tracker.set('dev1', 'sock4', 'sess3');
    expect(tracker.isViewing('dev1', 'sess3')).toBe(true);
    tracker.set('dev1', 'sock4', null);
    expect(tracker.isViewing('dev1', 'sess3')).toBe(false);

    tracker.clearDevice('dev2');
    expect(tracker.isViewing('dev2', 'sess1')).toBe(false);
    expect(tracker.isViewing('dev2', 'sess2')).toBe(false);
    expect(tracker.viewers('sess1')).toEqual([]);
    expect(tracker.viewers('sess2')).toEqual([]);
  });

  it('tracks multiple sockets of the same device independently', () => {
    const tracker = new ViewingTracker({ now: () => 0 });

    tracker.set('dev1', 'sock1', 'sess1');
    tracker.set('dev1', 'sock2', 'sess2');
    expect(tracker.isViewing('dev1', 'sess1')).toBe(true);
    expect(tracker.isViewing('dev1', 'sess2')).toBe(true);

    tracker.clearSocket('sock1');
    expect(tracker.isViewing('dev1', 'sess1')).toBe(false);
    expect(tracker.isViewing('dev1', 'sess2')).toBe(true);

    // two sockets of one device pointing at the same session
    tracker.set('dev1', 'sock3', 'sess2');
    tracker.clearSocket('sock2');
    expect(tracker.isViewing('dev1', 'sess2')).toBe(true);
    expect(tracker.viewers('sess2')).toEqual(['dev1']);
    tracker.clearSocket('sock3');
    expect(tracker.isViewing('dev1', 'sess2')).toBe(false);
  });

  it('viewers lists distinct devices with a fresh entry for the session', () => {
    let t = 0;
    const tracker = new ViewingTracker({ now: () => t });

    tracker.set('dev1', 'sock1', 'sess1');
    tracker.set('dev1', 'sock2', 'sess1');
    tracker.set('dev2', 'sock3', 'sess1');
    tracker.set('dev3', 'sock4', 'sess2');

    const viewers = tracker.viewers('sess1');
    expect(viewers).toHaveLength(2);
    expect(new Set(viewers)).toEqual(new Set(['dev1', 'dev2']));
    expect(tracker.viewers('sess2')).toEqual(['dev3']);
    expect(tracker.viewers('unknown')).toEqual([]);

    // dev2's entry goes stale while dev1 refreshes
    t = 20000;
    tracker.set('dev1', 'sock1', 'sess1');
    tracker.set('dev1', 'sock2', 'sess1');
    t = 35000; // dev2 stale at 35s, dev1 fresh at 15s
    expect(tracker.viewers('sess1')).toEqual(['dev1']);
    expect(tracker.isViewing('dev2', 'sess1')).toBe(false);
  });

  it('respects a custom ttlMs', () => {
    let t = 0;
    const tracker = new ViewingTracker({ ttlMs: 5000, now: () => t });
    tracker.set('dev1', 'sock1', 'sess1');
    t = 5000;
    expect(tracker.isViewing('dev1', 'sess1')).toBe(true);
    t = 5001;
    expect(tracker.isViewing('dev1', 'sess1')).toBe(false);
  });
});
