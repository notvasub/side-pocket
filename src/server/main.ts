import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { DeviceStore } from './auth/devices.js';
import { PairingCodes, ensureAdminKey } from './auth/pairing.js';
import { RateLimiter } from './auth/rateLimit.js';
import { Revocations } from './auth/revocations.js';
import { findRepoRoot, loadConfig } from './config.js';
import { ControlService } from './core/control.js';
import { Frames } from './core/frames.js';
import { LiveHub } from './core/liveHub.js';
import { SessionsService } from './core/sessions.js';
import { ViewingTracker } from './core/viewing.js';
import { AgentChat } from './daemon/agentChat.js';
import { DaemonClient } from './daemon/client.js';
import { ReplHost } from './daemon/repl.js';
import { DaemonSocket } from './daemon/socket.js';
import { TokenProvider, type SpawnCli } from './daemon/token.js';
import { createApp } from './http/app.js';
import { createFramesEndpoint } from './http/frames.js';
import { createLiveEndpoint, type LiveEndpoint } from './http/live.js';
import { SocketRegistry } from './http/socketRegistry.js';
import { staticRoutes } from './http/static.js';
import { PushService } from './notify/push.js';

export interface StartOptions {
  env?: NodeJS.ProcessEnv;
  /** Overrides the configured port. 0 picks a free port (tests). */
  port?: number;
  spawnCli?: SpawnCli;
}

export interface RunningServer {
  url: string;
  close(): Promise<void>;
}

function readServerVersion(): string {
  try {
    const root = findRepoRoot(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function formatUrl(host: string, port: number): string {
  const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${h}:${port}`;
}

export async function startServer(opts: StartOptions = {}): Promise<RunningServer> {
  let env = opts.env ?? process.env;
  // A concrete port override must also drive the allowed origins.
  if (opts.port !== undefined && opts.port > 0) env = { ...env, ASIDE_POCKET_PORT: String(opts.port) };
  const config = loadConfig(env);
  const port = opts.port ?? config.port;
  const serverVersion = readServerVersion();
  const { daemonUrl, accountId } = config;

  const tokens = new TokenProvider({
    daemonUrl,
    asideBin: config.asideBin,
    accountId,
    ...(opts.spawnCli ? { spawnCli: opts.spawnCli } : {})
  });
  const client = new DaemonClient({ baseUrl: daemonUrl, tokens });
  const repl = new ReplHost({ client, accountId });
  const createChat = (id: string): AgentChat =>
    new AgentChat({ baseUrl: daemonUrl, sessionId: id, accountId, tokens });
  const sessions = new SessionsService({ client, accountId, openChat: createChat });
  const hub = new LiveHub({
    sessions,
    createEventBus: () =>
      new DaemonSocket({
        baseUrl: daemonUrl,
        path: '/ws/event-bus',
        tokens,
        query: () => ({ accountId: String(accountId), pattern: 'session:*' })
      }),
    createChat
  });
  const frames = new Frames({ capture: (targetId) => repl.screenshot(targetId) });
  const revocations = new Revocations();
  const registry = new SocketRegistry();
  const offRegistry = registry.attach(revocations);
  const viewing = new ViewingTracker();

  let live: LiveEndpoint | undefined;
  const control = new ControlService({
    client,
    repl,
    sessions,
    accountId,
    onGrabChange: (e) => live?.broadcastGrab(e)
  });
  // A revoked device loses any tab it controls at once, even if it has no live socket open
  // (grabs are otherwise only released when its last /api/live socket closes).
  const offRevokeGrabs = revocations.onRevoke((deviceId) => control.releaseDevice(deviceId));

  let server: Server | undefined;
  let closing: Promise<void> | undefined;
  let framesEndpoint: ReturnType<typeof createFramesEndpoint> | undefined;
  let offPush: (() => void) | undefined;

  const close = (): Promise<void> => {
    closing ??= (async () => {
      const closed = new Promise<void>((resolve) => {
        if (!server || !server.listening) resolve();
        else server.close(() => resolve());
      });
      offPush?.();
      offRegistry();
      offRevokeGrabs();
      live?.closeAll();
      framesEndpoint?.closeAll();
      frames.stopAll();
      hub.stop();
      await control.dispose();
      await repl.dispose();
      registry.closeAll();
      tokens.dispose();
      server?.closeAllConnections();
      await closed;
    })();
    return closing;
  };

  try {
    const devices = await DeviceStore.open(config.paths.devices, { revocations });
    const pairing = new PairingCodes();
    const adminKey = await ensureAdminKey(config.paths.adminKey);
    const pairLimiter = new RateLimiter({ limit: 5, windowMs: 60_000 });
    const authFailLimiter = new RateLimiter({ limit: 20, windowMs: 60_000 });
    const push = await PushService.open({
      vapidPath: config.paths.vapid,
      pushPath: config.paths.push,
      revocations,
      viewing,
      isDeviceActive: (deviceId) => devices.get(deviceId) !== null,
      subject: config.vapidSubject
    });
    offPush = push.attach(hub);

    live = createLiveEndpoint({
      hub,
      sessions,
      devices,
      origins: config.origins,
      registry,
      viewing,
      control,
      serverVersion
    });
    framesEndpoint = createFramesEndpoint({
      frames,
      sessions,
      hub,
      devices,
      origins: config.origins,
      registry
    });

    const app = createApp({
      origins: config.origins,
      serverVersion,
      sessions,
      control,
      devices,
      pairing,
      adminKey,
      push,
      pairLimiter,
      authFailLimiter,
      secureCookie: config.origins.some((o) => o.startsWith('https://')),
      web: staticRoutes(config.webDir)
    });

    hub.onStatusTransition((t) => control.handleSessionStatus(t.sessionId, t.to));
    hub.subscribeSessions((m) => {
      if (m.t === 'tabs.changed') {
        control.handleTabsChanged(m.id).catch(() => undefined);
      }
    });

    const liveEndpoint = live;
    const frameEndpoint = framesEndpoint;
    const listening = await new Promise<{ srv: Server; port: number }>((resolve, reject) => {
      const srv = serve({ fetch: app.fetch, port, hostname: config.host }, (info: AddressInfo) => {
        srv.removeListener('error', reject);
        resolve({ srv: srv as Server, port: info.port });
      }) as Server;
      srv.once('error', reject);
      server = srv;
    });
    server = listening.srv;
    server.on('upgrade', (req, socket, head) => {
      try {
        const pathname = new URL(req.url ?? '', 'http://x').pathname;
        if (pathname === '/api/live') liveEndpoint.handleUpgrade(req, socket, head);
        else if (pathname.startsWith('/api/frames/')) frameEndpoint.handleUpgrade(req, socket, head);
        else socket.destroy();
      } catch {
        socket.destroy();
      }
    });

    hub.start();
    return { url: formatUrl(config.host, listening.port), close };
  } catch (err) {
    await close().catch(() => undefined);
    throw err;
  }
}
