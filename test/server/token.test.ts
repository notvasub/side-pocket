import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { TokenError, TokenProvider, type SpawnCli, type TokenProviderOptions } from '../../src/server/daemon/token.js';
import { FakeDaemon, type FakeDaemonOptions } from '../support/fakeDaemon.js';

const fakeCliPath = fileURLToPath(new URL('../support/fakeAsideCli.mjs', import.meta.url));

const daemons: FakeDaemon[] = [];
const providers: TokenProvider[] = [];
const children: ChildProcess[] = [];
const tempDirs: string[] = [];
const logLines: string[] = [];
const thrown: string[] = [];

afterEach(async () => {
  for (const p of providers.splice(0)) p.dispose();
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  }
  for (const d of daemons.splice(0)) await d.close();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  logLines.length = 0;
  thrown.length = 0;
});

async function startDaemon(opts?: FakeDaemonOptions): Promise<FakeDaemon> {
  const d = await FakeDaemon.start(opts);
  daemons.push(d);
  return d;
}

function makeSpawn(extraEnv: Record<string, string> = {}): SpawnCli {
  return (args, env) => {
    const child = spawn(process.execPath, [fakeCliPath, ...args], { env: { ...env, ...extraEnv }, stdio: 'ignore' });
    children.push(child);
    return child;
  };
}

function makeProvider(fake: FakeDaemon, opts: Partial<TokenProviderOptions> = {}): TokenProvider {
  const provider = new TokenProvider({
    daemonUrl: fake.url,
    asideBin: 'aside-not-used',
    accountId: 0,
    spawnCli: makeSpawn(),
    logger: { warn: (m) => logLines.push(m) },
    ...opts
  });
  providers.push(provider);
  return provider;
}

async function capture(p: Promise<unknown>): Promise<TokenError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(TokenError);
    const e = err as TokenError;
    thrown.push(e.message);
    return e;
  }
  throw new Error('expected rejection');
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
  });
}

function expectNoLeak(fake: FakeDaemon): void {
  for (const line of [...logLines, ...thrown]) expect(line).not.toContain(fake.token);
}

