// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '../../web/src/lib/api.js';
import type { LiveClient } from '../../web/src/lib/live.js';
import { Store, type ConnectionState } from '../../web/src/lib/store.js';
import { createSync } from '../../web/src/lib/sync.js';
import type {
  ServerMessage,
  SessionDetail,
  SessionSummary,
  TurnsPage
} from '../../src/shared/index.js';

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    parentId: null,
    title: `Session ${id}`,
    status: 'idle',
    modelLabel: null,
    createdAt: 1,
    updatedAt: 1,
    unread: false,
    subagentCount: 0,
    archived: false,
    ...overrides
  };
}

function detail(id: string): SessionDetail {
  return {
    ...summary(id),
    permissionMode: null,
    queued: [],
    steering: [],
    suspension: null,
    subagents: [],
    tabs: []
  } as unknown as SessionDetail;
}

const page: TurnsPage = { turns: [], nextCursor: null };

class StubLive {
  messageCb: ((m: ServerMessage) => void) | null = null;
  stateCb: ((s: ConnectionState) => void) | null = null;
  reconnectCb: (() => void) | null = null;
  start = vi.fn();
  stop = vi.fn();
  unsubs: Array<ReturnType<typeof vi.fn>> = [];
  subscribe = vi.fn((_topic: string, _id?: string) => {
    const off = vi.fn();
    this.unsubs.push(off);
    return off;
  });
  setViewing = vi.fn();
  requestResync = vi.fn();
  onMessage = vi.fn((cb: (m: ServerMessage) => void) => {
    this.messageCb = cb;
    return () => {
      this.messageCb = null;
    };
  });
  onState = vi.fn((cb: (s: ConnectionState) => void) => {
    this.stateCb = cb;
    return () => {
      this.stateCb = null;
    };
  });
  onReconnect = vi.fn((cb: () => void) => {
    this.reconnectCb = cb;
    return () => {
      this.reconnectCb = null;
    };
  });
  emit(m: ServerMessage): void {
    this.messageCb?.(m);
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function setup() {
  const store = new Store();
  const live = new StubLive();
  const api = {
    listSessions: vi.fn(async () => [summary('a')]),
    getSession: vi.fn(async (id: string) => detail(id)),
    getTurns: vi.fn(async (_id: string) => page)
  };
  const sync = createSync({
    live: live as unknown as LiveClient,
    store,
    api: api as unknown as Api
  });
  return { store, live, api, sync };
}

const chat = (id: string, seq: number, delta = 'x'): ServerMessage => ({
  t: 'chat',
  id,
  runId: 'r1',
  seq,
  ev: { type: 'text.delta', contentIndex: 0, delta }
});

describe('createSync', () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => {
    ctx = setup();
  });

  it('start wires state, subscribes to sessions, loads the list and starts live', async () => {
    const { store, live, api, sync } = ctx;
    sync.start();
    expect(live.subscribe).toHaveBeenCalledWith('sessions');
    expect(live.start).toHaveBeenCalledTimes(1);
    live.stateCb?.('open');
    expect(store.getState().connection).toBe('open');
    await flush();
    expect(api.listSessions).toHaveBeenCalledTimes(1);
    expect(Object.keys(store.getState().sessions)).toEqual(['a']);
  });

  it('stop detaches listeners, unsubscribes and stops live', () => {
    const { live, sync } = ctx;
    sync.start();
    sync.stop();
    expect(live.stop).toHaveBeenCalledTimes(1);
    expect(live.messageCb).toBeNull();
    expect(live.unsubs[0]).toHaveBeenCalledTimes(1);
  });

  it('applies status / upsert / removed / tabs / grab messages to the store', async () => {
    const { store, live, sync } = ctx;
    sync.start();
    await flush();

    live.emit({ t: 'session.upsert', session: summary('b', { title: 'New' }) });
    expect(store.getState().sessions['b']?.title).toBe('New');

    live.emit({ t: 'session.status', id: 'b', from: 'idle', to: 'running' });
    expect(store.getState().sessions['b']?.status).toBe('running');

    live.emit({ t: 'tabs.changed', id: 'b' });
    live.emit({ t: 'tabs.changed', id: 'b' });
    expect(store.getState().tabsVersion['b']).toBe(2);

    live.emit({ t: 'grab.changed', id: 'b', targetId: 't1', heldByThisDevice: true });
    expect(store.getState().grabs['t1']).toEqual({ sessionId: 'b', heldByThisDevice: true });
    live.emit({ t: 'grab.changed', id: 'b', targetId: 't1', heldByThisDevice: false });
    expect(store.getState().grabs['t1']).toBeUndefined();

    live.emit({ t: 'session.removed', id: 'b' });
    expect(store.getState().sessions['b']).toBeUndefined();
  });

  it('applies chat deltas to the store', async () => {
    const { store, live, sync } = ctx;
    sync.start();
    await flush();
    live.emit(chat('a', 1, 'hi'));
    expect(store.getState().transcripts['a']?.live?.parts).toEqual([{ type: 'text', text: 'hi' }]);
  });

  it('resync.needed marks stale, ignores deltas during refetch, applies deltas after', async () => {
    const { store, live, api, sync } = ctx;
    sync.start();
    await flush();
    live.emit(chat('a', 1));
    expect(store.getState().transcripts['a']?.lastSeq?.seq).toBe(1);

    const gate = deferred<SessionDetail>();
    api.getSession.mockImplementationOnce(() => gate.promise);

    live.emit({ t: 'resync.needed', id: 'a', reason: 'backpressure' });
    expect(store.getState().transcripts['a']?.stale).toBe(true);
    expect(store.getState().syncing['a']).toBe(true);

    live.emit(chat('a', 2, 'during')); // during refetch: buffered, not applied to the stale transcript
    expect(store.getState().transcripts['a']?.live).toBeNull();

    gate.resolve(detail('a'));
    await flush();
    expect(store.getState().transcripts['a']?.stale).toBe(false);
    expect(store.getState().syncing['a']).toBe(false);
    expect(store.getState().details['a']).toBeDefined();
    // the buffered delta is replayed on top of the fresh snapshot
    expect(store.getState().transcripts['a']?.live?.parts).toEqual([{ type: 'text', text: 'during' }]);

    live.emit(chat('a', 3, 'after')); // after refetch: applied
    expect(store.getState().transcripts['a']?.live?.parts).toEqual([{ type: 'text', text: 'duringafter' }]);
  });

  it('on refetch error clears syncing and stays stale', async () => {
    const { store, api, sync } = ctx;
    api.getSession.mockRejectedValueOnce(new Error('boom'));
    await sync.resync('a');
    expect(store.getState().syncing['a']).toBe(false);
    expect(store.getState().transcripts['a']?.stale).toBe(true);
  });

  it('reconnect refetches the list and every open session', async () => {
    const { live, api, sync } = ctx;
    sync.start();
    sync.openSession('a');
    sync.openSession('b');
    await flush();
    api.listSessions.mockClear();
    api.getSession.mockClear();

    live.reconnectCb?.();
    await flush();
    expect(api.listSessions).toHaveBeenCalledTimes(1);
    expect(api.getSession.mock.calls.map((c) => c[0]).sort()).toEqual(['a', 'b']);
  });

  it('reconnect does not refetch closed sessions', async () => {
    const { live, api, sync } = ctx;
    sync.start();
    const close = sync.openSession('a');
    await flush();
    close();
    api.getSession.mockClear();
    live.reconnectCb?.();
    await flush();
    expect(api.getSession).not.toHaveBeenCalled();
  });

  it('openSession subscribes, sets viewing and loads; close unsubscribes and clears viewing', async () => {
    const { store, live, api, sync } = ctx;
    const close = sync.openSession('a');
    expect(live.subscribe).toHaveBeenCalledWith('session', 'a');
    expect(live.setViewing).toHaveBeenLastCalledWith('a');
    await flush();
    expect(api.getSession).toHaveBeenCalledWith('a');
    expect(api.getTurns).toHaveBeenCalledWith('a');
    expect(store.getState().details['a']).toBeDefined();

    close();
    expect(live.unsubs[0]).toHaveBeenCalledTimes(1);
    expect(live.setViewing).toHaveBeenLastCalledWith(null);
  });

  it('close does not clear viewing when another session is now viewed', async () => {
    const { live, sync } = ctx;
    const closeA = sync.openSession('a');
    sync.openSession('b');
    live.setViewing.mockClear();
    closeA();
    expect(live.setViewing).not.toHaveBeenCalled();
  });

  it('chat events during an in-flight resync are replayed after it, without extra refetches', async () => {
    const { api, sync, live, store } = ctx;
    const sessionGate = deferred<SessionDetail>();
    const turnsGate = deferred<TurnsPage>();
    api.getSession.mockImplementationOnce(() => sessionGate.promise);
    api.getTurns.mockImplementationOnce(() => turnsGate.promise);
    sync.start();
    await flush();

    const p = sync.resync('a');
    for (let seq = 1; seq <= 20; seq++) live.emit(chat('a', seq, 'x')); // a busy stream
    turnsGate.resolve(page);
    sessionGate.resolve(detail('a'));
    await p;
    expect(api.getTurns).toHaveBeenCalledTimes(1);
    expect(api.getSession).toHaveBeenCalledTimes(1);
    expect(store.getState().transcripts['a']?.lastSeq).toEqual({ runId: 'r1', seq: 20 });
    expect(store.getState().transcripts['a']?.live?.parts).toEqual([{ type: 'text', text: 'x'.repeat(20) }]);
  });

  it('a chat event with no resync in flight does not trigger one', async () => {
    const { api, sync, live } = ctx;
    sync.start();
    await flush();
    live.emit(chat('a', 1));
    await flush();
    expect(api.getTurns).not.toHaveBeenCalled();
  });

  it('coalesces rapid resyncs: 3 calls -> at most 2 fetches, last one still runs', async () => {
    const { api, sync } = ctx;
    const gate = deferred<SessionDetail>();
    api.getSession.mockImplementationOnce(() => gate.promise);

    const p1 = sync.resync('a');
    const p2 = sync.resync('a');
    const p3 = sync.resync('a');
    gate.resolve(detail('a'));
    await Promise.all([p1, p2, p3]);
    expect(api.getSession).toHaveBeenCalledTimes(2);

    await sync.resync('a'); // idle again: runs fresh
    expect(api.getSession).toHaveBeenCalledTimes(3);
  });
});
