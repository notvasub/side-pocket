import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { FakeDaemon, TrpcError, type FakeDaemonOptions } from './fakeDaemon.js';

const fixturesDir = fileURLToPath(new URL('../fixtures/daemon/', import.meta.url));
const fakeCliPath = fileURLToPath(new URL('./fakeAsideCli.mjs', import.meta.url));

const started: FakeDaemon[] = [];
const children: ChildProcess[] = [];
const tempDirs: string[] = [];

async function startDaemon(opts?: FakeDaemonOptions): Promise<FakeDaemon> {
  const d = await FakeDaemon.start(opts);
  started.push(d);
  return d;
}

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'aside-pocket-fake-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (children.length) {
    const child = children.pop()!;
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  while (started.length) {
    await started.pop()!.close();
  }
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function authHeaders(d: FakeDaemon): Record<string, string> {
  return { authorization: `AsideDaemonSessionToken ${d.token}` };
}

async function getChallenge(d: FakeDaemon): Promise<{ challenge: string; challengeId: string }> {
  const res = await fetch(`${d.url}/auth/daemon/challenge?clientKind=cli`);
  expect(res.status).toBe(200);
  return (await res.json()) as { challenge: string; challengeId: string };
}

async function postSession(d: FakeDaemon, challengeId: string, signedChallenge: string): Promise<Response> {
  return fetch(`${d.url}/auth/daemon/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challengeId, signedChallenge })
  });
}

async function mint(d: FakeDaemon, signedChallenge = 'test-signature'): Promise<Response> {
  const { challengeId } = await getChallenge(d);
  return postSession(d, challengeId, signedChallenge);
}

async function trpcGet(d: FakeDaemon, procedure: string, input?: unknown, headers?: Record<string, string>): Promise<Response> {
  const query = input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`;
  return fetch(`${d.url}/trpc/${procedure}${query}`, { headers: headers ?? authHeaders(d) });
}

async function trpcPost(
  d: FakeDaemon,
  procedure: string,
  input?: unknown,
  headers?: Record<string, string>
): Promise<Response> {
  const init: RequestInit = { method: 'POST', headers: headers ?? authHeaders(d) };
  if (input !== undefined) {
    init.headers = { ...(headers ?? authHeaders(d)), 'content-type': 'application/json' };
    init.body = JSON.stringify(input);
  }
  return fetch(`${d.url}/trpc/${procedure}`, init);
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 4000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface WsClient {
  ws: WebSocket;
  next: (timeoutMs?: number) => Promise<any>;
  pending: () => number;
  close: () => void;
}

function makeWsClient(url: string, protocols?: string | string[], headers?: Record<string, string>): WsClient {
  const options = headers ? { headers } : undefined;
  const ws = protocols !== undefined ? new WebSocket(url, protocols, options) : new WebSocket(url, options ?? {});
  const queue: unknown[] = [];
  const waiters: Array<(msg: unknown) => void> = [];
  ws.on('message', (data) => {
    const parsed: unknown = JSON.parse(data.toString());
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else queue.push(parsed);
  });
  ws.on('error', () => {});
  return {
    ws,
    next(timeoutMs = 3000) {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(onMsg);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error('Timed out waiting for WS message'));
        }, timeoutMs);
        const onMsg = (msg: unknown) => {
          clearTimeout(timer);
          resolve(msg);
        };
        waiters.push(onMsg);
      });
    },
    pending() {
      return queue.length;
    },
    close() {
      ws.close();
    }
  };
}

async function connectWs(
  d: FakeDaemon,
  pathAndQuery: string,
  opts: { auth?: 'protocol' | 'header' | 'none'; extraProtocols?: string[]; headers?: Record<string, string> } = {}
): Promise<WsClient> {
  const auth = opts.auth ?? 'protocol';
  const protocols =
    auth === 'protocol' ? [...(opts.extraProtocols ?? []), `aside.daemon.auth.${d.token}`] : undefined;
  const headers = { ...(opts.headers ?? {}) };
  if (auth === 'header') headers.authorization = `AsideDaemonSessionToken ${d.token}`;
  const client = makeWsClient(`${d.wsUrl}${pathAndQuery}`, protocols, Object.keys(headers).length ? headers : undefined);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out opening WS')), 3000);
    client.ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    client.ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  return client;
}

