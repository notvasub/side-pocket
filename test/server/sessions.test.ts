import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionsService, type AgentChatLike } from '../../src/server/core/sessions.js';
import { DaemonClient } from '../../src/server/daemon/client.js';
import {
  mapChildSession,
  mapOptions,
  mapPreviewItems,
  mapSessionDetail,
  mapSessionSummary,
  mapTabs
} from '../../src/server/daemon/mappers.js';
import { mapTurnMessagesPage, mapTurnsPage } from '../../src/server/daemon/transcriptMappers.js';
import { AppError, NotFoundError } from '../../src/server/errors.js';
import { FakeDaemon, TrpcError, type RecordedRequest } from '../support/fakeDaemon.js';

const fakes: FakeDaemon[] = [];

afterEach(async () => {
  for (const fake of fakes.splice(0)) await fake.close();
});

function fixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../fixtures/daemon/${name}`, import.meta.url), 'utf8')) as T;
}

const tokensFor = (fake: FakeDaemon) => ({
  authHeader: async () => 'AsideDaemonSessionToken ' + fake.token,
  wsProtocol: async () => 'aside.daemon.auth.' + fake.token,
  invalidate: () => {},
  redact: (s: string) => s
});

interface Ctx {
  fake: FakeDaemon;
  client: DaemonClient;
  service: SessionsService;
  openChat: ReturnType<typeof vi.fn>;
}

async function setup(accountId = 0): Promise<Ctx> {
  const fake = await FakeDaemon.start();
  fakes.push(fake);
  const client = new DaemonClient({ baseUrl: fake.url, tokens: tokensFor(fake) });
  const openChat = vi.fn((): AgentChatLike => ({
    start: () => {},
    send: async () => ({ commandId: 'c1', duplicate: false }),
    close: () => {}
  }));
  const service = new SessionsService({ client, accountId, openChat });
  return { fake, client, service, openChat };
}

function reqSummary(req: RecordedRequest): { procedure: string | null; input: unknown } {
  return { procedure: req.procedure, input: req.input };
}

const SESSION_ID = 'demo-parent-id';
const CHILD_ID = 'demo-child-id';
const TURN_ID = '07d5f07b-ab6';
const TARGET_ID = 'demo-browser-tab';

describe('SessionsService', () => {
  describe('list', () => {
    it('queries sessions.listPreviewItems with recent defaults and maps the fixture', async () => {
      const { fake, service } = await setup();
      const raw = fixture('sessions.listPreviewItems.json');

      const result = await service.list();

      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]!.method).toBe('GET');
      expect(reqSummary(fake.requests[0]!)).toEqual({
        procedure: 'sessions.listPreviewItems',
        input: { accountId: 0, parent: 'root', archived: 'exclude', limit: 50 }
      });
      expect(result).toEqual(mapPreviewItems(raw));
      expect(result.length).toBeGreaterThan(0);
    });

    it('uses scope all limit 200, includes q when given and propagates accountId', async () => {
      const { fake, service } = await setup(7);
      const raw = fixture('sessions.listPreviewItems.json');

      const result = await service.list('all', 'needle');

      expect(fake.requests).toHaveLength(1);
      expect(reqSummary(fake.requests[0]!)).toEqual({
        procedure: 'sessions.listPreviewItems',
        input: { accountId: 7, parent: 'root', archived: 'exclude', limit: 200, q: 'needle' }
      });
      expect(result).toEqual(mapPreviewItems(raw));
    });
  });

  describe('get', () => {
    it('queries sessions.get and maps the fixture to SessionDetail', async () => {
      const { fake, service } = await setup();
      const raw = fixture('sessions.get.json');

      const result = await service.get(SESSION_ID);

      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]!.method).toBe('GET');
      expect(reqSummary(fake.requests[0]!)).toEqual({
        procedure: 'sessions.get',
        input: { accountId: 0, sessionId: SESSION_ID }
      });
      const expected = mapSessionDetail(raw);
      expect(expected).not.toBeNull();
      expect(result).toEqual(expected);
    });

    it('throws NotFoundError when the daemon returns NOT_FOUND', async () => {
      const { fake, service } = await setup();
      fake.setHandler('sessions.get', () => {
        throw new TrpcError('NOT_FOUND', 404);
      });

      let caught: unknown;
      try {
        await service.get('missing-session');
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(NotFoundError);
      expect((caught as AppError).status).toBe(404);
      expect((caught as AppError).code).toBe('not_found');
    });

    it('throws NotFoundError when the daemon returns a null result', async () => {
      const { fake, service } = await setup();
      fake.setHandler('sessions.get', () => undefined);

      await expect(service.get('missing-session')).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe('summary', () => {
    it('queries sessions.get and maps the fixture to SessionSummary', async () => {
      const { fake, service } = await setup();
      const raw = fixture('sessions.get.json');

      const result = await service.summary(SESSION_ID);

      expect(fake.requests).toHaveLength(1);
      expect(reqSummary(fake.requests[0]!)).toEqual({
        procedure: 'sessions.get',
        input: { accountId: 0, sessionId: SESSION_ID }
      });
      const expected = mapSessionSummary(raw);
      expect(expected).not.toBeNull();
      expect(result).toEqual(expected);
    });

    it('throws NotFoundError on NOT_FOUND or a null result', async () => {
      const { fake, service } = await setup();
      fake.setHandler('sessions.get', () => {
        throw new TrpcError('NOT_FOUND', 404);
      });
      await expect(service.summary('missing-session')).rejects.toBeInstanceOf(NotFoundError);

      fake.setHandler('sessions.get', () => undefined);
      await expect(service.summary('missing-session')).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe('children', () => {
    it('queries sessions.childSessions and maps non-null rows', async () => {
      const { fake, service } = await setup();
      const raw = fixture<unknown[]>('sessions.childSessions.json');

      const result = await service.children(SESSION_ID);

      expect(fake.requests).toHaveLength(1);
      expect(reqSummary(fake.requests[0]!)).toEqual({
        procedure: 'sessions.childSessions',
        input: { accountId: 0, parentId: SESSION_ID, archived: 'exclude' }
      });
      const expected = raw.map(mapChildSession).filter((item) => item !== null);
      expect(expected.length).toBeGreaterThan(0);
      expect(result).toEqual(expected);
    });

    it('drops unmappable rows', async () => {
      const { fake, service } = await setup();
      const raw = fixture<unknown[]>('sessions.childSessions.json');
      fake.setHandler('sessions.childSessions', () => [null, { id: 'no-parent' }, ...raw]);

      const result = await service.children(SESSION_ID);

      expect(result).toEqual(raw.map(mapChildSession).filter((item) => item !== null));
    });
  });

  describe('turns', () => {
    it('queries sessions.turns.list with limit 20 and omits cursor when not a number', async () => {
      const { fake, service } = await setup();
      const raw = fixture('sessions.turns.list.json');

      const result = await service.turns(SESSION_ID);

      expect(fake.requests).toHaveLength(1);
      expect(reqSummary(fake.requests[0]!)).toEqual({
        procedure: 'sessions.turns.list',
        input: { accountId: 0, sessionId: SESSION_ID, limit: 20 }
      });
      expect(fake.requests[0]!.input).not.toHaveProperty('cursor');
      expect(result).toEqual(mapTurnsPage(raw));
    });

    it('omits cursor when null and passes cursor when a number', async () => {
      const { fake, service } = await setup();
      const raw = fixture('sessions.turns.list.json');

      await service.turns(SESSION_ID, null);
      await service.turns(SESSION_ID, 12);

      expect(fake.requests).toHaveLength(2);
      expect(fake.requests[0]!.input).toEqual({
        accountId: 0,
        sessionId: SESSION_ID,
        limit: 20
      });
      expect(fake.requests[0]!.input).not.toHaveProperty('cursor');
      expect(fake.requests[1]!.input).toEqual({
        accountId: 0,
        sessionId: SESSION_ID,
        limit: 20,
        cursor: 12
      });
      expect(mapTurnsPage(raw).turns.length).toBeGreaterThan(0);
    });
  });

  describe('turnMessages', () => {
    it('queries sessions.turns.messages without cursor and maps the fixture', async () => {
      const { fake, service } = await setup();
      const raw = fixture<{ revision: number }>('sessions.turns.messages.json');

      const result = await service.turnMessages(SESSION_ID, TURN_ID, raw.revision);

      expect(fake.requests).toHaveLength(1);
      expect(reqSummary(fake.requests[0]!)).toEqual({
        procedure: 'sessions.turns.messages',
        input: {
          accountId: 0,
          sessionId: SESSION_ID,
          turnId: TURN_ID,
          revision: raw.revision,
          limit: 100
        }
      });
      expect(fake.requests[0]!.input).not.toHaveProperty('cursor');
      const expected = mapTurnMessagesPage(raw);
      expect(expected.messages.length).toBeGreaterThan(0);
      expect(result).toEqual(expected);
    });

    it('includes cursor when provided and omits it when null', async () => {
      const { fake, service } = await setup();
      const raw = fixture<{ revision: number }>('sessions.turns.messages.json');

      await service.turnMessages(SESSION_ID, TURN_ID, raw.revision, 5);
      await service.turnMessages(SESSION_ID, TURN_ID, raw.revision, null);

      expect(fake.requests).toHaveLength(2);
      expect(fake.requests[0]!.input).toEqual({
        accountId: 0,
        sessionId: SESSION_ID,
        turnId: TURN_ID,
        revision: raw.revision,
        limit: 100,
        cursor: 5
      });
      expect(fake.requests[1]!.input).toEqual({
        accountId: 0,
        sessionId: SESSION_ID,
        turnId: TURN_ID,
        revision: raw.revision,
        limit: 100
      });
      expect(fake.requests[1]!.input).not.toHaveProperty('cursor');
    });
  });

  describe('tabs', () => {
    it('queries sessions.tabs.list and sessions.get, mapping with activeTargetId null', async () => {
      const { fake, service } = await setup();
      const tabRows = fixture<unknown[]>('sessions.tabs.list.json');
      const detail = fixture('sessions.get.json');

      const result = await service.tabs(SESSION_ID);

      expect(fake.requests).toHaveLength(2);
      const byProcedure = new Map(fake.requests.map((r) => [r.procedure, reqSummary(r)]));
      expect(byProcedure.get('sessions.tabs.list')).toEqual({
        procedure: 'sessions.tabs.list',
        input: { accountId: 0, sessionId: SESSION_ID }
      });
      expect(byProcedure.get('sessions.get')).toEqual({
        procedure: 'sessions.get',
        input: { accountId: 0, sessionId: SESSION_ID }
      });
      const mappedDetail = mapSessionDetail(detail);
      expect(mappedDetail).not.toBeNull();
      expect(result).toEqual(
        mapTabs(tabRows, mappedDetail?.browser?.activeTargetId ?? null)
      );
      expect(result.length).toBeGreaterThan(0);
    });

    it('marks the active target from the session detail', async () => {
      const { fake, service } = await setup();
      const tabRows = fixture<unknown[]>('sessions.tabs.list.json');
      const detail = fixture<Record<string, unknown>>('sessions.get.json');
      fake.setHandler('sessions.get', () => ({
        ...detail,
        browserBinding: { profileId: 'p1', browserMode: 'default' },
        activeTabTargetId: TARGET_ID
      }));

      const result = await service.tabs(SESSION_ID);

      expect(result).toEqual(mapTabs(tabRows, TARGET_ID));
      expect(result[0]!.targetId).toBe(TARGET_ID);
      expect(result[0]!.isActive).toBe(true);
    });
  });

  describe('options', () => {
    it('queries all four sources (settings.get twice) and maps with mapOptions', async () => {
      const { fake, service } = await setup();
      const models = fixture('models.listAvailable.json');
      const profiles = fixture('cli.browserProfiles.json');
      const projects = fixture('projects.list.json');
      const settings = fixture<{ defaultModel: unknown; defaultPermissionMode: unknown }>(
        'settings.get.json'
      );
      fake.setHandler('settings.get', (input) => {
        const key = (input as { key?: string } | null)?.key;
        return key === 'defaultModel' ? settings.defaultModel : settings.defaultPermissionMode;
      });

      const result = await service.options();

      expect(fake.requests).toHaveLength(5);
      expect(fake.requests.map(reqSummary)).toEqual(
        expect.arrayContaining([
          { procedure: 'models.listAvailable', input: { accountId: 0 } },
          { procedure: 'cli.browserProfiles', input: { accountId: 0 } },
          { procedure: 'projects.list', input: { accountId: 0 } },
          { procedure: 'settings.get', input: { accountId: 0, key: 'defaultModel' } },
          { procedure: 'settings.get', input: { accountId: 0, key: 'defaultPermissionMode' } }
        ])
      );
      const expected = mapOptions({
        models,
        profiles,
        projects,
        settings: {
          defaultModel: settings.defaultModel,
          defaultPermissionMode: settings.defaultPermissionMode
        }
      });
      expect(result).toEqual(expected);
      expect(result.defaults.modelId).toBe('claude-code/claude-opus-5-5');
      expect(result.defaults.permissionMode).toBe('full-access');
    });
  });

  describe('captureViewport', () => {
    it('sends a capture.viewport mutation and returns the fixture dataUrl', async () => {
      const { fake, service } = await setup();
      const raw = fixture<{ dataUrl: string }>('capture.viewport.json');

      const result = await service.captureViewport(TARGET_ID);

      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]!.method).toBe('POST');
      expect(fake.requests[0]!.authorized).toBe(true);
      expect(reqSummary(fake.requests[0]!)).toEqual({
        procedure: 'capture.viewport',
        input: { targetId: TARGET_ID }
      });
      expect(result).toBe(raw.dataUrl);
    });

    it('rejects with bad_capture when dataUrl is not a data:image/ URL', async () => {
      const { fake, service } = await setup();
      fake.setHandler('capture.viewport', () => ({ dataUrl: 'x' }));

      let caught: unknown;
      try {
        await service.captureViewport(TARGET_ID);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AppError);
      const appErr = caught as AppError;
      expect(appErr.status).toBe(502);
      expect(appErr.code).toBe('bad_capture');
      expect(appErr.message).toBe('Capture failed');
    });

    it('rejects with bad_capture on missing or non-image dataUrl', async () => {
      const { fake, service } = await setup();
      fake.setHandler('capture.viewport', () => undefined);
      await expect(service.captureViewport(TARGET_ID)).rejects.toMatchObject({
        status: 502,
        code: 'bad_capture',
        message: 'Capture failed'
      });

      fake.setHandler('capture.viewport', () => ({ dataUrl: 'data:text/plain;base64,aGk=' }));
      await expect(service.captureViewport(TARGET_ID)).rejects.toMatchObject({
        status: 502,
        code: 'bad_capture',
        message: 'Capture failed'
      });
    });
  });
});

describe('changing a session model', () => {
  const initial = { id: 'claude-code/claude-haiku-5-5', effort: 'low', speed: 'standard' } as const;
  const req = { modelId: 'openai-codex/gpt-5.6-luna', effort: 'max', expected: initial };

  it('uses exact same-session daemon selection and starts no turn until a separate prompt', async () => {
    const { fake, service, openChat } = await setup(7);
    let backing = fixture<Record<string, unknown>>('sessions.get.json');
    fake.setHandler('sessions.get', () => backing);
    fake.setHandler('sessions.update', input => {
      backing = { ...backing, model: (input as { model: unknown }).model };
      return backing;
    });
    const options = await service.modelOptions(SESSION_ID);
    expect(options.current).toEqual(initial);
    expect(options.blockedReason).toBeNull();
    expect(options.models.find(m => m.id === req.modelId)).toEqual({
      id: req.modelId, label: 'GPT-5.6 Luna · openai-codex',
      efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], isDefault: false
    });

    const detail = await service.changeModel(SESSION_ID, req);
    const mutation = fake.requests.find(r => r.procedure === 'sessions.update');
    expect(mutation?.method).toBe('POST');
    expect(mutation?.authorized).toBe(true);
    expect(mutation?.input).toEqual({ accountId: 7, sessionId: SESSION_ID,
      model: { provider: 'openai-codex', modelId: 'gpt-5.6-luna', thinkingLevel: 'max', speed: 'standard' } });
    expect(detail).toMatchObject({
      id: SESSION_ID, modelLabel: 'gpt-5.6-luna', modelKey: req.modelId,
      browser: mapSessionDetail(fixture('sessions.get.json'))?.browser
    });
    expect(backing).toMatchObject({ permissionMode: 'full-access', transcriptRevision: 0, queuedMessages: [] });
    expect(openChat).not.toHaveBeenCalled();
    expect(fake.requests.some(r => r.procedure === 'sessions.create')).toBe(false);
    await service.prompt(SESSION_ID, 'Next in the same session');
    expect(openChat).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
    await expect(service.modelOptions(SESSION_ID)).resolves.toMatchObject({
      current: { id: req.modelId, effort: 'max', speed: 'standard' }
    });
  });

  it.each([
    { status: 'running' }, { status: 'suspended' }, { status: 'unknown' },
    { queuedMessages: [{}] }, { steeringMessages: [{}] }, { suspension: {} },
    { parentId: 'parent' }, { archivedAt: '2026-12-01' }, { harnessId: 'coder' }
  ])('does not mutate a blocked session: %j', async patch => {
    const { fake, service } = await setup();
    fake.setHandler('sessions.get', () => ({ ...fixture<Record<string, unknown>>('sessions.get.json'), ...patch }));
    await expect(service.modelOptions(SESSION_ID)).resolves.toMatchObject({ blockedReason: expect.any(String) });
    await expect(service.changeModel(SESSION_ID, req)).rejects.toMatchObject({ code: 'model_switch_blocked' });
    expect(fake.requests.some(r => r.procedure === 'sessions.update')).toBe(false);
  });

  it('never sends an unavailable model, unsupported reasoning, or a stale selection', async () => {
    const { fake, service } = await setup();
    await expect(service.changeModel(SESSION_ID, { ...req, modelId: 'other/gpt-5.6-luna' }))
      .rejects.toMatchObject({ code: 'model_unavailable' });
    await expect(service.changeModel(SESSION_ID, { ...req, effort: 'ultra' }))
      .rejects.toMatchObject({ code: 'effort_unavailable' });
    await expect(service.changeModel(SESSION_ID, { ...req, expected: { ...initial, effort: 'off' } }))
      .rejects.toMatchObject({ code: 'model_changed' });
    expect(fake.requests.some(r => r.procedure === 'sessions.update')).toBe(false);
  });

  it('keeps fast only when supported, and uses the actual single-off effort', async () => {
    const { fake, service } = await setup();
    let backing = fixture<Record<string, unknown>>('sessions.get.json');
    backing.model = { ...(backing.model as object), speed: 'fast' };
    fake.setHandler('sessions.get', () => backing);
    fake.setHandler('models.listAvailable', () => [
      { id: 'target', name: 'Fast off', provider: 'second', availableThinkingLevels: ['off'], supportsFastMode: true },
      { id: 'slow', name: 'Slow off', provider: 'second', availableThinkingLevels: ['off'] },
      { id: 'invalid', name: 'Unknown', provider: 'second', availableThinkingLevels: [] }
    ]);
    fake.setHandler('sessions.update', input => {
      backing = { ...backing, model: (input as { model: unknown }).model };
      return backing;
    });
    await service.changeModel(SESSION_ID, { modelId: 'second/target', effort: 'off', expected: { ...initial, speed: 'fast' } });
    await service.changeModel(SESSION_ID, { modelId: 'second/slow', effort: 'off',
      expected: { id: 'second/target', effort: 'off', speed: 'fast' } });
    expect(fake.requests.filter(r => r.procedure === 'sessions.update').map(r => r.input)).toEqual([
      { accountId: 0, sessionId: SESSION_ID, model: { provider: 'second', modelId: 'target', thinkingLevel: 'off', speed: 'fast' } },
      { accountId: 0, sessionId: SESSION_ID, model: { provider: 'second', modelId: 'slow', thinkingLevel: 'off', speed: 'standard' } }
    ]);
    expect((await service.modelOptions(SESSION_ID)).models.map(m => m.id)).toEqual(['second/target', 'second/slow']);
  });

  it('rejects a competing switch, prompt, queue or steer while one switch is in flight', async () => {
    const { fake, service, openChat } = await setup();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    fake.setHandler('sessions.update', async input => {
      await gate;
      return { ...fixture<Record<string, unknown>>('sessions.get.json'), model: (input as { model: unknown }).model };
    });
    const first = service.changeModel(SESSION_ID, req);
    try {
      await expect(service.changeModel(SESSION_ID, req)).rejects.toMatchObject({ code: 'session_busy' });
      await expect(service.prompt(SESSION_ID, 'Do not send')).rejects.toMatchObject({ code: 'model_changing' });
      await expect(service.steer(SESSION_ID, 'Do not steer')).rejects.toMatchObject({ code: 'model_changing' });
      await expect(service.queue(SESSION_ID, 'Do not queue')).rejects.toMatchObject({ code: 'model_changing' });
    } finally { release(); }
    await first;
    expect(openChat).not.toHaveBeenCalled();
    expect(fake.requests.filter(r => r.method === 'POST').map(r => r.procedure)).toEqual(['sessions.update']);
  });

  it('rejects a switch while a phone prompt is pending, preserving the submitted turn', async () => {
    const { fake, service, openChat } = await setup();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    openChat.mockImplementationOnce(() => ({
      start: () => {}, close: () => {},
      send: async () => { await gate; return { commandId: '1', duplicate: false }; }
    }));
    const sent = service.prompt(SESSION_ID, 'Still sending');
    try {
      await expect(service.changeModel(SESSION_ID, req)).rejects.toMatchObject({ code: 'session_busy' });
    } finally { release(); }
    await sent;
    expect(fake.requests.every(r => r.procedure !== 'sessions.update')).toBe(true);
  });

  it('does not treat an unconfirmed update as success and does not replay it automatically', async () => {
    const { fake, service } = await setup();
    fake.setHandler('sessions.update', () => fixture('sessions.get.json'));
    await expect(service.changeModel(SESSION_ID, req)).rejects.toMatchObject({ code: 'model_unconfirmed' });
    expect(fake.requests.filter(r => r.procedure === 'sessions.update')).toHaveLength(1);
  });
});
