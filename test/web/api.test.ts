// @vitest-environment jsdom
import { MAX_PDF_ARTIFACT_BYTES } from '../../src/shared/artifactLimits.js';
import { samplePdf } from '../fixtures/samplePdf.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  api,
  createApi,
  type Api,
  type ApiOptions
} from '../../web/src/lib/api.js';
import type {
  ControlRequest,
  MeResponse,
  NewSessionRequest,
  OptionsResponse,
  PushSubscriptionInput,
  SessionDetail,
  SessionSummary,
  SubagentSummary,
  SuspensionRequest,
  TabSummary,
  TurnMessagesPage,
  TurnsPage
} from '../../src/shared/index.js';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function noContent(): Response {
  return new Response(null, { status: 204 });
}

function createFetchMock() {
  return vi.fn<typeof fetch>();
}

type FetchMock = ReturnType<typeof createFetchMock>;

function setup(options: Omit<ApiOptions, 'fetchImpl'> = {}): { fetchImpl: FetchMock; api: Api } {
  const fetchImpl = createFetchMock();
  return { fetchImpl, api: createApi({ ...options, fetchImpl }) };
}

function expectRequest(fetchImpl: FetchMock, method: string, url: string, body?: unknown): void {
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  const [calledUrl, init] = fetchImpl.mock.calls[0]!;
  expect(calledUrl).toBe(url);
  expect(init?.method).toBe(method);
  expect(init?.credentials).toBe('same-origin');
  if (body === undefined) {
    expect(init?.headers).toEqual({ Accept: 'application/json' });
    expect(init?.body).toBeUndefined();
  } else {
    expect(init?.headers).toEqual({
      Accept: 'application/json',
      'Content-Type': 'application/json'
    });
    expect(init?.body).toBe(JSON.stringify(body));
  }
}

async function expectApiError(
  promise: Promise<unknown>,
  status: number,
  code: string,
  message?: string
): Promise<ApiError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ApiError);
  const error = caught as ApiError;
  expect(error.name).toBe('ApiError');
  expect(error.status).toBe(status);
  expect(error.code).toBe(code);
  if (message !== undefined) {
    expect(error.message).toBe(message);
  } else {
    expect(error.message.length).toBeGreaterThan(0);
  }
  return error;
}

const sessionSummary: SessionSummary = {
  id: 's1',
  parentId: null,
  title: 'Fix the bug',
  status: 'idle',
  modelLabel: 'Model X',
  createdAt: 1000,
  updatedAt: 2000,
  unread: false,
  subagentCount: 0,
  archived: false
};

const sessionDetail: SessionDetail = {
  ...sessionSummary,
  permissionMode: 'guard',
  queued: [],
  steering: [],
  suspension: null,
  subagents: [],
  browser: null
};

const turnsPage: TurnsPage = { turns: [], nextCursor: null };
const turnMessagesPage: TurnMessagesPage = { messages: [], nextCursor: 7 };

const subagent: SubagentSummary = {
  id: 'sub1',
  parentId: 's1',
  description: 'Explore',
  modelLabel: null,
  status: 'running',
  isRunning: true,
  isBackground: false,
  updatedAt: null
};

const tab: TabSummary = {
  targetId: 'tab1',
  sessionId: 's1',
  url: 'https://example.com',
  title: null,
  ownership: 'user',
  isActive: true
};

const optionsResponse: OptionsResponse = {
  models: [{ id: 'm1', label: 'Model 1', efforts: ['low', 'high'], isDefault: true }],
  profiles: [{ id: 'p1', label: 'Work', connected: true }],
  projects: [{ id: 'pr1', name: 'Aside' }],
  defaults: { modelId: null, effort: null, permissionMode: 'guard', profileId: null }
};

