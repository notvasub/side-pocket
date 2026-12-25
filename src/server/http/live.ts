import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { DeviceStore, PublicDevice } from '../auth/devices.js';
import { checkOrigin, deviceFromCookieHeader } from '../auth/middleware.js';
import type { ControlService, GrabChange } from '../core/control.js';
import type { LiveHub } from '../core/liveHub.js';
import type { SessionsService } from '../core/sessions.js';
import type { ViewingTracker } from '../core/viewing.js';
import { encodeMessage, parseClientMessage, type ServerMessage } from '../../shared/live.js';
import type { SocketRegistry } from './socketRegistry.js';

export interface LiveEndpointDeps {
  hub: Pick<LiveHub, 'subscribeSessions' | 'subscribeSession' | 'getCachedSummary'>;
  sessions: Pick<SessionsService, 'summary'>;
  devices: Pick<DeviceStore, 'authenticate'>;
  origins: readonly string[];
  registry: SocketRegistry;
  viewing: ViewingTracker;
  control: Pick<ControlService, 'releaseDevice'>;
  serverVersion: string;
  /** Default 1_000_000. */
  maxQueueBytes?: number;
  /** Default 25000. */
  pingMs?: number;
}

export interface LiveEndpoint {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  broadcastGrab(e: GrabChange): void;
  closeAll(): void;
}

const MAX_CLIENT_PAYLOAD = 64 * 1024;
const MAX_SESSION_SUBS = 64;

interface Client {
  ws: WebSocket;
  device: PublicDevice;
  socketId: string;
  queue: string[];
  queuedBytes: number;
  gapped: Set<string>;
  unsubSessions: (() => void) | undefined;
  unsubSession: Map<string, () => void>;
  /** Message objects already delivered, so a msg reaching both topics is sent once. */
  seen: WeakSet<object>;
  alive: boolean;
  pingTimer: NodeJS.Timeout | undefined;
  closed: boolean;
}

function reject(socket: Duplex, status: string): void {
  try {
    socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
  } catch {
    // socket already gone
  }
  socket.destroy();
}

