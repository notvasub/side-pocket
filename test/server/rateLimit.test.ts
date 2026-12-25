import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../../src/server/auth/rateLimit.js';

describe('RateLimiter', () => {
  it('allows 5 hits per 60s window, blocks the 6th, and recovers after the window passes', () => {
    let t = 0;
    const limiter = new RateLimiter({ limit: 5, windowMs: 60000, now: () => t });

    for (let i = 0; i < 5; i++) expect(limiter.hit('ip')).toBe(true);
    expect(limiter.hit('ip')).toBe(false);
    expect(limiter.remaining('ip')).toBe(0);

    t = 60001;
    expect(limiter.hit('ip')).toBe(true);
    expect(limiter.remaining('ip')).toBe(4);
  });

  it('keeps keys independent', () => {
    let t = 0;
    const limiter = new RateLimiter({ limit: 5, windowMs: 60000, now: () => t });

    for (let i = 0; i < 5; i++) expect(limiter.hit('a')).toBe(true);
    expect(limiter.hit('a')).toBe(false);
    expect(limiter.hit('b')).toBe(true);
    expect(limiter.remaining('b')).toBe(4);
    expect(limiter.remaining('a')).toBe(0);
  });

  it('counts remaining down and supports reset for one key or all keys', () => {
    let t = 0;
    const limiter = new RateLimiter({ limit: 5, windowMs: 60000, now: () => t });

    expect(limiter.remaining('k')).toBe(5);
    expect(limiter.remaining('never-seen')).toBe(5);

    expect(limiter.hit('k')).toBe(true);
    expect(limiter.remaining('k')).toBe(4);
    expect(limiter.hit('k')).toBe(true);
    expect(limiter.remaining('k')).toBe(3);
    expect(limiter.hit('k')).toBe(true);
    expect(limiter.remaining('k')).toBe(2);

    limiter.reset('k');
    expect(limiter.remaining('k')).toBe(5);
    for (let i = 0; i < 5; i++) expect(limiter.hit('k')).toBe(true);
    expect(limiter.hit('k')).toBe(false);

    for (let i = 0; i < 5; i++) expect(limiter.hit('other')).toBe(true);
    expect(limiter.hit('other')).toBe(false);

    limiter.reset();
    expect(limiter.remaining('k')).toBe(5);
    expect(limiter.remaining('other')).toBe(5);
    expect(limiter.hit('k')).toBe(true);
    expect(limiter.hit('other')).toBe(true);
  });

  it('slides the window per hit rather than resetting all at once', () => {
    let t = 0;
    const limiter = new RateLimiter({ limit: 5, windowMs: 60000, now: () => t });

    for (let i = 0; i < 5; i++) {
      t = i * 10000;
      expect(limiter.hit('ip')).toBe(true);
    }
    expect(limiter.hit('ip')).toBe(false);
    // At t=60000, the hit at t=0 is 60000ms old; cutoff is 0, so it is still inside.
    t = 60000;
    expect(limiter.hit('ip')).toBe(false);
    // One ms later the t=0 hit falls out and one slot frees up.
    t = 60001;
    expect(limiter.hit('ip')).toBe(true);
    expect(limiter.hit('ip')).toBe(false);
  });

  it('defaults the clock to Date.now', () => {
    const limiter = new RateLimiter({ limit: 1, windowMs: 60000 });
    expect(limiter.hit('k')).toBe(true);
    expect(limiter.hit('k')).toBe(false);
  });
});
