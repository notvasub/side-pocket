import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

export interface RecordedRequest {
  method: string;
  path: string;
  procedure: string | null;
  input: unknown;
  authorized: boolean;
}

export interface WsConnection {
  path: string;
  query: URLSearchParams;
  protocol: string;
  received: unknown[];
}

export type ProcedureHandler = (input: unknown, ctx: { procedure: string }) => unknown | Promise<unknown>;

export interface FakeDaemonOptions {
  fixturesDir?: string;
  tokenTtlSeconds?: number;
  autoReady?: boolean;
}

export class TrpcError extends Error {
  constructor(
    public code: string,
    public httpStatus: number,
    message?: string
  ) {
    super(message ?? code);
    this.name = 'TrpcError';
  }
}

interface SocketEntry {
  ws: WebSocket;
  path: string;
  conn: WsConnection;
}

const JSONRPC_BY_CODE: Record<string, number> = {
  BAD_REQUEST: -32600,
  UNAUTHORIZED: -32001,
  FORBIDDEN: -32003,
  NOT_FOUND: -32004,
  TIMEOUT: -32008,
  CONFLICT: -32009,
  TOO_MANY_REQUESTS: -32029,
  INTERNAL_SERVER_ERROR: -32603
};

const CODE_BY_HTTP_STATUS: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  500: 'INTERNAL_SERVER_ERROR'
};

const DEFAULT_MESSAGES: Record<string, string> = {
  BAD_REQUEST: 'Invalid request input.',
  UNAUTHORIZED: 'Missing or invalid daemon Authorization.',
  FORBIDDEN: 'Forbidden.',
  NOT_FOUND: 'Not found.',
  CONFLICT: 'Conflict.',
  INTERNAL_SERVER_ERROR: 'Internal server error.'
};

