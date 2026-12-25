export interface RateLimiterOptions {
  limit: number;
  windowMs: number;
  now?: () => number;
}

/**
 * In-memory sliding-window rate limiter keyed by string.
 * Tracks one timestamp array per key and prunes entries older than the window
 * on every operation.
 */
export class RateLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #hits = new Map<string, number[]>();

  constructor(opts: RateLimiterOptions) {
    this.#limit = opts.limit;
    this.#windowMs = opts.windowMs;
    this.#now = opts.now ?? Date.now;
  }

  /** Drop timestamps older than now - windowMs for one key, deleting it if empty. */
  #prune(key: string, now: number): number[] {
    const cutoff = now - this.#windowMs;
    const stamps = this.#hits.get(key);
    if (!stamps) return [];
    let firstValid = 0;
    while (firstValid < stamps.length && stamps[firstValid]! < cutoff) firstValid++;
    if (firstValid === 0) return stamps;
    const kept = stamps.slice(firstValid);
    if (kept.length === 0) this.#hits.delete(key);
    else this.#hits.set(key, kept);
    return kept;
  }

  /** Record a hit for key if under the limit. Returns true when allowed, false when limited. */
  hit(key: string): boolean {
    const now = this.#now();
    const stamps = this.#prune(key, now);
    if (stamps.length >= this.#limit) return false;
    if (stamps.length === 0) this.#hits.set(key, [now]);
    else stamps.push(now);
    return true;
  }

  /** Remaining allowed hits in the current window for key. */
  remaining(key: string): number {
    const stamps = this.#prune(key, this.#now());
    return Math.max(0, this.#limit - stamps.length);
  }

  /** Clear one key, or all keys when key is omitted. */
  reset(key?: string): void {
    if (key === undefined) this.#hits.clear();
    else this.#hits.delete(key);
  }
}
