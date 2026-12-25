import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXPECTED_VERSIONS,
  exitCodeFor,
  formatResults,
  runDoctor,
  type CheckResult,
  type DoctorDeps
} from '../../src/server/doctor.js';
import { DaemonClient } from '../../src/server/daemon/client.js';
import { DaemonSocket } from '../../src/server/daemon/socket.js';
import type { TokenSource } from '../../src/server/daemon/token.js';
import { FakeDaemon } from '../support/fakeDaemon.js';

const fakes: FakeDaemon[] = [];

afterEach(async () => {
  for (const fake of fakes.splice(0)) await fake.close();
});

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const ASIDE_BIN = '/fake/bin/aside';

function stubTokens(fake: FakeDaemon, opts: { fail?: boolean } = {}): TokenSource {
  return {
    authHeader: async () => {
      if (opts.fail) throw new Error(`mint failed with token ${fake.token}`);
      return 'AsideDaemonSessionToken ' + fake.token;
    },
    wsProtocol: async () => 'aside.daemon.auth.' + fake.token,
    invalidate: () => {},
    redact: (s: string) => s.split(fake.token).join('[redacted]')
  };
}

function stubRun(overrides: { aside?: () => Promise<RunResult>; tailscale?: () => Promise<RunResult> } = {}) {
  return vi.fn(async (cmd: string, args: string[], _timeoutMs: number): Promise<RunResult> => {
    if (cmd === ASIDE_BIN && args[0] === '--version') {
      if (overrides.aside) return overrides.aside();
      return { code: 0, stdout: `aside ${EXPECTED_VERSIONS.cli}\n`, stderr: '' };
    }
    if (cmd === 'tailscale' && args.join(' ') === 'serve status') {
      if (overrides.tailscale) return overrides.tailscale();
      return { code: 0, stdout: 'https://mac.tailnet.ts.net (tailnet only)\n', stderr: '' };
    }
    throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`);
  });
}

async function setup(opts: { tokenFail?: boolean; profiles?: unknown } = {}) {
  const fake = await FakeDaemon.start();
  fakes.push(fake);
  fake.setHealth({ service: 'aside-daemon', version: EXPECTED_VERSIONS.daemon, ready: true, status: 'idle' });
  fake.setHandler('sessions.listPreviewItems', (input) => [{ id: 'sess-1', echo: input }]);
  fake.setHandler('models.listAvailable', () => []);
  fake.setHandler('cli.browserProfiles', () =>
    opts.profiles !== undefined ? opts.profiles : [{ profileId: 'p1', label: 'Profile 1', connected: true }]
  );
  fake.setHandler('projects.list', () => []);
  fake.setHandler('settings.get', () => ({
    provider: 'claude-code',
    modelId: 'claude-opus-5-5',
    thinkingLevel: 'xhigh',
    speed: 'standard'
  }));
  fake.setHandler('sessions.get', () => ({ id: 'sess-1' }));
  fake.setHandler('sessions.childSessions', () => []);
  fake.setHandler('sessions.turns.list', () => ({ transcriptRevision: 0, turns: [] }));
  fake.setHandler('sessions.tabs.list', () => []);

  const tokens = stubTokens(fake, { fail: opts.tokenFail });
  const client = new DaemonClient({ baseUrl: fake.url, tokens });
  const openEventBus = vi.fn(
    () =>
      new DaemonSocket({
        baseUrl: fake.url,
        path: '/ws/event-bus',
        tokens,
        query: () => ({ accountId: '0', pattern: 'session:*' }),
        minBackoffMs: 20,
        maxBackoffMs: 80
      })
  );
  const run = stubRun();

  const deps: DoctorDeps = {
    config: { daemonUrl: fake.url, asideBin: ASIDE_BIN, accountId: 0 },
    tokens,
    client,
    openEventBus,
    run
  };
  return { fake, tokens, client, openEventBus, run, deps };
}

function byName(results: CheckResult[], name: string): CheckResult {
  const found = results.find((r) => r.name === name);
  if (!found) throw new Error(`missing check ${name}`);
  return found;
}

describe('runDoctor', () => {
  it('reports all checks PASS when everything works', async () => {
    const { fake, deps, openEventBus } = await setup();

    const results = await runDoctor(deps);

    expect(results.map((r) => r.name)).toEqual([
      'daemon',
      'cli',
      'token',
      'procedures',
      'event-bus',
      'browser',
      'tailscale'
    ]);
    for (const r of results) expect(r, r.name).toMatchObject({ status: 'PASS' });
    expect(byName(results, 'token').detail).toBe('daemon token minted');
    expect(byName(results, 'token').detail).not.toContain(fake.token);
    expect(byName(results, 'procedures').detail).toBe('9 procedures answered');
    expect(byName(results, 'browser').detail).toBe('browser profile connected (frames and control use the REPL)');
    expect(openEventBus).toHaveBeenCalledTimes(1);
    expect(exitCodeFor(results)).toBe(0);

    const reqs = fake.requests;
    expect(reqs.find((r) => r.procedure === 'sessions.listPreviewItems')?.input).toEqual({
      accountId: 0,
      parent: 'root',
      limit: 1
    });
    expect(reqs.find((r) => r.procedure === 'cli.browserProfiles')?.input).toEqual({ accountId: 0 });
    expect(reqs.find((r) => r.procedure === 'settings.get')?.input).toEqual({ accountId: 0, key: 'defaultModel' });
    for (const name of [
      'sessions.get',
      'sessions.childSessions',
      'sessions.turns.list',
      'sessions.tabs.list'
    ]) {
      expect(reqs.some((r) => r.procedure === name), name).toBe(true);
    }
    expect(reqs.some((r) => r.procedure === 'sessions.childSessions' && (r.input as { parentId?: string }).parentId === 'sess-1')).toBe(true);
  });

  it('never sends a mutation or opens a window (no POST, no resolveBrowserBinding, no replStart)', async () => {
    const { fake, deps } = await setup();

    const results = await runDoctor(deps);

    expect(exitCodeFor(results)).toBe(0);
    expect(fake.requests.length).toBeGreaterThan(0);
    expect(fake.requests.filter((r) => r.method !== 'GET')).toEqual([]);
    expect(fake.requests.some((r) => r.method === 'POST')).toBe(false);
    for (const forbidden of ['cli.resolveBrowserBinding', 'cli.replStart', 'cli.replRun', 'capture.viewport']) {
      expect(fake.requests.some((r) => r.procedure === forbidden), forbidden).toBe(false);
    }
    expect(fake.connections.every((c) => c.path === '/ws/event-bus')).toBe(true);
  });

  it('reports daemon FAIL and exit 1 when the daemon is down', async () => {
    const { fake, deps } = await setup();
    await fake.close();

    const results = await runDoctor(deps);

    const daemon = byName(results, 'daemon');
    expect(daemon.status).toBe('FAIL');
    expect(daemon.fix).toBe('Open the Aside browser so the daemon starts');
    expect(byName(results, 'procedures').status).toBe('FAIL');
    expect(byName(results, 'event-bus').status).toBe('FAIL');
    expect(exitCodeFor(results)).toBe(1);
  });

  it('reports daemon WARN on a health version mismatch', async () => {
    const { fake, deps } = await setup();
    fake.setHealth({ service: 'aside-daemon', version: '9.9.9.9', ready: true });

    const results = await runDoctor(deps);

    const daemon = byName(results, 'daemon');
    expect(daemon.status).toBe('WARN');
    expect(daemon.detail).toContain('9.9.9.9');
    expect(daemon.detail).toContain(EXPECTED_VERSIONS.daemon);
    expect(byName(results, 'procedures').status).toBe('PASS');
    expect(exitCodeFor(results)).toBe(0);
  });

  it('reports CLI WARN when the version output does not match', async () => {
    const { deps, run } = await setup();
    run.mockImplementation(async (cmd: string) => {
      if (cmd === 'tailscale') return { code: 0, stdout: 'https://mac.tailnet.ts.net\n', stderr: '' };
      return { code: 0, stdout: 'aside 1.0.0\n', stderr: '' };
    });

    const results = await runDoctor(deps);

    const cli = byName(results, 'cli');
    expect(cli.status).toBe('WARN');
    expect(cli.detail).toContain('1.0.0');
    expect(exitCodeFor(results)).toBe(0);
  });

  it('fails the token check, skips token-dependent checks, and never leaks the token', async () => {
    const { fake, deps, openEventBus } = await setup({ tokenFail: true });

    const results = await runDoctor(deps);

    const token = byName(results, 'token');
    expect(token.status).toBe('FAIL');
    expect(token.detail).not.toContain(fake.token);
    expect(token.detail).toContain('[redacted]');
    for (const name of ['procedures', 'event-bus', 'browser']) {
      expect(byName(results, name)).toMatchObject({ status: 'FAIL', detail: 'skipped: no daemon token' });
    }
    expect(openEventBus).not.toHaveBeenCalled();
    expect(fake.requests).toEqual([]);
    expect(exitCodeFor(results)).toBe(1);

    const formatted = formatResults(results);
    expect(formatted).not.toContain(fake.token);
  });

  it('reports browser WARN when no profile is connected', async () => {
    const { deps } = await setup({
      profiles: [{ profileId: 'p1', label: 'Profile 1', connected: false }]
    });

    const results = await runDoctor(deps);

    const browser = byName(results, 'browser');
    expect(browser.status).toBe('WARN');
    expect(browser.fix).toBe('Open the Aside browser window');
    expect(byName(results, 'procedures').status).toBe('PASS');
    expect(exitCodeFor(results)).toBe(0);
  });

  it('reports tailscale WARN with exit 0 when tailscale is missing', async () => {
    const { deps, run } = await setup();
    run.mockImplementation(async (cmd: string, args: string[]) => {
      if (cmd === 'tailscale') throw new Error('spawn tailscale ENOENT');
      if (args[0] === '--version') return { code: 0, stdout: `aside ${EXPECTED_VERSIONS.cli}\n`, stderr: '' };
      throw new Error(`unexpected command: ${cmd}`);
    });

    const results = await runDoctor(deps);

    const ts = byName(results, 'tailscale');
    expect(ts.status).toBe('WARN');
    expect(ts.fix).toBe('tailscale serve --bg 8790 (never funnel)');
    for (const r of results) {
      if (r.name !== 'tailscale') expect(r.status, r.name).toBe('PASS');
    }
    expect(exitCodeFor(results)).toBe(0);
  });

  it('reports tailscale WARN when serve status has no https url', async () => {
    const { deps, run } = await setup();
    run.mockImplementation(async (cmd: string, args: string[]) => {
      if (cmd === 'tailscale') return { code: 0, stdout: '# no serve config\n', stderr: '' };
      if (args[0] === '--version') return { code: 0, stdout: `aside ${EXPECTED_VERSIONS.cli}\n`, stderr: '' };
      throw new Error(`unexpected command: ${cmd}`);
    });

    const results = await runDoctor(deps);

    expect(byName(results, 'tailscale').status).toBe('WARN');
    expect(exitCodeFor(results)).toBe(0);
  });

  it('reports CLI FAIL when the CLI exits non-zero', async () => {
    const { deps, run } = await setup();
    run.mockImplementation(async (cmd: string, args: string[]) => {
      if (cmd === 'tailscale') return { code: 0, stdout: 'https://mac.tailnet.ts.net\n', stderr: '' };
      if (args[0] === '--version') return { code: 1, stdout: '', stderr: 'boom' };
      throw new Error(`unexpected command: ${cmd}`);
    });

    const results = await runDoctor(deps);

    expect(byName(results, 'cli').status).toBe('FAIL');
    expect(byName(results, 'procedures').status).toBe('PASS');
    expect(exitCodeFor(results)).toBe(1);
  });
});

describe('formatResults and exitCodeFor', () => {
  it('formats aligned lines and indented fix hints', () => {
    const results: CheckResult[] = [
      { name: 'daemon', status: 'PASS', detail: 'daemon 2.26.1220.2046' },
      { name: 'browser', status: 'WARN', detail: 'no connected browser profile', fix: 'Open the Aside browser window' },
      { name: 'token', status: 'FAIL', detail: 'token mint failed' }
    ];

    const text = formatResults(results);

    expect(text.split('\n')).toEqual([
      'PASS daemon      daemon 2.26.1220.2046',
      'WARN browser     no connected browser profile',
      '  fix: Open the Aside browser window',
      'FAIL token       token mint failed'
    ]);
    expect(exitCodeFor(results)).toBe(1);
    expect(exitCodeFor(results.slice(0, 2))).toBe(0);
    expect(exitCodeFor([])).toBe(0);
  });

  it('all-PASS formatted output never contains the daemon token', async () => {
    const { fake, deps } = await setup();

    const results = await runDoctor(deps);
    const formatted = formatResults(results);

    expect(formatted).not.toContain(fake.token);
    expect(formatted).not.toContain('AsideDaemonSessionToken');
  });
});
