// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveClient, type LiveClientOptions } from '../../web/src/lib/live.js';
import type { ConnectionState } from '../../web/src/lib/store.js';
import type { ServerMessage } from '../../src/shared/index.js';

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  url: string;
  sent: unknown[] = [];
  closed: { code?: number; reason?: string } | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }

  // test helpers
  open(): void {
    this.onopen?.();
  }
  serverClose(): void {
    this.onclose?.();
  }
  receive(data: unknown): void {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) });
  }
}

class FakeDoc {
  visibilityState: DocumentVisibilityState = 'visible';
  private listeners = new Set<() => void>();
  addEventListener(_type: string, cb: () => void): void {
    this.listeners.add(cb);
  }
  removeEventListener(_type: string, cb: () => void): void {
    this.listeners.delete(cb);
  }
  set(state: DocumentVisibilityState): void {
    this.visibilityState = state;
    for (const cb of [...this.listeners]) cb();
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
}

function last(): FakeWebSocket {
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  if (!ws) throw new Error('no socket');
  return ws;
}

function make(extra: Partial<LiveClientOptions> = {}) {
  const doc = new FakeDoc();
  const client = new LiveClient({
    url: 'ws://test/api/live',
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
    doc: doc as unknown as LiveClientOptions['doc'],
    ...extra
  });
  return { client, doc };
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('LiveClient', () => {
  it('connects, reports state, and sends subscriptions + viewing on open', () => {
    const { client } = make();
    const states: ConnectionState[] = [];
    client.onState((s) => states.push(s));
    client.subscribe('sessions');
    client.subscribe('session', 'a');
    client.setViewing('a');
    client.start();
    expect(last().url).toBe('ws://test/api/live');
    expect(last().sent).toEqual([]); // nothing sent before open
    last().open();
    expect(states).toEqual(['open']); // initial state is already 'connecting'
    expect(last().sent).toEqual([
      { t: 'sub', topic: 'sessions' },
      { t: 'sub', topic: 'session', id: 'a' },
      { t: 'viewing', id: 'a' }
    ]);
  });

  it('uses a default url from location', () => {
    const doc = new FakeDoc();
    const client = new LiveClient({
      WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
      doc: doc as unknown as LiveClientOptions['doc']
    });
    client.start();
    expect(last().url).toBe(`ws://${location.host}/api/live`);
  });

  it('re-sends subscriptions after reconnect and fires onReconnect only on non-first open', () => {
    const { client } = make();
    const onReconnect = vi.fn();
    client.onReconnect(onReconnect);
    client.subscribe('sessions');
    client.subscribe('session', 'a');
    client.start();
    last().open();
    expect(onReconnect).not.toHaveBeenCalled();

    const first = last();
    first.serverClose();
    vi.advanceTimersByTime(500);
    expect(FakeWebSocket.instances).toHaveLength(2);
    last().open();
    expect(last()).not.toBe(first);
    expect(last().sent).toEqual([
      { t: 'sub', topic: 'sessions' },
      { t: 'sub', topic: 'session', id: 'a' }
    ]);
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it('backs off exponentially, caps, and resets after a successful open', () => {
    const { client } = make({ minBackoffMs: 100, maxBackoffMs: 500 });
    const states: ConnectionState[] = [];
    client.onState((s) => states.push(s));
    client.start();

    const expectDelay = (ms: number, count: number) => {
      vi.advanceTimersByTime(ms - 1);
      expect(FakeWebSocket.instances).toHaveLength(count - 1);
      vi.advanceTimersByTime(1);
      expect(FakeWebSocket.instances).toHaveLength(count);
    };

    last().serverClose(); // never opened
    expectDelay(100, 2);
    last().serverClose();
    expectDelay(200, 3);
    last().serverClose();
    expectDelay(400, 4);
    last().serverClose();
    expectDelay(500, 5); // capped
    last().serverClose();
    expectDelay(500, 6); // still capped

    last().open(); // success resets
    last().serverClose();
    expectDelay(100, 7);
    expect(states).toContain('closed');
  });

  it('adds up to 250 ms jitter', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const { client } = make({ minBackoffMs: 100 });
    client.start();
    last().serverClose();
    vi.advanceTimersByTime(100 + 248);
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(2);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('hidden -> viewing null, close 1000 background, paused, no reconnect; visible -> reconnect + onReconnect', () => {
    const { client, doc } = make();
    const states: ConnectionState[] = [];
    client.onState((s) => states.push(s));
    const onReconnect = vi.fn();
    client.onReconnect(onReconnect);
    client.subscribe('session', 'a');
    client.setViewing('a');
    client.start();
    const first = last();
    first.open();

    doc.set('hidden');
    expect(first.sent[first.sent.length - 1]).toEqual({ t: 'viewing', id: null });
    expect(first.closed).toEqual({ code: 1000, reason: 'background' });
    expect(states[states.length - 1]).toBe('paused');
    first.serverClose(); // late close event must not schedule a reconnect
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(states[states.length - 1]).toBe('paused');

    doc.set('visible');
    expect(FakeWebSocket.instances).toHaveLength(2); // immediate, no timer
    expect(states[states.length - 1]).toBe('connecting');
    last().open();
    expect(onReconnect).toHaveBeenCalledTimes(1);
    expect(last().sent).toEqual([
      { t: 'sub', topic: 'session', id: 'a' },
      { t: 'viewing', id: 'a' }
    ]);
  });

  it('starts paused when the document is hidden', () => {
    const { client, doc } = make();
    doc.visibilityState = 'hidden';
    client.start();
    expect(FakeWebSocket.instances).toHaveLength(0);
    doc.set('visible');
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('ref-counts subscriptions and sends sub/unsub on 0->1 and 1->0 only while open', () => {
    const { client } = make();
    client.start();
    last().open();
    const ws = last();
    const off1 = client.subscribe('session', 'a');
    const off2 = client.subscribe('session', 'a');
    expect(ws.sent).toEqual([{ t: 'sub', topic: 'session', id: 'a' }]);
    off1();
    off1(); // idempotent
    expect(ws.sent).toHaveLength(1);
    off2();
    expect(ws.sent).toEqual([
      { t: 'sub', topic: 'session', id: 'a' },
      { t: 'unsub', topic: 'session', id: 'a' }
    ]);

    // while closed: nothing sent and not re-sent on reconnect once released
    ws.serverClose();
    const off3 = client.subscribe('sessions');
    off3();
    vi.advanceTimersByTime(500);
    last().open();
    expect(last().sent).toEqual([]);
  });

  it('sends viewing immediately and re-sends every 20 s while open and non-null', () => {
    const { client } = make();
    client.start();
    last().open();
    const ws = last();
    client.setViewing('a');
    expect(ws.sent).toEqual([{ t: 'viewing', id: 'a' }]);
    vi.advanceTimersByTime(20_000);
    expect(ws.sent).toHaveLength(2);
    vi.advanceTimersByTime(20_000);
    expect(ws.sent).toHaveLength(3);
    expect(ws.sent[2]).toEqual({ t: 'viewing', id: 'a' });

    client.setViewing(null);
    expect(ws.sent[3]).toEqual({ t: 'viewing', id: null });
    vi.advanceTimersByTime(60_000);
    expect(ws.sent).toHaveLength(4);

    client.setViewing('b');
    ws.serverClose(); // heartbeat stops when closed
    const before = ws.sent.length;
    vi.advanceTimersByTime(19_000);
    expect(ws.sent).toHaveLength(before);
  });

  it('delivers valid messages and ignores invalid ones', () => {
    const { client } = make();
    const got: ServerMessage[] = [];
    client.onMessage((m) => got.push(m));
    client.start();
    last().open();
    last().receive('not json');
    last().receive({ t: 'bogus' });
    last().receive({ t: 'session.removed' }); // missing id
    last().receive({ t: 'tabs.changed', id: 'x' });
    last().receive({ t: 'hello', serverVersion: '1' });
    expect(got).toEqual([
      { t: 'tabs.changed', id: 'x' },
      { t: 'hello', serverVersion: '1' }
    ]);
  });

  it('requestResync sends resync when open', () => {
    const { client } = make();
    client.start();
    client.requestResync('a'); // not open: dropped
    last().open();
    client.requestResync('a');
    client.requestResync();
    expect(last().sent).toEqual([{ t: 'resync', id: 'a' }, { t: 'resync' }]);
  });

  it('stop closes the socket, removes the visibility listener and prevents reconnect', () => {
    const { client, doc } = make();
    client.start();
    last().open();
    expect(doc.listenerCount).toBe(1);
    const ws = last();
    client.stop();
    expect(ws.closed).toEqual({ code: 1000, reason: 'stop' });
    expect(doc.listenerCount).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});
