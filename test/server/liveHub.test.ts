import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { LiveHub, type StatusTransition } from '../../src/server/core/liveHub.js';
import { NotFoundError } from '../../src/server/errors.js';
import { DaemonError } from '../../src/server/daemon/client.js';
import type { DaemonSocket } from '../../src/server/daemon/socket.js';
import type { RawChatEvent } from '../../src/server/daemon/agentChat.js';
import type { ServerMessage } from '../../src/shared/live.js';
import type { SessionSummary } from '../../src/shared/types.js';

class FakeBus {
  started = false;
  closed = false;
  private open: Array<() => void> = [];
  private msg: Array<(m: unknown) => void> = [];
  start(): void {
    this.started = true;
  }
  close(): void {
    this.closed = true;
  }
  onOpen(cb: () => void): () => void {
    this.open.push(cb);
    return () => undefined;
  }
  onMessage(cb: (m: unknown) => void): () => void {
    this.msg.push(cb);
    return () => undefined;
  }
  fireOpen(): void {
    for (const cb of this.open) cb();
  }
  emit(m: unknown): void {
    for (const cb of this.msg) cb(m);
  }
  event(name: string, data: Record<string, unknown>): void {
    this.emit({ op: 'event', name, data: { accountId: 0, ...data } });
  }
}

class FakeChat {
  started = false;
  closed = false;
  private ev: Array<(e: RawChatEvent) => void> = [];
  private gap: Array<() => void> = [];
  start(): void {
    this.started = true;
  }
  close(): void {
    this.closed = true;
  }
  onEvent(cb: (e: RawChatEvent) => void): () => void {
    this.ev.push(cb);
    return () => undefined;
  }
  onGap(cb: () => void): () => void {
    this.gap.push(cb);
    return () => undefined;
  }
  emitEvent(e: RawChatEvent): void {
    for (const cb of this.ev) cb(e);
  }
  emitGap(): void {
    for (const cb of this.gap) cb();
  }
}

function wire(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, title: `t-${id}`, status: 'idle', updatedAt: 1_700_000_000_000, ...extra };
}

function summaryOf(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    parentId: null,
    title: `t-${id}`,
    status: 'idle',
    modelLabel: null,
    createdAt: 0,
    updatedAt: 1_700_000_000_000,
    unread: false,
    subagentCount: 0,
    archived: false,
    ...extra
  };
}

