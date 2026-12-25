import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonClient } from '../../src/server/daemon/client.js';
import { ReplError, ReplHost } from '../../src/server/daemon/repl.js';
import { FakeDaemon, TrpcError } from '../support/fakeDaemon.js';

const fakes: FakeDaemon[] = [];
const hosts: ReplHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.dispose();
  for (const fake of fakes.splice(0)) await fake.close();
});

const replRunFixture = JSON.parse(
  readFileSync(new URL('../fixtures/daemon/cli.replRun.json', import.meta.url), 'utf8')
) as unknown;

interface Ctx {
  fake: FakeDaemon;
  client: DaemonClient;
  starts: () => number;
  makeHost: (opts?: { idleMs?: number; screenshotQuality?: number; maxRunsPerRepl?: number }) => ReplHost;
}

async function setup(): Promise<Ctx> {
  const fake = await FakeDaemon.start();
  fakes.push(fake);
  const tokens = {
    authHeader: async () => 'AsideDaemonSessionToken ' + fake.token,
    wsProtocol: async () => 'aside.daemon.auth.' + fake.token,
    invalidate: () => {},
    redact: (s: string) => s
  };
  const client = new DaemonClient({ baseUrl: fake.url, tokens });
  let n = 0;
  fake.setHandler('cli.replStart', () => {
    n++;
    return { id: 'r' + n, sessionId: 's' };
  });
  fake.setHandler('cli.replRun', () => ({ content: [{ type: 'text', text: 'ok' }], elapsedMs: 1 }));
  fake.setHandler('cli.replClose', () => ({ ok: true }));
  const makeHost = (opts: { idleMs?: number; screenshotQuality?: number; maxRunsPerRepl?: number } = {}) => {
    const host = new ReplHost({ client, accountId: 0, ...opts });
    hosts.push(host);
    return host;
  };
  return { fake, client, starts: () => n, makeHost };
}

const procs = (fake: FakeDaemon) => fake.requests.map((r) => r.procedure);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function rejection(p: Promise<unknown>): Promise<ReplError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ReplError);
    return err as ReplError;
  }
  throw new Error('expected rejection');
}

