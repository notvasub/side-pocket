import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { DeviceStore } from '../../src/server/auth/devices.js';
import { DEVICE_COOKIE } from '../../src/server/auth/middleware.js';
import { Revocations } from '../../src/server/auth/revocations.js';
import type { Frame, FrameListener } from '../../src/server/core/frames.js';
import type { HubListener } from '../../src/server/core/liveHub.js';
import { TabAccessError } from '../../src/server/errors.js';
import { createFramesEndpoint, type FramesEndpointDeps } from '../../src/server/http/frames.js';
import { SocketRegistry, type ClosableSocket } from '../../src/server/http/socketRegistry.js';
import type { TabSummary } from '../../src/shared/types.js';

const ORIGIN = 'https://phone.example.ts.net';
const SESSION = 'sess-1';
const GOOD_TARGET = 'tab-good';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await sleep(10);
  }
}

function tab(targetId: string): TabSummary {
  return {
    targetId,
    sessionId: SESSION,
    url: 'https://example.com',
    title: 'Example',
    ownership: 'agent',
    isActive: true,
  };
}

class CapturingRegistry extends SocketRegistry {
  readonly sockets: ClosableSocket[] = [];
  override add(deviceId: string, socket: ClosableSocket): () => void {
    this.sockets.push(socket);
    return super.add(deviceId, socket);
  }
}

