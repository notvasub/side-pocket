import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { DeviceStore } from '../../src/server/auth/devices.js';
import { Revocations } from '../../src/server/auth/revocations.js';
import type { GrabChange } from '../../src/server/core/control.js';
import { ViewingTracker } from '../../src/server/core/viewing.js';
import { createLiveEndpoint, type LiveEndpoint, type LiveEndpointDeps } from '../../src/server/http/live.js';
import { SocketRegistry } from '../../src/server/http/socketRegistry.js';
import { parseServerMessage, type ServerMessage } from '../../src/shared/live.js';
import type { SessionSummary } from '../../src/shared/types.js';

const ORIGIN = 'https://pocket.example.test';

function summary(id: string, title = `Session ${id}`): SessionSummary {
  return {
    id,
    parentId: null,
    title,
    status: 'idle',
    modelLabel: null,
    createdAt: 1,
    updatedAt: 2,
    unread: false,
    subagentCount: 0,
    archived: false
  };
}

function chatMsg(id: string, seq: number, delta: string): ServerMessage {
  return { t: 'chat', id, runId: 'run-1', seq, ev: { type: 'text.delta', contentIndex: 0, delta } };
}

type Listener = (msg: ServerMessage) => void;

/** Mirrors LiveHub delivery: session-scoped messages reach sessions-level and that session's listeners. */
class StubHub {
  sessionsListeners = new Set<Listener>();
  sessionListeners = new Map<string, Set<Listener>>();
  cache = new Map<string, SessionSummary>();

  subscribeSessions = (listener: Listener): (() => void) => {
    this.sessionsListeners.add(listener);
    return () => {
      this.sessionsListeners.delete(listener);
    };
  };

  subscribeSession = (id: string, listener: Listener): (() => void) => {
    let set = this.sessionListeners.get(id);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(id, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  };

  getCachedSummary = (id: string): SessionSummary | undefined => this.cache.get(id);

  publishSession(id: string, msg: ServerMessage): void {
    for (const l of [...(this.sessionListeners.get(id) ?? [])]) l(msg);
  }

  publishBoth(id: string, msg: ServerMessage): void {
    for (const l of [...this.sessionsListeners]) l(msg);
    this.publishSession(id, msg);
  }

  listenerCount(): number {
    let n = this.sessionsListeners.size;
    for (const set of this.sessionListeners.values()) n += set.size;
    return n;
  }
}

class TestClient {
  readonly ws: WebSocket;
  readonly messages: ServerMessage[] = [];
  closeCode: number | undefined;
  closed: Promise<number>;

  constructor(url: string, headers: Record<string, string>, opts: { autoPong?: boolean } = {}) {
    this.ws = new WebSocket(url, opts.autoPong === undefined ? { headers } : { headers, autoPong: opts.autoPong });
    this.ws.on('message', (data) => {
      const msg = parseServerMessage(data.toString());
      if (msg) this.messages.push(msg);
    });
    this.closed = new Promise((resolve) => {
      this.ws.on('close', (code) => {
        this.closeCode = code;
        resolve(code);
      });
    });
    this.ws.on('error', () => undefined);
  }

  opened(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === WebSocket.OPEN) return resolve();
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
    });
  }

  send(msg: unknown): void {
    this.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }

  /** Round-trip: server processes messages in order, so the error reply proves earlier ones ran. */
  async sync(): Promise<void> {
    const before = this.messages.filter((m) => m.t === 'error' && m.code === 'bad_message').length;
    this.send('not json');
    await vi.waitFor(() => {
      const n = this.messages.filter((m) => m.t === 'error' && m.code === 'bad_message').length;
      expect(n).toBeGreaterThan(before);
    });
  }

  ofType<T extends ServerMessage['t']>(t: T): Array<Extract<ServerMessage, { t: T }>> {
    return this.messages.filter((m): m is Extract<ServerMessage, { t: T }> => m.t === t);
  }
}

