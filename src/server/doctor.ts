import { spawn, type ChildProcess } from 'node:child_process';
import type { Config } from './config.js';
import { DaemonClient, DaemonError } from './daemon/client.js';
import type { DaemonSocket } from './daemon/socket.js';
import type { TokenSource } from './daemon/token.js';

export type CheckStatus = 'PASS' | 'WARN' | 'FAIL';

export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
  fix?: string;
}

export interface DoctorDeps {
  config: Pick<Config, 'daemonUrl' | 'asideBin' | 'accountId'>;
  tokens: TokenSource;
  client: DaemonClient;
  openEventBus: () => DaemonSocket;
  fetchImpl?: typeof fetch;
  run?: (cmd: string, args: string[], timeoutMs: number) => Promise<{ code: number | null; stdout: string; stderr: string }>;
}

export const EXPECTED_VERSIONS = { daemon: '2.26.1220.2046', cli: '1.26.1115.1556' } as const;

const HEALTH_TIMEOUT_MS = 2000;
const CLI_TIMEOUT_MS = 5000;
const EVENT_BUS_TIMEOUT_MS = 5000;
const TAILSCALE_TIMEOUT_MS = 5000;

const FIX_OPEN_ASIDE = 'Open the Aside browser so the daemon starts';
const FIX_CLI = 'Install the Aside CLI or set ASIDE_BIN to its path';
const FIX_TAILSCALE = 'tailscale serve --bg 8790 (never funnel)';
const FIX_BROWSER = 'Open the Aside browser window';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function errorCode(err: unknown): string {
  if (err instanceof DaemonError) return err.code;
  if (isRecord(err) && typeof err.code === 'string') return err.code;
  return 'ERROR';
}

function firstSessionId(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const item of value) {
    if (isRecord(item) && typeof item.id === 'string' && item.id !== '') return item.id;
  }
  return undefined;
}

function hasConnectedProfile(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.some((profile) => isRecord(profile) && profile.connected === true);
}

function spawnWithTimeout(
  cmd: string,
  args: string[],
  timeoutMs: number
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }
    let settled = false;
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }, timeoutMs);
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    child.stdout?.on('data', (chunk: string | Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: string | Buffer) => {
      stderr += chunk.toString();
    });
    child.once('error', (err) => {
      finish(() => reject(err));
    });
    child.once('close', (code) => {
      finish(() => resolve({ code, stdout, stderr }));
    });
  });
}

