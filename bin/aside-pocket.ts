#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import qrcode from 'qrcode-terminal';
import { loadConfig, type Config } from '../src/server/config.js';
import { DaemonClient } from '../src/server/daemon/client.js';
import { DaemonSocket } from '../src/server/daemon/socket.js';
import { TokenProvider } from '../src/server/daemon/token.js';
import { exitCodeFor, formatResults, runDoctor, type DoctorDeps } from '../src/server/doctor.js';
import { startServer } from '../src/server/main.js';

const USAGE = `Usage: aside-pocket <command>

Commands:
  start         Run the bridge (HTTP + WebSocket on 127.0.0.1)
  pair          Print a one-time pairing URL and QR code (bridge must be running)
  devices       List paired devices (bridge must be running)
  revoke <id>   Revoke a paired device (bridge must be running)
  doctor        Check the Aside daemon, CLI and environment
`;

class NotRunningError extends Error {}

async function adminRequest(config: Config, method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> {
  let key: string;
  try {
    key = (await readFile(config.paths.adminKey, 'utf8')).trim();
  } catch {
    throw new NotRunningError('Admin key not found. Start the bridge first: aside-pocket start');
  }
  const headers: Record<string, string> = { 'X-Aside-Pocket-Admin': key };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  try {
    return await fetch(`http://127.0.0.1:${config.port}${path}`, init);
  } catch {
    throw new NotRunningError(`Bridge is not running on 127.0.0.1:${config.port}. Start it with: aside-pocket start`);
  }
}

async function failIfNotOk(res: Response, what: string): Promise<void> {
  if (res.ok) return;
  if (res.status === 401) throw new Error(`${what}: admin key rejected (is another bridge using this port?)`);
  throw new Error(`${what} failed (HTTP ${res.status})`);
}

async function cmdStart(): Promise<void> {
  const config = loadConfig();
  const running = await startServer();
  console.log(`aside-pocket listening on ${running.url}`);
  console.log(`Allowed origins: ${config.origins.join(', ')}`);
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    running.close().then(
      () => process.exit(0),
      () => process.exit(0)
    );
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function cmdPair(): Promise<void> {
  const config = loadConfig();
  const res = await adminRequest(config, 'POST', '/admin/pair');
  await failIfNotOk(res, 'pair');
  const { url } = (await res.json()) as { url: string };
  console.log(`Open on your phone: ${url}`);
  qrcode.generate(url, { small: true });
}

async function cmdDevices(): Promise<void> {
  const config = loadConfig();
  const res = await adminRequest(config, 'GET', '/admin/devices');
  await failIfNotOk(res, 'devices');
  const devices = (await res.json()) as Array<{ id: string; name: string; lastSeenAt: number }>;
  if (devices.length === 0) {
    console.log('No paired devices.');
    return;
  }
  for (const d of devices) {
    console.log(`${d.id}  ${d.name}  last seen ${new Date(d.lastSeenAt).toISOString()}`);
  }
}

async function cmdRevoke(id: string | undefined): Promise<number> {
  if (!id) {
    console.error('Usage: aside-pocket revoke <id>');
    return 2;
  }
  const config = loadConfig();
  const res = await adminRequest(config, 'POST', '/admin/revoke', { id });
  if (res.status === 404) {
    console.error(`No device with id ${id}`);
    return 1;
  }
  await failIfNotOk(res, 'revoke');
  console.log(`Revoked ${id}`);
  return 0;
}

async function cmdDoctor(): Promise<void> {
  const config = loadConfig();
  const tokens = new TokenProvider({
    daemonUrl: config.daemonUrl,
    asideBin: config.asideBin,
    accountId: config.accountId
  });
  const client = new DaemonClient({ baseUrl: config.daemonUrl, tokens });
  const deps: DoctorDeps = {
    config,
    tokens,
    client,
    openEventBus: () =>
      new DaemonSocket({
        baseUrl: config.daemonUrl,
        path: '/ws/event-bus',
        tokens,
        query: () => ({ accountId: String(config.accountId), pattern: 'session:*' })
      })
  };
  try {
    const results = await runDoctor(deps);
    console.log(formatResults(results));
    process.exitCode = exitCodeFor(results);
  } finally {
    tokens.dispose();
  }
}

async function main(argv: string[]): Promise<number | undefined> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'start':
      await cmdStart();
      return undefined; // keep running until a signal
    case 'pair':
      await cmdPair();
      return 0;
    case 'devices':
      await cmdDevices();
      return 0;
    case 'revoke':
      return cmdRevoke(rest[0]);
    case 'doctor':
      await cmdDoctor();
      return undefined; // exit code set via process.exitCode
    default:
      console.error(USAGE);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== undefined) process.exitCode = code;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : 'Unexpected error');
    process.exitCode = 1;
  }
);