describe('LiveHub', () => {
  let bus: FakeBus;
  let chats: Map<string, FakeChat>;
  let createChat: ReturnType<typeof vi.fn>;
  let sessions: {
    summary: Mock<(id: string) => Promise<SessionSummary>>;
    list: Mock<(scope?: 'recent' | 'all', q?: string) => Promise<SessionSummary[]>>;
  };
  let hub: LiveHub;

  beforeEach(() => {
    vi.useFakeTimers();
    bus = new FakeBus();
    chats = new Map();
    createChat = vi.fn((id: string) => {
      const c = new FakeChat();
      chats.set(id, c);
      return c;
    });
    sessions = {
      summary: vi.fn(async (id: string): Promise<SessionSummary> => summaryOf(id, { title: 'fetched' })),
      list: vi.fn(async (): Promise<SessionSummary[]> => [summaryOf('a'), summaryOf('b')])
    };
    hub = new LiveHub({
      sessions,
      createEventBus: () => bus as unknown as DaemonSocket,
      createChat: createChat as never
    });
    hub.start();
  });

  afterEach(() => {
    hub.stop();
    vi.useRealTimers();
  });

  it('starts the bus once', () => {
    expect(bus.started).toBe(true);
    hub.start();
    hub.stop();
    expect(bus.closed).toBe(true);
  });

  it('fans out upserts to two listeners and caches the summary', async () => {
    const a: ServerMessage[] = [];
    const b: ServerMessage[] = [];
    hub.subscribeSessions((m) => a.push(m));
    const offB = hub.subscribeSessions((m) => b.push(m));
    bus.event('session:created', { sessionId: 's1', session: wire('s1') });
    await vi.advanceTimersByTimeAsync(150);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0]).toMatchObject({ t: 'session.upsert', session: { id: 's1', title: 't-s1' } });
    expect(hub.getCachedSummary('s1')?.title).toBe('t-s1');
    offB();
    bus.event('session:updated', { sessionId: 's1', session: wire('s1', { title: 'new' }) });
    await vi.advanceTimersByTimeAsync(150);
    expect(a).toHaveLength(2);
    expect(b).toHaveLength(1);
  });

  it('debounce collapses 3 updates within 150ms into one upsert with the latest data', async () => {
    const got: ServerMessage[] = [];
    hub.subscribeSessions((m) => got.push(m));
    bus.event('session:updated', { sessionId: 's1', session: wire('s1', { title: 'one' }) });
    await vi.advanceTimersByTimeAsync(50);
    bus.event('session:updated', { sessionId: 's1', session: wire('s1', { title: 'two' }) });
    await vi.advanceTimersByTimeAsync(50);
    bus.event('session:updated', { sessionId: 's1', session: wire('s1', { title: 'three' }) });
    await vi.advanceTimersByTimeAsync(100);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ t: 'session.upsert', session: { title: 'three' } });
    expect(sessions.summary).not.toHaveBeenCalled();
  });

  it('falls back to sessions.summary when the frame has no session', async () => {
    const got: ServerMessage[] = [];
    hub.subscribeSessions((m) => got.push(m));
    bus.event('session:updated', { sessionId: 's9' });
    await vi.advanceTimersByTimeAsync(150);
    expect(sessions.summary).toHaveBeenCalledWith('s9');
    expect(got[0]).toMatchObject({ t: 'session.upsert', session: { id: 's9', title: 'fetched' } });
  });

  it('swallows summary errors', async () => {
    sessions.summary.mockRejectedValue(new Error('boom'));
    const got: ServerMessage[] = [];
    hub.subscribeSessions((m) => got.push(m));
    bus.event('session:updated', { sessionId: 's9' });
    await vi.advanceTimersByTimeAsync(150);
    expect(got).toHaveLength(0);
  });

  it('deleted drops cache, publishes removed and cancels a pending upsert', async () => {
    const got: ServerMessage[] = [];
    hub.subscribeSessions((m) => got.push(m));
    bus.event('session:created', { sessionId: 's1', session: wire('s1') });
    await vi.advanceTimersByTimeAsync(150);
    expect(hub.getCachedSummary('s1')).toBeDefined();
    bus.event('session:updated', { sessionId: 's1', session: wire('s1', { title: 'x' }) });
    bus.event('session:deleted', { sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(300);
    expect(hub.getCachedSummary('s1')).toBeUndefined();
    expect(got.map((m) => m.t)).toEqual(['session.upsert', 'session.removed']);
    expect(got[1]).toEqual({ t: 'session.removed', id: 's1' });
  });

  it('status-changed publishes session.status and a StatusTransition with parentId', async () => {
    const got: ServerMessage[] = [];
    const transitions: StatusTransition[] = [];
    hub.subscribeSessions((m) => got.push(m));
    hub.onStatusTransition((t) => transitions.push(t));

    // parentId from data.session
    bus.event('session:status-changed', {
      sessionId: 'child',
      from: 'idle',
      to: 'running',
      session: wire('child', { parentId: 'p1', updatedAt: 1_700_000_005_000 })
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(got).toContainEqual({ t: 'session.status', id: 'child', from: 'idle', to: 'running' });
    expect(transitions).toEqual([
      { sessionId: 'child', parentId: 'p1', from: 'idle', to: 'running', updatedAt: 1_700_000_005_000 }
    ]);

    // from cache
    bus.event('session:created', { sessionId: 'c2', session: wire('c2', { parentId: 'p2' }) });
    await vi.advanceTimersByTimeAsync(150);
    bus.event('session:status-changed', { sessionId: 'c2', from: 'running', to: 'idle' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessions.summary).not.toHaveBeenCalled();
    expect(transitions[1]).toMatchObject({ sessionId: 'c2', parentId: 'p2', from: 'running', to: 'idle' });

    // from sessions.summary, and Date.now() fallback when it fails
    bus.event('session:status-changed', { sessionId: 'c3', from: 'idle', to: 'running' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessions.summary).toHaveBeenCalledWith('c3');
    expect(transitions[2]).toMatchObject({ sessionId: 'c3', parentId: null, updatedAt: 1_700_000_000_000 });

    sessions.summary.mockRejectedValue(new Error('nope'));
    const before = Date.now();
    bus.event('session:status-changed', { sessionId: 'c4', from: 'idle', to: 'errored' });
    await vi.advanceTimersByTimeAsync(0);
    expect(transitions[3]).toMatchObject({ sessionId: 'c4', parentId: null, to: 'errored' });
    expect(transitions[3]!.updatedAt).toBeGreaterThanOrEqual(before);
  });

  it('tabs-updated reaches sessions listeners and that session listeners only', () => {
    const top: ServerMessage[] = [];
    const s1: ServerMessage[] = [];
    const s2: ServerMessage[] = [];
    hub.subscribeSessions((m) => top.push(m));
    hub.subscribeSession('s1', (m) => s1.push(m));
    hub.subscribeSession('s2', (m) => s2.push(m));
    bus.event('session:tabs-updated', { sessionId: 's1' });
    expect(top).toEqual([{ t: 'tabs.changed', id: 's1' }]);
    expect(s1).toEqual([{ t: 'tabs.changed', id: 's1' }]);
    expect(s2).toEqual([]);
  });

  it('session-scoped status and upsert reach the open session view', async () => {
    const s1: ServerMessage[] = [];
    hub.subscribeSession('s1', (m) => s1.push(m));
    bus.event('session:status-changed', { sessionId: 's1', from: 'idle', to: 'running' });
    bus.event('session:updated', { sessionId: 's1', session: wire('s1') });
    await vi.advanceTimersByTimeAsync(150);
    expect(s1.map((m) => m.t)).toEqual(['session.status', 'session.upsert']);
  });

  it('ignores unrelated and malformed frames', async () => {
    const got: ServerMessage[] = [];
    hub.subscribeSessions((m) => got.push(m));
    bus.emit({ op: 'ping' });
    bus.emit('garbage');
    bus.emit(null);
    bus.emit({ op: 'event', name: 'session:turn-row-written', data: { sessionId: 's1' } });
    bus.emit({ op: 'event', name: 'session:updated', data: {} });
    bus.emit({ op: 'event', name: 'other:thing', data: { sessionId: 's1' } });
    await vi.advanceTimersByTimeAsync(500);
    expect(got).toEqual([]);
  });

  it('ref-counts chats: one chat for two subscribers, closes 30s after the last leaves', () => {
    const off1 = hub.subscribeSession('s1', () => undefined);
    const off2 = hub.subscribeSession('s1', () => undefined);
    expect(createChat).toHaveBeenCalledTimes(1);
    const chat = chats.get('s1')!;
    expect(chat.started).toBe(true);

    off1();
    off1(); // idempotent
    vi.advanceTimersByTime(60_000);
    expect(chat.closed).toBe(false);

    off2();
    vi.advanceTimersByTime(29_999);
    expect(chat.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(chat.closed).toBe(true);

    // a fresh subscriber afterwards gets a new chat
    hub.subscribeSession('s1', () => undefined);
    expect(createChat).toHaveBeenCalledTimes(2);
  });

  it('re-subscribing within the linger window reuses the chat', () => {
    const off = hub.subscribeSession('s1', () => undefined);
    off();
    vi.advanceTimersByTime(20_000);
    hub.subscribeSession('s1', () => undefined);
    vi.advanceTimersByTime(60_000);
    expect(createChat).toHaveBeenCalledTimes(1);
    expect(chats.get('s1')!.closed).toBe(false);
  });

  it('maps chat events and turns gaps into resync.needed', () => {
    const got: ServerMessage[] = [];
    hub.subscribeSession('s1', (m) => got.push(m));
    const chat = chats.get('s1')!;
    chat.emitEvent({ runId: 'r1', seq: 3, event: { type: 'message_update' } }); // mapper returns null
    expect(got).toEqual([]);
    chat.emitEvent({ runId: 'r1', seq: 4, event: { type: 'agent_start' } });
    chat.emitEvent({ runId: 'r1', seq: 5, event: { type: 'agent_end' } });
    chat.emitGap();
    expect(got).toEqual([
      { t: 'chat', id: 's1', runId: 'r1', seq: 4, ev: { type: 'run.start' } },
      { t: 'chat', id: 's1', runId: 'r1', seq: 5, ev: { type: 'run.end' } },
      { t: 'resync.needed', id: 's1', reason: 'upstream' }
    ]);
  });

  it('bus re-open refetches list() as upserts and sends resync.needed to active session subscriptions', async () => {
    const top: ServerMessage[] = [];
    const s1: ServerMessage[] = [];
    hub.subscribeSessions((m) => top.push(m));
    hub.subscribeSession('s1', (m) => s1.push(m));
    const lingering = hub.subscribeSession('s2', () => undefined);
    lingering(); // no active subscribers on s2, only lingering

    bus.fireOpen(); // first open: nothing
    await vi.advanceTimersByTimeAsync(0);
    expect(sessions.list).not.toHaveBeenCalled();
    expect(s1).toEqual([]);

    bus.fireOpen(); // reconnect
    await vi.advanceTimersByTimeAsync(0);
    expect(sessions.list).toHaveBeenCalledWith('recent');
    expect(top.map((m) => m.t)).toEqual(['session.upsert', 'session.upsert']);
    expect(s1).toContainEqual({ t: 'resync.needed', id: 's1', reason: 'upstream' });
    expect(s1.filter((m) => m.t === 'resync.needed')).toHaveLength(1);
    expect(hub.getCachedSummary('a')).toBeDefined();
  });

  it('bus re-open removes cached top-level sessions that were deleted while down', async () => {
    const top: ServerMessage[] = [];
    const sGone: ServerMessage[] = [];
    hub.subscribeSessions((m) => top.push(m));
    hub.subscribeSession('gone', (m) => sGone.push(m));
    bus.fireOpen(); // first open
    bus.event('session:created', { sessionId: 'gone', session: wire('gone') });
    bus.event('session:created', { sessionId: 'err', session: wire('err') });
    bus.event('session:created', { sessionId: 'child', session: wire('child', { parentId: 'a' }) });
    await vi.advanceTimersByTimeAsync(200);
    expect(hub.getCachedSummary('gone')).toBeDefined();
    top.length = 0;
    sGone.length = 0;

    sessions.summary.mockImplementation(async (id: string) => {
      if (id === 'gone') throw new NotFoundError();
      throw new Error('boom');
    });
    bus.fireOpen(); // reconnect; list() returns only a and b
    await vi.advanceTimersByTimeAsync(0);

    expect(sessions.summary).toHaveBeenCalledWith('gone');
    expect(sessions.summary).toHaveBeenCalledWith('err');
    expect(sessions.summary).not.toHaveBeenCalledWith('child');
    expect(top).toContainEqual({ t: 'session.removed', id: 'gone' });
    expect(sGone).toContainEqual({ t: 'session.removed', id: 'gone' });
    expect(top).not.toContainEqual({ t: 'session.removed', id: 'err' });
    expect(hub.getCachedSummary('gone')).toBeUndefined();
    expect(hub.getCachedSummary('err')).toBeDefined();
  });

  it('bus re-open also treats a daemon NOT_FOUND as deleted', async () => {
    const top: ServerMessage[] = [];
    hub.subscribeSessions((m) => top.push(m));
    bus.fireOpen();
    bus.event('session:created', { sessionId: 'gone', session: wire('gone') });
    await vi.advanceTimersByTimeAsync(200);
    sessions.summary.mockRejectedValue(new DaemonError('NOT_FOUND', 'missing', 'sessions.get', 404));
    bus.fireOpen();
    await vi.advanceTimersByTimeAsync(0);
    expect(top).toContainEqual({ t: 'session.removed', id: 'gone' });
  });

  it('a session deleted while the re-open list query is in flight is not resurrected', async () => {
    const top: ServerMessage[] = [];
    hub.subscribeSessions((m) => top.push(m));
    bus.fireOpen();
    let releaseList!: (v: SessionSummary[]) => void;
    sessions.list.mockImplementationOnce(() => new Promise<SessionSummary[]>((r) => (releaseList = r)));
    bus.fireOpen(); // reconnect: list() pending
    await vi.advanceTimersByTimeAsync(0);
    bus.event('session:deleted', { sessionId: 'a' }); // deleted after the daemon answered, before we got it
    releaseList([summaryOf('a'), summaryOf('b')]);
    await vi.advanceTimersByTimeAsync(0);
    expect(top).toContainEqual({ t: 'session.removed', id: 'a' });
    expect(top.filter((m) => m.t === 'session.upsert').map((m) => (m as { session: SessionSummary }).session.id)).toEqual(['b']);
    expect(hub.getCachedSummary('a')).toBeUndefined();
  });

  it('survives list() failure on re-open', async () => {
    sessions.list.mockRejectedValue(new Error('down'));
    const s1: ServerMessage[] = [];
    hub.subscribeSession('s1', (m) => s1.push(m));
    bus.fireOpen();
    bus.fireOpen();
    await vi.advanceTimersByTimeAsync(0);
    expect(s1).toEqual([{ t: 'resync.needed', id: 's1', reason: 'upstream' }]);
  });

  it('a throwing listener does not stop delivery to the others', async () => {
    const got: ServerMessage[] = [];
    hub.subscribeSessions(() => {
      throw new Error('bad listener');
    });
    hub.subscribeSessions((m) => got.push(m));
    const sGot: ServerMessage[] = [];
    hub.subscribeSession('s1', () => {
      throw new Error('bad session listener');
    });
    hub.subscribeSession('s1', (m) => sGot.push(m));
    hub.onStatusTransition(() => {
      throw new Error('bad transition cb');
    });
    const transitions: StatusTransition[] = [];
    hub.onStatusTransition((t) => transitions.push(t));

    bus.event('session:updated', { sessionId: 's1', session: wire('s1') });
    bus.event('session:status-changed', { sessionId: 's1', from: 'idle', to: 'running' });
    chats.get('s1')!.emitGap();
    await vi.advanceTimersByTimeAsync(150);
    expect(got.map((m) => m.t)).toEqual(['session.status', 'session.upsert']);
    expect(sGot.map((m) => m.t)).toEqual(['session.status', 'resync.needed', 'session.upsert']);
    expect(transitions).toHaveLength(1);
  });

  it('stop() closes the bus, all chats and pending timers', async () => {
    const got: ServerMessage[] = [];
    hub.subscribeSessions((m) => got.push(m));
    hub.subscribeSession('s1', () => undefined);
    const off = hub.subscribeSession('s2', () => undefined);
    off(); // lingering
    bus.event('session:updated', { sessionId: 's3', session: wire('s3') });
    hub.stop();
    expect(bus.closed).toBe(true);
    expect(chats.get('s1')!.closed).toBe(true);
    expect(chats.get('s2')!.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(got).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('feeds every line of the synthetic event-bus fixture without throwing', async () => {
    const lines = readFileSync(
      new URL('../fixtures/daemon/ws.event-bus.jsonl', import.meta.url),
      'utf8'
    )
      .split('\n')
      .filter((l) => l.trim().length > 0);
    expect(lines.length).toBeGreaterThan(0);
    const got: ServerMessage[] = [];
    const transitions: StatusTransition[] = [];
    hub.subscribeSessions((m) => got.push(m));
    hub.onStatusTransition((t) => transitions.push(t));
    for (const line of lines) {
      expect(() => bus.emit(JSON.parse(line))).not.toThrow();
    }
    await vi.advanceTimersByTimeAsync(500);
    expect(got.some((m) => m.t === 'session.upsert')).toBe(true);
    expect(got.some((m) => m.t === 'session.status')).toBe(true);
    expect(transitions.length).toBeGreaterThan(0);
  });
});
