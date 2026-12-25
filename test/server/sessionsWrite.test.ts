import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { SessionsService, type AgentChatLike } from '../../src/server/core/sessions.js';
import { DaemonClient } from '../../src/server/daemon/client.js';
import { toDaemonModelSelection } from '../../src/server/daemon/mappers.js';
import { AppError, BadRequestError, NotFoundError } from '../../src/server/errors.js';
import { FakeDaemon, type RecordedRequest } from '../support/fakeDaemon.js';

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

interface ChatStub {
  start: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

interface Ctx {
  fake: FakeDaemon;
  client: DaemonClient;
  service: SessionsService;
  openChat: ReturnType<typeof vi.fn>;
  chats: ChatStub[];
}

async function setup(
  accountId = 0,
  sendImpl: () => Promise<{ commandId: string; duplicate: boolean }> = async () => ({
    commandId: 'c1',
    duplicate: false
  })
): Promise<Ctx> {
  const fake = await FakeDaemon.start();
  fakes.push(fake);
  const client = new DaemonClient({ baseUrl: fake.url, tokens: tokensFor(fake) });
  const chats: ChatStub[] = [];
  const openChat = vi.fn((_sessionId: string): AgentChatLike => {
    const stub: ChatStub = {
      start: vi.fn(),
      send: vi.fn(sendImpl),
      close: vi.fn()
    };
    chats.push(stub);
    return stub as unknown as AgentChatLike;
  });
  const service = new SessionsService({ client, accountId, openChat });
  return { fake, client, service, openChat, chats };
}

function reqSummary(req: RecordedRequest): { procedure: string | null; input: unknown } {
  return { procedure: req.procedure, input: req.input };
}

function stubMutation(fake: FakeDaemon, procedure: string): void {
  fake.setHandler(procedure, () => fixture('sessions.get.json'));
}

const SESSION_ID = 'demo-parent-id';
const SUSPENDED_ID = 'demo-review-id';

describe('SessionsService write methods', () => {
  describe('prompt', () => {
    it('opens chat, starts, sends the prompt command and closes', async () => {
      const { fake, service, openChat, chats } = await setup();

      await service.prompt(SESSION_ID, 'Hello there');

      expect(fake.requests).toHaveLength(0);
      expect(openChat).toHaveBeenCalledTimes(1);
      expect(openChat).toHaveBeenCalledWith(SESSION_ID);
      const chat = chats[0]!;
      expect(chat.start).toHaveBeenCalledTimes(1);
      expect(chat.send).toHaveBeenCalledTimes(1);
      expect(chat.send).toHaveBeenCalledWith({ type: 'prompt', text: 'Hello there' });
      expect(chat.close).toHaveBeenCalledTimes(1);
      expect(chat.start.mock.invocationCallOrder[0]!).toBeLessThan(
        chat.send.mock.invocationCallOrder[0]!
      );
      expect(chat.send.mock.invocationCallOrder[0]!).toBeLessThan(
        chat.close.mock.invocationCallOrder[0]!
      );
    });

    it('create returns the new session id even when the first prompt fails (no duplicate on retry)', async () => {
      const { fake, service, chats } = await setup(0, async () => {
        throw new Error('ack timeout');
      });
      fake.setHandler('cli.resolveBrowserBinding', () => ({ profileId: 'p', browserMode: 'default' }));
      fake.setHandler('sessions.create', () => ({ id: 'new-1' }));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await expect(service.create({ prompt: 'hi', permissionMode: 'guard' })).resolves.toEqual({ id: 'new-1', promptFailed: true });
      } finally {
        errSpy.mockRestore();
      }
      expect(chats[0]?.close).toHaveBeenCalled();
    });

    it('closes the chat even when send rejects', async () => {
      const err = new Error('send failed');
      const { service, chats } = await setup(0, async () => {
        throw err;
      });

      await expect(service.prompt(SESSION_ID, 'Hello')).rejects.toBe(err);
      const chat = chats[0]!;
      expect(chat.start).toHaveBeenCalledTimes(1);
      expect(chat.send).toHaveBeenCalledWith({ type: 'prompt', text: 'Hello' });
      expect(chat.close).toHaveBeenCalledTimes(1);
    });

    it('rejects an empty prompt with ZodError without opening a chat', async () => {
      const { service, openChat } = await setup();

      await expect(service.prompt(SESSION_ID, '   ')).rejects.toBeInstanceOf(ZodError);
      expect(openChat).not.toHaveBeenCalled();
    });
  });

  describe('steer', () => {
    it('sends sessions.steer with accountId, sessionId and prompt', async () => {
      const { fake, service } = await setup(3);
      stubMutation(fake, 'sessions.steer');

      await service.steer(SESSION_ID, 'Change course');

      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]!.method).toBe('POST');
      expect(reqSummary(fake.requests[0]!)).toEqual({
        procedure: 'sessions.steer',
        input: { accountId: 3, sessionId: SESSION_ID, prompt: 'Change course' }
      });
    });

    it('rejects an empty prompt with ZodError', async () => {
      const { fake, service } = await setup();
      await expect(service.steer(SESSION_ID, '')).rejects.toBeInstanceOf(ZodError);
      expect(fake.requests).toHaveLength(0);
    });
  });

  describe('queue', () => {
    it('sends sessions.queue with accountId, sessionId and prompt', async () => {
      const { fake, service } = await setup();
      fake.setHandler('sessions.queue', () => fixture('sessions.queue.json'));

      await service.queue(SESSION_ID, 'Later task');

      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]!.method).toBe('POST');
      expect(reqSummary(fake.requests[0]!)).toEqual({
        procedure: 'sessions.queue',
        input: { accountId: 0, sessionId: SESSION_ID, prompt: 'Later task' }
      });
    });

    it('rejects an empty prompt with ZodError', async () => {
      const { fake, service } = await setup();
      await expect(service.queue(SESSION_ID, ' ')).rejects.toBeInstanceOf(ZodError);
      expect(fake.requests).toHaveLength(0);
    });
  });

  describe('queueRemove', () => {
    it('reads sessions.get and passes the raw queued object to sessions.removeQueuedMessage', async () => {
      const { fake, service } = await setup();
      const raw = fixture<{ queuedMessages: Array<Record<string, unknown>> }>(
        'sessions.get.queued.json'
      );
      const queued = raw.queuedMessages[0]!;
      fake.setHandler('sessions.get', () => raw);
      stubMutation(fake, 'sessions.removeQueuedMessage');

      await service.queueRemove(SESSION_ID, queued.timestamp as number);

      expect(fake.requests).toHaveLength(2);
      expect(reqSummary(fake.requests[0]!)).toEqual({
        procedure: 'sessions.get',
        input: { accountId: 0, sessionId: SESSION_ID }
      });
      expect(fake.requests[1]!.method).toBe('POST');
      expect(reqSummary(fake.requests[1]!)).toEqual({
        procedure: 'sessions.removeQueuedMessage',
        input: { accountId: 0, sessionId: SESSION_ID, message: queued }
      });
    });

    it('throws NotFoundError when the timestamp is not queued', async () => {
      const { fake, service } = await setup();
      fake.setHandler('sessions.get', () => fixture('sessions.get.queued.json'));

      await expect(service.queueRemove(SESSION_ID, 123)).rejects.toMatchObject({
        status: 404,
        code: 'not_found',
        message: 'Queued message not found'
      });
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]!.procedure).toBe('sessions.get');
    });
  });

  describe('queueUpdate', () => {
    it('reads sessions.get and sends the raw queued object plus text to sessions.updateQueuedMessage', async () => {
      const { fake, service } = await setup(2);
      const raw = fixture<{ queuedMessages: Array<Record<string, unknown>> }>(
        'sessions.get.queued.json'
      );
      const queued = raw.queuedMessages[0]!;
      fake.setHandler('sessions.get', () => raw);
      stubMutation(fake, 'sessions.updateQueuedMessage');

      await service.queueUpdate(SESSION_ID, queued.timestamp as number, 'Edited');

      expect(fake.requests).toHaveLength(2);
      expect(reqSummary(fake.requests[0]!)).toEqual({
        procedure: 'sessions.get',
        input: { accountId: 2, sessionId: SESSION_ID }
      });
      expect(fake.requests[1]!.method).toBe('POST');
      expect(reqSummary(fake.requests[1]!)).toEqual({
        procedure: 'sessions.updateQueuedMessage',
        input: { accountId: 2, sessionId: SESSION_ID, message: queued, text: 'Edited' }
      });
    });

    it('throws NotFoundError when the timestamp is not queued', async () => {
      const { fake, service } = await setup();
      fake.setHandler('sessions.get', () => fixture('sessions.get.queued.json'));

      await expect(service.queueUpdate(SESSION_ID, 999, 'Edited')).rejects.toBeInstanceOf(
        NotFoundError
      );
      expect(fake.requests).toHaveLength(1);
    });
  });

  describe('simple session mutations', () => {
    const cases: Array<[string, 'interrupt' | 'abort' | 'archive' | 'markRead', string]> = [
      ['interrupt', 'interrupt', 'sessions.interrupt'],
      ['abort', 'abort', 'sessions.abort'],
      ['archive', 'archive', 'sessions.archive'],
      ['markRead', 'markRead', 'sessions.markRead']
    ];

    for (const [label, method, procedure] of cases) {
      it(`${label} sends ${procedure} with accountId and sessionId`, async () => {
        const { fake, service } = await setup(5);
        stubMutation(fake, procedure);

        await service[method](SESSION_ID);

        expect(fake.requests).toHaveLength(1);
        expect(fake.requests[0]!.method).toBe('POST');
        expect(fake.requests[0]!.authorized).toBe(true);
        expect(reqSummary(fake.requests[0]!)).toEqual({
          procedure,
          input: { accountId: 5, sessionId: SESSION_ID }
        });
      });
    }
  });

  describe('resolveSuspension', () => {
    it('sends the approval fixture resolve payload', async () => {
      const { fake, service } = await setup();
      const fx = fixture<{
        session: unknown;
        resolve: Record<string, unknown>;
      }>('suspension.approval.json');
      fake.setHandler('sessions.get', () => fx.session);
      stubMutation(fake, 'sessions.resolveSuspension');

      await service.resolveSuspension(SUSPENDED_ID, {
        action: 'resolve',
        toolCallId: 'demo-approval-tool',
        suspensionId: 'park:demo-approval-tool:0',
        response: { kind: 'approval', approved: true }
      });

      expect(fake.requests).toHaveLength(2);
      expect(reqSummary(fake.requests[0]!)).toEqual({
        procedure: 'sessions.get',
        input: { accountId: 0, sessionId: SUSPENDED_ID }
      });
      expect(fake.requests[1]!.method).toBe('POST');
      expect(reqSummary(fake.requests[1]!)).toEqual({
        procedure: 'sessions.resolveSuspension',
        input: fx.resolve
      });
    });

    it('sends the question fixture resolve payload', async () => {
      const { fake, service } = await setup();
      const fx = fixture<{
        session: unknown;
        resolve: Record<string, unknown>;
      }>('suspension.question.json');
      fake.setHandler('sessions.get', () => fx.session);
      stubMutation(fake, 'sessions.resolveSuspension');

      await service.resolveSuspension(SUSPENDED_ID, {
        action: 'resolve',
        toolCallId: 'demo-question-tool',
        suspensionId: 'ask:demo-question-tool:0',
        response: { kind: 'question', optionIds: ['0'] }
      });

      expect(fake.requests).toHaveLength(2);
      expect(reqSummary(fake.requests[1]!)).toEqual({
        procedure: 'sessions.resolveSuspension',
        input: fx.resolve
      });
    });

    it('rejects a non-resolve action with BadRequestError', async () => {
      const { fake, service } = await setup();

      await expect(
        service.resolveSuspension(SUSPENDED_ID, {
          action: 'reject',
          toolCallId: 'demo-approval-tool',
          suspensionId: 'park:demo-approval-tool:0',
          error: 'Dismissed from aside-pocket'
        })
      ).rejects.toBeInstanceOf(BadRequestError);
      expect(fake.requests).toHaveLength(0);
    });
  });

  describe('rejectSuspension', () => {
    it('sends the approval fixture reject payload', async () => {
      const { fake, service } = await setup();
      const fx = fixture<{
        session: unknown;
        reject: Record<string, unknown>;
      }>('suspension.approval.json');
      fake.setHandler('sessions.get', () => fx.session);
      stubMutation(fake, 'sessions.rejectSuspension');

      await service.rejectSuspension(SUSPENDED_ID, {
        action: 'reject',
        toolCallId: 'demo-approval-tool',
        suspensionId: 'park:demo-approval-tool:0',
        error: 'Dismissed from aside-pocket'
      });

      expect(fake.requests).toHaveLength(2);
      expect(reqSummary(fake.requests[0]!)).toEqual({
        procedure: 'sessions.get',
        input: { accountId: 0, sessionId: SUSPENDED_ID }
      });
      expect(fake.requests[1]!.method).toBe('POST');
      expect(reqSummary(fake.requests[1]!)).toEqual({
        procedure: 'sessions.rejectSuspension',
        input: fx.reject
      });
    });

    it('sends the question fixture reject payload', async () => {
      const { fake, service } = await setup();
      const fx = fixture<{
        session: unknown;
        reject: Record<string, unknown>;
      }>('suspension.question.json');
      fake.setHandler('sessions.get', () => fx.session);
      stubMutation(fake, 'sessions.rejectSuspension');

      await service.rejectSuspension(SUSPENDED_ID, {
        action: 'reject',
        toolCallId: 'demo-question-tool',
        suspensionId: 'ask:demo-question-tool:0',
        error: 'Dismissed from aside-pocket'
      });

      expect(fake.requests).toHaveLength(2);
      expect(reqSummary(fake.requests[1]!)).toEqual({
        procedure: 'sessions.rejectSuspension',
        input: fx.reject
      });
    });

    it('rejects a non-reject action with BadRequestError', async () => {
      const { fake, service } = await setup();

      await expect(
        service.rejectSuspension(SUSPENDED_ID, {
          action: 'resolve',
          toolCallId: 'demo-question-tool',
          suspensionId: 'ask:demo-question-tool:0',
          response: { kind: 'question', optionIds: ['0'] }
        })
      ).rejects.toBeInstanceOf(BadRequestError);
      expect(fake.requests).toHaveLength(0);
    });
  });

  describe('create', () => {
    it('resolves binding, creates the session without profileId, then prompts in order', async () => {
      const { fake, service, openChat, chats } = await setup();
      const binding = fixture('cli.resolveBrowserBinding.json');
      const created = fixture<{ id: string }>('sessions.create.json');

      const result = await service.create({ prompt: 'Hello', permissionMode: 'guard' });

      expect(result).toEqual({ id: created.id });
      expect(fake.requests).toHaveLength(2);
      expect(fake.requests.map(reqSummary)).toEqual([
        {
          procedure: 'cli.resolveBrowserBinding',
          input: { accountId: 0, browserMode: 'default' }
        },
        {
          procedure: 'sessions.create',
          input: {
            accountId: 0,
            trigger: { type: 'user', source: 'aside-pocket' },
            ephemeral: false,
            incognito: false,
            permissionMode: 'guard',
            browserBinding: binding
          }
        }
      ]);
      expect(fake.requests[0]!.method).toBe('GET');
      expect(fake.requests[1]!.method).toBe('POST');
      expect(fake.requests[1]!.input).not.toHaveProperty('model');
      expect(fake.requests[1]!.input).not.toHaveProperty('projectId');
      expect(openChat).toHaveBeenCalledTimes(1);
      expect(openChat).toHaveBeenCalledWith(created.id);
      const chat = chats[0]!;
      expect(chat.start.mock.invocationCallOrder[0]!).toBeLessThan(
        chat.send.mock.invocationCallOrder[0]!
      );
      expect(chat.send).toHaveBeenCalledWith({ type: 'prompt', text: 'Hello' });
      expect(chat.close).toHaveBeenCalledTimes(1);
    });

    it('passes profileId, incognito, model, effort and projectId through with the right order', async () => {
      const { fake, service, openChat, chats } = await setup(4);
      const binding = fixture('cli.resolveBrowserBinding.json');
      const created = fixture<{ id: string }>('sessions.create.json');

      const result = await service.create({
        prompt: 'Do the thing',
        modelId: 'claude-code/claude-opus-5-5',
        effort: 'high',
        permissionMode: 'full-access',
        profileId: 'profile-123',
        incognito: true,
        projectId: 'project-9'
      });

      expect(result).toEqual({ id: created.id });
      expect(fake.requests.map(reqSummary)).toEqual([
        {
          procedure: 'cli.resolveBrowserBinding',
          input: { accountId: 4, profileId: 'profile-123', browserMode: 'incognito' }
        },
        {
          procedure: 'sessions.create',
          input: {
            accountId: 4,
            trigger: { type: 'user', source: 'aside-pocket' },
            ephemeral: false,
            incognito: true,
            permissionMode: 'full-access',
            browserBinding: binding,
            model: toDaemonModelSelection('claude-code/claude-opus-5-5', 'high'),
            projectId: 'project-9'
          }
        }
      ]);
      expect(openChat).toHaveBeenCalledWith(created.id);
      expect(chats[0]!.send).toHaveBeenCalledWith({ type: 'prompt', text: 'Do the thing' });
      expect(chats[0]!.close).toHaveBeenCalledTimes(1);
    });

    it('throws bad_create when sessions.create returns no id and does not prompt', async () => {
      const { fake, service, openChat } = await setup();
      fake.setHandler('sessions.create', () => ({}));

      let caught: unknown;
      try {
        await service.create({ prompt: 'Hello', permissionMode: 'guard' });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AppError);
      expect(caught).toMatchObject({
        status: 502,
        code: 'bad_create',
        message: 'Session was not created'
      });
      expect(openChat).not.toHaveBeenCalled();
    });

    it('rejects an invalid request with ZodError before calling the daemon', async () => {
      const { fake, service, openChat } = await setup();

      await expect(
        service.create({ prompt: '', permissionMode: 'guard' })
      ).rejects.toBeInstanceOf(ZodError);
      expect(fake.requests).toHaveLength(0);
      expect(openChat).not.toHaveBeenCalled();
    });
  });
});