const meResponse: MeResponse = { device: { id: 'dev1', name: 'Pixel' }, serverVersion: '0.1.0' };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('pairing and device', () => {
  it('pair POSTs code and deviceName', async () => {
    const { fetchImpl, api: client } = setup();
    const response = { device: { id: 'dev1', name: 'Pixel' } };
    fetchImpl.mockResolvedValueOnce(json(response));

    const result = await client.pair('ABC123', 'Pixel');

    expect(result).toEqual(response);
    expectRequest(fetchImpl, 'POST', '/api/pair', { code: 'ABC123', deviceName: 'Pixel' });
  });

  it('me GETs /api/me', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json(meResponse));

    const result = await client.me();

    expect(result).toEqual(meResponse);
    expectRequest(fetchImpl, 'GET', '/api/me');
  });

  it('logout POSTs /api/logout with no body and returns undefined on 204', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(noContent());

    const result = await client.logout();

    expect(result).toBeUndefined();
    expectRequest(fetchImpl, 'POST', '/api/logout');
  });
});

describe('sessions and transcript', () => {
  it('listSessions GETs /api/sessions without params when none are given', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json([sessionSummary]));

    const result = await client.listSessions();

    expect(result).toEqual([sessionSummary]);
    expectRequest(fetchImpl, 'GET', '/api/sessions');
  });

  it('listSessions includes scope when provided', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json([]));

    const result = await client.listSessions('recent');

    expect(result).toEqual([]);
    expectRequest(fetchImpl, 'GET', '/api/sessions?scope=recent');
  });

  it('listSessions encodes q and omits empty params', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json([]));

    await client.listSessions('all', 'fix bug & more');

    expectRequest(fetchImpl, 'GET', '/api/sessions?scope=all&q=fix+bug+%26+more');
  });

  it('listSessions omits an empty q and empty scope', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json([]));

    await client.listSessions(undefined, '');

    expectRequest(fetchImpl, 'GET', '/api/sessions');
  });

  it('listSessions keeps q only when scope is omitted', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json([]));

    await client.listSessions(undefined, 'hello');

    expectRequest(fetchImpl, 'GET', '/api/sessions?q=hello');
  });

  it('getSession GETs an encoded session id', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json(sessionDetail));

    const result = await client.getSession('s/1 2');

    expect(result).toEqual(sessionDetail);
    expectRequest(fetchImpl, 'GET', '/api/sessions/s%2F1%202');
  });

  it('getTurns GETs turns without cursor when cursor is omitted or null', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json(turnsPage));

    const result = await client.getTurns('s1');

    expect(result).toEqual(turnsPage);
    expectRequest(fetchImpl, 'GET', '/api/sessions/s1/turns');

    fetchImpl.mockResolvedValueOnce(json(turnsPage));
    const nullCursorResult = await client.getTurns('s1', null);
    expect(nullCursorResult).toEqual(turnsPage);
    expect(fetchImpl.mock.calls[1]![0]).toBe('/api/sessions/s1/turns');
    expect(fetchImpl.mock.calls[1]![1]?.method).toBe('GET');
    expect(fetchImpl.mock.calls[1]![1]?.credentials).toBe('same-origin');
  });

  it('getTurns includes cursor=0 and positive cursors', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json(turnsPage));

    await client.getTurns('s1', 0);
    expectRequest(fetchImpl, 'GET', '/api/sessions/s1/turns?cursor=0');

    fetchImpl.mockResolvedValueOnce(json(turnsPage));
    await client.getTurns('s 1', 42);
    expect(fetchImpl.mock.calls[1]![0]).toBe('/api/sessions/s%201/turns?cursor=42');
  });

  it('getTurnMessages GETs encoded ids with revision and no cursor by default', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json(turnMessagesPage));

    const result = await client.getTurnMessages('s 1', 't/1', 3);

    expect(result).toEqual(turnMessagesPage);
    expectRequest(fetchImpl, 'GET', '/api/sessions/s%201/turns/t%2F1?revision=3');
  });

  it('getTurnMessages includes cursor=0 and other cursors with revision=0', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json(turnMessagesPage));

    await client.getTurnMessages('s1', 't1', 0, 0);
    expectRequest(fetchImpl, 'GET', '/api/sessions/s1/turns/t1?revision=0&cursor=0');

    fetchImpl.mockResolvedValueOnce(json(turnMessagesPage));
    await client.getTurnMessages('s1', 't1', 2, 15);
    expect(fetchImpl.mock.calls[1]![0]).toBe('/api/sessions/s1/turns/t1?revision=2&cursor=15');
  });

  it('getTurnMessages omits null cursor', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json(turnMessagesPage));

    await client.getTurnMessages('s1', 't1', 2, null);

    expectRequest(fetchImpl, 'GET', '/api/sessions/s1/turns/t1?revision=2');
  });

  it('getChildren GETs subagent summaries', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json([subagent]));

    const result = await client.getChildren('s1');

    expect(result).toEqual([subagent]);
    expectRequest(fetchImpl, 'GET', '/api/sessions/s1/children');
  });

  it('getTabs GETs tab summaries', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json([tab]));

    const result = await client.getTabs('s/1');

    expect(result).toEqual([tab]);
    expectRequest(fetchImpl, 'GET', '/api/sessions/s%2F1/tabs');
  });

  it('getOptions GETs /api/options', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json(optionsResponse));

    const result = await client.getOptions();

    expect(result).toEqual(optionsResponse);
    expectRequest(fetchImpl, 'GET', '/api/options');
  });

  it('createSession POSTs the NewSessionRequest and accepts 201', async () => {
    const { fetchImpl, api: client } = setup();
    const req: NewSessionRequest = {
      prompt: 'Do the thing',
      modelId: 'm1',
      effort: 'high',
      permissionMode: 'guard',
      profileId: 'p1',
      incognito: false,
      projectId: 'pr1'
    };
    fetchImpl.mockResolvedValueOnce(json({ id: 'sess-new' }, 201));

    const result = await client.createSession(req);

    expect(result).toEqual({ id: 'sess-new' });
    expectRequest(fetchImpl, 'POST', '/api/sessions', req);
  });
});

