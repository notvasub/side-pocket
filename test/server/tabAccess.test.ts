import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionsService, type AgentChatLike } from '../../src/server/core/sessions.js';
import { DaemonClient } from '../../src/server/daemon/client.js';
import { mapTabs } from '../../src/server/daemon/mappers.js';
import { TabAccessError } from '../../src/server/errors.js';
import { FakeDaemon, TrpcError } from '../support/fakeDaemon.js';

const fakes: FakeDaemon[] = [];

afterEach(async () => {
  for (const fake of fakes.splice(0)) await fake.close();
});

const tokensFor = (fake: FakeDaemon) => ({
  authHeader: async () => 'AsideDaemonSessionToken ' + fake.token,
  wsProtocol: async () => 'aside.daemon.auth.' + fake.token,
  invalidate: () => {},
  redact: (s: string) => s
});

type Row = Record<string, unknown>;

const tabRows = JSON.parse(
  readFileSync(new URL('../fixtures/daemon/sessions.tabs.list.json', import.meta.url), 'utf8')
) as Row[];

const SESSION_ID = 'demo-review-id';
const CHILD_SESSION_ID = 'demo-child-id';
const OWNED = tabRows[0]!.targetId as string;
const CHILD_TARGET = 'CHILDTARGET0000000000000000000001';

async function setup() {
  const fake = await FakeDaemon.start();
  fakes.push(fake);
  const client = new DaemonClient({ baseUrl: fake.url, tokens: tokensFor(fake) });
  const service = new SessionsService({
    client,
    accountId: 0,
    openChat: (): AgentChatLike => ({
      start: () => {},
      send: async () => ({ commandId: 'c1', duplicate: false }),
      close: () => {}
    })
  });
  fake.setHandler('sessions.tabs.list', () => tabRows);
  return { fake, service };
}

const listCalls = (fake: FakeDaemon) =>
  fake.requests.filter((r) => r.procedure === 'sessions.tabs.list');

describe('SessionsService.requireTabAccess', () => {
  it('allows an owned tab and returns a TabSummary', async () => {
    const { fake, service } = await setup();

    const tab = await service.requireTabAccess(SESSION_ID, OWNED);

    expect(tab).toEqual(mapTabs([tabRows[0]], null)[0]);
    expect(tab.targetId).toBe(OWNED);
    expect(tab.sessionId).toBe(SESSION_ID);
    expect(listCalls(fake)).toHaveLength(1);
    expect(listCalls(fake)[0]!.input).toEqual({ accountId: 0, sessionId: SESSION_ID });
  });

  it('rejects an unrelated targetId', async () => {
    const { service } = await setup();
    await expect(service.requireTabAccess(SESSION_ID, 'NOT-A-TAB')).rejects.toBeInstanceOf(
      TabAccessError
    );
  });

  it('rejects a closed tab (absent from the list)', async () => {
    const { fake, service } = await setup();
    fake.setHandler('sessions.tabs.list', () => []);
    await expect(service.requireTabAccess(SESSION_ID, OWNED)).rejects.toBeInstanceOf(TabAccessError);
  });

  it("allows a child session's tab row returned in the parent's list", async () => {
    const { fake, service } = await setup();
    fake.setHandler('sessions.tabs.list', () => [
      ...tabRows,
      {
        ...tabRows[0],
        id: 'childRow1',
        sessionId: CHILD_SESSION_ID,
        targetId: CHILD_TARGET
      }
    ]);

    const tab = await service.requireTabAccess(SESSION_ID, CHILD_TARGET);

    expect(tab.targetId).toBe(CHILD_TARGET);
    expect(tab.sessionId).toBe(CHILD_SESSION_ID);
  });

  it('does not cache: two calls make two sessions.tabs.list requests', async () => {
    const { fake, service } = await setup();
    await service.requireTabAccess(SESSION_ID, OWNED);
    await service.requireTabAccess(SESSION_ID, OWNED);
    expect(listCalls(fake)).toHaveLength(2);
  });

  it('rejects a tab removed between two calls', async () => {
    const { fake, service } = await setup();
    await expect(service.requireTabAccess(SESSION_ID, OWNED)).resolves.toBeDefined();
    fake.setHandler('sessions.tabs.list', () => []);
    await expect(service.requireTabAccess(SESSION_ID, OWNED)).rejects.toBeInstanceOf(TabAccessError);
    expect(listCalls(fake)).toHaveLength(2);
  });

  it('rejects empty and 300-char ids without a daemon call', async () => {
    const { fake, service } = await setup();
    const long = 'x'.repeat(300);
    for (const [s, t] of [
      ['', OWNED],
      [SESSION_ID, ''],
      [long, OWNED],
      [SESSION_ID, long]
    ] as const) {
      await expect(service.requireTabAccess(s, t)).rejects.toBeInstanceOf(TabAccessError);
    }
    expect(fake.requests).toHaveLength(0);
  });

  it('maps an unknown session (NOT_FOUND) to TabAccessError', async () => {
    const { fake, service } = await setup();
    fake.setHandler('sessions.tabs.list', () => {
      throw new TrpcError('NOT_FOUND', 404, 'Session not found');
    });
    await expect(service.requireTabAccess('nope', OWNED)).rejects.toBeInstanceOf(TabAccessError);
  });

  it('propagates other daemon errors', async () => {
    const { fake, service } = await setup();
    fake.setHandler('sessions.tabs.list', () => {
      throw new TrpcError('INTERNAL_SERVER_ERROR', 500, 'boom');
    });
    const err = await service.requireTabAccess(SESSION_ID, OWNED).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(TabAccessError);
    expect(err).toBeInstanceOf(Error);
  });
});
