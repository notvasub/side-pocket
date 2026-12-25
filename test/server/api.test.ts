import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import type { AppEnv } from '../../src/server/auth/middleware.js';
import type { SessionsService } from '../../src/server/core/sessions.js';
import { DaemonError } from '../../src/server/daemon/client.js';
import { BadRequestError, NotFoundError } from '../../src/server/errors.js';
import { httpError, sessionRoutes } from '../../src/server/http/api.js';
import {
  PromptRequestSchema,
  type NewSessionRequest,
  OptionsResponse,
  SessionDetail,
  SessionSummary,
  SubagentSummary,
  SuspensionRequest,
  TabSummary,
  TurnMessagesPage,
  TurnsPage
} from '../../src/shared/types.js';

function makeStub() {
  return {
    list: vi.fn(),
    get: vi.fn(),
    children: vi.fn(),
    turns: vi.fn(),
    turnMessages: vi.fn(),
    tabs: vi.fn(),
    options: vi.fn(),
    create: vi.fn(),
    prompt: vi.fn(),
    steer: vi.fn(),
    queue: vi.fn(),
    queueRemove: vi.fn(),
    queueUpdate: vi.fn(),
    interrupt: vi.fn(),
    abort: vi.fn(),
    archive: vi.fn(),
    markRead: vi.fn(),
    resolveSuspension: vi.fn(),
    rejectSuspension: vi.fn()
  };
}

type Stub = ReturnType<typeof makeStub>;

let stub: Stub;
let app: Hono<AppEnv>;

beforeEach(() => {
  stub = makeStub();
  stub.list.mockResolvedValue([] as SessionSummary[]);
  stub.get.mockResolvedValue({ id: 's1' } as unknown as SessionDetail);
  stub.children.mockResolvedValue([] as SubagentSummary[]);
  stub.turns.mockResolvedValue({ turns: [], nextCursor: null } as TurnsPage);
  stub.turnMessages.mockResolvedValue({ messages: [], nextCursor: null } as TurnMessagesPage);
  stub.tabs.mockResolvedValue([] as TabSummary[]);
  stub.options.mockResolvedValue({
    models: [],
    profiles: [],
    projects: [],
    defaults: { modelId: null, effort: null, permissionMode: 'guard', profileId: null }
  } as OptionsResponse);
  stub.create.mockResolvedValue({ id: 'new-session-id' });
  stub.prompt.mockResolvedValue(undefined);
  stub.steer.mockResolvedValue(undefined);
  stub.queue.mockResolvedValue(undefined);
  stub.queueRemove.mockResolvedValue(undefined);
  stub.queueUpdate.mockResolvedValue(undefined);
  stub.interrupt.mockResolvedValue(undefined);
  stub.abort.mockResolvedValue(undefined);
  stub.archive.mockResolvedValue(undefined);
  stub.markRead.mockResolvedValue(undefined);
  stub.resolveSuspension.mockResolvedValue(undefined);
  stub.rejectSuspension.mockResolvedValue(undefined);

  app = new Hono<AppEnv>();
  app.onError((e, c) => {
    const r = httpError(e);
    return c.json(r.body, r.status as ContentfulStatusCode);
  });
  app.route('/api', sessionRoutes({ sessions: stub as unknown as SessionsService }));
});

function postJson(path: string, body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  };
}

const VALID_NEW_SESSION: NewSessionRequest = {
  prompt: 'Hello there',
  permissionMode: 'guard'
};