describe('session commands', () => {
  it.each([
    ['prompt', 'prompt'],
    ['steer', 'steer'],
    ['queue', 'queue']
  ] as const)('%s POSTs {prompt} and returns undefined on 204', async (method, segment) => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(noContent());

    const result = await client[method]('s/1', 'hello');

    expect(result).toBeUndefined();
    expectRequest(fetchImpl, 'POST', `/api/sessions/s%2F1/${segment}`, { prompt: 'hello' });
  });

  it('queueRemove POSTs {message:{timestamp}}', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(noContent());

    const result = await client.queueRemove('s1', 1234.5);

    expect(result).toBeUndefined();
    expectRequest(fetchImpl, 'POST', '/api/sessions/s1/queue/remove', {
      message: { timestamp: 1234.5 }
    });
  });

  it('queueUpdate POSTs {message:{timestamp}, text}', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(noContent());

    const result = await client.queueUpdate('s 1', 99, 'updated text');

    expect(result).toBeUndefined();
    expectRequest(fetchImpl, 'POST', '/api/sessions/s%201/queue/update', {
      message: { timestamp: 99 },
      text: 'updated text'
    });
  });

  it.each([
    ['interrupt', 'interrupt'],
    ['abort', 'abort'],
    ['archive', 'archive'],
    ['markRead', 'read']
  ] as const)('%s POSTs with no body and returns undefined on 204', async (method, segment) => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(noContent());

    const result = await client[method]('s/1');

    expect(result).toBeUndefined();
    expectRequest(fetchImpl, 'POST', `/api/sessions/s%2F1/${segment}`);
  });

  it('suspension POSTs the SuspensionRequest', async () => {
    const { fetchImpl, api: client } = setup();
    const req: SuspensionRequest = {
      action: 'resolve',
      toolCallId: 'tc1',
      suspensionId: 'su1',
      response: { kind: 'approval', approved: true, note: 'ok' }
    };
    fetchImpl.mockResolvedValueOnce(noContent());

    const result = await client.suspension('s/1', req);

    expect(result).toBeUndefined();
    expectRequest(fetchImpl, 'POST', '/api/sessions/s%2F1/suspension', req);
  });

  it('grab POSTs {action:"grab", targetId}', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(noContent());

    const result = await client.grab('s/1', 'tab 1');

    expect(result).toBeUndefined();
    expectRequest(fetchImpl, 'POST', '/api/sessions/s%2F1/control', {
      action: 'grab',
      targetId: 'tab 1'
    });
  });

  it('release POSTs {action:"release", targetId}', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(noContent());

    const result = await client.release('s1', 'tab2');

    expect(result).toBeUndefined();
    expectRequest(fetchImpl, 'POST', '/api/sessions/s1/control', {
      action: 'release',
      targetId: 'tab2'
    });
  });

  it('control POSTs ControlRequest and returns {ok:true}', async () => {
    const { fetchImpl, api: client } = setup();
    const req: ControlRequest = {
      action: 'click',
      sessionId: 's1',
      targetId: 'tab1',
      frameW: 1280,
      frameH: 720,
      x: 10,
      y: 20
    };
    fetchImpl.mockResolvedValueOnce(json({ ok: true }));

    const result = await client.control(req);

    expect(result).toEqual({ ok: true });
    expectRequest(fetchImpl, 'POST', '/api/control', req);
  });
});

