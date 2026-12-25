import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Frames, type Frame, type FrameListener } from '../../src/server/core/frames.js';
import type { TabSummary } from '../../src/shared/types.js';

const tab = (targetId = 't1'): TabSummary => ({
  targetId,
  sessionId: 's1',
  url: 'https://example.com',
  title: 'Example',
  ownership: 'agent',
  isActive: true
});

function listener(extra: Partial<FrameListener> = {}) {
  const frames: Frame[] = [];
  const errors: { code: string; message: string }[] = [];
  const l: FrameListener = {
    onFrame: (f) => frames.push(f),
    onError: (e) => errors.push(e),
    ...extra
  };
  return { l, frames, errors };
}

const fakeJpeg = async (dataUrl: string) => ({
  jpeg: Buffer.from(dataUrl),
  w: 640,
  h: 480
});

describe('Frames', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('captures at 500ms ticks and carries w/h from toJpeg', async () => {
    const capture = vi.fn(async () => 'data:fake');
    const f = new Frames({ capture, toJpeg: fakeJpeg });
    const { l, frames } = listener();
    f.subscribe(tab(), l);

    await vi.advanceTimersByTimeAsync(0);
    expect(capture).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(capture).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(capture).toHaveBeenCalledTimes(3);

    expect(frames).toHaveLength(3);
    expect(frames[0]!.w).toBe(640);
    expect(frames[0]!.h).toBe(480);
    expect(typeof frames[0]!.at).toBe('number');
    f.stopAll();
  });

  it('skips ticks while a capture is in flight', async () => {
    const capture = vi.fn(
      () => new Promise<string>((resolve) => setTimeout(() => resolve('data:fake'), 1200))
    );
    const f = new Frames({ capture, toJpeg: fakeJpeg });
    const { l, frames } = listener();
    f.subscribe(tab(), l);

    await vi.advanceTimersByTimeAsync(0);
    expect(capture).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000); // t=1000, ticks at 500/1000 skipped
    expect(capture).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200); // t=1200 first done
    expect(frames).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(300); // t=1500 next tick
    expect(capture).toHaveBeenCalledTimes(2);
    f.stopAll();
  });

  it('backs off 1000 -> 2000 then stops with capture_failed after 3 errors', async () => {
    const capture = vi.fn(async () => {
      throw new Error('boom');
    });
    const f = new Frames({ capture, toJpeg: fakeJpeg });
    const { l, errors } = listener();
    f.subscribe(tab(), l);

    await vi.advanceTimersByTimeAsync(0);
    expect(capture).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(capture).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); // t=1000
    expect(capture).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(errors).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1); // t=3000, third failure
    expect(capture).toHaveBeenCalledTimes(3);
    expect(errors).toEqual([{ code: 'capture_failed', message: 'Could not capture the tab' }]);
    expect(f.activeTargets()).toEqual([]);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(capture).toHaveBeenCalledTimes(3);
  });

  it('success resets error count and delay', async () => {
    let n = 0;
    const capture = vi.fn(async () => {
      n += 1;
      if (n === 1 || n === 3 || n === 4) throw new Error('boom');
      return 'data:fake';
    });
    const f = new Frames({ capture, toJpeg: fakeJpeg });
    const { l, frames, errors } = listener();
    f.subscribe(tab(), l);

    await vi.advanceTimersByTimeAsync(0); // fail #1
    await vi.advanceTimersByTimeAsync(1000); // ok (n=2), resets
    expect(frames).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500); // fail (n=3), errors=1
    await vi.advanceTimersByTimeAsync(1000); // fail (n=4), errors=2
    expect(errors).toHaveLength(0);
    expect(f.activeTargets()).toEqual(['t1']);
    f.stopAll();
  });

  it('shares one producer between two viewers', async () => {
    const capture = vi.fn(async () => 'data:fake');
    const f = new Frames({ capture, toJpeg: fakeJpeg });
    const a = listener();
    const b = listener();
    f.subscribe(tab(), a.l);
    f.subscribe(tab(), b.l);

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(a.frames).toHaveLength(2);
    expect(b.frames.length).toBeGreaterThanOrEqual(1);
    expect(f.activeTargets()).toEqual(['t1']);
    f.stopAll();
  });

  it('last unsubscribe stops captures', async () => {
    const capture = vi.fn(async () => 'data:fake');
    const f = new Frames({ capture, toJpeg: fakeJpeg });
    const a = listener();
    const b = listener();
    const unA = f.subscribe(tab(), a.l);
    const unB = f.subscribe(tab(), b.l);

    await vi.advanceTimersByTimeAsync(500);
    unA();
    const before = capture.mock.calls.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(capture.mock.calls.length).toBeGreaterThan(before);

    unB();
    unB(); // idempotent
    expect(f.activeTargets()).toEqual([]);
    const after = capture.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(capture).toHaveBeenCalledTimes(after);
  });

  it('canAccept false skips only that viewer', async () => {
    const capture = vi.fn(async () => 'data:fake');
    const f = new Frames({ capture, toJpeg: fakeJpeg });
    const slow = listener({ canAccept: () => false });
    const fast = listener();
    f.subscribe(tab(), slow.l);
    f.subscribe(tab(), fast.l);

    await vi.advanceTimersByTimeAsync(1000);
    expect(slow.frames).toHaveLength(0);
    expect(fast.frames.length).toBeGreaterThanOrEqual(2);
    f.stopAll();
  });

  it('throwing listener does not affect others', async () => {
    const capture = vi.fn(async () => 'data:fake');
    const f = new Frames({ capture, toJpeg: fakeJpeg });
    const bad = listener({
      onFrame: () => {
        throw new Error('bad');
      }
    });
    const good = listener();
    f.subscribe(tab(), bad.l);
    f.subscribe(tab(), good.l);

    await vi.advanceTimersByTimeAsync(500);
    expect(good.frames.length).toBeGreaterThanOrEqual(1);
    f.stopAll();
  });

  it('stopTarget delivers binding_lost and stops', async () => {
    const capture = vi.fn(async () => 'data:fake');
    const f = new Frames({ capture, toJpeg: fakeJpeg });
    const a = listener();
    const b = listener();
    f.subscribe(tab('t1'), a.l);
    f.subscribe(tab('t2'), b.l);
    await vi.advanceTimersByTimeAsync(0);

    f.stopTarget('t1');
    expect(a.errors).toEqual([{ code: 'binding_lost', message: 'Tab is no longer available' }]);
    expect(b.errors).toHaveLength(0);
    expect(f.activeTargets()).toEqual(['t2']);

    capture.mockClear();
    await vi.advanceTimersByTimeAsync(500);
    expect(capture.mock.calls.every((c) => (c as unknown[])[0] === 't2')).toBe(true);
    f.stopAll();
  });

  it('stopAll stops everything without errors', async () => {
    const capture = vi.fn(async () => 'data:fake');
    const f = new Frames({ capture, toJpeg: fakeJpeg });
    const a = listener();
    f.subscribe(tab(), a.l);
    await vi.advanceTimersByTimeAsync(0);
    f.stopAll();
    expect(a.errors).toHaveLength(0);
    expect(f.activeTargets()).toEqual([]);
    const n = capture.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(capture).toHaveBeenCalledTimes(n);
  });

  it('late subscriber gets the cached frame if younger than 2000ms', async () => {
    const capture = vi.fn(async () => 'data:fake');
    const f = new Frames({ capture, toJpeg: fakeJpeg });
    const a = listener();
    f.subscribe(tab(), a.l);
    await vi.advanceTimersByTimeAsync(0);
    expect(a.frames).toHaveLength(1);

    const b = listener();
    f.subscribe(tab(), b.l);
    expect(b.frames).toHaveLength(1);
    expect(b.frames[0]).toBe(a.frames[0]);
    f.stopAll();
  });

  it('does not replay a stale cached frame', async () => {
    let fail = false;
    const capture = vi.fn(async () => {
      if (fail) throw new Error('boom');
      return 'data:fake';
    });
    const f = new Frames({ capture, toJpeg: fakeJpeg });
    const a = listener();
    f.subscribe(tab(), a.l);
    await vi.advanceTimersByTimeAsync(0);
    fail = true;
    await vi.advanceTimersByTimeAsync(2100); // frame at t=0 now older than 2000ms

    const b = listener();
    f.subscribe(tab(), b.l);
    expect(b.frames).toHaveLength(0);
    f.stopAll();
  });

  it('late capture after stop delivers nothing', async () => {
    let resolveCapture: (v: string) => void = () => {};
    const capture = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveCapture = resolve;
        })
    );
    const f = new Frames({ capture, toJpeg: fakeJpeg });
    const a = listener();
    f.subscribe(tab(), a.l);
    await vi.advanceTimersByTimeAsync(0);
    expect(capture).toHaveBeenCalledTimes(1);

    f.stopTarget('t1');
    resolveCapture('data:fake');
    await vi.advanceTimersByTimeAsync(0);
    expect(a.frames).toHaveLength(0);
    expect(a.errors).toHaveLength(1); // only binding_lost

    await vi.advanceTimersByTimeAsync(5000);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('late failure after stop delivers no capture_failed', async () => {
    let rejectCapture: (e: Error) => void = () => {};
    const capture = vi.fn(
      () =>
        new Promise<string>((_, reject) => {
          rejectCapture = reject;
        })
    );
    const f = new Frames({ capture, toJpeg: fakeJpeg, maxErrors: 1 });
    const a = listener();
    const un = f.subscribe(tab(), a.l);
    await vi.advanceTimersByTimeAsync(0);
    un();
    rejectCapture(new Error('late'));
    await vi.advanceTimersByTimeAsync(0);
    expect(a.errors).toHaveLength(0);
  });
});