describe('TokenProvider', () => {
  it('mints and returns the auth header and ws protocol', async () => {
    const fake = await startDaemon();
    const provider = makeProvider(fake);
    expect(await provider.authHeader()).toBe('AsideDaemonSessionToken ' + fake.token);
    expect(await provider.wsProtocol()).toBe('aside.daemon.auth.' + fake.token);
    expectNoLeak(fake);
  });

  it('caches the token across calls', async () => {
    const fake = await startDaemon();
    const provider = makeProvider(fake);
    await provider.authHeader();
    await provider.authHeader();
    await provider.wsProtocol();
    expect(fake.mintCount).toBe(1);
  });

  it('shares one in-flight mint between concurrent callers', async () => {
    const fake = await startDaemon();
    let spawns = 0;
    const inner = makeSpawn();
    const provider = makeProvider(fake, {
      spawnCli: (args, env) => {
        spawns++;
        return inner(args, env);
      }
    });
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => provider.authHeader()));
    for (const r of results) expect(r).toBe('AsideDaemonSessionToken ' + fake.token);
    expect(spawns).toBe(1);
    expect(fake.mintCount).toBe(1);
  });

  it('kills the CLI after capturing the token', async () => {
    const fake = await startDaemon();
    const provider = makeProvider(fake);
    await provider.authHeader();
    expect(children).toHaveLength(1);
    await exited(children[0]!);
    expect(children[0]!.signalCode).toBe('SIGTERM');
  });

  it('rejects cli_exit when the CLI exits with an error', async () => {
    const fake = await startDaemon();
    const provider = makeProvider(fake, { spawnCli: makeSpawn({ FAKE_ASIDE_MODE: 'exit1' }) });
    const err = await capture(provider.authHeader());
    expect(err.code).toBe('cli_exit');
    expect(err.message).toContain('1');
    expect(fake.mintCount).toBe(0);
    expectNoLeak(fake);
  });

  it('rejects cli_exit when the CLI never posts the signed challenge', async () => {
    const fake = await startDaemon();
    const provider = makeProvider(fake, { spawnCli: makeSpawn({ FAKE_ASIDE_MODE: 'nopost' }) });
    const err = await capture(provider.authHeader());
    expect(err.code).toBe('cli_exit');
    expect(fake.mintCount).toBe(0);
  });

  it('rejects daemon_rejected when the daemon answers 401', async () => {
    const fake = await startDaemon();
    const provider = makeProvider(fake, { spawnCli: makeSpawn({ FAKE_ASIDE_MODE: 'badsig' }) });
    const err = await capture(provider.authHeader());
    expect(err.code).toBe('daemon_rejected');
    expect(fake.mintCount).toBe(0);
    expectNoLeak(fake);
  });

  it('rejects spawn_failed when the CLI cannot be spawned', async () => {
    const fake = await startDaemon();
    const provider = makeProvider(fake, {
      spawnCli: (args, env) => {
        const child = spawn('/nonexistent/aside-binary-for-test', args, { env, stdio: 'ignore' });
        children.push(child);
        return child;
      }
    });
    const err = await capture(provider.authHeader());
    expect(err.code).toBe('spawn_failed');
  });

  it('rejects timeout and kills the hung CLI', async () => {
    const fake = await startDaemon();
    const provider = makeProvider(fake, { timeoutMs: 500, spawnCli: makeSpawn({ FAKE_ASIDE_MODE: 'hang' }) });
    const started = Date.now();
    const err = await capture(provider.authHeader());
    expect(err.code).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(5000);
    expect(children).toHaveLength(1);
    await exited(children[0]!);
    expect(children[0]!.signalCode).toBe('SIGKILL');
    expectNoLeak(fake);
  });

  it('recovers after a failed mint', async () => {
    const fake = await startDaemon();
    let mode = 'exit1';
    const provider = makeProvider(fake, { spawnCli: (args, env) => makeSpawn({ FAKE_ASIDE_MODE: mode })(args, env) });
    await capture(provider.authHeader());
    mode = 'ok';
    expect(await provider.authHeader()).toBe('AsideDaemonSessionToken ' + fake.token);
  });

  it('invalidate() forces a fresh mint', async () => {
    const fake = await startDaemon();
    const provider = makeProvider(fake);
    await provider.authHeader();
    provider.invalidate();
    await provider.authHeader();
    expect(fake.mintCount).toBe(2);
  });

  it('re-mints after the token passes exp minus 5 minutes', async () => {
    const fake = await startDaemon({ tokenTtlSeconds: 600 });
    let clock = 1_000_000;
    const provider = makeProvider(fake, { now: () => clock });
    await provider.authHeader();
    clock += 299_000;
    await provider.authHeader();
    expect(fake.mintCount).toBe(1);
    clock += 2_000;
    await provider.authHeader();
    expect(fake.mintCount).toBe(2);
  });

  it('passes --account u<id> when accountId is not 0', async () => {
    const fake = await startDaemon();
    const dir = await mkdtemp(join(tmpdir(), 'aside-pocket-token-'));
    tempDirs.push(dir);
    const argsFile = join(dir, 'args.json');
    const provider = makeProvider(fake, { accountId: 1, spawnCli: makeSpawn({ FAKE_ASIDE_ARGS_FILE: argsFile }) });
    await provider.authHeader();
    const args = JSON.parse(await readFile(argsFile, 'utf8')) as string[];
    expect(args).toEqual(['--host', 'local', 'session', 'list', '--account', 'u1']);
  });

  it('omits --account for accountId 0', async () => {
    const fake = await startDaemon();
    const dir = await mkdtemp(join(tmpdir(), 'aside-pocket-token-'));
    tempDirs.push(dir);
    const argsFile = join(dir, 'args.json');
    const provider = makeProvider(fake, { spawnCli: makeSpawn({ FAKE_ASIDE_ARGS_FILE: argsFile }) });
    await provider.authHeader();
    const args = JSON.parse(await readFile(argsFile, 'utf8')) as string[];
    expect(args).toEqual(['--host', 'local', 'session', 'list']);
  });

  it('points the CLI at the loopback proxy and strips DAEMON_AUTH_JWT', async () => {
    const fake = await startDaemon();
    let seenEnv: NodeJS.ProcessEnv = {};
    const inner = makeSpawn();
    const before = process.env.DAEMON_AUTH_JWT;
    process.env.DAEMON_AUTH_JWT = 'should-be-stripped';
    try {
      const provider = makeProvider(fake, {
        spawnCli: (args, env) => {
          seenEnv = env;
          return inner(args, env);
        }
      });
      await provider.authHeader();
    } finally {
      if (before === undefined) delete process.env.DAEMON_AUTH_JWT;
      else process.env.DAEMON_AUTH_JWT = before;
    }
    expect(seenEnv.DAEMON_AUTH_JWT).toBeUndefined();
    expect(seenEnv.DAEMON_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(seenEnv.DAEMON_BASE_URL).not.toBe(fake.url);
  });

  it('only forwards the two auth routes through the proxy', async () => {
    const fake = await startDaemon();
    let probeStatuses: number[] = [];
    const inner = makeSpawn({ FAKE_ASIDE_MODE: 'hang' });
    const provider = makeProvider(fake, {
      timeoutMs: 1500,
      spawnCli: (args, env) => {
        const base = env.DAEMON_BASE_URL!;
        void (async () => {
          const paths: Array<[string, string]> = [
            ['GET', '/health'],
            ['GET', '/trpc/sessions.list'],
            ['POST', '/auth/daemon/challenge'],
            ['GET', '/auth/access-token']
          ];
          probeStatuses = await Promise.all(paths.map(async ([m, p]) => (await fetch(base + p, { method: m })).status));
        })();
        return inner(args, env);
      }
    });
    await capture(provider.authHeader());
    expect(probeStatuses).toEqual([404, 404, 404, 404]);
  });

  it('redacts current and previously minted tokens', async () => {
    const fake = await startDaemon();
    const provider = makeProvider(fake);
    const first = fake.token;
    await provider.authHeader();
    fake.rotateToken();
    provider.invalidate();
    await provider.authHeader();
    const second = fake.token;
    expect(first).not.toBe(second);
    const text = `a ${first} b ${second} c ${first}`;
    expect(provider.redact(text)).toBe('a [redacted] b [redacted] c [redacted]');
    expect(provider.redact('nothing here')).toBe('nothing here');
  });

  it('rejects with disposed after dispose()', async () => {
    const fake = await startDaemon();
    const provider = makeProvider(fake);
    await provider.authHeader();
    provider.dispose();
    const err = await capture(provider.authHeader());
    expect(err.code).toBe('disposed');
    const err2 = await capture(provider.wsProtocol());
    expect(err2.code).toBe('disposed');
    expectNoLeak(fake);
  });

  it('dispose() cancels an in-flight mint and kills the CLI', async () => {
    const fake = await startDaemon();
    const provider = makeProvider(fake, { spawnCli: makeSpawn({ FAKE_ASIDE_MODE: 'hang' }) });
    const pending = capture(provider.authHeader());
    while (children.length === 0) await new Promise((r) => setTimeout(r, 10));
    provider.dispose();
    const err = await pending;
    expect(err.code).toBe('disposed');
    await exited(children[0]!);
    expect(children[0]!.signalCode).toBe('SIGTERM');
  });

  it('never leaks the token into logs or error messages', async () => {
    const fake = await startDaemon();
    const bad = makeProvider(fake, { spawnCli: makeSpawn({ FAKE_ASIDE_MODE: 'badsig' }) });
    await capture(bad.authHeader());
    const hang = makeProvider(fake, { timeoutMs: 300, spawnCli: makeSpawn({ FAKE_ASIDE_MODE: 'hang' }) });
    await capture(hang.authHeader());
    const good = makeProvider(fake);
    await good.authHeader();
    good.dispose();
    await capture(good.authHeader());
    expect(logLines.length).toBeGreaterThan(0);
    expectNoLeak(fake);
  });
  it('never forwards the token-bearing session response to the CLI process', async () => {
    const fake = await startDaemon();
    const dir = await mkdtemp(join(tmpdir(), 'aside-pocket-token-'));
    tempDirs.push(dir);
    const out = join(dir, 'cli-saw.json');
    // A recording CLI: does the real handshake against the proxy and writes what it received.
    const script = `
      const fs = await import('node:fs');
      const base = process.env.DAEMON_BASE_URL;
      const ch = await (await fetch(base + '/auth/daemon/challenge?clientKind=cli')).json();
      const r = await fetch(base + '/auth/daemon/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challengeId: ch.challengeId, signedChallenge: 'test-signature' }) }).catch(() => null);
      const body = r ? await r.text().catch(() => '') : '';
      fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ status: r ? r.status : 0, body }));
      setInterval(() => {}, 1000);
    `;
    // Ignore SIGTERM so the provider's kill cannot race the report; afterEach SIGKILLs it.
    const guarded = "process.on('SIGTERM', () => {});" + script;
    const recordingSpawn: SpawnCli = (_args, env) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', guarded], { env, stdio: 'ignore' });
      children.push(child);
      return child;
    };
    const provider = makeProvider(fake, { spawnCli: recordingSpawn });
    expect(await provider.authHeader()).toBe('AsideDaemonSessionToken ' + fake.token);
    let saw = '';
    for (let i = 0; i < 150 && !saw; i++) {
      saw = await readFile(out, 'utf8').catch(() => '');
      if (!saw) await new Promise((r) => setTimeout(r, 20));
    }
    expect(saw).not.toBe(''); // the CLI must have observed the proxy's answer
    expect(saw).not.toContain(fake.token);
    expect(JSON.parse(saw).status).toBe(502);
    expect(fake.mintCount).toBe(1);
  });

  it('dispose drops every minted token string', async () => {
    const fake = await startDaemon();
    const provider = makeProvider(fake);
    await provider.authHeader();
    expect(provider.redact('x ' + fake.token)).toBe('x [redacted]');
    provider.dispose();
    expect(provider.redact('x ' + fake.token)).toBe('x ' + fake.token);
  });
});