describe('push notifications', () => {
  it('pushKey GETs /api/push/key', async () => {
    const { fetchImpl, api: client } = setup();
    const response = { publicKey: 'BPublicKey' };
    fetchImpl.mockResolvedValueOnce(json(response));

    const result = await client.pushKey();

    expect(result).toEqual(response);
    expectRequest(fetchImpl, 'GET', '/api/push/key');
  });

  it('pushSubscribe POSTs {subscription}', async () => {
    const { fetchImpl, api: client } = setup();
    const subscription: PushSubscriptionInput = {
      endpoint: 'https://push.example/abc',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' }
    };
    fetchImpl.mockResolvedValueOnce(noContent());

    const result = await client.pushSubscribe(subscription);

    expect(result).toBeUndefined();
    expectRequest(fetchImpl, 'POST', '/api/push/subscribe', { subscription });
  });

  it('pushUnsubscribe POSTs {endpoint}', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(noContent());

    const result = await client.pushUnsubscribe('https://push.example/abc');

    expect(result).toBeUndefined();
    expectRequest(fetchImpl, 'POST', '/api/push/unsubscribe', {
      endpoint: 'https://push.example/abc'
    });
  });

  it('pushTest POSTs /api/push/test and returns {sent}', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json({ sent: 2 }));

    const result = await client.pushTest();

    expect(result).toEqual({ sent: 2 });
    expectRequest(fetchImpl, 'POST', '/api/push/test');
  });
});

describe('errors', () => {
  it('maps a JSON 409 error body to ApiError with the server code and message', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json({ error: { code: 'stale_frame', message: 'x' } }, 409));
    const req: ControlRequest = {
      action: 'reload',
      sessionId: 's1',
      targetId: 'tab1',
      frameW: 1280,
      frameH: 720
    };

    const error = await expectApiError(client.control(req), 409, 'stale_frame', 'x');

    expect(error.message).toBe('x');
    expectRequest(fetchImpl, 'POST', '/api/control', req);
  });

  it('passes through other canonical error codes (410 expired)', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json({ error: { code: 'expired', message: 'Code expired' } }, 410));

    await expectApiError(client.pair('OLD', 'Pixel'), 410, 'expired', 'Code expired');
  });

  it('falls back to http_500 when a 500 response is not JSON', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(
      new Response('boom', { status: 500, headers: { 'Content-Type': 'text/plain' } })
    );

    const error = await expectApiError(client.me(), 500, 'http_500');

    expect(error.message.length).toBeGreaterThan(0);
  });

  it('falls back to http_<status> when a JSON error body has the wrong shape', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockResolvedValueOnce(json({ nope: true }, 502));

    await expectApiError(client.me(), 502, 'http_502');
  });

  it('maps fetch rejections to ApiError(0, "network", "Network error")', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockRejectedValueOnce(new TypeError('fetch failed'));

    await expectApiError(client.me(), 0, 'network', 'Network error');
    expectRequest(fetchImpl, 'GET', '/api/me');
  });

  it('maps non-Error fetch rejections to the same network ApiError', async () => {
    const { fetchImpl, api: client } = setup();
    fetchImpl.mockRejectedValueOnce('offline');

    await expectApiError(client.pushTest(), 0, 'network', 'Network error');
  });
});

