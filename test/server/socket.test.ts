import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonSocket } from '../../src/server/daemon/socket.js';
import { FakeDaemon } from '../support/fakeDaemon.js';

const PATH = '/ws/event-bus';

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('DaemonSocket', () => {
  let fake: FakeDaemon;
  let sock: DaemonSocket | undefined;
  let invalidate: ReturnType<typeof vi.fn<() => void>>;

  const makeTokens = () => ({
    authHeader: async () => 'AsideDaemonSessionToken ' + fake.token,
    wsProtocol: async () => 'aside.daemon.auth.' + fake.token,
    invalidate,
    redact: (s: string) => s
  });

  beforeEach(async () => {
    fake = await FakeDaemon.start();
    invalidate = vi.fn<() => void>();
  });

  afterEach(async () => {
    sock?.close();
    sock = undefined;
    await fake.close();
  });

  const make = (extra: Partial<ConstructorParameters<typeof DaemonSocket>[0]> = {}) =>
    new DaemonSocket({
      baseUrl: fake.url,
      path: PATH,
      tokens: makeTokens(),
      minBackoffMs: 20,
      maxBackoffMs: 80,
      ...extra
    });

  it('connects with the token subprotocol and the query', async () => {
    sock = make({ query: () => ({ accountId: '0', pattern: 'session:*', skip: undefined }) });
    const opened = vi.fn();
    sock.onOpen(opened);
    sock.start();
    await waitFor(() => sock!.isOpen);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(fake.connections).toHaveLength(1);
    const conn = fake.connections[0]!;
    expect(conn.path).toBe(PATH);
    expect(conn.protocol).toBe('aside.daemon.auth.' + fake.token);
    expect(conn.query.get('accountId')).toBe('0');
    expect(conn.query.get('pattern')).toBe('session:*');
    expect(conn.query.has('skip')).toBe(false);
  });

  it('delivers pushed frames (pings included) and sends JSON', async () => {
    sock = make();
    const got: unknown[] = [];
    sock.onMessage((m) => got.push(m));
    sock.start();
    await waitFor(() => sock!.isOpen);
    fake.ping(PATH);
    fake.push(PATH, { op: 'event', name: 'session:updated', data: { sessionId: 's1' } });
    await waitFor(() => got.length === 2);
    expect(got[0]).toEqual({ op: 'ping' });
    expect(got[1]).toEqual({ op: 'event', name: 'session:updated', data: { sessionId: 's1' } });

    expect(sock.send({ op: 'hello' })).toBe(true);
    await waitFor(() => fake.connections[0]!.received.length === 1);
    expect(fake.connections[0]!.received[0]).toEqual({ op: 'hello' });
  });

  it('send returns false when not open', () => {
    sock = make();
    expect(sock.send({ a: 1 })).toBe(false);
    expect(sock.isOpen).toBe(false);
  });

  it('reconnects after the connection drops and re-evaluates query()', async () => {
    let n = 0;
    sock = make({ query: () => ({ n: String(++n) }) });
    const closes: Array<{ willReconnect: boolean }> = [];
    sock.onClose((i) => closes.push(i));
    sock.start();
    await waitFor(() => sock!.isOpen);
    fake.dropSockets();
    await waitFor(() => fake.connections.length === 2 && sock!.isOpen);
    expect(fake.connections[0]!.query.get('n')).toBe('1');
    expect(fake.connections[1]!.query.get('n')).toBe('2');
    expect(closes[0]?.willReconnect).toBe(true);
  });

  it('invalidates the token on auth rejection and the next attempt succeeds', async () => {
    fake.rejectWsAuth(1);
    sock = make();
    sock.start();
    await waitFor(() => sock!.isOpen);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(fake.connections).toHaveLength(1);
  });

  it('invalidates the token on close code 1008', async () => {
    sock = make();
    sock.start();
    await waitFor(() => sock!.isOpen);
    fake.closeSockets(PATH, 1008, 'policy');
    await waitFor(() => invalidate.mock.calls.length === 1);
    await waitFor(() => fake.connections.length === 2 && sock!.isOpen);
  });

  it('forces a reconnect when no frame arrives within livenessMs', async () => {
    sock = make({ livenessMs: 300 });
    const closes: Array<{ willReconnect: boolean }> = [];
    sock.onClose((i) => closes.push(i));
    sock.start();
    await waitFor(() => sock!.isOpen);
    await waitFor(() => fake.connections.length >= 2, 3000);
    expect(closes.length).toBeGreaterThanOrEqual(1);
    expect(closes[0]!.willReconnect).toBe(true);
  });

  it('pings keep the connection alive', async () => {
    sock = make({ livenessMs: 300 });
    sock.start();
    await waitFor(() => sock!.isOpen);
    for (let i = 0; i < 8; i++) {
      fake.ping(PATH);
      await sleep(100);
    }
    expect(fake.connections).toHaveLength(1);
    expect(sock.isOpen).toBe(true);
  });

  it('close() stops reconnecting and reports willReconnect false', async () => {
    sock = make();
    const closes: Array<{ code: number; willReconnect: boolean }> = [];
    sock.onClose((i) => closes.push(i));
    sock.start();
    await waitFor(() => sock!.isOpen);
    sock.close();
    expect(sock.isOpen).toBe(false);
    await sleep(250);
    expect(fake.connections).toHaveLength(1);
    expect(closes).toHaveLength(1);
    expect(closes[0]!.willReconnect).toBe(false);
    expect(closes[0]!.code).toBe(1000);
  });

  it('close() while backing off cancels the retry', async () => {
    fake.rejectWsAuth(1);
    sock = make({ minBackoffMs: 200, maxBackoffMs: 200 });
    sock.start();
    await waitFor(() => invalidate.mock.calls.length === 1);
    sock.close();
    await sleep(400);
    expect(fake.connections).toHaveLength(0);
  });
});
