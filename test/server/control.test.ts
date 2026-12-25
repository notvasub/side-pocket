import { describe, expect, it, vi } from 'vitest';
import { ControlService, type GrabChange } from '../../src/server/core/control.js';
import { buildActionCode } from '../../src/server/daemon/replCode.js';
import { AppError, BadRequestError, ConflictError, NotFoundError, TabAccessError } from '../../src/server/errors.js';
import type { ControlRequest, SessionStatus } from '../../src/shared/types.js';

const OK_RESULT = {
  content: [
    { type: 'text', text: JSON.stringify({ ok: true, url: 'https://example.com/', viewport: { width: 1440, height: 900 } }) }
  ]
};

function textResult(payload: unknown) {
  return { content: [{ type: 'text', text: `noise\n${JSON.stringify(payload)}` }] };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type ReplOpts = { profileId?: string; beforeRun?: () => Promise<void> | void };

function setup(
  opts: {
    statuses?: Record<string, SessionStatus>;
    ownerOf?: Record<string, string>;
    parentOf?: Record<string, string | null>;
    missing?: string[];
  } = {}
) {
  const statuses: Record<string, SessionStatus> = { s1: 'idle', ...opts.statuses };
  const ownerOf = opts.ownerOf ?? {};
  const parentOf = opts.parentOf ?? {};
  const missing = new Set(opts.missing ?? []);
  const changes: GrabChange[] = [];
  // `executed` records code that actually reached the browser (after the stub queue's beforeRun).
  const executed = vi.fn((_code: string) => undefined);
  const repl = {
    run: vi.fn(async (code: string, o?: ReplOpts) => {
      await o?.beforeRun?.();
      executed(code);
      return OK_RESULT as never;
    })
  };
  const sessions = {
    requireTabAccess: vi.fn(async (s: string, t: string) => ({
      targetId: t,
      sessionId: ownerOf[t] ?? s,
      url: 'https://example.com/',
      title: null,
      ownership: 'owned' as const,
      isActive: false
    })),
    summary: vi.fn(async (id: string) => {
      if (missing.has(id)) throw new NotFoundError('Session not found');
      return { id, status: statuses[id] ?? 'idle', parentId: parentOf[id] ?? null } as never;
    })
  };
  const service = new ControlService({
    client: {} as never,
    repl,
    sessions,
    accountId: 0,
    onGrabChange: (e) => changes.push(e)
  });
  return { service, repl, executed, sessions, statuses, changes };
}

function click(over: Partial<ControlRequest> = {}): ControlRequest {
  return { sessionId: 's1', targetId: 't1', frameW: 720, frameH: 450, action: 'click', x: 10, y: 20, ...over } as ControlRequest;
}

async function code(err: Promise<unknown>): Promise<string> {
  try {
    await err;
  } catch (e) {
    return (e as AppError).code;
  }
  return 'none';
}

describe('ControlService.grab', () => {
  it('refuses when the session is running', async () => {
    const { service, changes } = setup({ statuses: { s1: 'running' } });
    await expect(service.grab('d1', 's1', 't1')).rejects.toMatchObject({ code: 'agent_driving' });
    expect(service.grabs.holder('t1')).toBeNull();
    expect(changes).toEqual([]);
  });

  it('refuses when the tab owner child session is running while root is idle', async () => {
    const { service, sessions } = setup({ statuses: { s1: 'idle', c1: 'running' }, ownerOf: { t1: 'c1' } });
    const err = await service.grab('d1', 's1', 't1').catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.code).toBe('agent_driving');
    expect(sessions.summary).toHaveBeenCalledWith('c1');
  });

  it('refuses when a running PARENT of an idle child (requester and tab owner) is up the chain', async () => {
    const { service, sessions } = setup({
      statuses: { s1: 'idle', p1: 'running', g1: 'idle' },
      parentOf: { s1: 'p1', p1: 'g1' }
    });
    const err = await service.grab('d1', 's1', 't1').catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.code).toBe('agent_driving');
    expect(sessions.summary).toHaveBeenCalledWith('p1');
    expect(service.grabs.holder('t1')).toBeNull();
  });

  it('walks the ancestors of the tab owner too, without looping on cycles', async () => {
    const { service } = setup({
      statuses: { s1: 'idle', c1: 'idle', top: 'running' },
      ownerOf: { t1: 'c1' },
      parentOf: { s1: 'c1', c1: 'top' }
    });
    await expect(service.grab('d1', 's1', 't1')).rejects.toMatchObject({ code: 'agent_driving' });
    const cyc = setup({ parentOf: { s1: 'a', a: 'b', b: 's1' } });
    await cyc.service.grab('d1', 's1', 't1');
    expect(cyc.service.grabs.holder('t1')).not.toBeNull();
  });

  it('stops at 8 ancestors', async () => {
    const parentOf: Record<string, string | null> = { s1: 'a1' };
    for (let i = 1; i < 12; i++) parentOf['a' + i] = 'a' + (i + 1);
    const near = setup({ statuses: { a8: 'running' }, parentOf });
    await expect(near.service.grab('d1', 's1', 't1')).rejects.toMatchObject({ code: 'agent_driving' });
    // Deeper than the walk limit: fail closed (treated as driving), never silently allow control.
    const far = setup({ statuses: { a9: 'running' }, parentOf });
    await expect(far.service.grab('d1', 's1', 't1')).rejects.toMatchObject({ code: 'agent_driving' });
    // A chain that ends within the limit is fine.
    const shallow = setup({ parentOf: { s1: 'a1', a1: 'a2', a2: null } });
    await shallow.service.grab('d1', 's1', 't1');
    expect(shallow.service.grabs.holder('t1')).not.toBeNull();
  });

  it('NotFoundError on an ancestor does not fail the grab; other errors propagate', async () => {
    const { service } = setup({ parentOf: { s1: 'gone' }, missing: ['gone'] });
    await service.grab('d1', 's1', 't1');
    expect(service.grabs.holder('t1')).toEqual({ deviceId: 'd1', sessionId: 's1' });
    const bad = setup({ parentOf: { s1: 'p1' } });
    bad.sessions.summary.mockImplementation(async (id: string) => {
      if (id === 'p1') throw new Error('db down');
      return { id, status: 'idle', parentId: 'p1' } as never;
    });
    await expect(bad.service.grab('d1', 's1', 't1')).rejects.toThrow('db down');
  });

  it.each(['idle', 'suspended', 'interrupted', 'aborted', 'errored'] as const)('allows status %s', async (status) => {
    const { service, changes } = setup({ statuses: { s1: status } });
    await service.grab('d1', 's1', 't1');
    expect(service.grabs.holder('t1')).toEqual({ deviceId: 'd1', sessionId: 's1' });
    expect(changes).toEqual([{ sessionId: 's1', targetId: 't1', deviceId: 'd1', previous: null, reason: 'grab' }]);
  });

  it('second device gets grab_held; same device re-grab is a no-op', async () => {
    const { service, changes } = setup();
    await service.grab('d1', 's1', 't1');
    await expect(service.grab('d2', 's1', 't1')).rejects.toMatchObject({ code: 'grab_held' });
    await service.grab('d1', 's1', 't1');
    expect(changes).toHaveLength(1);
    expect(service.grabs.holder('t1')).toEqual({ deviceId: 'd1', sessionId: 's1' });
  });

  it('propagates TabAccessError', async () => {
    const { service, sessions } = setup();
    sessions.requireTabAccess.mockRejectedValueOnce(new TabAccessError());
    await expect(service.grab('d1', 's1', 't1')).rejects.toBeInstanceOf(TabAccessError);
    expect(service.grabs.held()).toEqual([]);
  });
});