describe('/api/live endpoint', () => {
  let dir: string;
  let server: Server;
  let url: string;
  let hub: StubHub;
  let revocations: Revocations;
  let devices: DeviceStore;
  let registry: SocketRegistry;
  let viewing: ViewingTracker;
  let releaseDevice: ReturnType<typeof vi.fn<(deviceId: string) => void>>;
  let summaryFn: ReturnType<typeof vi.fn<(id: string) => Promise<SessionSummary>>>;
  let endpoint: LiveEndpoint;
  let deviceA: { id: string; token: string };
  let deviceB: { id: string; token: string };
  const clients: TestClient[] = [];

  async function start(overrides: Partial<LiveEndpointDeps> = {}): Promise<void> {
    endpoint = createLiveEndpoint({
      hub,
      sessions: { summary: summaryFn },
      devices,
      origins: [ORIGIN],
      registry,
      viewing,
      control: { releaseDevice },
      serverVersion: '9.9.9-test',
      ...overrides
    });
    server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    server.on('upgrade', (req, socket, head) => endpoint.handleUpgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/live`;
  }

  function connect(
    device: { token: string } | null = deviceA,
    opts: { origin?: string | null; autoPong?: boolean } = {}
  ): TestClient {
    const headers: Record<string, string> = {};
    if (opts.origin !== null) headers.Origin = opts.origin ?? ORIGIN;
    if (device) headers.Cookie = `ap_dev=${device.token}`;
    const c = new TestClient(url, headers, { autoPong: opts.autoPong });
    clients.push(c);
    return c;
  }

  async function connectOk(device: { token: string } = deviceA): Promise<TestClient> {
    const c = connect(device);
    await c.opened();
    await vi.waitFor(() => expect(c.ofType('hello')).toHaveLength(1));
    return c;
  }

  function rejectedStatus(c: TestClient): Promise<number> {
    return new Promise((resolve, reject) => {
      c.ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        res.resume();
      });
      c.ws.once('open', () => reject(new Error('unexpectedly opened')));
    });
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ap-live-'));
    revocations = new Revocations();
    devices = await DeviceStore.open(join(dir, 'devices.json'), { revocations });
    const a = await devices.create('phone-a');
    const b = await devices.create('phone-b');
    deviceA = { id: a.device.id, token: a.token };
    deviceB = { id: b.device.id, token: b.token };
    registry = new SocketRegistry();
    registry.attach(revocations);
    viewing = new ViewingTracker();
    hub = new StubHub();
    releaseDevice = vi.fn<(deviceId: string) => void>();
    summaryFn = vi.fn<(id: string) => Promise<SessionSummary>>(async (id) => summary(id));
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.ws.terminate();
    endpoint?.closeAll();
    await new Promise<void>((resolve) => {
      if (!server?.listening) return resolve();
      server.closeAllConnections();
      server.close(() => resolve());
    });
    await rm(dir, { recursive: true, force: true });
  });

  it('rejects a wrong Origin with 403', async () => {
    await start();
    const c = connect(deviceA, { origin: 'https://evil.example.test' });
    expect(await rejectedStatus(c)).toBe(403);
  });

  it('rejects a missing Origin with 403', async () => {
    await start();
    const c = connect(deviceA, { origin: null });
    expect(await rejectedStatus(c)).toBe(403);
  });

  it('rejects a missing cookie with 401', async () => {
    await start();
    const c = connect(null);
    expect(await rejectedStatus(c)).toBe(401);
  });

  it('rejects an unknown device token with 401', async () => {
    await start();
    const c = connect({ token: 'not-a-real-token' });
    expect(await rejectedStatus(c)).toBe(401);
  });

  it('sends hello with the server version on connect', async () => {
    await start();
    const c = await connectOk();
    expect(c.ofType('hello')[0]).toEqual({ t: 'hello', serverVersion: '9.9.9-test' });
    expect(registry.count(deviceA.id)).toBe(1);
  });

  it('answers an invalid message with a bad_message error and keeps the socket open', async () => {
    await start();
    const c = await connectOk();
    c.send('{"t":"nope"}');
    await vi.waitFor(() => expect(c.ofType('error')).toHaveLength(1));
    expect(c.ofType('error')[0].code).toBe('bad_message');
    c.send({ t: 'sub', topic: 'session' }); // session topic requires an id
    await vi.waitFor(() => expect(c.ofType('error')).toHaveLength(2));
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('sub sessions receives upserts, status, tabs and removals; unsub stops them', async () => {
    await start();
    const c = await connectOk();
    c.send({ t: 'sub', topic: 'sessions' });
    c.send({ t: 'sub', topic: 'sessions' }); // idempotent
    await c.sync();
    expect(hub.sessionsListeners.size).toBe(1);

    hub.publishBoth('s1', { t: 'session.upsert', session: summary('s1') });
    hub.publishBoth('s2', { t: 'session.status', id: 's2', from: 'idle', to: 'running' });
    hub.publishBoth('s1', { t: 'tabs.changed', id: 's1' });
    hub.publishBoth('s2', { t: 'session.removed', id: 's2' });
    await vi.waitFor(() => expect(c.messages.filter((m) => m.t !== 'error')).toHaveLength(5)); // hello + 4
    expect(c.ofType('session.upsert')).toHaveLength(1);
    expect(c.ofType('session.status')[0]).toEqual({ t: 'session.status', id: 's2', from: 'idle', to: 'running' });
    expect(c.ofType('tabs.changed')).toHaveLength(1);
    expect(c.ofType('session.removed')).toHaveLength(1);

    c.send({ t: 'unsub', topic: 'sessions' });
    await c.sync();
    expect(hub.sessionsListeners.size).toBe(0);
    hub.publishBoth('s1', { t: 'session.upsert', session: summary('s1', 'later') });
    await c.sync();
    expect(c.ofType('session.upsert')).toHaveLength(1);
  });

  it('sub session receives chat for that id only; unsub stops it', async () => {
    await start();
    const c = await connectOk();
    c.send({ t: 'sub', topic: 'session', id: 's1' });
    c.send({ t: 'sub', topic: 'session', id: 's1' }); // idempotent
    await c.sync();
    expect(hub.sessionListeners.get('s1')?.size).toBe(1);

    hub.publishSession('s1', chatMsg('s1', 1, 'hello'));
    hub.publishSession('s2', chatMsg('s2', 1, 'other session'));
    hub.publishBoth('s1', { t: 'session.status', id: 's1', from: 'idle', to: 'running' });
    await vi.waitFor(() => expect(c.ofType('chat')).toHaveLength(1));
    await vi.waitFor(() => expect(c.ofType('session.status')).toHaveLength(1));
    expect(c.ofType('chat')[0].id).toBe('s1');

    c.send({ t: 'unsub', topic: 'session', id: 's1' });
    await c.sync();
    expect(hub.sessionListeners.get('s1')?.size).toBe(0);
    hub.publishSession('s1', chatMsg('s1', 2, 'after unsub'));
    await c.sync();
    expect(c.ofType('chat')).toHaveLength(1);
  });

  it('does not deliver a message twice when subscribed to both sessions and that session', async () => {
    await start();
    const c = await connectOk();
    c.send({ t: 'sub', topic: 'sessions' });
    c.send({ t: 'sub', topic: 'session', id: 's1' });
    await c.sync();

    hub.publishBoth('s1', { t: 'session.status', id: 's1', from: 'idle', to: 'running' });
    hub.publishBoth('s1', { t: 'session.upsert', session: summary('s1') });
    hub.publishBoth('s1', { t: 'tabs.changed', id: 's1' });
    hub.publishSession('s1', chatMsg('s1', 1, 'once'));
    await c.sync();
    expect(c.ofType('session.status')).toHaveLength(1);
    expect(c.ofType('session.upsert')).toHaveLength(1);
    expect(c.ofType('tabs.changed')).toHaveLength(1);
    expect(c.ofType('chat')).toHaveLength(1);
  });

  it('backpressure: oversized chat burst yields exactly one resync.needed and no silent gap; reliable messages still arrive', async () => {
    await start({ maxQueueBytes: 600 });
    const c = await connectOk();
    c.send({ t: 'sub', topic: 'session', id: 's1' });
    await c.sync();

    const big = 'x'.repeat(2000);
    for (let seq = 1; seq <= 20; seq++) hub.publishSession('s1', chatMsg('s1', seq, big));
    hub.publishBoth('s1', { t: 'session.status', id: 's1', from: 'idle', to: 'running' });
    await c.sync();

    expect(c.ofType('chat')).toHaveLength(0);
    const resyncs = c.ofType('resync.needed');
    expect(resyncs).toEqual([{ t: 'resync.needed', id: 's1', reason: 'backpressure' }]);
    expect(c.ofType('session.status')).toHaveLength(1);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);

    // Once drained, the gap mark clears and small chat flows again.
    await vi.waitFor(() => {
      hub.publishSession('s1', chatMsg('s1', 99, 'ok'));
      expect(c.ofType('chat').length).toBeGreaterThan(0);
    });
    expect(c.ofType('chat')[0].seq).toBe(99);
  });

  it('chat for one gapped session does not affect another session', async () => {
    await start({ maxQueueBytes: 600 });
    const c = await connectOk();
    c.send({ t: 'sub', topic: 'session', id: 's1' });
    c.send({ t: 'sub', topic: 'session', id: 's2' });
    await c.sync();

    hub.publishSession('s1', chatMsg('s1', 1, 'x'.repeat(2000)));
    hub.publishSession('s2', chatMsg('s2', 1, 'small'));
    await c.sync();
    expect(c.ofType('resync.needed')).toEqual([{ t: 'resync.needed', id: 's1', reason: 'backpressure' }]);
    expect(c.ofType('chat').map((m) => m.id)).toEqual(['s2']);
  });

  it('resync {id} sends the cached upsert then resync.needed reason client', async () => {
    await start();
    hub.cache.set('s1', summary('s1', 'cached'));
    const c = await connectOk();
    c.send({ t: 'resync', id: 's1' });
    await vi.waitFor(() => expect(c.ofType('resync.needed')).toHaveLength(1));
    expect(summaryFn).not.toHaveBeenCalled();
    const [, upsert, resync] = c.messages;
    expect(upsert).toMatchObject({ t: 'session.upsert', session: { id: 's1', title: 'cached' } });
    expect(resync).toEqual({ t: 'resync.needed', id: 's1', reason: 'client' });
  });

  it('resync {id} falls back to sessions.summary when not cached', async () => {
    await start();
    const c = await connectOk();
    c.send({ t: 'resync', id: 's7' });
    await vi.waitFor(() => expect(c.ofType('resync.needed')).toHaveLength(1));
    expect(summaryFn).toHaveBeenCalledWith('s7');
    expect(c.ofType('session.upsert')[0].session.id).toBe('s7');
  });

  it('resync {id} with a summary error sends a not_found error instead', async () => {
    await start();
    summaryFn.mockRejectedValue(new Error('gone'));
    const c = await connectOk();
    c.send({ t: 'resync', id: 'missing' });
    await vi.waitFor(() => expect(c.ofType('error')).toHaveLength(1));
    expect(c.ofType('error')[0].code).toBe('not_found');
    expect(c.ofType('session.upsert')).toHaveLength(0);
    expect(c.ofType('resync.needed')).toHaveLength(0);
  });

  it('resync without an id is ignored', async () => {
    await start();
    const c = await connectOk();
    c.send({ t: 'resync' });
    await c.sync();
    expect(summaryFn).not.toHaveBeenCalled();
    expect(c.messages.filter((m) => m.t !== 'hello' && !(m.t === 'error' && m.code === 'bad_message'))).toEqual([]);
  });

  it('records viewing state and clears it on close', async () => {
    await start();
    const c = await connectOk();
    c.send({ t: 'viewing', id: 's1' });
    await c.sync();
    expect(viewing.isViewing(deviceA.id, 's1')).toBe(true);
    expect(viewing.viewers('s1')).toEqual([deviceA.id]);

    c.send({ t: 'viewing', id: null });
    await c.sync();
    expect(viewing.isViewing(deviceA.id, 's1')).toBe(false);

    c.send({ t: 'viewing', id: 's2' });
    await c.sync();
    expect(viewing.isViewing(deviceA.id, 's2')).toBe(true);
    c.ws.close();
    await c.closed;
    await vi.waitFor(() => expect(viewing.isViewing(deviceA.id, 's2')).toBe(false));
  });

  it('unsubscribes from the hub and unregisters the socket on close', async () => {
    await start();
    const c = await connectOk();
    c.send({ t: 'sub', topic: 'sessions' });
    c.send({ t: 'sub', topic: 'session', id: 's1' });
    await c.sync();
    expect(hub.listenerCount()).toBe(2);
    c.ws.close();
    await c.closed;
    await vi.waitFor(() => expect(hub.listenerCount()).toBe(0));
    expect(registry.count(deviceA.id)).toBe(0);
  });

  it('Revocations.revoke force-closes the socket with 4401', async () => {
    await start();
    const c = await connectOk();
    const other = await connectOk(deviceB);
    revocations.revoke(deviceA.id);
    expect(await c.closed).toBe(4401);
    expect(other.ws.readyState).toBe(WebSocket.OPEN);
    await vi.waitFor(() => expect(releaseDevice).toHaveBeenCalledWith(deviceA.id));
  });

  it('calls control.releaseDevice only when the last live socket of a device closes', async () => {
    await start();
    const first = await connectOk();
    const second = await connectOk();
    const otherDevice = await connectOk(deviceB);

    first.ws.close();
    await first.closed;
    await vi.waitFor(() => expect(registry.count(deviceA.id)).toBe(1));
    expect(releaseDevice).not.toHaveBeenCalled();

    second.ws.close();
    await second.closed;
    await vi.waitFor(() => expect(releaseDevice).toHaveBeenCalledTimes(1));
    expect(releaseDevice).toHaveBeenCalledWith(deviceA.id);
    expect(otherDevice.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('broadcastGrab sets heldByThisDevice per device and respects subscriptions', async () => {
    await start();
    const holder = await connectOk(deviceA);
    const watcher = await connectOk(deviceB);
    const direct = await connectOk(deviceB);
    const unrelated = await connectOk(deviceB);
    holder.send({ t: 'sub', topic: 'sessions' });
    watcher.send({ t: 'sub', topic: 'sessions' });
    direct.send({ t: 'sub', topic: 'session', id: 's1' });
    unrelated.send({ t: 'sub', topic: 'session', id: 'other' });
    await Promise.all([holder.sync(), watcher.sync(), direct.sync(), unrelated.sync()]);

    const change: GrabChange = { sessionId: 's1', targetId: 't-1', deviceId: deviceA.id, previous: null, reason: 'grab' };
    endpoint.broadcastGrab(change);
    await vi.waitFor(() => expect(holder.ofType('grab.changed')).toHaveLength(1));
    await vi.waitFor(() => expect(watcher.ofType('grab.changed')).toHaveLength(1));
    await vi.waitFor(() => expect(direct.ofType('grab.changed')).toHaveLength(1));
    expect(holder.ofType('grab.changed')[0]).toEqual({
      t: 'grab.changed',
      id: 's1',
      targetId: 't-1',
      heldByThisDevice: true
    });
    expect(watcher.ofType('grab.changed')[0].heldByThisDevice).toBe(false);
    expect(direct.ofType('grab.changed')[0].heldByThisDevice).toBe(false);
    await unrelated.sync();
    expect(unrelated.ofType('grab.changed')).toHaveLength(0);

    // Released grab: no holder device.
    endpoint.broadcastGrab({ sessionId: 's1', targetId: 't-1', deviceId: null, previous: deviceA.id, reason: 'release' });
    await vi.waitFor(() => expect(holder.ofType('grab.changed')).toHaveLength(2));
    expect(holder.ofType('grab.changed')[1].heldByThisDevice).toBe(false);
  });

  it('terminates a client that stops answering pings', async () => {
    await start({ pingMs: 40 });
    const c = connect(deviceA, { autoPong: false });
    await c.opened();
    expect(await c.closed).toBe(1006);
    await vi.waitFor(() => expect(registry.count(deviceA.id)).toBe(0));
  });

  it('keeps a client that answers pings connected', async () => {
    await start({ pingMs: 40 });
    const c = await connectOk();
    await new Promise((r) => setTimeout(r, 250));
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('closeAll closes every socket with 1001', async () => {
    await start();
    const a = await connectOk(deviceA);
    const b = await connectOk(deviceB);
    endpoint.closeAll();
    expect(await a.closed).toBe(1001);
    expect(await b.closed).toBe(1001);
  });
});
