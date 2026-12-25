import type { IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';
import type { TokenSource } from './token.js';

export interface DaemonSocketOptions {
  baseUrl: string;
  path: string;
  tokens: Pick<TokenSource, 'wsProtocol' | 'invalidate'>;
  query?: () => Record<string, string | undefined>;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  livenessMs?: number;
}

export interface DaemonSocketCloseInfo {
  code: number;
  reason: string;
  willReconnect: boolean;
}

const POLICY_VIOLATION = 1008;

export class DaemonSocket {
  private readonly minBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly livenessMs: number;

  private ws: WebSocket | undefined;
  private started = false;
  private closed = false;
  private attempt = 0;
  private generation = 0;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private livenessTimer: NodeJS.Timeout | undefined;

  private readonly openListeners = new Set<() => void>();
  private readonly messageListeners = new Set<(msg: unknown) => void>();
  private readonly closeListeners = new Set<(info: DaemonSocketCloseInfo) => void>();

  constructor(private readonly opts: DaemonSocketOptions) {
    this.minBackoffMs = opts.minBackoffMs ?? 500;
    this.maxBackoffMs = opts.maxBackoffMs ?? 15_000;
    this.livenessMs = opts.livenessMs ?? 45_000;
  }

  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    void this.connect();
  }

  send(msg: unknown): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.generation++;
    this.clearReconnect();
    this.clearLiveness();
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      try {
        ws.close(1000);
      } catch {
        try {
          ws.terminate();
        } catch {
          // already gone
        }
      }
    }
    this.emitClose({ code: 1000, reason: 'closed', willReconnect: false });
  }

  get isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  onOpen(cb: () => void): () => void {
    this.openListeners.add(cb);
    return () => {
      this.openListeners.delete(cb);
    };
  }

  onMessage(cb: (msg: unknown) => void): () => void {
    this.messageListeners.add(cb);
    return () => {
      this.messageListeners.delete(cb);
    };
  }

  onClose(cb: (info: DaemonSocketCloseInfo) => void): () => void {
    this.closeListeners.add(cb);
    return () => {
      this.closeListeners.delete(cb);
    };
  }

  private buildUrl(): string {
    const url = new URL(this.opts.baseUrl);
    url.protocol = url.protocol === 'https:' || url.protocol === 'wss:' ? 'wss:' : 'ws:';
    const basePath = url.pathname.replace(/\/+$/, '');
    url.pathname = basePath + (this.opts.path.startsWith('/') ? this.opts.path : `/${this.opts.path}`);
    const params = new URLSearchParams();
    const query = this.opts.query?.() ?? {};
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) params.set(key, value);
    }
    url.search = params.toString();
    return url.toString();
  }

  private async connect(): Promise<void> {
    if (this.closed) return;
    const gen = ++this.generation;

    let url: string;
    let protocol: string;
    try {
      url = this.buildUrl();
      protocol = await this.opts.tokens.wsProtocol();
    } catch {
      // Never surface the underlying error: it could carry token material.
      if (this.closed || gen !== this.generation) return;
      this.emitClose({ code: 1006, reason: 'connect-failed', willReconnect: true });
      this.scheduleReconnect();
      return;
    }
    if (this.closed || gen !== this.generation) return;

    // No `origin` option: the daemon requires connections without an Origin header.
    const ws = new WebSocket(url, [protocol]);
    this.ws = ws;
    let finished = false;

    const finish = (code: number, reason: string, authFailure: boolean): void => {
      if (finished) return;
      finished = true;
      if (this.ws === ws) this.ws = undefined;
      this.clearLiveness();
      if (this.closed || gen !== this.generation) return;
      if (authFailure || code === POLICY_VIOLATION) {
        try {
          this.opts.tokens.invalidate();
        } catch {
          // invalidate must never break the reconnect loop
        }
      }
      this.emitClose({ code, reason, willReconnect: true });
      this.scheduleReconnect();
    };

    // Swallow errors: ws always follows with 'close', and messages must not be logged.
    ws.on('error', () => {});

    ws.on('unexpected-response', (req: unknown, res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      res.resume();
      finish(1006, `handshake-${status}`, status === 401);
      try {
        (req as { destroy?: () => void }).destroy?.();
      } catch {
        // ignore
      }
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    ws.on('open', () => {
      if (finished || this.closed || gen !== this.generation) return;
      this.attempt = 0;
      this.armLiveness(ws);
      for (const cb of [...this.openListeners]) {
        try {
          cb();
        } catch {
          // listener errors must not break the socket
        }
      }
    });

    ws.on('message', (data) => {
      if (finished || this.closed || gen !== this.generation) return;
      this.armLiveness(ws);
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        return;
      }
      for (const cb of [...this.messageListeners]) {
        try {
          cb(parsed);
        } catch {
          // listener errors must not break the socket
        }
      }
    });

    ws.on('close', (code, reason) => {
      finish(code, reason.toString('utf8'), false);
    });
  }

  private armLiveness(ws: WebSocket): void {
    this.clearLiveness();
    this.livenessTimer = setTimeout(() => {
      this.livenessTimer = undefined;
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }, this.livenessMs);
  }

  private clearLiveness(): void {
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.livenessTimer = undefined;
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    this.clearReconnect();
    const base = Math.min(this.maxBackoffMs, this.minBackoffMs * 2 ** this.attempt);
    this.attempt++;
    const jitter = 1 + (Math.random() * 0.4 - 0.2);
    const delay = Math.max(0, Math.round(base * jitter));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, delay);
  }

  private emitClose(info: DaemonSocketCloseInfo): void {
    for (const cb of [...this.closeListeners]) {
      try {
        cb(info);
      } catch {
        // listener errors must not break the socket
      }
    }
  }
}
