import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonClient, DaemonError } from '../../src/server/daemon/client.js';
import { PROCEDURES, procedureKind } from '../../src/server/daemon/procedures.js';
import { FakeDaemon, TrpcError } from '../support/fakeDaemon.js';

const fakes: FakeDaemon[] = [];

afterEach(async () => {
  for (const fake of fakes.splice(0)) await fake.close();
});

interface Ctx {
  fake: FakeDaemon;
  client: DaemonClient;
  invalidate: ReturnType<typeof vi.fn>;
}

function stubTokens(fake: FakeDaemon, redact: (s: string) => string = (s) => s, invalidate = vi.fn()) {
  return {
    authHeader: async () => 'AsideDaemonSessionToken ' + fake.token,
    wsProtocol: async () => 'aside.daemon.auth.' + fake.token,
    invalidate,
    redact
  };
}

async function setup(opts: { redact?: (s: string) => string } = {}): Promise<Ctx> {
  const fake = await FakeDaemon.start();
  fakes.push(fake);
  const invalidate = vi.fn();
  const tokens = stubTokens(fake, opts.redact ?? ((s) => s), invalidate);
  const client = new DaemonClient({ baseUrl: fake.url, tokens });
  return { fake, client, invalidate };
}

async function captureError(promise: Promise<unknown>): Promise<DaemonError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(DaemonError);
    return err as DaemonError;
  }
  throw new Error('expected promise to reject');
}