export function createLiveEndpoint(deps: LiveEndpointDeps): LiveEndpoint {
  const maxQueueBytes = deps.maxQueueBytes ?? 1_000_000;
  const pingMs = deps.pingMs ?? 25_000;
  const lowWater = Math.floor(maxQueueBytes / 2);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_PAYLOAD });
  const clients = new Set<Client>();

  // --- outbound queue ----------------------------------------------------

  const pendingBytes = (c: Client): number => c.queuedBytes + c.ws.bufferedAmount;

  const overload = (c: Client): void => {
    if (c.closed) return;
    try {
      c.ws.close(1013, 'overloaded');
    } catch {
      c.ws.terminate();
    }
  };

  const flush = (c: Client): void => {
    if (c.closed || c.ws.readyState !== WebSocket.OPEN) return;
    while (c.queue.length > 0 && c.ws.bufferedAmount < lowWater) {
      const data = c.queue.shift() as string;
      c.queuedBytes -= Buffer.byteLength(data);
      c.ws.send(data, () => onSent(c));
    }
  };

  const onSent = (c: Client): void => {
    if (c.closed) return;
    // Asynchronous drain point: gap marks clear once the queue is below half.
    if (c.gapped.size > 0 && pendingBytes(c) < lowWater) c.gapped.clear();
    flush(c);
  };

  /** Enqueue a message the client must not miss; overload closes the socket. */
  const enqueueReliable = (c: Client, msg: ServerMessage): void => {
    if (c.closed || c.ws.readyState !== WebSocket.OPEN) return;
    const data = encodeMessage(msg);
    const bytes = Buffer.byteLength(data);
    const pending = pendingBytes(c);
    // A lone oversized message on an empty queue is still allowed through,
    // otherwise a client could never receive it and would reconnect forever.
    if (pending > 0 && pending + bytes > maxQueueBytes) {
      overload(c);
      return;
    }
    c.queue.push(data);
    c.queuedBytes += bytes;
    flush(c);
  };

  const enqueueChat = (c: Client, msg: Extract<ServerMessage, { t: 'chat' }>): void => {
    if (c.closed || c.ws.readyState !== WebSocket.OPEN) return;
    if (c.gapped.has(msg.id)) return;
    const data = encodeMessage(msg);
    const bytes = Buffer.byteLength(data);
    if (pendingBytes(c) + bytes > maxQueueBytes) {
      c.gapped.add(msg.id);
      enqueueReliable(c, { t: 'resync.needed', id: msg.id, reason: 'backpressure' });
      return;
    }
    c.queue.push(data);
    c.queuedBytes += bytes;
    flush(c);
  };

  const deliver = (c: Client, msg: ServerMessage): void => {
    if (c.seen.has(msg)) return;
    c.seen.add(msg);
    if (msg.t === 'chat') enqueueChat(c, msg);
    else enqueueReliable(c, msg);
  };

  // --- subscriptions -----------------------------------------------------

  const safeUnsub = (fn: (() => void) | undefined): void => {
    try {
      fn?.();
    } catch {
      // unsubscribe must never throw into the socket handler
    }
  };

  const subscribe = (c: Client, topic: 'sessions' | 'session', id: string | undefined): void => {
    if (topic === 'sessions') {
      if (c.unsubSessions) return;
      c.unsubSessions = deps.hub.subscribeSessions((msg) => deliver(c, msg));
      return;
    }
    if (id === undefined || c.unsubSession.has(id)) return;
    if (c.unsubSession.size >= MAX_SESSION_SUBS) {
      enqueueReliable(c, {
        t: 'error',
        code: 'too_many_subscriptions',
        message: `At most ${MAX_SESSION_SUBS} session subscriptions per connection`
      });
      return;
    }
    c.unsubSession.set(
      id,
      deps.hub.subscribeSession(id, (msg) => deliver(c, msg))
    );
  };

  const unsubscribe = (c: Client, topic: 'sessions' | 'session', id: string | undefined): void => {
    if (topic === 'sessions') {
      safeUnsub(c.unsubSessions);
      c.unsubSessions = undefined;
      return;
    }
    if (id === undefined) return;
    const off = c.unsubSession.get(id);
    if (!off) return;
    c.unsubSession.delete(id);
    safeUnsub(off);
    c.gapped.delete(id);
  };

  // --- client messages ---------------------------------------------------

  const resync = async (c: Client, id: string): Promise<void> => {
    let summary;
    try {
      summary = deps.hub.getCachedSummary(id) ?? (await deps.sessions.summary(id));
    } catch {
      enqueueReliable(c, { t: 'error', code: 'not_found', message: 'Session not found' });
      return;
    }
    enqueueReliable(c, { t: 'session.upsert', session: summary });
    enqueueReliable(c, { t: 'resync.needed', id, reason: 'client' });
  };

  const rawToString = (data: RawData): string => {
    if (typeof data === 'string') return data;
    if (Buffer.isBuffer(data)) return data.toString('utf8');
    if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
    return Buffer.from(data).toString('utf8');
  };

  const onMessage = (c: Client, data: RawData, isBinary: boolean): void => {
    const msg = isBinary ? null : parseClientMessage(rawToString(data));
    if (!msg) {
      enqueueReliable(c, { t: 'error', code: 'bad_message', message: 'Invalid message' });
      return;
    }
    switch (msg.t) {
      case 'sub':
        subscribe(c, msg.topic, msg.id);
        break;
      case 'unsub':
        unsubscribe(c, msg.topic, msg.id);
        break;
      case 'viewing':
        deps.viewing.set(c.device.id, c.socketId, msg.id);
        break;
      case 'resync':
        // Without an id the client refetches the list over REST.
        if (msg.id !== undefined) void resync(c, msg.id);
        break;
    }
  };

  // --- lifecycle ---------------------------------------------------------

  const onConnection = (ws: WebSocket, device: PublicDevice): void => {
    const c: Client = {
      ws,
      device,
      socketId: randomUUID(),
      queue: [],
      queuedBytes: 0,
      gapped: new Set(),
      unsubSessions: undefined,
      unsubSession: new Map(),
      seen: new WeakSet(),
      alive: true,
      pingTimer: undefined,
      closed: false
    };
    clients.add(c);
    const removeFromRegistry = deps.registry.add(device.id, ws);

    ws.on('error', () => {
      // 'close' follows; nothing to do but avoid an unhandled error event
    });
    ws.on('pong', () => {
      c.alive = true;
    });
    ws.on('message', (data, isBinary) => onMessage(c, data, isBinary));
    ws.on('close', () => {
      if (c.closed) return;
      c.closed = true;
      if (c.pingTimer) clearInterval(c.pingTimer);
      safeUnsub(c.unsubSessions);
      c.unsubSessions = undefined;
      for (const off of c.unsubSession.values()) safeUnsub(off);
      c.unsubSession.clear();
      c.queue.length = 0;
      c.queuedBytes = 0;
      deps.viewing.clearSocket(c.socketId);
      removeFromRegistry();
      clients.delete(c);
      let others = false;
      for (const other of clients) {
        if (other.device.id === device.id) {
          others = true;
          break;
        }
      }
      if (!others) {
        try {
          deps.control.releaseDevice(device.id);
        } catch {
          // releasing grabs must not break teardown
        }
      }
    });

    c.pingTimer = setInterval(() => {
      if (c.closed) return;
      if (!c.alive) {
        ws.terminate();
        return;
      }
      c.alive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
        return;
      }
      flush(c);
    }, pingMs);
    c.pingTimer.unref();

    enqueueReliable(c, { t: 'hello', serverVersion: deps.serverVersion });
  };

  return {
    handleUpgrade(req, socket, head) {
      socket.on('error', () => {
        // a reset during the handshake must not crash the process
      });
      if (!checkOrigin(req.headers.origin, deps.origins)) {
        reject(socket, '403 Forbidden');
        return;
      }
      const device = deviceFromCookieHeader(req.headers.cookie, deps.devices);
      if (!device) {
        reject(socket, '401 Unauthorized');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, device));
    },

    broadcastGrab(e) {
      for (const c of [...clients]) {
        if (c.closed) continue;
        if (!c.unsubSessions && !c.unsubSession.has(e.sessionId)) continue;
        enqueueReliable(c, {
          t: 'grab.changed',
          id: e.sessionId,
          targetId: e.targetId,
          heldByThisDevice: e.deviceId === c.device.id
        });
      }
    },

    closeAll() {
      for (const c of [...clients]) {
        try {
          c.ws.close(1001, 'shutdown');
        } catch {
          c.ws.terminate();
        }
      }
    }
  };
}