function wsRejectedStatus(
  url: string,
  protocols?: string | string[],
  headers?: Record<string, string>
): Promise<number> {
  return new Promise((resolve, reject) => {
    const options = headers ? { headers } : undefined;
    const ws = protocols !== undefined ? new WebSocket(url, protocols, options) : new WebSocket(url, options ?? {});
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS rejection')), 3000);
    ws.on('error', () => {});
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      const status = res.statusCode ?? 0;
      res.resume();
      resolve(status);
    });
    ws.once('open', () => {
      clearTimeout(timer);
      ws.terminate();
      reject(new Error('Expected the WS upgrade to be rejected, but it opened'));
    });
  });
}

function spawnCli(env: Record<string, string | undefined>, args: string[]): ChildProcess {
  const child = spawn(process.execPath, [fakeCliPath, ...args], {
    env: { ...process.env, ...env },
    stdio: 'ignore'
  });
  children.push(child);
  return child;
}

function waitForExit(child: ChildProcess, timeoutMs = 5000): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for CLI exit')), timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

describe('auth flow', () => {
  it('mints a token with test-signature', async () => {
    const d = await startDaemon();
    expect(d.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(d.wsUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
    expect(d.token).toMatch(/^fake-[0-9a-f]{32}$/);
    expect(d.mintCount).toBe(0);
    expect(d.challengeCount).toBe(0);

    const ch = await getChallenge(d);
    expect(typeof ch.challenge).toBe('string');
    expect(Buffer.from(ch.challenge, 'base64').length).toBe(32);
    expect(ch.challengeId).toMatch(/^[0-9a-f-]{36}$/);
    expect(d.challengeCount).toBe(1);

    const res = await postSession(d, ch.challengeId, 'test-signature');
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body).toEqual({
      access_token: d.token,
      token_type: 'AsideDaemonSessionToken',
      expiresInSeconds: 86400
    });
    expect(d.mintCount).toBe(1);
  });

  it('honours tokenTtlSeconds', async () => {
    const d = await startDaemon({ tokenTtlSeconds: 60 });
    const res = await mint(d);
    const body: any = await res.json();
    expect(body.expiresInSeconds).toBe(60);
  });

  it('rejects a bad signature and consumes the challenge either way', async () => {
    const d = await startDaemon();
    const { challengeId } = await getChallenge(d);

    const bad = await postSession(d, challengeId, 'bad');
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: 'Invalid daemon authorization challenge.' }
    });
    expect(d.mintCount).toBe(0);

    // The failed attempt consumed the challenge, so even the right signature now fails.
    const retry = await postSession(d, challengeId, 'test-signature');
    expect(retry.status).toBe(401);
    expect(d.mintCount).toBe(0);
  });

  it('rejects a reused challengeId and an unknown challengeId', async () => {
    const d = await startDaemon();
    const { challengeId } = await getChallenge(d);
    expect((await postSession(d, challengeId, 'test-signature')).status).toBe(200);
    expect(d.mintCount).toBe(1);

    const reuse = await postSession(d, challengeId, 'test-signature');
    expect(reuse.status).toBe(401);
    expect(d.mintCount).toBe(1);

    const unknown = await postSession(d, '00000000-0000-4000-8000-000000000000', 'test-signature');
    expect(unknown.status).toBe(401);
    expect(d.mintCount).toBe(1);
  });

  it('rotateToken invalidates the old token immediately', async () => {
    const d = await startDaemon();
    expect((await trpcGet(d, 'sessions.tabs.resolveByTarget')).status).toBe(200);
    const oldToken = d.token;
    d.rotateToken();
    expect(d.token).not.toBe(oldToken);
    expect(d.token).toMatch(/^fake-[0-9a-f]{32}$/);

    const oldRes = await fetch(`${d.url}/trpc/sessions.tabs.resolveByTarget`, {
      headers: { authorization: `AsideDaemonSessionToken ${oldToken}` }
    });
    expect(oldRes.status).toBe(401);
    expect((await trpcGet(d, 'sessions.tabs.resolveByTarget')).status).toBe(200);

    // Minting after rotation hands out the new token.
    const minted = await mint(d);
    const body: any = await minted.json();
    expect(body.access_token).toBe(d.token);
  });
});