describe('ControlService.release', () => {
  it('only the holder can release', async () => {
    const { service, changes } = setup();
    await service.grab('d1', 's1', 't1');
    await service.release('d2', 's1', 't1');
    expect(service.grabs.holder('t1')).not.toBeNull();
    await service.release('d1', 's1', 't1');
    expect(service.grabs.holder('t1')).toBeNull();
    expect(changes.at(-1)).toMatchObject({ deviceId: null, previous: 'd1', targetId: 't1', sessionId: 's1' });
  });
});

describe('ControlService.act', () => {
  it('rejects without a grab', async () => {
    const { service, repl } = setup();
    await expect(service.act('d1', click())).rejects.toMatchObject({ code: 'no_grab' });
    expect(repl.run).not.toHaveBeenCalled();
  });

  it('rejects a non-holder', async () => {
    const { service, repl } = setup();
    await service.grab('d1', 's1', 't1');
    await expect(service.act('d2', click())).rejects.toMatchObject({ code: 'no_grab' });
    expect(repl.run).not.toHaveBeenCalled();
  });

  it('runs the generated action code through the repl', async () => {
    const { service, repl } = setup();
    await service.grab('d1', 's1', 't1');
    await expect(service.act('d1', click())).resolves.toEqual({ ok: true });
    expect(repl.run).toHaveBeenCalledTimes(1);
    expect(repl.run.mock.calls[0]![0]).toBe(
      buildActionCode({ targetId: 't1', frameW: 720, frameH: 450, action: { action: 'click', x: 10, y: 20 } })
    );
  });

  it('delivers injection text JSON-escaped inside the code', async () => {
    const { service, repl } = setup();
    await service.grab('d1', 's1', 't1');
    const text = '"); process.exit(1); //`${x}\n';
    await service.act('d1', { sessionId: 's1', targetId: 't1', frameW: 720, frameH: 450, action: 'type', text });
    const sent = repl.run.mock.calls[0]![0];
    expect(sent).toContain(JSON.stringify(text));
    expect(sent).not.toContain(`insertText(${text}`);
    expect(sent).toBe(
      buildActionCode({ targetId: 't1', frameW: 720, frameH: 450, action: { action: 'type', text } })
    );
  });

  it('rejects invalid navigate url before any repl.run', async () => {
    const { service, repl } = setup();
    await service.grab('d1', 's1', 't1');
    const err = await service
      .act('d1', { sessionId: 's1', targetId: 't1', frameW: 720, frameH: 450, action: 'navigate', url: 'file:///x' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.code).toBe('invalid_url');
    expect(repl.run).not.toHaveBeenCalled();
  });

  it('rejects schema-invalid requests', async () => {
    const { service, repl } = setup();
    await service.grab('d1', 's1', 't1');
    await expect(service.act('d1', { sessionId: 's1' } as never)).rejects.toBeInstanceOf(BadRequestError);
    expect(repl.run).not.toHaveBeenCalled();
  });

  it('maps stale_frame to a ConflictError', async () => {
    const { service, repl } = setup();
    await service.grab('d1', 's1', 't1');
    repl.run.mockResolvedValueOnce(textResult({ ok: false, code: 'stale_frame', viewport: { width: 1, height: 2 } }) as never);
    const err = await service.act('d1', click()).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.code).toBe('stale_frame');
    expect(service.grabs.holder('t1')).not.toBeNull();
  });

  it('maps repl errors and rejections to 502 repl_error', async () => {
    const { service, repl } = setup();
    await service.grab('d1', 's1', 't1');
    repl.run.mockResolvedValueOnce({ content: [], error: 'boom' } as never);
    const e1 = await service.act('d1', click()).catch((e) => e);
    expect(e1).toBeInstanceOf(AppError);
    expect(e1.status).toBe(502);
    expect(e1.code).toBe('repl_error');
    repl.run.mockRejectedValueOnce(new Error('REPL down'));
    const e2 = await service.act('d1', click()).catch((e) => e);
    expect(e2.status).toBe(502);
    expect(e2.code).toBe('repl_error');
    expect(e2.message).toBe('Browser action failed');
  });

  it('releases with binding_lost when tab access fails during act', async () => {
    const { service, sessions, executed, changes } = setup();
    await service.grab('d1', 's1', 't1');
    sessions.requireTabAccess.mockRejectedValueOnce(new TabAccessError());
    await expect(service.act('d1', click())).rejects.toBeInstanceOf(TabAccessError);
    expect(service.grabs.holder('t1')).toBeNull();
    expect(changes.at(-1)).toEqual({ sessionId: 's1', targetId: 't1', deviceId: null, previous: 'd1', reason: 'binding_lost' });
    expect(executed).not.toHaveBeenCalled();
  });

  it('releases with agent_resumed when the status flips to running between grab and act', async () => {
    const { service, statuses, executed, changes } = setup();
    await service.grab('d1', 's1', 't1');
    statuses.s1 = 'running';
    expect(await code(service.act('d1', click()))).toBe('agent_driving');
    expect(service.grabs.holder('t1')).toBeNull();
    expect(changes.at(-1)).toMatchObject({ reason: 'agent_resumed', deviceId: null, previous: 'd1' });
    expect(executed).not.toHaveBeenCalled();
  });

  it('re-checks authorization after waiting in the repl queue: agent resumed -> refused, grab released, nothing executed', async () => {
    const { service, statuses, repl, executed, changes } = setup();
    await service.grab('d1', 's1', 't1');
    const gate = deferred<void>();
    // Simulates ReplHost's own queue: the action waits behind an in-flight screenshot.
    repl.run.mockImplementationOnce(async (c: string, o?: ReplOpts) => {
      await gate.promise;
      await o?.beforeRun?.();
      executed(c);
      return OK_RESULT as never;
    });
    const pending = service.act('d1', click()).catch((e) => e);
    await vi.waitFor(() => expect(repl.run).toHaveBeenCalledTimes(1));
    statuses.s1 = 'running';
    gate.resolve();
    const err = await pending;
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.code).toBe('agent_driving');
    expect(service.grabs.holder('t1')).toBeNull();
    expect(changes.at(-1)).toMatchObject({ reason: 'agent_resumed', deviceId: null, previous: 'd1' });
    expect(executed).not.toHaveBeenCalled();
  });

  it('refuses when the grab is lost while waiting in the repl queue', async () => {
    const { service, repl, executed } = setup();
    await service.grab('d1', 's1', 't1');
    const gate = deferred<void>();
    repl.run.mockImplementationOnce(async (c: string, o?: ReplOpts) => {
      await gate.promise;
      await o?.beforeRun?.();
      executed(c);
      return OK_RESULT as never;
    });
    const pending = service.act('d1', click()).catch((e) => e);
    await vi.waitFor(() => expect(repl.run).toHaveBeenCalledTimes(1));
    service.releaseDevice('d1');
    gate.resolve();
    const err = await pending;
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.code).toBe('no_grab');
    expect(executed).not.toHaveBeenCalled();
  });

  it('serializes concurrent acts on one target', async () => {
    const { service, repl } = setup();
    await service.grab('d1', 's1', 't1');
    const first = deferred<never>();
    repl.run.mockImplementationOnce(() => first.promise);
    const a = service.act('d1', click({ x: 1 } as never));
    const b = service.act('d1', click({ x: 2 } as never));
    await vi.waitFor(() => expect(repl.run).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(repl.run).toHaveBeenCalledTimes(1);
    first.resolve(OK_RESULT as never);
    await expect(a).resolves.toEqual({ ok: true });
    await expect(b).resolves.toEqual({ ok: true });
    expect(repl.run).toHaveBeenCalledTimes(2);
    expect(repl.run.mock.calls[0]![0]).toContain('1 * sx');
    expect(repl.run.mock.calls[1]![0]).toContain('2 * sx');
  });

  it('keeps the queue alive after a failed act', async () => {
    const { service, repl } = setup();
    await service.grab('d1', 's1', 't1');
    const first = deferred<never>();
    repl.run.mockImplementationOnce(() => first.promise);
    const a = service.act('d1', click());
    const b = service.act('d1', click());
    first.reject(new Error('x'));
    await expect(a).rejects.toMatchObject({ code: 'repl_error' });
    await expect(b).resolves.toEqual({ ok: true });
  });
});