describe('baseUrl and fetch resolution', () => {
  it('prefixes relative routes with baseUrl and strips trailing slashes', async () => {
    const { fetchImpl, api: client } = setup({ baseUrl: 'http://127.0.0.1:8790/' });
    fetchImpl.mockResolvedValueOnce(json(meResponse));

    await client.me();

    expectRequest(fetchImpl, 'GET', 'http://127.0.0.1:8790/api/me');
  });

  it('keeps baseUrl without a trailing slash intact', async () => {
    const { fetchImpl, api: client } = setup({ baseUrl: '/pocket' });
    fetchImpl.mockResolvedValueOnce(json([]));

    await client.listSessions('recent', 'x');

    expectRequest(fetchImpl, 'GET', '/pocket/api/sessions?scope=recent&q=x');
  });

  it('resolves globalThis.fetch lazily on each call', async () => {
    const first = createFetchMock().mockResolvedValueOnce(json(meResponse));
    const second = createFetchMock().mockResolvedValueOnce(
      json({ device: { id: 'dev2', name: 'Tab' }, serverVersion: '0.2.0' })
    );
    const client = createApi();

    vi.stubGlobal('fetch', first);
    const me1 = await client.me();
    vi.stubGlobal('fetch', second);
    const me2 = await client.me();

    expect(me1.device.id).toBe('dev1');
    expect(me2.device.id).toBe('dev2');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first.mock.calls[0]![0]).toBe('/api/me');
    expect(second.mock.calls[0]![0]).toBe('/api/me');
  });

  it('exports a default api instance using globalThis.fetch', async () => {
    const fetchMock = createFetchMock().mockResolvedValueOnce(json({ sent: 1 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await api.pushTest();

    expect(result).toEqual({ sent: 1 });
    expectRequest(fetchMock, 'POST', '/api/push/test');
  });
});


describe('PDF artifact reads', () => {
  it('uses the same credentials and encoded IDs for a cancellable, no-store byte request', async () => {
    const { api, fetchImpl } = setup();
    const signal = new AbortController().signal;
    const bytes = samplePdf();
    fetchImpl.mockResolvedValue(new Response(bytes, { headers: {
      'Content-Type': 'application/pdf', 'Content-Length': String(bytes.byteLength)
    } }));
    expect(Array.from(await api.getArtifactPdf('session 1', 'some/id', signal))).toEqual(Array.from(bytes));
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith('/api/sessions/session%201/artifacts/some%2Fid/pdf', {
      method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/pdf' }, signal
    });
  });

  it('rejects HTML, oversized responses, and short reads rather than passing them to a PDF worker', async () => {
    const { api, fetchImpl } = setup();
    const signal = new AbortController().signal;
    fetchImpl.mockResolvedValueOnce(new Response('not pdf', { headers: { 'Content-Type': 'text/html', 'Content-Length': '7' } }))
      .mockResolvedValueOnce(new Response('%PDF', { headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(MAX_PDF_ARTIFACT_BYTES + 1) } }))
      .mockResolvedValueOnce(new Response('%PDF', { headers: { 'Content-Type': 'application/pdf', 'Content-Length': '10' } }));
    await expectApiError(api.getArtifactPdf('s1', 'a', signal), 415, 'artifact_not_pdf');
    await expectApiError(api.getArtifactPdf('s1', 'a', signal), 415, 'artifact_not_pdf');
    await expectApiError(api.getArtifactPdf('s1', 'a', signal), 409, 'artifact_changed');
  });
});
