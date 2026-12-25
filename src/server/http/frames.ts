import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { DeviceStore, PublicDevice } from '../auth/devices.js';
import { checkOrigin, deviceFromCookieHeader } from '../auth/middleware.js';
import type { Frames } from '../core/frames.js';
import type { LiveHub } from '../core/liveHub.js';
import type { SessionsService } from '../core/sessions.js';
import type { TabSummary } from '../../shared/types.js';
import type { SocketRegistry } from './socketRegistry.js';

export interface FramesEndpointDeps {
  frames: Pick<Frames, 'subscribe'>;
  sessions: Pick<SessionsService, 'requireTabAccess'>;
  hub: Pick<LiveHub, 'subscribeSessions'>;
  devices: Pick<DeviceStore, 'authenticate'>;
  origins: readonly string[];
  registry: SocketRegistry;
  maxBufferedBytes?: number;
  recheckMs?: number;
}

const PATH_RE = /^\/api\/frames\/([^/?]{1,256})$/;
const DEFAULT_MAX_BUFFERED = 2_000_000;
const DEFAULT_RECHECK_MS = 5000;

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
};

function reject(socket: Duplex, status: 400 | 401 | 403): void {
  try {
    if (socket.writable) {
      socket.write(
        `HTTP/1.1 ${status} ${STATUS_TEXT[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    }
  } catch {
    // socket already gone
  }
  socket.destroy();
}

function parseRequest(req: IncomingMessage): { targetId: string; sessionId: string } | null {
  let url: URL;
  try {
    url = new URL(req.url ?? '', 'http://localhost');
  } catch {
    return null;
  }
  const match = PATH_RE.exec(url.pathname);
  if (!match) return null;
  let targetId: string;
  try {
    targetId = decodeURIComponent(match[1] as string);
  } catch {
    return null;
  }
  const sessionId = url.searchParams.get('sessionId');
  if (!targetId || !sessionId || sessionId.length > 256) return null;
  return { targetId, sessionId };
}

export function createFramesEndpoint(deps: FramesEndpointDeps): {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  closeAll(): void;
} {
  const maxBufferedBytes = deps.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED;
  const recheckMs = deps.recheckMs ?? DEFAULT_RECHECK_MS;
  const wss = new WebSocketServer({ noServer: true });
  const open = new Set<WebSocket>();

  function sendJson(ws: WebSocket, msg: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // ignore: socket is closing
    }
  }

  function attach(ws: WebSocket, device: PublicDevice, sessionId: string, access: TabSummary): void {
    open.add(ws);
    const removeFromRegistry = deps.registry.add(device.id, ws);
    let unsubFrames: (() => void) | undefined;
    let unsubHub: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    let cleaned = false;
    let checking = false;
    let recheckAgain = false;

    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      open.delete(ws);
      if (timer) clearInterval(timer);
      timer = undefined;
      try {
        unsubFrames?.();
      } catch {
        // ignore
      }
      try {
        unsubHub?.();
      } catch {
        // ignore
      }
      removeFromRegistry();
    };

    const closeWith = (code: number, reason: string): void => {
      cleanup();
      try {
        ws.close(code, reason);
      } catch {
        ws.terminate();
      }
    };

    const recheck = async (): Promise<void> => {
      if (cleaned) return;
      if (checking) {
        recheckAgain = true;
        return;
      }
      checking = true;
      try {
        do {
          recheckAgain = false;
          try {
            await deps.sessions.requireTabAccess(sessionId, access.targetId);
          } catch {
            if (cleaned) return;
            sendJson(ws, {
              t: 'error',
              code: 'binding_lost',
              message: 'Tab is no longer available',
            });
            closeWith(4403, 'binding_lost');
            return;
          }
        } while (recheckAgain && !cleaned);
      } finally {
        checking = false;
      }
    };

    ws.on('close', cleanup);
    ws.on('error', () => {
      cleanup();
      ws.terminate();
    });
    // Phones only receive; ignore anything they send.
    ws.on('message', () => undefined);

    unsubHub = deps.hub.subscribeSessions((msg) => {
      if (msg.t === 'tabs.changed' && msg.id === sessionId) void recheck();
    });
    timer = setInterval(() => void recheck(), recheckMs);
    timer.unref?.();

    unsubFrames = deps.frames.subscribe(access, {
      canAccept: () => ws.readyState === WebSocket.OPEN && ws.bufferedAmount <= maxBufferedBytes,
      onFrame: (frame) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        sendJson(ws, { t: 'meta', w: frame.w, h: frame.h, at: frame.at });
        try {
          ws.send(frame.jpeg, { binary: true });
        } catch {
          // ignore: socket is closing
        }
      },
      onError: (err) => {
        sendJson(ws, { t: 'error', code: err.code, message: err.message });
        closeWith(1011, 'frames_error');
      },
    });
    // The socket may have closed while subscribing (cleanup ran before the
    // unsubscribers were assigned).
    if (cleaned) {
      unsubFrames();
      unsubHub();
    }
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const parsed = parseRequest(req);
    if (!parsed) return reject(socket, 400);
    if (!checkOrigin(req.headers.origin, deps.origins)) return reject(socket, 403);
    const device = deviceFromCookieHeader(req.headers.cookie, deps.devices);
    if (!device) return reject(socket, 401);

    let access: TabSummary;
    try {
      access = await deps.sessions.requireTabAccess(parsed.sessionId, parsed.targetId);
    } catch {
      return reject(socket, 403);
    }
    if (socket.destroyed) return;
    // The device may have been revoked while the tab check was awaited; the revocation sweep
    // could not see this socket yet, so re-authenticate before completing the upgrade.
    const stillValid = deviceFromCookieHeader(req.headers.cookie, deps.devices);
    if (!stillValid || stillValid.id !== device.id) return reject(socket, 401);

    wss.handleUpgrade(req, socket, head, (ws) => {
      attach(ws, device, parsed.sessionId, access);
    });
  }

  return {
    handleUpgrade(req, socket, head) {
      // Keep an error listener so a client dropping mid-check can't crash the process.
      socket.on('error', () => undefined);
      upgrade(req, socket, head).catch(() => reject(socket, 403));
    },
    closeAll() {
      for (const ws of [...open]) {
        try {
          ws.close(1001, 'shutdown');
        } catch {
          ws.terminate();
        }
      }
    },
  };
}