describe('health', () => {
  it('serves the health fixture by default', async () => {
    const d = await startDaemon();
    const res = await fetch(`${d.url}/health`);
    expect(res.status).toBe(200);
    const expected = JSON.parse(await readFile(join(fixturesDir, 'health.json'), 'utf8'));
    expect(await res.json()).toEqual(expected);
  });

  it('falls back to a built-in health body when the fixture is absent', async () => {
    const dir = await makeTempDir();
    const d = await startDaemon({ fixturesDir: dir });
    const res = await fetch(`${d.url}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ service: 'aside-daemon', version: '0.0.0-fake' });
  });

  it('setHealth overrides the body and status without auth', async () => {
    const d = await startDaemon();
    d.setHealth({ ready: false, status: 'starting', version: '9.9.9' });
    const first = await fetch(`${d.url}/health`);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ready: false, status: 'starting', version: '9.9.9' });

    d.setHealth({ error: 'not ready' }, 503);
    const second = await fetch(`${d.url}/health`);
    expect(second.status).toBe(503);
    expect(await second.json()).toEqual({ error: 'not ready' });
  });
});

describe('tRPC', () => {
  it('GET with setHandler returns {result:{data}} and records the decoded input', async () => {
    const d = await startDaemon();
    let seenInput: unknown;
    let seenProcedure = '';
    d.setHandler('sessions.get', (input, ctx) => {
      seenInput = input;
      seenProcedure = ctx.procedure;
      return { id: 'sess-1', echo: input };
    });

    const input = { accountId: 0, sessionId: 'sess-1', nested: { q: 'hello world' } };
    const res = await trpcGet(d, 'sessions.get', input);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: { data: { id: 'sess-1', echo: input } } });
    expect(seenInput).toEqual(input);
    expect(seenProcedure).toBe('sessions.get');

    expect(d.requests).toHaveLength(1);
    expect(d.requests[0]).toEqual({
      method: 'GET',
      path: '/trpc/sessions.get',
      procedure: 'sessions.get',
      input,
      authorized: true
    });
  });

  it('GET without ?input passes undefined to the handler', async () => {
    const d = await startDaemon();
    let seenInput: unknown = 'not-called';
    d.setHandler('models.listAvailable', (input) => {
      seenInput = input;
      return [];
    });
    const res = await trpcGet(d, 'models.listAvailable');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: { data: [] } });
    expect(seenInput).toBeUndefined();
    expect(d.requests[0].input).toBeUndefined();
  });

  it('POST sends the JSON body as input and records the request', async () => {
    const d = await startDaemon();
    let seenInput: unknown;
    d.setHandler('sessions.create', async (input, ctx) => {
      seenInput = input;
      expect(ctx.procedure).toBe('sessions.create');
      return { id: 'created-1' };
    });

    const input = { accountId: 0, title: 'New task', trigger: { type: 'user', source: 'aside-pocket' } };
    const res = await trpcPost(d, 'sessions.create', input);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: { data: { id: 'created-1' } } });
    expect(seenInput).toEqual(input);
    expect(d.requests).toEqual([
      { method: 'POST', path: '/trpc/sessions.create', procedure: 'sessions.create', input, authorized: true }
    ]);
  });

  it('returns the parsed fixture when no handler is set', async () => {
    const d = await startDaemon();
    const res = await trpcGet(d, 'sessions.listPreviewItems', { accountId: 0 });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    const expected = JSON.parse(await readFile(join(fixturesDir, 'sessions.listPreviewItems.json'), 'utf8'));
    expect(body).toEqual({ result: { data: expected } });
  });

  it('handler returning undefined omits data from the result', async () => {
    const d = await startDaemon();
    d.setHandler('sessions.tabs.resolveByTarget', () => undefined);
    const res = await trpcGet(d, 'sessions.tabs.resolveByTarget', { accountId: 0, targetId: 'missing' });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body).toEqual({ result: {} });
    expect('data' in body.result).toBe(false);
  });

  it('401 envelope when the token is missing or wrong, and the call is still recorded', async () => {
    const d = await startDaemon();
    d.setHandler('sessions.get', () => ({ id: 'never' }));

    const missing = await fetch(`${d.url}/trpc/sessions.get?input=${encodeURIComponent('{"accountId":0}')}`);
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({
      error: {
        message: 'Missing or invalid daemon Authorization.',
        code: -32001,
        data: { code: 'UNAUTHORIZED', httpStatus: 401, path: 'sessions.get' }
      }
    });

    const wrong = await trpcGet(d, 'sessions.get', { accountId: 0 }, {
      authorization: 'AsideDaemonSessionToken fake-00000000000000000000000000000000'
    });
    expect(wrong.status).toBe(401);
    const wrongBody: any = await wrong.json();
    expect(wrongBody.error.data.code).toBe('UNAUTHORIZED');

    expect(d.requests).toHaveLength(2);
    expect(d.requests[0]).toMatchObject({
      method: 'GET',
      procedure: 'sessions.get',
      input: { accountId: 0 },
      authorized: false
    });
    expect(d.requests[1].authorized).toBe(false);
  });

  it('accepts the token as a Sec-WebSocket-Protocol header on HTTP calls', async () => {
    const d = await startDaemon();
    const res = await trpcGet(d, 'sessions.tabs.resolveByTarget', undefined, {
      'sec-websocket-protocol': `other.protocol, aside.daemon.auth.${d.token}`
    });
    expect(res.status).toBe(200);
    expect(d.requests[0].authorized).toBe(true);
  });

  it('failNext(500) fails once then succeeds; failNext(401) is UNAUTHORIZED', async () => {
    const d = await startDaemon();
    d.setHandler('sessions.get', () => ({ id: 'sess-ok' }));

    d.failNext('sessions.get', 500);
    const first = await trpcGet(d, 'sessions.get', { accountId: 0, sessionId: 's' });
    expect(first.status).toBe(500);
    expect(await first.json()).toEqual({
      error: {
        message: 'Internal server error.',
        code: -32603,
        data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500, path: 'sessions.get' }
      }
    });

    const second = await trpcGet(d, 'sessions.get', { accountId: 0, sessionId: 's' });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ result: { data: { id: 'sess-ok' } } });

    d.failNext('sessions.get', 401, 2);
    for (let i = 0; i < 2; i++) {
      const res = await trpcGet(d, 'sessions.get', { accountId: 0, sessionId: 's' });
      expect(res.status).toBe(401);
      const body: any = await res.json();
      expect(body.error.code).toBe(-32001);
      expect(body.error.data.code).toBe('UNAUTHORIZED');
      expect(body.error.data.httpStatus).toBe(401);
    }
    const after = await trpcGet(d, 'sessions.get', { accountId: 0, sessionId: 's' });
    expect(after.status).toBe(200);
  });

  it('setLatency delays the response by at least the configured milliseconds', async () => {
    const d = await startDaemon();
    d.setHandler('sessions.turns.list', () => ({ turns: [] }));
    d.setLatency('sessions.turns.list', 150);

    const startedAt = performance.now();
    const res = await trpcGet(d, 'sessions.turns.list', { accountId: 0 });
    const elapsed = performance.now() - startedAt;
    expect(res.status).toBe(200);
    expect(elapsed).toBeGreaterThanOrEqual(140);

    // Other procedures are unaffected.
    d.setHandler('models.listAvailable', () => []);
    const fastStart = performance.now();
    await trpcGet(d, 'models.listAvailable', { accountId: 0 });
    expect(performance.now() - fastStart).toBeLessThan(100);
  });

  it('handler throwing TrpcError uses its status, code and message', async () => {
    const d = await startDaemon();
    d.setHandler('sessions.removeQueuedMessage', () => {
      throw new TrpcError('CONFLICT', 409, 'The queue changed.');
    });
    d.setHandler('sessions.get', () => {
      throw new TrpcError('NOT_FOUND', 404, 'Session not found');
    });
    d.setHandler('sessions.abort', () => {
      throw new Error('boom');
    });

    const conflict = await trpcPost(d, 'sessions.removeQueuedMessage', { accountId: 0 });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      error: {
        message: 'The queue changed.',
        code: -32009,
        data: { code: 'CONFLICT', httpStatus: 409, path: 'sessions.removeQueuedMessage' }
      }
    });

    const notFound = await trpcGet(d, 'sessions.get', { accountId: 0, sessionId: 'nope' });
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toEqual({
      error: {
        message: 'Session not found',
        code: -32004,
        data: { code: 'NOT_FOUND', httpStatus: 404, path: 'sessions.get' }
      }
    });

    // A non-TrpcError must not leak its message.
    const generic = await trpcPost(d, 'sessions.abort', { accountId: 0 });
    expect(generic.status).toBe(500);
    const genericBody: any = await generic.json();
    expect(genericBody.error.data.code).toBe('INTERNAL_SERVER_ERROR');
    expect(genericBody.error.message).not.toContain('boom');
  });

  it('no handler and no fixture gives a 404 NOT_FOUND tRPC envelope', async () => {
    const d = await startDaemon();
    const res = await trpcGet(d, 'sessions.doesNotExist', { accountId: 0 });
    expect(res.status).toBe(404);
    const body: any = await res.json();
    expect(body.error.code).toBe(-32004);
    expect(body.error.data).toEqual({ code: 'NOT_FOUND', httpStatus: 404, path: 'sessions.doesNotExist' });
  });

  it('unknown routes return plain 404', async () => {
    const d = await startDaemon();
    const res = await fetch(`${d.url}/trpc/../nope`);
    expect(res.status).toBe(404);
    const auth = await fetch(`${d.url}/auth/daemon/challenge`, { method: 'POST' });
    expect(auth.status).toBe(404);
  });
});

describe('WebSocket', () => {
  it('rejects sockets without a valid token (unexpected-response 401)', async () => {
    const d = await startDaemon();
    expect(await wsRejectedStatus(`${d.wsUrl}/ws/event-bus`)).toBe(401);
    expect(await wsRejectedStatus(`${d.wsUrl}/ws/event-bus`, `aside.daemon.auth.fake-${'0'.repeat(32)}`)).toBe(401);
    expect(
      await wsRejectedStatus(`${d.wsUrl}/ws/event-bus`, undefined, {
        authorization: 'AsideDaemonSessionToken fake-' + '0'.repeat(32)
      })
    ).toBe(401);
    expect(d.connections).toHaveLength(0);
  });

  it('rejectWsAuth(times) rejects valid handshakes for the next N attempts only', async () => {
    const d = await startDaemon();
    d.rejectWsAuth(2);
    const proto = `aside.daemon.auth.${d.token}`;
    expect(await wsRejectedStatus(`${d.wsUrl}/ws/event-bus`, proto)).toBe(401);
    expect(await wsRejectedStatus(`${d.wsUrl}/ws/event-bus`, proto)).toBe(401);

    const client = await connectWs(d, '/ws/event-bus');
    expect(d.openSockets('/ws/event-bus')).toBe(1);
    client.close();
  });

  it('accepts /ws/event-bus with subprotocol auth, records it, and pushes frames', async () => {
    const d = await startDaemon();
    const client = await connectWs(d, '/ws/event-bus?accountId=0&pattern=session:*');

    expect(d.connections).toHaveLength(1);
    const conn = d.connections[0];
    expect(conn.path).toBe('/ws/event-bus');
    expect(conn.query.get('accountId')).toBe('0');
    expect(conn.query.get('pattern')).toBe('session:*');
    expect(conn.protocol).toBe(`aside.daemon.auth.${d.token}`);
    expect(conn.received).toEqual([]);
    expect(d.openSockets('/ws/event-bus')).toBe(1);

    const frame = {
      op: 'event',
      name: 'session:status-changed',
      data: { accountId: 0, sessionId: 'sess-1', from: 'idle', to: 'running' }
    };
    expect(d.push('/ws/event-bus', frame)).toBe(1);
    expect(await client.next()).toEqual(frame);

    expect(d.ping('/ws/event-bus')).toBe(1);
    expect(await client.next()).toEqual({ op: 'ping' });

    // Client messages are recorded on the connection.
    client.ws.send(JSON.stringify({ op: 'hello', n: 1 }));
    await waitFor(() => d.connections[0].received.length === 1, 'client message recorded');
    expect(d.connections[0].received).toEqual([{ op: 'hello', n: 1 }]);

    client.close();
    await waitFor(() => d.openSockets('/ws/event-bus') === 0, 'event-bus socket to close');
    // Closed connections stay in the history.
    expect(d.connections).toHaveLength(1);
  });

  it('accepts a socket authenticated by Authorization header and keeps non-auth protocols off', async () => {
    const d = await startDaemon();
    const client = await connectWs(d, '/ws/sessions/sess-1', { auth: 'header' });
    expect(d.openSockets('/ws/sessions/sess-1')).toBe(1);
    expect(d.connections[0].path).toBe('/ws/sessions/sess-1');
    expect(d.connections[0].protocol).toBe('');

    d.push('/ws/sessions/sess-1', { op: 'snapshot', session: { id: 'sess-1' } });
    expect(await client.next()).toEqual({ op: 'snapshot', session: { id: 'sess-1' } });
    client.close();
  });

  it('selects the auth subprotocol when the client offers others', async () => {
    const d = await startDaemon();
    const client = await connectWs(d, '/ws/event-bus', { extraProtocols: ['aside.other'] });
    expect(d.connections[0].protocol).toBe(`aside.daemon.auth.${d.token}`);
    expect(client.ws.protocol).toBe(`aside.daemon.auth.${d.token}`);
    client.close();
  });

  it('rejects unknown upgrade paths with 404', async () => {
    const d = await startDaemon();
    const proto = `aside.daemon.auth.${d.token}`;
    expect(await wsRejectedStatus(`${d.wsUrl}/ws/nope`, proto)).toBe(404);
    expect(await wsRejectedStatus(`${d.wsUrl}/ws/sessions/`, proto)).toBe(404);
    expect(await wsRejectedStatus(`${d.wsUrl}/trpc/sessions.get`, proto)).toBe(404);
    expect(d.connections).toHaveLength(0);
  });

  it('/agents/chat answers open with ready and command with ack', async () => {
    const d = await startDaemon();
    const client = await connectWs(d, '/agents/chat/sess-42?accountId=0&client=cli&runId=run-1&afterSeq=3');
    expect(d.connections[0].path).toBe('/agents/chat/sess-42');
    expect(d.connections[0].query.get('client')).toBe('cli');
    expect(d.connections[0].query.get('runId')).toBe('run-1');
    expect(d.connections[0].query.get('afterSeq')).toBe('3');

    client.ws.send(JSON.stringify({ op: 'open' }));
    expect(await client.next()).toEqual({ op: 'ready', protocolVersion: 1, sessionId: 'sess-42', running: false });

    const prompt = {
      op: 'command',
      protocolVersion: 1,
      commandId: 'cmd-1',
      command: {
        type: 'prompt',
        message: { role: 'user', content: [{ type: 'text', text: 'Hello' }], timestamp: 1 }
      }
    };
    client.ws.send(JSON.stringify(prompt));
    expect(await client.next()).toEqual({
      op: 'ack',
      protocolVersion: 1,
      commandId: 'cmd-1',
      commandType: 'prompt',
      duplicate: false
    });

    await waitFor(() => d.connections[0].received.length === 2, 'chat messages recorded');
    expect(d.connections[0].received[0]).toEqual({ op: 'open' });
    expect(d.connections[0].received[1]).toEqual(prompt);

    // Server-pushed events arrive on the same socket.
    const event = { op: 'event', runId: 'run-1', seq: 1, event: { type: 'agent_start' } };
    expect(d.push('/agents/chat/sess-42', event)).toBe(1);
    expect(await client.next()).toEqual(event);
    client.close();
  });

  it('autoReady:false suppresses ready and ackCommands:false suppresses ack', async () => {
    const d = await startDaemon({ autoReady: false });
    d.ackCommands = false;
    const client = await connectWs(d, '/agents/chat/sess-7');
    client.ws.send(JSON.stringify({ op: 'open' }));
    await sleep(80);
    expect(client.pending()).toBe(0);

    client.ws.send(
      JSON.stringify({
        op: 'command',
        protocolVersion: 1,
        commandId: 'cmd-2',
        command: { type: 'prompt', message: { role: 'user', content: [], timestamp: 1 } }
      })
    );
    await sleep(80);
    expect(client.pending()).toBe(0);
    await waitFor(() => d.connections[0].received.length === 2, 'chat messages recorded');
    client.close();
  });

  it('push only reaches matching paths and openSockets counts open sockets', async () => {
    const d = await startDaemon();
    const a = await connectWs(d, '/ws/event-bus');
    const b = await connectWs(d, '/ws/event-bus');
    const c = await connectWs(d, '/ws/sessions/other');

    expect(d.push('/ws/event-bus', { op: 'event', name: 'x', data: {} })).toBe(2);
    expect(d.push('/ws/nothing', { op: 'event' })).toBe(0);
    expect(await a.next()).toEqual({ op: 'event', name: 'x', data: {} });
    expect(await b.next()).toEqual({ op: 'event', name: 'x', data: {} });
    expect(c.pending()).toBe(0);
    expect(d.openSockets('/ws/event-bus')).toBe(2);
    expect(d.openSockets('/ws/sessions/other')).toBe(1);
    expect(d.openSockets('/ws/sessions/missing')).toBe(0);

    a.close();
    b.close();
    c.close();
    await waitFor(
      () => d.openSockets('/ws/event-bus') === 0 && d.openSockets('/ws/sessions/other') === 0,
      'all sockets to close'
    );
  });

  it('dropSockets terminates matching sockets (or all when no path is given)', async () => {
    const d = await startDaemon();
    const a = await connectWs(d, '/ws/sessions/a');
    const b = await connectWs(d, '/ws/sessions/b');
    const bus = await connectWs(d, '/ws/event-bus');

    const aClosed = new Promise<void>((resolve) => a.ws.once('close', () => resolve()));
    const bClosed = new Promise<number>((resolve) => b.ws.once('close', (code) => resolve(code)));

    d.dropSockets('/ws/sessions/a');
    await aClosed;
    await waitFor(() => d.openSockets('/ws/sessions/a') === 0, 'socket a to drop');
    expect(d.openSockets('/ws/sessions/b')).toBe(1);
    expect(d.openSockets('/ws/event-bus')).toBe(1);

    d.dropSockets();
    expect(await bClosed).toBe(1006);
    await waitFor(
      () => d.openSockets('/ws/sessions/b') === 0 && d.openSockets('/ws/event-bus') === 0,
      'all sockets to drop'
    );
    expect(bus.pending()).toBe(0);
  });

  it('closeSockets sends a close frame with the given code and reason', async () => {
    const d = await startDaemon();
    const client = await connectWs(d, '/ws/sessions/missing');
    const chat = await connectWs(d, '/agents/chat/other');

    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      client.ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }))
    );
    d.closeSockets('/ws/sessions/missing', 1008, 'Session not found');
    expect(await closed).toEqual({ code: 1008, reason: 'Session not found' });
    await waitFor(() => d.openSockets('/ws/sessions/missing') === 0, 'socket to close');
    expect(d.openSockets('/agents/chat/other')).toBe(1);
    chat.close();
  });
});

describe('fakeAsideCli end to end', () => {
  it('mints a token through the fake daemon and records its argv', async () => {
    const d = await startDaemon();
    const dir = await makeTempDir();
    const argsFile = join(dir, 'args.json');
    const args = ['--host', 'local', 'session', 'list'];

    const child = spawnCli(
      { DAEMON_BASE_URL: d.url, FAKE_ASIDE_ARGS_FILE: argsFile },
      args
    );

    await waitFor(() => d.mintCount === 1, 'CLI to mint a token');
    expect(d.challengeCount).toBe(1);
    expect(JSON.parse(await readFile(argsFile, 'utf8'))).toEqual(args);

    const body: any = await (await mint(d)).json();
    expect(body.access_token).toBe(d.token);
    expect(d.mintCount).toBe(2);

    // The CLI would exit on its own after 2 s; callers kill it right after minting.
    expect(child.exitCode).toBeNull();
    child.kill('SIGKILL');
    await waitForExit(child);
  });

  it('nopost fetches a challenge then exits 0 without minting', async () => {
    const d = await startDaemon();
    const child = spawnCli({ DAEMON_BASE_URL: d.url, FAKE_ASIDE_MODE: 'nopost' }, ['session', 'list']);
    expect(await waitForExit(child)).toBe(0);
    expect(d.challengeCount).toBe(1);
    expect(d.mintCount).toBe(0);
  });

  it('exit1 exits with code 1 and contacts nothing', async () => {
    const d = await startDaemon();
    const child = spawnCli({ DAEMON_BASE_URL: d.url, FAKE_ASIDE_MODE: 'exit1' }, ['session', 'list']);
    expect(await waitForExit(child)).toBe(1);
    expect(d.challengeCount).toBe(0);
    expect(d.mintCount).toBe(0);
  });

  it('hang never contacts the daemon and never exits on its own', async () => {
    const d = await startDaemon();
    const child = spawnCli({ DAEMON_BASE_URL: d.url, FAKE_ASIDE_MODE: 'hang' }, ['session', 'list']);
    await sleep(300);
    expect(d.challengeCount).toBe(0);
    expect(d.mintCount).toBe(0);
    expect(child.exitCode).toBeNull();
    child.kill('SIGKILL');
    await waitForExit(child);
  });

  it('badsig posts a bad signature and never mints', async () => {
    const d = await startDaemon();
    const child = spawnCli({ DAEMON_BASE_URL: d.url, FAKE_ASIDE_MODE: 'badsig' }, ['session', 'list']);
    await waitFor(() => d.challengeCount === 1, 'CLI to fetch a challenge');
    await sleep(250);
    expect(d.mintCount).toBe(0);
    expect(child.exitCode).toBeNull();
    child.kill('SIGKILL');
    await waitForExit(child);
  });

  it('exits 2 when the daemon cannot be reached', async () => {
    const child = spawnCli({ DAEMON_BASE_URL: 'http://127.0.0.1:1', FAKE_ASIDE_MODE: 'ok' }, ['session', 'list']);
    expect(await waitForExit(child)).toBe(2);
  });
});
