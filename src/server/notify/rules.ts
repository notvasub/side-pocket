import type { StatusTransition } from '../core/liveHub.js';

export interface PushPayload {
  title: 'aside-pocket';
  body: string;
  url: string;
  tag: string;
}

/**
 * Pure rules that decide whether a session status transition produces a
 * generic push notification. Never includes session titles or content.
 */
export function notificationFor(t: StatusTransition): PushPayload | null {
  let body: string;
  if (t.to === 'suspended') {
    body = 'A session needs you';
  } else if (t.parentId === null && t.from === 'running' && t.to === 'idle') {
    body = 'A session finished';
  } else if (t.parentId === null && t.to === 'errored') {
    body = 'A session failed';
  } else {
    return null;
  }
  return {
    title: 'aside-pocket',
    body,
    url: `/s/${encodeURIComponent(t.sessionId)}`,
    tag: `s:${t.sessionId}`
  };
}

export function dedupeKey(t: StatusTransition): string {
  return `${t.sessionId}:${t.to}:${t.updatedAt}`;
}

/** Bounded insertion-ordered set of seen keys; evicts the oldest beyond max. */
export class Deduper {
  private readonly max: number;
  private readonly seen = new Set<string>();

  constructor(opts?: { max?: number }) {
    this.max = opts?.max ?? 1000;
  }

  firstTime(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    while (this.seen.size > this.max) {
      const oldest = this.seen.values().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
    return true;
  }
}