describe('sessionRoutes', () => {
  describe('GET routes', () => {
    it('GET /api/sessions defaults to recent scope with no q', async () => {
      const res = await app.request('/api/sessions');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([]);
      expect(stub.list).toHaveBeenCalledWith('recent', undefined);
    });

    it('GET /api/sessions?scope=all passes all and trimmed/truncated q', async () => {
      const longQ = '  ' + 'x'.repeat(250) + '  ';
      const res = await app.request('/api/sessions?scope=all&q=' + encodeURIComponent(longQ));
      expect(res.status).toBe(200);
      expect(stub.list).toHaveBeenCalledWith('all', 'x'.repeat(200));
    });

    it('GET /api/sessions?scope=other falls back to recent and blank q is undefined', async () => {
      const res = await app.request('/api/sessions?scope=other&q=' + encodeURIComponent('   '));
      expect(res.status).toBe(200);
      expect(stub.list).toHaveBeenCalledWith('recent', undefined);
    });

    it('GET /api/sessions/:id returns the detail', async () => {
      const detail = { id: 's1', title: 'Hi' } as unknown as SessionDetail;
      stub.get.mockResolvedValue(detail);
      const res = await app.request('/api/sessions/s1');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(detail);
      expect(stub.get).toHaveBeenCalledWith('s1');
    });

    it('GET /api/sessions/:id/turns without cursor passes null', async () => {
      const page: TurnsPage = { turns: [], nextCursor: null };
      stub.turns.mockResolvedValue(page);
      const res = await app.request('/api/sessions/s1/turns');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(page);
      expect(stub.turns).toHaveBeenCalledWith('s1', null);
    });

    it('GET /api/sessions/:id/turns?cursor=12 passes parsed cursor', async () => {
      const res = await app.request('/api/sessions/s1/turns?cursor=12');
      expect(res.status).toBe(200);
      expect(stub.turns).toHaveBeenCalledWith('s1', 12);
    });

    it('GET /api/sessions/:id/turns with non-numeric cursor is 400', async () => {
      const res = await app.request('/api/sessions/s1/turns?cursor=abc');
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: { code: 'invalid_input', message: 'Invalid cursor' }
      });
      expect(stub.turns).not.toHaveBeenCalled();
    });

    it('GET /api/sessions/:id/turns with negative cursor is 400', async () => {
      const res = await app.request('/api/sessions/s1/turns?cursor=-1');
      expect(res.status).toBe(400);
      expect(stub.turns).not.toHaveBeenCalled();
    });

    it('GET /api/sessions/:id/turns/:turnId passes revision and cursor', async () => {
      const page: TurnMessagesPage = { messages: [], nextCursor: 7 };
      stub.turnMessages.mockResolvedValue(page);
      const res = await app.request('/api/sessions/s1/turns/t1?revision=2&cursor=3');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(page);
      expect(stub.turnMessages).toHaveBeenCalledWith('s1', 't1', 2, 3);
    });

    it('GET /api/sessions/:id/turns/:turnId without cursor passes null', async () => {
      const res = await app.request('/api/sessions/s1/turns/t1?revision=0');
      expect(res.status).toBe(200);
      expect(stub.turnMessages).toHaveBeenCalledWith('s1', 't1', 0, null);
    });

    it('GET /api/sessions/:id/turns/:turnId without revision is 400', async () => {
      const res = await app.request('/api/sessions/s1/turns/t1');
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('invalid_input');
      expect(stub.turnMessages).not.toHaveBeenCalled();
    });

    it('GET /api/sessions/:id/turns/:turnId with non-numeric revision is 400', async () => {
      const res = await app.request('/api/sessions/s1/turns/t1?revision=abc');
      expect(res.status).toBe(400);
      expect(stub.turnMessages).not.toHaveBeenCalled();
    });

    it('GET /api/sessions/:id/children returns children', async () => {
      const children = [{ id: 'c1' }] as unknown as SubagentSummary[];
      stub.children.mockResolvedValue(children);
      const res = await app.request('/api/sessions/s1/children');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(children);
      expect(stub.children).toHaveBeenCalledWith('s1');
    });

    it('GET /api/sessions/:id/tabs returns tabs', async () => {
      const tabs = [{ targetId: 't1' }] as unknown as TabSummary[];
      stub.tabs.mockResolvedValue(tabs);
      const res = await app.request('/api/sessions/s1/tabs');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(tabs);
      expect(stub.tabs).toHaveBeenCalledWith('s1');
    });

    it('GET /api/options returns options', async () => {
      const res = await app.request('/api/options');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        models: [],
        profiles: [],
        projects: [],
        defaults: { modelId: null, effort: null, permissionMode: 'guard', profileId: null }
      });
      expect(stub.options).toHaveBeenCalledWith();
    });
  });

  describe('POST /api/sessions', () => {
    it('creates a session and returns 201 {id}', async () => {
      const res = await app.request('/api/sessions', postJson('/api/sessions', VALID_NEW_SESSION));
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ id: 'new-session-id' });
      expect(stub.create).toHaveBeenCalledWith(VALID_NEW_SESSION);
    });

    it('returns 400 invalid_input for a schema-invalid body', async () => {
      const res = await app.request(
        '/api/sessions',
        postJson('/api/sessions', { prompt: '', permissionMode: 'guard' })
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: { code: 'invalid_input', message: 'Invalid input' }
      });
      expect(stub.create).not.toHaveBeenCalled();
    });

    it('returns 400 invalid_input for malformed JSON', async () => {
      const res = await app.request('/api/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not json'
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: { code: 'invalid_input', message: 'Invalid JSON' }
      });
      expect(stub.create).not.toHaveBeenCalled();
    });
  });

  describe('POST prompt/steer/queue', () => {
    it.each([
      ['prompt', 'prompt'],
      ['steer', 'steer'],
      ['queue', 'queue']
    ] as const)('POST /api/sessions/:id/%s calls %s and returns 204', async (path, method) => {
      const res = await app.request(
        `/api/sessions/s1/${path}`,
        postJson(`/api/sessions/s1/${path}`, { prompt: '  hi  ' })
      );
      expect(res.status).toBe(204);
      expect(await res.text()).toBe('');
      expect(stub[method]).toHaveBeenCalledWith('s1', 'hi');
    });

    it.each(['prompt', 'steer', 'queue'])('rejects an empty prompt on %s', async (path) => {
      const res = await app.request(
        `/api/sessions/s1/${path}`,
        postJson(`/api/sessions/s1/${path}`, { prompt: '' })
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: { code: 'invalid_input', message: 'Invalid input' }
      });
      expect(stub.prompt).not.toHaveBeenCalled();
      expect(stub.steer).not.toHaveBeenCalled();
      expect(stub.queue).not.toHaveBeenCalled();
    });

    it.each(['prompt', 'steer', 'queue'])('rejects bad JSON on %s', async (path) => {
      const res = await app.request(`/api/sessions/s1/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not-json'
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: { code: 'invalid_input', message: 'Invalid JSON' }
      });
    });
  });

  describe('POST queue/remove and queue/update', () => {
    it('POST /api/sessions/:id/queue/remove passes the timestamp', async () => {
      const res = await app.request(
        '/api/sessions/s1/queue/remove',
        postJson('/api/sessions/s1/queue/remove', { message: { timestamp: 1234.5 } })
      );
      expect(res.status).toBe(204);
      expect(stub.queueRemove).toHaveBeenCalledWith('s1', 1234.5);
    });

    it('POST /api/sessions/:id/queue/update passes timestamp and text', async () => {
      const res = await app.request(
        '/api/sessions/s1/queue/update',
        postJson('/api/sessions/s1/queue/update', {
          message: { timestamp: 99 },
          text: '  edited  '
        })
      );
      expect(res.status).toBe(204);
      expect(stub.queueUpdate).toHaveBeenCalledWith('s1', 99, 'edited');
    });

    it('rejects missing timestamp', async () => {
      const res = await app.request(
        '/api/sessions/s1/queue/remove',
        postJson('/api/sessions/s1/queue/remove', { message: {} })
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: { code: 'invalid_input', message: 'Invalid input' }
      });
      expect(stub.queueRemove).not.toHaveBeenCalled();
    });
  });

  describe('POST interrupt/abort/archive/read', () => {
    it.each([
      ['interrupt', 'interrupt'],
      ['abort', 'abort'],
      ['archive', 'archive'],
      ['read', 'markRead']
    ] as const)('POST /api/sessions/:id/%s calls %s and returns 204', async (path, method) => {
      const res = await app.request(`/api/sessions/s1/${path}`, { method: 'POST' });
      expect(res.status).toBe(204);
      expect(stub[method]).toHaveBeenCalledWith('s1');
    });
  });

  describe('POST suspension', () => {
    const resolveBody: SuspensionRequest = {
      action: 'resolve',
      toolCallId: 'tc1',
      response: { kind: 'approval', approved: true }
    };
    const rejectBody: SuspensionRequest = {
      action: 'reject',
      toolCallId: 'tc1',
      error: 'nope'
    };

    it('resolve action calls resolveSuspension', async () => {
      const res = await app.request(
        '/api/sessions/s1/suspension',
        postJson('/api/sessions/s1/suspension', resolveBody)
      );
      expect(res.status).toBe(204);
      expect(stub.resolveSuspension).toHaveBeenCalledWith('s1', resolveBody);
      expect(stub.rejectSuspension).not.toHaveBeenCalled();
    });

    it('reject action calls rejectSuspension', async () => {
      const res = await app.request(
        '/api/sessions/s1/suspension',
        postJson('/api/sessions/s1/suspension', rejectBody)
      );
      expect(res.status).toBe(204);
      expect(stub.rejectSuspension).toHaveBeenCalledWith('s1', rejectBody);
      expect(stub.resolveSuspension).not.toHaveBeenCalled();
    });

    it('invalid suspension body is 400', async () => {
      const res = await app.request(
        '/api/sessions/s1/suspension',
        postJson('/api/sessions/s1/suspension', { action: 'resolve', toolCallId: 'tc1' })
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: { code: 'invalid_input', message: 'Invalid input' }
      });
      expect(stub.resolveSuspension).not.toHaveBeenCalled();
    });
  });

  describe('id validation', () => {
    it.each(['a/b', '../x'])('rejects bad session id %s on GET and POST', async (badId) => {
      const encoded = encodeURIComponent(badId);
      const getRes = await app.request(`/api/sessions/${encoded}`);
      expect(getRes.status).toBe(400);
      expect(await getRes.json()).toEqual({
        error: { code: 'invalid_input', message: 'Invalid id' }
      });
      expect(stub.get).not.toHaveBeenCalled();

      const postRes = await app.request(`/api/sessions/${encoded}/interrupt`, { method: 'POST' });
      expect(postRes.status).toBe(400);
      expect(await postRes.json()).toEqual({
        error: { code: 'invalid_input', message: 'Invalid id' }
      });
      expect(stub.interrupt).not.toHaveBeenCalled();
    });

    it('rejects a bad turnId', async () => {
      const res = await app.request(
        `/api/sessions/s1/turns/${encodeURIComponent('a/b')}?revision=1`
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: { code: 'invalid_input', message: 'Invalid id' }
      });
      expect(stub.turnMessages).not.toHaveBeenCalled();
    });

    it('accepts ids with dots, colons, underscores and dashes', async () => {
      const res = await app.request('/api/sessions/sess_1.a-b:c');
      expect(res.status).toBe(200);
      expect(stub.get).toHaveBeenCalledWith('sess_1.a-b:c');
    });
  });

  describe('error mapping through httpError', () => {
    it('maps NotFoundError to 404 not_found', async () => {
      stub.get.mockRejectedValue(new NotFoundError('Session not found'));
      const res = await app.request('/api/sessions/missing');
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        error: { code: 'not_found', message: 'Session not found' }
      });
    });

    it('maps DaemonError to 502 daemon_error without the daemon message', async () => {
      stub.list.mockRejectedValue(
        new DaemonError('INTERNAL', 'secret daemon token XYZ leaked', 'sessions.listPreviewItems', 500)
      );
      const res = await app.request('/api/sessions');
      expect(res.status).toBe(502);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({
        error: { code: 'daemon_error', message: 'Aside daemon request failed' }
      });
      expect(text).not.toContain('secret daemon token');
    });

    it('maps a plain Error to 500 internal', async () => {
      stub.options.mockRejectedValue(new Error('boom'));
      const res = await app.request('/api/options');
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: { code: 'internal', message: 'Internal error' }
      });
    });

    it('maps BadRequestError from a service to 400', async () => {
      stub.prompt.mockRejectedValue(new BadRequestError('nope'));
      const res = await app.request(
        '/api/sessions/s1/prompt',
        postJson('/api/sessions/s1/prompt', { prompt: 'hi' })
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: { code: 'invalid_input', message: 'nope' }
      });
    });
  });
});

describe('httpError', () => {
  it('preserves AppError status, code and message', () => {
    const result = httpError(new NotFoundError('Session not found'));
    expect(result).toEqual({
      status: 404,
      body: { error: { code: 'not_found', message: 'Session not found' } }
    });
  });

  it('maps ZodError to 400 invalid_input', () => {
    let zodErr: unknown;
    try {
      PromptRequestSchema.parse({ prompt: '' });
    } catch (err) {
      zodErr = err;
    }
    expect(zodErr).toBeInstanceOf(ZodError);
    expect(httpError(zodErr)).toEqual({
      status: 400,
      body: { error: { code: 'invalid_input', message: 'Invalid input' } }
    });
  });

  it('hides the daemon message and maps unknown values to 500', () => {
    expect(httpError(new DaemonError('X', 'daemon secret', 'p', 500))).toEqual({
      status: 502,
      body: { error: { code: 'daemon_error', message: 'Aside daemon request failed' } }
    });
    expect(httpError('a string')).toEqual({
      status: 500,
      body: { error: { code: 'internal', message: 'Internal error' } }
    });
  });
});