describe('DaemonClient', () => {
  it('decodes a query result and records the decoded input', async () => {
    const { fake, client } = await setup();
    fake.setHandler('sessions.get', (input) => ({ id: 'sess-1', echo: input }));
    const input = { accountId: 0, sessionId: 'sess-1', q: 'a b&c' };

    const result = await client.query<{ id: string; echo: unknown }>('sessions.get', input);

    expect(result).toEqual({ id: 'sess-1', echo: input });
    expect(fake.requests).toHaveLength(1);
    const req = fake.requests[0]!;
    expect(req.method).toBe('GET');
    expect(req.path).toBe('/trpc/sessions.get');
    expect(req.procedure).toBe('sessions.get');
    expect(req.input).toEqual(input);
    expect(req.authorized).toBe(true);
  });

  it('returns fixture data for a query and resolves null when the handler returns undefined', async () => {
    const { fake, client } = await setup();
    const fixture = await client.query<Record<string, unknown>>('sessions.get', {
      accountId: 0,
      sessionId: 'sess-1'
    });
    expect(fixture).toBeTypeOf('object');
    expect(fixture).not.toBeNull();

    fake.setHandler('settings.get', () => undefined);
    await expect(client.query('settings.get', { accountId: 0, key: 'lightModel' })).resolves.toBeNull();
  });

  it('sends a mutation as POST with a JSON body and authorization header', async () => {
    const fake = await FakeDaemon.start();
    fakes.push(fake);
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), init });
      return fetch(input, init);
    };
    const observed = new DaemonClient({
      baseUrl: fake.url,
      tokens: stubTokens(fake),
      fetchImpl
    });
    fake.setHandler('sessions.steer', (input) => ({ echo: input }));
    const input = { accountId: 0, sessionId: 'sess-1', prompt: 'hello' };

    const result = await observed.mutation('sessions.steer', input);

    expect(result).toEqual({ echo: input });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${fake.url}/trpc/sessions.steer`);
    expect(seen[0]!.init?.method).toBe('POST');
    expect(seen[0]!.init?.body).toBe(JSON.stringify(input));
    const headers = seen[0]!.init?.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/json');
    expect(headers.authorization).toBe(`AsideDaemonSessionToken ${fake.token}`);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toMatchObject({
      method: 'POST',
      path: '/trpc/sessions.steer',
      procedure: 'sessions.steer',
      input,
      authorized: true
    });
  });

  it('mutation without input posts an empty object', async () => {
    const { fake, client } = await setup();
    fake.setHandler('sessions.create', (input) => ({ echo: input }));
    await expect(client.mutation('sessions.create')).resolves.toEqual({ echo: {} });
    expect(fake.requests[0]!.input).toEqual({});
  });

  it('query encodes input in the URL and omits it when undefined', async () => {
    const fake = await FakeDaemon.start();
    fakes.push(fake);
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      seen.push(String(input));
      return fetch(input, init);
    };
    const observed = new DaemonClient({ baseUrl: fake.url, tokens: stubTokens(fake), fetchImpl });
    fake.setHandler('sessions.get', () => ({ ok: true }));
    const input = { accountId: 0, sessionId: 'a&b c' };
    await observed.query('sessions.get', input);
    await observed.query('sessions.get');
    expect(seen[0]).toBe(`${fake.url}/trpc/sessions.get?input=${encodeURIComponent(JSON.stringify(input))}`);
    expect(seen[1]).toBe(`${fake.url}/trpc/sessions.get`);
  });

  it('rejects procedures outside the allowlist or with the wrong kind without sending a request', async () => {
    const { fake, client, invalidate } = await setup();

    const secret = await captureError(client.mutation('cli.secretSet', {}));
    expect(secret).toMatchObject({ code: 'NOT_ALLOWED', procedure: 'cli.secretSet', status: null });

    const wrongKind = await captureError(client.query('sessions.create', {}));
    expect(wrongKind).toMatchObject({ code: 'NOT_ALLOWED', procedure: 'sessions.create', status: null });

    const removed = await captureError(client.query('sessions.delete', {}));
    expect(removed).toMatchObject({ code: 'NOT_ALLOWED', procedure: 'sessions.delete', status: null });

    expect(fake.requests).toHaveLength(0);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('invalidates once and retries after a single 401', async () => {
    const { fake, client, invalidate } = await setup();
    fake.failNext('sessions.get', 401, 1);

    const result = await client.query<{ id: string }>('sessions.get', { accountId: 0, sessionId: 'sess-1' });

    expect(typeof result.id).toBe('string');
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(fake.requests).toHaveLength(2);
  });

  it('throws UNAUTHORIZED after a second 401', async () => {
    const { fake, client, invalidate } = await setup();
    fake.failNext('sessions.get', 401, 2);

    const err = await captureError(client.query('sessions.get', { accountId: 0, sessionId: 'sess-1' }));

    expect(err.code).toBe('UNAUTHORIZED');
    expect(err.procedure).toBe('sessions.get');
    expect(err.status).toBe(401);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(fake.requests).toHaveLength(2);
  });

  it('retries on an UNAUTHORIZED error envelope even with HTTP 200', async () => {
    const fake = await FakeDaemon.start();
    fakes.push(fake);
    const invalidate = vi.fn();
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Missing or invalid daemon Authorization.',
              code: -32001,
              data: { code: 'UNAUTHORIZED', httpStatus: 401, path: 'sessions.get' }
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ result: { data: { ok: true } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };
    // Use the fetchImpl so no real request is sent.
    const observed = new DaemonClient({
      baseUrl: fake.url,
      tokens: stubTokens(fake, (s) => s, invalidate),
      fetchImpl
    });
    await expect(observed.query('sessions.get', { accountId: 0, sessionId: 'x' })).resolves.toEqual({ ok: true });
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(calls).toBe(2);
  });

  it('maps a TrpcError from a handler to a DaemonError with code and status', async () => {
    const { fake, client, invalidate } = await setup();
    fake.setHandler('sessions.get', () => {
      throw new TrpcError('NOT_FOUND', 404, 'Session not found');
    });

    const err = await captureError(client.query('sessions.get', { accountId: 0, sessionId: 'missing' }));

    expect(err.code).toBe('NOT_FOUND');
    expect(err.status).toBe(404);
    expect(err.procedure).toBe('sessions.get');
    expect(err.message).toBe('Session not found');
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('never copies error.data.stack into the DaemonError message', async () => {
    const fake = await FakeDaemon.start();
    fakes.push(fake);
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            message: 'Session not found',
            code: -32004,
            data: {
              code: 'NOT_FOUND',
              httpStatus: 404,
              stack: '/Users/someone/secret-stack-path.ts:42',
              path: 'sessions.get'
            }
          }
        }),
        { status: 404, headers: { 'content-type': 'application/json' } }
      );
    const client = new DaemonClient({ baseUrl: fake.url, tokens: stubTokens(fake), fetchImpl });

    const err = await captureError(client.query('sessions.get', { accountId: 0, sessionId: 'missing' }));

    expect(err.code).toBe('NOT_FOUND');
    expect(err.status).toBe(404);
    expect(err.message).toBe('Session not found');
    expect(err.message).not.toContain('secret-stack-path');
  });

  it('times out when the daemon response exceeds timeoutMs', async () => {
    const { fake, client } = await setup();
    fake.setLatency('sessions.get', 200);

    const err = await captureError(
      client.query('sessions.get', { accountId: 0, sessionId: 'slow' }, { timeoutMs: 50 })
    );

    expect(err.code).toBe('TIMEOUT');
    expect(err.procedure).toBe('sessions.get');
    expect(err.status).toBeNull();
  });

  it('reports NETWORK when the daemon connection fails', async () => {
    const { fake, client } = await setup();
    await fake.close();

    const err = await captureError(client.query('sessions.get', { accountId: 0, sessionId: 'x' }));

    expect(err.code).toBe('NETWORK');
    expect(err.procedure).toBe('sessions.get');
    expect(err.status).toBeNull();
  });

  it('reports BAD_RESPONSE for a non-JSON body', async () => {
    const fake = await FakeDaemon.start();
    fakes.push(fake);
    const fetchImpl: typeof fetch = async () => new Response('not json at all', { status: 200 });
    const client = new DaemonClient({ baseUrl: fake.url, tokens: stubTokens(fake), fetchImpl });

    const err = await captureError(client.query('sessions.get', { accountId: 0, sessionId: 'x' }));

    expect(err.code).toBe('BAD_RESPONSE');
    expect(err.status).toBe(200);
    expect(err.procedure).toBe('sessions.get');
  });

  it('redacts DaemonError messages through tokens.redact', async () => {
    const { fake, client } = await setup({
      redact: (s) => s.split('SECRET').join('[redacted]')
    });
    fake.setHandler('sessions.get', () => {
      throw new TrpcError('CONFLICT', 409, 'bad SECRET value');
    });

    const err = await captureError(client.query('sessions.get', { accountId: 0, sessionId: 'x' }));

    expect(err.code).toBe('CONFLICT');
    expect(err.status).toBe(409);
    expect(err.message).toBe('bad [redacted] value');
    expect(err.message).not.toContain('SECRET');
  });
});

describe('PROCEDURES allowlist', () => {
  it('contains exactly the allowed procedures and kinds', () => {
    const expected: Record<string, 'query' | 'mutation'> = {
      'sessions.listPreviewItems': 'query',
      'sessions.get': 'query',
      'sessions.childSessions': 'query',
      'sessions.turns.list': 'query',
      'sessions.turns.messages': 'query',
      'sessions.tabs.list': 'query',
      'sessions.tabs.resolveByTarget': 'query',
      'sessions.tabs.agentDriving': 'query',
      'models.listAvailable': 'query',
      'cli.browserProfiles': 'query',
      'cli.resolveBrowserBinding': 'query',
      'projects.list': 'query',
      'settings.get': 'query',
      'sessions.create': 'mutation',
      'sessions.update': 'mutation',
      'sessions.steer': 'mutation',
      'sessions.queue': 'mutation',
      'sessions.updateQueuedMessage': 'mutation',
      'sessions.removeQueuedMessage': 'mutation',
      'sessions.interrupt': 'mutation',
      'sessions.abort': 'mutation',
      'sessions.archive': 'mutation',
      'sessions.markRead': 'mutation',
      'sessions.resolveSuspension': 'mutation',
      'sessions.rejectSuspension': 'mutation',
      'capture.viewport': 'mutation',
      'cli.replStart': 'mutation',
      'cli.replRun': 'mutation',
      'cli.replClose': 'mutation'
    };
    expect(Object.entries(PROCEDURES).sort()).toEqual(Object.entries(expected).sort());
    expect(Object.isFrozen(PROCEDURES)).toBe(true);
  });

  it('has no secrets, accounts, password manager, remote control, channels or billing procedures', () => {
    const keys = Object.keys(PROCEDURES);
    for (const prefix of ['cli.secret', 'accounts.', 'passwordManager.', 'remoteControl.', 'channels.', 'billing.']) {
      expect(keys.filter((key) => key.startsWith(prefix))).toEqual([]);
    }
  });

  it('procedureKind looks up only own properties', () => {
    expect(procedureKind('sessions.get')).toBe('query');
    expect(procedureKind('sessions.create')).toBe('mutation');
    expect(procedureKind('sessions.delete')).toBeUndefined();
    expect(procedureKind('toString')).toBeUndefined();
    expect(procedureKind('__proto__')).toBeUndefined();
  });
});