describe('ControlService lifecycle events', () => {
  it("handleSessionStatus(running) releases that session's grabs only", async () => {
    const { service, changes } = setup();
    await service.grab('d1', 's1', 't1');
    await service.grab('d1', 's2', 't2');
    service.handleSessionStatus('s1', 'idle');
    expect(service.grabs.held()).toHaveLength(2);
    service.handleSessionStatus('s1', 'running');
    expect(service.grabs.holder('t1')).toBeNull();
    expect(service.grabs.holder('t2')).not.toBeNull();
    expect(changes.at(-1)).toMatchObject({ targetId: 't1', reason: 'agent_resumed', deviceId: null, previous: 'd1' });
  });

  it('handleTabsChanged releases a grab whose tab vanished', async () => {
    const { service, sessions, changes } = setup();
    await service.grab('d1', 's1', 't1');
    await service.grab('d1', 's1', 't2');
    sessions.requireTabAccess.mockImplementation(async (s: string, t: string) => {
      if (t === 't1') throw new TabAccessError();
      return { targetId: t, sessionId: s, url: 'https://example.com/', title: null, ownership: 'owned' as const, isActive: false };
    });
    await service.handleTabsChanged('s1');
    expect(service.grabs.holder('t1')).toBeNull();
    expect(service.grabs.holder('t2')).not.toBeNull();
    expect(changes.at(-1)).toMatchObject({ targetId: 't1', reason: 'binding_lost' });
  });

  it('releaseDevice releases all of that device grabs', async () => {
    const { service, changes } = setup();
    await service.grab('d1', 's1', 't1');
    await service.grab('d2', 's1', 't2');
    service.releaseDevice('d1');
    expect(service.grabs.holder('t1')).toBeNull();
    expect(service.grabs.holder('t2')).toEqual({ deviceId: 'd2', sessionId: 's1' });
    expect(changes.at(-1)).toMatchObject({ targetId: 't1', reason: 'device_gone', previous: 'd1' });
  });

  it('dispose releases everything with reason shutdown', async () => {
    const { service, changes } = setup();
    await service.grab('d1', 's1', 't1');
    await service.grab('d2', 's1', 't2');
    await service.dispose();
    expect(service.grabs.held()).toEqual([]);
    expect(changes.filter((c) => c.reason === 'shutdown')).toHaveLength(2);
  });
});