const CHALLENGE_FAILURE = {
  error: { code: 'UNAUTHORIZED', message: 'Invalid daemon authorization challenge.' }
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

function sendTrpcError(
  res: ServerResponse,
  code: string,
  httpStatus: number,
  procedure: string,
  message?: string
): void {
  const effectiveCode = code || CODE_BY_HTTP_STATUS[httpStatus] || 'INTERNAL_SERVER_ERROR';
  const rpcCode =
    JSONRPC_BY_CODE[effectiveCode] ?? (httpStatus === 500 ? -32603 : JSONRPC_BY_CODE[CODE_BY_HTTP_STATUS[httpStatus] ?? ''] ?? -32603);
  sendJson(res, httpStatus, {
    error: {
      message: message ?? DEFAULT_MESSAGES[effectiveCode] ?? effectiveCode,
      code: rpcCode,
      data: { code: effectiveCode, httpStatus, path: procedure }
    }
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function isAcceptedWsPath(path: string): boolean {
  return (
    path === '/ws/event-bus' || /^\/ws\/sessions\/[^/]+$/.test(path) || /^\/agents\/chat\/[^/]+$/.test(path)
  );
}

export class FakeDaemon {
  private readonly server: Server;
  private readonly wss: WebSocketServer;
  private readonly fixturesDir: string;
  private readonly tokenTtlSeconds: number;
  private readonly autoReady: boolean;

  private currentToken: string;
  private _url = '';
  private _wsUrl = '';
  private closed = false;

  private readonly challenges = new Map<string, string>();
  private readonly handlers = new Map<string, ProcedureHandler>();
  private readonly pendingFailures = new Map<string, number[]>();
  private readonly latencies = new Map<string, number>();
  private readonly sockets = new Set<SocketEntry>();

  private healthOverride: { body: unknown; status: number } | undefined;
  private wsRejectsPending = 0;

  mintCount = 0;
  challengeCount = 0;
  ackCommands = true;
  readonly requests: RecordedRequest[] = [];
  readonly connections: WsConnection[] = [];

  private constructor(opts: FakeDaemonOptions) {
    this.fixturesDir = opts.fixturesDir ?? fileURLToPath(new URL('../fixtures/daemon/', import.meta.url));
    this.tokenTtlSeconds = opts.tokenTtlSeconds ?? 86400;
    this.autoReady = opts.autoReady !== false;
    this.currentToken = this.generateToken();

    this.wss = new WebSocketServer({
      noServer: true,
      handleProtocols: (protocols) => {
        for (const p of protocols) if (p.startsWith('aside.daemon.auth.')) return p;
        return false;
      }
    });
    this.wss.on('error', () => {});

    this.server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });
    this.server.on('clientError', (_err, socket) => {
      socket.destroy();
    });
  }

  static async start(opts: FakeDaemonOptions = {}): Promise<FakeDaemon> {
    const daemon = new FakeDaemon(opts);
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => reject(err);
      daemon.server.once('error', onError);
      daemon.server.listen(0, '127.0.0.1', () => {
        daemon.server.removeListener('error', onError);
        resolve();
      });
    });
    const address = daemon.server.address();
    const port = address && typeof address === 'object' ? address.port : 0;
    daemon._url = `http://127.0.0.1:${port}`;
    daemon._wsUrl = `ws://127.0.0.1:${port}`;
    return daemon;
  }

  get url(): string {
    return this._url;
  }

  get wsUrl(): string {
    return this._wsUrl;
  }

  get token(): string {
    return this.currentToken;
  }

  setHandler(procedure: string, handler: ProcedureHandler): void {
    this.handlers.set(procedure, handler);
  }

  failNext(procedure: string, httpStatus: 401 | 500, times = 1): void {
    const queue = this.pendingFailures.get(procedure) ?? [];
    for (let i = 0; i < times; i++) queue.push(httpStatus);
    this.pendingFailures.set(procedure, queue);
  }

  setLatency(procedure: string, ms: number): void {
    this.latencies.set(procedure, ms);
  }

  rotateToken(): void {
    this.currentToken = this.generateToken();
  }

  rejectWsAuth(times = 1): void {
    this.wsRejectsPending += times;
  }

  setHealth(body: unknown, status = 200): void {
    if (body === undefined) {
      this.healthOverride = undefined;
      return;
    }
    this.healthOverride = { body, status };
  }

  push(path: string, frame: unknown): number {
    let count = 0;
    for (const entry of this.sockets) {
      if (entry.path !== path) continue;
      if (entry.ws.readyState !== WebSocket.OPEN) continue;
      try {
        entry.ws.send(JSON.stringify(frame));
        count++;
      } catch {
        // socket went away between the readyState check and send
      }
    }
    return count;
  }

  ping(path: string): number {
    return this.push(path, { op: 'ping' });
  }

  openSockets(path: string): number {
    let count = 0;
    for (const entry of this.sockets) {
      if (entry.path === path && entry.ws.readyState === WebSocket.OPEN) count++;
    }
    return count;
  }

  dropSockets(path?: string): void {
    for (const entry of [...this.sockets]) {
      if (path !== undefined && entry.path !== path) continue;
      try {
        entry.ws.terminate();
      } catch {
        // already closed
      }
    }
  }

  closeSockets(path: string, code: number, reason?: string): void {
    for (const entry of [...this.sockets]) {
      if (entry.path !== path) continue;
      if (entry.ws.readyState !== WebSocket.OPEN) continue;
      try {
        entry.ws.close(code, reason);
      } catch {
        // already closed
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const entry of [...this.sockets]) {
      try {
        entry.ws.terminate();
      } catch {
        // already closed
      }
    }
    this.sockets.clear();
    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections();
    });
  }

  private generateToken(): string {
    return 'fake-' + randomBytes(16).toString('hex');
  }

  private isAuthorized(req: IncomingMessage, token: string): boolean {
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth === `AsideDaemonSessionToken ${token}`) return true;
    const rawProto = req.headers['sec-websocket-protocol'];
    const proto = Array.isArray(rawProto) ? rawProto.join(',') : rawProto;
    if (typeof proto === 'string') {
      for (const part of proto.split(',')) {
        if (part.trim() === `aside.daemon.auth.${token}`) return true;
      }
    }
    return false;
  }

  private takeFailure(procedure: string): number | undefined {
    const queue = this.pendingFailures.get(procedure);
    if (!queue || queue.length === 0) return undefined;
    const status = queue.shift();
    if (queue.length === 0) this.pendingFailures.delete(procedure);
    return status;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = req.method ?? 'GET';

      if (pathname === '/health' && method === 'GET') {
        this.handleHealth(res);
        return;
      }
      if (pathname === '/auth/daemon/challenge' && method === 'GET') {
        this.handleChallenge(res);
        return;
      }
      if (pathname === '/auth/daemon/session' && method === 'POST') {
        await this.handleSession(req, res);
        return;
      }
      if (pathname.startsWith('/trpc/') && (method === 'GET' || method === 'POST')) {
        await this.handleTrpc(req, res, url, pathname);
        return;
      }
      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found.' } });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: { code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error.' } });
      } else {
        res.end();
      }
    }
  }

  private handleHealth(res: ServerResponse): void {
    if (this.healthOverride) {
      sendJson(res, this.healthOverride.status, this.healthOverride.body);
      return;
    }
    const healthPath = join(this.fixturesDir, 'health.json');
    if (existsSync(healthPath)) {
      try {
        sendJson(res, 200, JSON.parse(readFileSync(healthPath, 'utf8')));
        return;
      } catch {
        // fall through to the built-in default
      }
    }
    sendJson(res, 200, { service: 'aside-daemon', version: '0.0.0-fake' });
  }

  private handleChallenge(res: ServerResponse): void {
    const challengeId = randomUUID();
    const challenge = randomBytes(32).toString('base64');
    this.challenges.set(challengeId, challenge);
    this.challengeCount++;
    sendJson(res, 200, { challenge, challengeId });
  }

  private async handleSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: unknown;
    try {
      const raw = await readBody(req);
      body = raw.trim() === '' ? undefined : JSON.parse(raw);
    } catch {
      body = undefined;
    }
    const obj = body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const challengeId = typeof obj.challengeId === 'string' ? obj.challengeId : undefined;
    const signedChallenge = typeof obj.signedChallenge === 'string' ? obj.signedChallenge : undefined;
    const known = challengeId !== undefined && this.challenges.has(challengeId);
    if (challengeId !== undefined) this.challenges.delete(challengeId);
    if (!known || signedChallenge !== 'test-signature') {
      sendJson(res, 401, CHALLENGE_FAILURE);
      return;
    }
    this.mintCount++;
    sendJson(res, 200, {
      access_token: this.currentToken,
      token_type: 'AsideDaemonSessionToken',
      expiresInSeconds: this.tokenTtlSeconds
    });
  }

  private async handleTrpc(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    pathname: string
  ): Promise<void> {
    const method = req.method ?? 'GET';
    const procedure = decodeURIComponent(pathname.slice('/trpc/'.length));

    let input: unknown = undefined;
    let inputError = false;
    if (method === 'GET') {
      const raw = url.searchParams.get('input');
      if (raw !== null) {
        try {
          input = JSON.parse(raw);
        } catch {
          inputError = true;
        }
      }
    } else {
      const raw = await readBody(req);
      if (raw.trim() !== '') {
        try {
          input = JSON.parse(raw);
        } catch {
          inputError = true;
        }
      }
    }

    const authorized = this.isAuthorized(req, this.currentToken);
    this.requests.push({ method, path: pathname, procedure, input, authorized });

    if (!authorized) {
      sendTrpcError(res, 'UNAUTHORIZED', 401, procedure);
      return;
    }
    if (inputError) {
      sendTrpcError(res, 'BAD_REQUEST', 400, procedure, 'Invalid JSON input.');
      return;
    }

    const failStatus = this.takeFailure(procedure);
    if (failStatus !== undefined) {
      if (failStatus === 401) sendTrpcError(res, 'UNAUTHORIZED', 401, procedure);
      else sendTrpcError(res, 'INTERNAL_SERVER_ERROR', 500, procedure);
      return;
    }

    const latency = this.latencies.get(procedure) ?? 0;
    if (latency > 0) await sleep(latency);

    const handler = this.handlers.get(procedure);
    if (handler) {
      try {
        const data = await handler(input, { procedure });
        // JSON.stringify drops an undefined `data`, matching the daemon's absent-data null results.
        sendJson(res, 200, { result: { data } });
      } catch (err) {
        if (err instanceof TrpcError) {
          sendTrpcError(res, err.code, err.httpStatus, procedure, err.message);
        } else {
          sendTrpcError(res, 'INTERNAL_SERVER_ERROR', 500, procedure);
        }
      }
      return;
    }

    const fixturePath = join(this.fixturesDir, `${procedure}.json`);
    if (existsSync(fixturePath)) {
      try {
        const data: unknown = JSON.parse(readFileSync(fixturePath, 'utf8'));
        sendJson(res, 200, { result: { data } });
      } catch {
        sendTrpcError(res, 'INTERNAL_SERVER_ERROR', 500, procedure, 'Fixture could not be read.');
      }
      return;
    }

    sendTrpcError(res, 'NOT_FOUND', 404, procedure, `No handler or fixture for ${procedure}.`);
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const path = url.pathname;
    if (!isAcceptedWsPath(path)) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const validToken = this.isAuthorized(req, this.currentToken);
    let forcedReject = false;
    if (validToken && this.wsRejectsPending > 0) {
      this.wsRejectsPending--;
      forcedReject = true;
    }
    if (!validToken || forcedReject) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.onSocket(ws, path, url.searchParams);
    });
  }

  private onSocket(ws: WebSocket, path: string, query: URLSearchParams): void {
    const conn: WsConnection = { path, query, protocol: ws.protocol, received: [] };
    const entry: SocketEntry = { ws, path, conn };
    this.connections.push(conn);
    this.sockets.add(entry);
    ws.on('message', (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        return;
      }
      conn.received.push(parsed);
      if (path.startsWith('/agents/chat/')) this.onChatMessage(ws, path, parsed);
    });
    ws.on('close', () => {
      this.sockets.delete(entry);
    });
    ws.on('error', () => {
      this.sockets.delete(entry);
    });
  }

  private onChatMessage(ws: WebSocket, path: string, parsed: unknown): void {
    if (parsed === null || typeof parsed !== 'object') return;
    const msg = parsed as Record<string, unknown>;
    const sessionId = decodeURIComponent(path.slice('/agents/chat/'.length));
    if (msg.op === 'open' && this.autoReady) {
      this.sendFrame(ws, { op: 'ready', protocolVersion: 1, sessionId, running: false });
      return;
    }
    if (msg.op === 'command' && this.ackCommands) {
      const command = msg.command;
      const commandType =
        command !== null && typeof command === 'object' ? (command as Record<string, unknown>).type : undefined;
      this.sendFrame(ws, {
        op: 'ack',
        protocolVersion: 1,
        commandId: msg.commandId,
        commandType,
        duplicate: false
      });
    }
  }

  private sendFrame(ws: WebSocket, frame: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // socket closed concurrently
    }
  }
}