async function checkDaemon(deps: DoctorDeps): Promise<CheckResult> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const url = `${deps.config.daemonUrl.replace(/\/+$/, '')}/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  let version: unknown;
  try {
    const res = await fetchImpl(url, { signal: controller.signal });
    if (!res.ok) {
      return { name: 'daemon', status: 'FAIL', detail: `health returned HTTP ${res.status}`, fix: FIX_OPEN_ASIDE };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { name: 'daemon', status: 'FAIL', detail: 'health returned non-JSON', fix: FIX_OPEN_ASIDE };
    }
    if (!isRecord(body)) {
      return { name: 'daemon', status: 'FAIL', detail: 'health returned an unexpected body', fix: FIX_OPEN_ASIDE };
    }
    version = body.version;
  } catch {
    return { name: 'daemon', status: 'FAIL', detail: 'daemon unreachable', fix: FIX_OPEN_ASIDE };
  } finally {
    clearTimeout(timer);
  }

  const actual = typeof version === 'string' ? version : 'unknown';
  if (actual !== EXPECTED_VERSIONS.daemon) {
    return {
      name: 'daemon',
      status: 'WARN',
      detail: `daemon ${actual} (expected ${EXPECTED_VERSIONS.daemon})`,
      fix: 'Verify the new Aside version, then update EXPECTED_VERSIONS.daemon'
    };
  }
  return { name: 'daemon', status: 'PASS', detail: `daemon ${actual}` };
}

async function checkCli(deps: DoctorDeps): Promise<CheckResult> {
  const run = deps.run ?? spawnWithTimeout;
  let code: number | null;
  let stdout: string;
  let stderr: string;
  try {
    ({ code, stdout, stderr } = await run(deps.config.asideBin, ['--version'], CLI_TIMEOUT_MS));
  } catch (err) {
    return {
      name: 'cli',
      status: 'FAIL',
      detail: `could not run aside: ${errorMessage(err)}`,
      fix: FIX_CLI
    };
  }
  if (code !== 0) {
    return {
      name: 'cli',
      status: 'FAIL',
      detail: `aside --version exited with ${code === null ? 'no exit code' : `code ${code}`}`,
      fix: FIX_CLI
    };
  }
  const output = `${stdout}${stderr}`;
  if (!output.includes(EXPECTED_VERSIONS.cli)) {
    const firstLine = output.trim().split(/\r?\n/)[0]?.trim() ?? '';
    return {
      name: 'cli',
      status: 'WARN',
      detail: `aside CLI ${firstLine === '' ? 'returned no version' : firstLine} (expected ${EXPECTED_VERSIONS.cli})`,
      fix: 'Verify the new Aside CLI version, then update EXPECTED_VERSIONS.cli'
    };
  }
  return { name: 'cli', status: 'PASS', detail: `aside CLI ${EXPECTED_VERSIONS.cli}` };
}

async function checkToken(deps: DoctorDeps): Promise<{ result: CheckResult; ok: boolean }> {
  try {
    await deps.tokens.authHeader();
    return { result: { name: 'token', status: 'PASS', detail: 'daemon token minted' }, ok: true };
  } catch (err) {
    return {
      result: {
        name: 'token',
        status: 'FAIL',
        detail: `token mint failed: ${deps.tokens.redact(errorMessage(err))}`,
        fix: FIX_OPEN_ASIDE
      },
      ok: false
    };
  }
}

async function checkProcedures(deps: DoctorDeps): Promise<{ result: CheckResult; profiles: unknown }> {
  const accountId = deps.config.accountId;
  const failures: string[] = [];
  let answered = 0;
  let profiles: unknown;

  const probe = async (name: string, input: unknown): Promise<{ ok: boolean; value: unknown }> => {
    try {
      const value = await deps.client.query<unknown>(name, input);
      answered++;
      return { ok: true, value };
    } catch (err) {
      failures.push(`${name}:${errorCode(err)}`);
      return { ok: false, value: undefined };
    }
  };

  const list = await probe('sessions.listPreviewItems', { accountId, parent: 'root', limit: 1 });
  await probe('models.listAvailable', { accountId });
  const profilesProbe = await probe('cli.browserProfiles', { accountId });
  if (profilesProbe.ok) profiles = profilesProbe.value;
  await probe('projects.list', { accountId });
  await probe('settings.get', { accountId, key: 'defaultModel' });

  const sessionId = list.ok ? firstSessionId(list.value) : undefined;
  if (sessionId !== undefined) {
    await probe('sessions.get', { accountId, sessionId });
    await probe('sessions.childSessions', { accountId, parentId: sessionId });
    await probe('sessions.turns.list', { accountId, sessionId });
    await probe('sessions.tabs.list', { accountId, sessionId });
  }

  if (failures.length === 0) {
    return {
      result: { name: 'procedures', status: 'PASS', detail: `${answered} procedures answered` },
      profiles
    };
  }
  return {
    result: {
      name: 'procedures',
      status: 'FAIL',
      detail: failures.join(', '),
      fix: 'Open the Aside browser and check that the daemon is healthy'
    },
    profiles
  };
}

async function checkEventBus(deps: DoctorDeps): Promise<CheckResult> {
  const socket = deps.openEventBus();
  let opened = false;
  try {
    opened = await new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (value: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        offOpen();
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), EVENT_BUS_TIMEOUT_MS);
      const offOpen = socket.onOpen(() => finish(true));
      if (socket.isOpen) {
        finish(true);
        return;
      }
      socket.start();
    });
  } catch {
    opened = false;
  } finally {
    try {
      socket.close();
    } catch {
      // closing must never break doctor
    }
  }
  if (opened) {
    return { name: 'event-bus', status: 'PASS', detail: 'event bus connected' };
  }
  return {
    name: 'event-bus',
    status: 'FAIL',
    detail: `event bus did not open within ${EVENT_BUS_TIMEOUT_MS / 1000}s`,
    fix: FIX_OPEN_ASIDE
  };
}

function checkBrowser(profiles: unknown): CheckResult {
  if (hasConnectedProfile(profiles)) {
    return {
      name: 'browser',
      status: 'PASS',
      detail: 'browser profile connected (frames and control use the REPL)'
    };
  }
  return { name: 'browser', status: 'WARN', detail: 'no connected browser profile', fix: FIX_BROWSER };
}

async function checkTailscale(deps: DoctorDeps): Promise<CheckResult> {
  const run = deps.run ?? spawnWithTimeout;
  try {
    const { code, stdout } = await run('tailscale', ['serve', 'status'], TAILSCALE_TIMEOUT_MS);
    if (code === 0 && stdout.includes('https://')) {
      return { name: 'tailscale', status: 'PASS', detail: 'tailscale serve active' };
    }
    return {
      name: 'tailscale',
      status: 'WARN',
      detail: code !== 0 ? `tailscale serve status exited with ${code === null ? 'no exit code' : `code ${code}`}` : 'no https serve found',
      fix: FIX_TAILSCALE
    };
  } catch (err) {
    return {
      name: 'tailscale',
      status: 'WARN',
      detail: `tailscale unavailable: ${errorMessage(err)}`,
      fix: FIX_TAILSCALE
    };
  }
}

function skipped(name: string): CheckResult {
  return { name, status: 'FAIL', detail: 'skipped: no daemon token' };
}

export async function runDoctor(deps: DoctorDeps): Promise<CheckResult[]> {
  const results: CheckResult[] = [];

  results.push(await checkDaemon(deps));
  results.push(await checkCli(deps));

  const token = await checkToken(deps);
  results.push(token.result);

  const tailscalePromise = checkTailscale(deps);

  if (!token.ok) {
    results.push(skipped('procedures'), skipped('event-bus'), skipped('browser'));
  } else {
    const { result: procedures, profiles } = await checkProcedures(deps);
    results.push(procedures);
    results.push(await checkEventBus(deps));
    results.push(checkBrowser(profiles));
  }

  results.push(await tailscalePromise);

  return results.map((r) => {
    const redacted: CheckResult = {
      name: r.name,
      status: r.status,
      detail: deps.tokens.redact(r.detail)
    };
    if (r.fix !== undefined) redacted.fix = deps.tokens.redact(r.fix);
    return redacted;
  });
}

export function formatResults(results: CheckResult[]): string {
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`${r.status.padEnd(5)}${r.name.padEnd(12)}${r.detail}`);
    if (r.fix !== undefined) lines.push(`  fix: ${r.fix}`);
  }
  return lines.join('\n');
}

export function exitCodeFor(results: CheckResult[]): 0 | 1 {
  return results.some((r) => r.status === 'FAIL') ? 1 : 0;
}