describe('ReplHost', () => {
  it('starts one REPL then runs', async () => {
    const { fake, makeHost } = await setup();
    const host = makeHost();
    const result = await host.run('1+1');
    expect(result).toEqual({ content: [{ type: 'text', text: 'ok' }], elapsedMs: 1 });
    expect(procs(fake)).toEqual(['cli.replStart', 'cli.replRun']);
    expect(fake.requests[0]!.input).toEqual({ accountId: 0, client: 'cli' });
    expect(fake.requests[1]!.input).toEqual({ accountId: 0, id: 'r1', code: '1+1' });
    expect(host.activeCount).toBe(1);
  });

  it('shares one replStart and serializes concurrent runs', async () => {
    const { fake, makeHost } = await setup();
    let inFlight = 0;
    let max = 0;
    fake.setHandler('cli.replRun', async () => {
      inFlight++;
      max = Math.max(max, inFlight);
      await sleep(30);
      inFlight--;
      return { content: [] };
    });
    const host = makeHost();
    await Promise.all([host.run('a'), host.run('b'), host.run('c')]);
    expect(procs(fake).filter((p) => p === 'cli.replStart')).toHaveLength(1);
    const runs = fake.requests.filter((r) => r.procedure === 'cli.replRun');
    expect(runs.map((r) => (r.input as { code: string }).code)).toEqual(['a', 'b', 'c']);
    expect(max).toBe(1);
  });

  it('a failing run does not break the chain', async () => {
    const { fake, makeHost } = await setup();
    let calls = 0;
    fake.setHandler('cli.replRun', () => {
      calls++;
      if (calls === 1) throw new TrpcError('INTERNAL_SERVER_ERROR', 500, '/Users/secret/path boom');
      return { content: [] };
    });
    const host = makeHost();
    const first = host.run('a');
    const second = host.run('b');
    const err = await rejection(first);
    expect(err.code).toBe('repl_failed');
    expect(err.message).toBe('Browser REPL failed');
    expect(err.message).not.toContain('secret');
    await expect(second).resolves.toEqual({ content: [] });
  });

  it('uses a separate REPL per profileId', async () => {
    const { fake, makeHost } = await setup();
    const host = makeHost();
    await host.run('a');
    await host.run('b', { profileId: 'p1' });
    const starts = fake.requests.filter((r) => r.procedure === 'cli.replStart');
    expect(starts[1]!.input).toEqual({ accountId: 0, client: 'cli', profileId: 'p1', browserMode: 'default' });
    const runs = fake.requests.filter((r) => r.procedure === 'cli.replRun');
    expect(runs[0]!.input).toMatchObject({ id: 'r1' });
    expect(runs[1]!.input).toMatchObject({ id: 'r2' });
    expect(host.activeCount).toBe(2);
  });

  it('restarts and retries once on REPL session not found', async () => {
    const { fake, makeHost, starts } = await setup();
    let calls = 0;
    fake.setHandler('cli.replRun', () => {
      calls++;
      if (calls === 1) throw new TrpcError('INTERNAL_SERVER_ERROR', 500, 'REPL session not found');
      return { content: [{ type: 'text', text: 'again' }] };
    });
    const host = makeHost();
    const result = await host.run('x');
    expect(result.content[0]!.text).toBe('again');
    expect(starts()).toBe(2);
    const runs = fake.requests.filter((r) => r.procedure === 'cli.replRun');
    expect(runs.map((r) => r.input)).toEqual([
      { accountId: 0, id: 'r1', code: 'x' },
      { accountId: 0, id: 'r2', code: 'x' }
    ]);
  });

  it('fails with repl_failed when the retry also fails', async () => {
    const { fake, makeHost, starts } = await setup();
    fake.setHandler('cli.replRun', () => {
      throw new TrpcError('INTERNAL_SERVER_ERROR', 500, 'REPL session not found');
    });
    const host = makeHost();
    const err = await rejection(host.run('x'));
    expect(err.code).toBe('repl_failed');
    expect(err.message).toBe('Browser REPL failed');
    expect(starts()).toBe(2);
  });

  it('screenshot returns a data URL and sends safe code', async () => {
    const { fake, makeHost } = await setup();
    fake.setHandler('cli.replRun', () => replRunFixture);
    const host = makeHost({ screenshotQuality: 70 });
    const url = await host.screenshot('tab-1');
    const fixture = replRunFixture as { content: { type: string; data?: string; mimeType?: string }[] };
    const image = fixture.content.find((c) => c.type === 'image')!;
    expect(url).toBe('data:' + (image.mimeType ?? 'image/jpeg') + ';base64,' + image.data);
    const code = (fake.requests.find((r) => r.procedure === 'cli.replRun')!.input as { code: string }).code;
    expect(code).toContain(JSON.stringify('tab-1'));
    expect(code.startsWith('{')).toBe(true);
    expect(code.endsWith('}')).toBe(true);
    expect(code).toContain('quality: 70');
  });

  it('screenshot without an image rejects with no_image', async () => {
    const { fake, makeHost } = await setup();
    fake.setHandler('cli.replRun', () => ({ content: [{ type: 'text', text: 'nothing' }] }));
    const err = await rejection(makeHost().screenshot('t'));
    expect(err.code).toBe('no_image');
  });

  it('screenshot with result.error rejects with repl_failed', async () => {
    const { fake, makeHost } = await setup();
    fake.setHandler('cli.replRun', () => ({ content: [], error: 'Error: boom /Users/x' }));
    const err = await rejection(makeHost().screenshot('t'));
    expect(err.code).toBe('repl_failed');
    expect(err.message).toBe('Screenshot failed');
  });

  it('screenshot rejects invalid targets', async () => {
    const { fake, makeHost } = await setup();
    const host = makeHost();
    expect((await rejection(host.screenshot(''))).message).toBe('Invalid target');
    expect((await rejection(host.screenshot('a'.repeat(257)))).code).toBe('repl_failed');
    expect(fake.requests).toHaveLength(0);
  });

  it('keeps an injection targetId inside the JSON string literal', async () => {
    const { fake, makeHost } = await setup();
    fake.setHandler('cli.replRun', () => replRunFixture);
    const evil = 'x"); evil(); ("';
    await makeHost().screenshot(evil);
    const code = (fake.requests.find((r) => r.procedure === 'cli.replRun')!.input as { code: string }).code;
    expect(code).toContain(JSON.stringify(evil));
    expect(code.split(JSON.stringify(evil)).join('').includes('evil(')).toBe(false);
  });

  it('closes idle REPLs and starts a new one on the next run', async () => {
    const { fake, makeHost } = await setup();
    const host = makeHost({ idleMs: 50 });
    await host.run('a');
    expect(host.activeCount).toBe(1);
    await sleep(200);
    expect(procs(fake)).toContain('cli.replClose');
    expect(fake.requests.find((r) => r.procedure === 'cli.replClose')!.input).toEqual({ accountId: 0, id: 'r1' });
    expect(host.activeCount).toBe(0);
    await host.run('b');
    const last = fake.requests.filter((r) => r.procedure === 'cli.replRun').at(-1)!;
    expect(last.input).toMatchObject({ id: 'r2' });
  });

  it('runs beforeRun inside the queue, after the in-flight run and right before its own replRun', async () => {
    const { fake, makeHost } = await setup();
    const events: string[] = [];
    fake.setHandler('cli.replRun', async (input: unknown) => {
      const c = (input as { code: string }).code;
      events.push('start:' + c);
      if (c === 'slow') await sleep(60);
      events.push('end:' + c);
      return { content: [] };
    });
    const host = makeHost();
    const slow = host.run('slow');
    const fast = host.run('fast', {
      beforeRun: async () => {
        events.push('before:fast');
        await sleep(5);
      }
    });
    await Promise.all([slow, fast]);
    expect(events).toEqual(['start:slow', 'end:slow', 'before:fast', 'start:fast', 'end:fast']);
  });

  it('beforeRun throwing skips replRun, rejects with the same error and keeps the queue alive', async () => {
    const { fake, makeHost } = await setup();
    const host = makeHost();
    const boom = new Error('stale authorization');
    const first = host.run('a', {
      beforeRun: () => {
        throw boom;
      }
    });
    const second = host.run('b');
    await expect(first).rejects.toBe(boom);
    await expect(second).resolves.toEqual({ content: [{ type: 'text', text: 'ok' }], elapsedMs: 1 });
    const runs = fake.requests.filter((r) => r.procedure === 'cli.replRun');
    expect(runs.map((r) => (r.input as { code: string }).code)).toEqual(['b']);
    const rejected = host.run('c', { beforeRun: () => Promise.reject(boom) });
    await expect(rejected).rejects.toBe(boom);
    expect(fake.requests.filter((r) => r.procedure === 'cli.replRun')).toHaveLength(1);
  });

  it('re-runs beforeRun before the retry on a fresh REPL and skips the retry if it now throws', async () => {
    const { fake, makeHost, starts } = await setup();
    fake.setHandler('cli.replRun', () => {
      throw new TrpcError('INTERNAL_SERVER_ERROR', 500, 'REPL session not found');
    });
    const host = makeHost();
    let checks = 0;
    const revoked = new Error('grab released while the REPL restarted');
    const err = host.run('click', {
      beforeRun: () => {
        checks++;
        if (checks === 2) throw revoked;
      }
    });
    await expect(err).rejects.toBe(revoked);
    expect(checks).toBe(2);
    expect(starts()).toBe(2);
    expect(fake.requests.filter((r) => r.procedure === 'cli.replRun')).toHaveLength(1);
  });

  it('retries closing a recycled REPL whose close failed, on the next recycle and on dispose', async () => {
    const { fake, makeHost } = await setup();
    let closeFails = 1;
    fake.setHandler('cli.replClose', () => {
      if (closeFails-- > 0) throw new TrpcError('INTERNAL_SERVER_ERROR', 500, 'busy');
      return { ok: true };
    });
    const host = makeHost({ maxRunsPerRepl: 1 });
    await host.run('a'); // r1 recycled, close fails -> orphan
    await host.run('b'); // r2 recycled, close succeeds; orphan r1 retried
    const closes = fake.requests.filter((r) => r.procedure === 'cli.replClose').map((r) => (r.input as { id: string }).id);
    expect(closes).toEqual(['r1', 'r2', 'r1']);
    await host.dispose();
    expect(fake.requests.filter((r) => r.procedure === 'cli.replClose')).toHaveLength(3);
  });

  it('recycles the REPL after maxRunsPerRepl runs', async () => {
    const { fake, makeHost } = await setup();
    const host = makeHost({ maxRunsPerRepl: 3 });
    for (const c of ['a', 'b', 'c', 'd']) await host.run(c);
    expect(procs(fake)).toEqual([
      'cli.replStart',
      'cli.replRun',
      'cli.replRun',
      'cli.replRun',
      'cli.replClose',
      'cli.replStart',
      'cli.replRun'
    ]);
    expect(fake.requests.find((r) => r.procedure === 'cli.replClose')!.input).toEqual({ accountId: 0, id: 'r1' });
    expect(fake.requests.at(-1)!.input).toMatchObject({ id: 'r2', code: 'd' });
  });

  it('counts failed runs towards the recycle limit and ignores replClose failures', async () => {
    const { fake, makeHost } = await setup();
    fake.setHandler('cli.replRun', () => {
      throw new TrpcError('INTERNAL_SERVER_ERROR', 500, 'boom');
    });
    fake.setHandler('cli.replClose', () => {
      throw new TrpcError('INTERNAL_SERVER_ERROR', 500, 'nope');
    });
    const host = makeHost({ maxRunsPerRepl: 2 });
    await rejection(host.run('a'));
    await rejection(host.run('b'));
    expect(procs(fake)).toContain('cli.replClose');
    expect(host.activeCount).toBe(0);
    await rejection(host.run('c'));
    expect(procs(fake).filter((p) => p === 'cli.replStart')).toHaveLength(2);
  });

  it('dispose closes live REPLs and later runs reject closed', async () => {
    const { fake, makeHost } = await setup();
    const host = makeHost();
    await host.run('a');
    await host.run('b', { profileId: 'p' });
    await host.dispose();
    const closes = fake.requests.filter((r) => r.procedure === 'cli.replClose').map((r) => r.input);
    expect(closes).toHaveLength(2);
    expect(closes).toContainEqual({ accountId: 0, id: 'r1' });
    expect(closes).toContainEqual({ accountId: 0, id: 'r2' });
    expect(host.activeCount).toBe(0);
    const err = await rejection(host.run('c'));
    expect(err.code).toBe('closed');
    expect(err.message).toBe('REPL host closed');
    expect((await rejection(host.screenshot('t'))).code).toBe('closed');
  });
});