describe('/api/frames/:targetId websocket', () => {
  let dir: string;
  let server: Server;
  let port: number;
  let revocations: Revocations;
  let devices: DeviceStore;
  let registry: CapturingRegistry;
  let token: string;
  let deviceId: string;
  let endpoint: ReturnType<typeof createFramesEndpoint>;

  let allowed: Set<string>;
  let requireTabAccess: ReturnType<typeof vi.fn<(s: string, t: string) => Promise<TabSummary>>>;
  let frameListeners: FrameListener[];
  let frameUnsub: ReturnType<typeof vi.fn<() => void>>;
  let frameSubscribe: ReturnType<typeof vi.fn<(a: TabSummary, l: FrameListener) => () => void>>;
  let hubListeners: Set<HubListener>;
  let hubUnsub: ReturnType<typeof vi.fn<() => void>>;
  let clients: WebSocket[];

  async function start(extra: Partial<FramesEndpointDeps> = {}): Promise<void> {
    endpoint = createFramesEndpoint({
      frames: { subscribe: frameSubscribe },
      sessions: { requireTabAccess },
      hub: {
        subscribeSessions: (l) => {
          hubListeners.add(l);
          return () => {
            hubListeners.delete(l);
            hubUnsub();
          };
        },
      },
      devices,
      origins: [ORIGIN],
      registry,
      ...extra,
    });
    server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    server.on('upgrade', (req, socket, head) => endpoint.handleUpgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aside-pocket-frames-'));
    revocations = new Revocations();
    devices = await DeviceStore.open(join(dir, 'devices.json'), { revocations });
    const created = await devices.create('phone');
    token = created.token;
    deviceId = created.device.id;
    registry = new CapturingRegistry();
    registry.attach(revocations);

    allowed = new Set([GOOD_TARGET]);
    requireTabAccess = vi.fn(async (_s: string, targetId: string) => {
      if (!allowed.has(targetId)) throw new TabAccessError();
      return tab(targetId);
    });
    frameListeners = [];
    frameUnsub = vi.fn<() => void>();
    frameSubscribe = vi.fn((_a: TabSummary, l: FrameListener) => {
      frameListeners.push(l);
      return frameUnsub;
    });
    hubListeners = new Set();
    hubUnsub = vi.fn<() => void>();
    clients = [];
  });

  afterEach(async () => {
    for (const c of clients) c.terminate();
    endpoint?.closeAll();
    await new Promise<void>((resolve) => {
      if (!server) return resolve();
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    await rm(dir, { recursive: true, force: true });
  });

  interface Conn {
    ws: WebSocket;
    messages: Array<{ data: string | Buffer; binary: boolean }>;
    closed: Promise<{ code: number; reason: string }>;
  }

  function connect(
    target = GOOD_TARGET,
    opts: { origin?: string | null; cookie?: string | null; query?: string } = {},
  ): { ws: WebSocket; status: Promise<number | 'open'>; conn: Conn } {
    const headers: Record<string, string> = {};
    if (opts.origin !== null) headers.Origin = opts.origin ?? ORIGIN;
    if (opts.cookie !== null) headers.Cookie = opts.cookie ?? `${DEVICE_COOKIE}=${token}`;
    const query = opts.query ?? `?sessionId=${SESSION}`;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/frames/${target}${query}`, { headers });
    clients.push(ws);
    const messages: Conn['messages'] = [];
    ws.on('message', (data, binary) => {
      messages.push({ data: binary ? (data as Buffer) : data.toString(), binary });
    });
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    });
    const status = new Promise<number | 'open'>((resolve) => {
      ws.on('open', () => resolve('open'));
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        res.resume();
      });
      ws.on('error', () => undefined);
    });
    return { ws, status, conn: { ws, messages, closed } };
  }

  const frame = (at = 1): Frame => ({ jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), w: 100, h: 200, at });

  it('rejects a request with no cookie with 401', async () => {
    await start();
    const { status } = connect(GOOD_TARGET, { cookie: null });
    expect(await status).toBe(401);
    expect(requireTabAccess).not.toHaveBeenCalled();
    expect(frameSubscribe).not.toHaveBeenCalled();
  });

  it('rejects an unknown device cookie with 401', async () => {
    await start();
    const { status } = connect(GOOD_TARGET, { cookie: `${DEVICE_COOKIE}=nope` });
    expect(await status).toBe(401);
  });

  it('rejects a bad Origin with 403', async () => {
    await start();
    const { status } = connect(GOOD_TARGET, { origin: 'https://evil.example' });
    expect(await status).toBe(403);
    expect(requireTabAccess).not.toHaveBeenCalled();
    const missing = connect(GOOD_TARGET, { origin: null });
    expect(await missing.status).toBe(403);
    expect(frameSubscribe).not.toHaveBeenCalled();
  });

  it('rejects a missing sessionId or wrong path with 400', async () => {
    await start();
    expect(await connect(GOOD_TARGET, { query: '' }).status).toBe(400);
    expect(await connect(`${GOOD_TARGET}/extra`).status).toBe(400);
    expect(requireTabAccess).not.toHaveBeenCalled();
  });

  it('rejects unrelated and closed tabs with 403 and never subscribes', async () => {
    await start();
    const unrelated = connect('tab-other');
    expect(await unrelated.status).toBe(403);
    // A tab that was closed: the access check itself throws a non-access error.
    requireTabAccess.mockRejectedValueOnce(new Error('tab gone'));
    const closedTab = connect(GOOD_TARGET);
    expect(await closedTab.status).toBe(403);
    expect(requireTabAccess).toHaveBeenCalledTimes(2);
    expect(frameSubscribe).not.toHaveBeenCalled();
    expect(hubListeners.size).toBe(0);
    expect(registry.sockets.length).toBe(0);
  });

  it('does not echo the cookie or headers in rejection responses', async () => {
    await start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/frames/tab-other?sessionId=${SESSION}`, {
      headers: { Origin: ORIGIN, Cookie: `${DEVICE_COOKIE}=${token}` },
    });
    clients.push(ws);
    const body = await new Promise<string>((resolve) => {
      ws.on('error', () => undefined);
      ws.on('unexpected-response', (_req, res) => {
        let text = JSON.stringify(res.headers);
        res.on('data', (d: Buffer) => (text += d.toString()));
        res.on('end', () => resolve(text));
      });
    });
    expect(body).not.toContain(token);
    expect(body).not.toContain(ORIGIN);
  });

  it('streams meta then binary JPEG in order for an allowed tab', async () => {
    await start();
    const { status, conn } = connect();
    expect(await status).toBe('open');
    await waitFor(() => frameListeners.length === 1);
    expect(requireTabAccess).toHaveBeenCalledWith(SESSION, GOOD_TARGET);
    expect(frameSubscribe.mock.calls[0]?.[0].targetId).toBe(GOOD_TARGET);
    expect(registry.count(deviceId)).toBe(1);

    const l = frameListeners[0] as FrameListener;
    l.onFrame(frame(11));
    l.onFrame(frame(12));
    await waitFor(() => conn.messages.length === 4);

    const [m1, b1, m2, b2] = conn.messages;
    expect(m1?.binary).toBe(false);
    expect(JSON.parse(m1?.data as string)).toEqual({ t: 'meta', w: 100, h: 200, at: 11 });
    expect(b1?.binary).toBe(true);
    expect([...(b1?.data as Buffer)]).toEqual([0xff, 0xd8, 0xff, 0xd9]);
    expect(JSON.parse(m2?.data as string)).toMatchObject({ t: 'meta', at: 12 });
    expect(b2?.binary).toBe(true);
  });

  it('canAccept is false when bufferedAmount is large', async () => {
    await start({ maxBufferedBytes: 1000 });
    const { status } = connect();
    expect(await status).toBe('open');
    await waitFor(() => frameListeners.length === 1);
    const l = frameListeners[0] as FrameListener;
    const serverWs = registry.sockets[0] as unknown as WebSocket;

    expect(l.canAccept?.()).toBe(true);
    Object.defineProperty(serverWs, 'bufferedAmount', { value: 1001, configurable: true });
    expect(l.canAccept?.()).toBe(false);
    Object.defineProperty(serverWs, 'bufferedAmount', { value: 1000, configurable: true });
    expect(l.canAccept?.()).toBe(true);
  });

  it('forwards a frames error and closes 1011', async () => {
    await start();
    const { status, conn } = connect();
    expect(await status).toBe('open');
    await waitFor(() => frameListeners.length === 1);
    (frameListeners[0] as FrameListener).onError({ code: 'capture_failed', message: 'Could not capture the tab' });
    const closed = await conn.closed;
    expect(closed.code).toBe(1011);
    expect(JSON.parse(conn.messages[0]?.data as string)).toEqual({
      t: 'error',
      code: 'capture_failed',
      message: 'Could not capture the tab',
    });
    await waitFor(() => frameUnsub.mock.calls.length === 1);
  });

  it('tabs.changed with now-denied access sends binding_lost and closes 4403', async () => {
    await start({ recheckMs: 60_000 });
    const { status, conn } = connect();
    expect(await status).toBe('open');
    await waitFor(() => hubListeners.size === 1);

    // Unrelated session event and still-allowed access: stays open.
    for (const l of hubListeners) l({ t: 'tabs.changed', id: 'other-session' });
    for (const l of hubListeners) l({ t: 'tabs.changed', id: SESSION });
    await sleep(50);
    expect(conn.ws.readyState).toBe(WebSocket.OPEN);

    allowed.delete(GOOD_TARGET);
    for (const l of hubListeners) l({ t: 'tabs.changed', id: SESSION });
    const closed = await conn.closed;
    expect(closed.code).toBe(4403);
    expect(JSON.parse(conn.messages[0]?.data as string)).toMatchObject({ t: 'error', code: 'binding_lost' });
    expect(frameUnsub).toHaveBeenCalledTimes(1);
    expect(hubUnsub).toHaveBeenCalledTimes(1);
    expect(registry.count(deviceId)).toBe(0);
  });

  it('periodic recheck closes with 4403 once access is denied', async () => {
    await start({ recheckMs: 50 });
    const { status, conn } = connect();
    expect(await status).toBe('open');
    await waitFor(() => requireTabAccess.mock.calls.length >= 2);
    expect(conn.ws.readyState).toBe(WebSocket.OPEN);

    allowed.delete(GOOD_TARGET);
    const closed = await conn.closed;
    expect(closed.code).toBe(4403);
    expect(JSON.parse(conn.messages[0]?.data as string)).toMatchObject({ code: 'binding_lost' });
    expect(frameUnsub).toHaveBeenCalledTimes(1);
  });

  it('Revocations.revoke force-closes the socket with 4401', async () => {
    await start();
    const { status, conn } = connect();
    expect(await status).toBe('open');
    await waitFor(() => registry.count(deviceId) === 1);
    revocations.revoke(deviceId);
    const closed = await conn.closed;
    expect(closed.code).toBe(4401);
    await waitFor(() => frameUnsub.mock.calls.length === 1);
    expect(hubUnsub).toHaveBeenCalledTimes(1);
  });

  it('a device revoked while the tab check is pending never gets a stream', async () => {
    await start();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    requireTabAccess.mockImplementationOnce(async (_s: string, targetId: string) => {
      await gate;
      return tab(targetId);
    });
    const { status } = connect();
    await waitFor(() => requireTabAccess.mock.calls.length === 1);
    await devices.revoke(deviceId);
    release();
    expect(await status).toBe(401);
    expect(frameSubscribe).not.toHaveBeenCalled();
    expect(registry.count(deviceId)).toBe(0);
  });

  it('closing the client unsubscribes from Frames, the hub and the registry', async () => {
    await start({ recheckMs: 50 });
    const { status, conn } = connect();
    expect(await status).toBe('open');
    await waitFor(() => frameListeners.length === 1 && hubListeners.size === 1);

    conn.ws.close(1000);
    await conn.closed;
    await waitFor(() => frameUnsub.mock.calls.length === 1);
    expect(hubUnsub).toHaveBeenCalledTimes(1);
    expect(hubListeners.size).toBe(0);
    expect(registry.count(deviceId)).toBe(0);

    // Timer is cleared: no further access checks after close.
    const calls = requireTabAccess.mock.calls.length;
    await sleep(150);
    expect(requireTabAccess.mock.calls.length).toBe(calls);
  });

  it('closeAll closes open sockets with 1001', async () => {
    await start();
    const { status, conn } = connect();
    expect(await status).toBe('open');
    await waitFor(() => frameListeners.length === 1);
    endpoint.closeAll();
    const closed = await conn.closed;
    expect(closed.code).toBe(1001);
    await waitFor(() => frameUnsub.mock.calls.length === 1);
  });
});
