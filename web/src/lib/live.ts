import {
  encodeMessage,
  parseServerMessage,
  type ClientMessage,
  type ServerMessage
} from '../../../src/shared/index.js';
import type { ConnectionState } from './store.js';

/** Reconnecting /api/live WebSocket client with ref-counted subscriptions and a viewing heartbeat. */

export interface LiveClientOptions {
  /** Default: `${ws|wss}://${location.host}/api/live`. */
  url?: string;
  WebSocketImpl?: typeof WebSocket;
  doc?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  /** Default 500. */
  minBackoffMs?: number;
  /** Default 10000. */
  maxBackoffMs?: number;
  /** Default 20000. */
  heartbeatMs?: number;
}

type Topic = 'sessions' | 'session';

interface Sub {
  topic: Topic;
  id: string | undefined;
  count: number;
}

const WS_OPEN = 1;

function defaultUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}/api/live`;
}

function subKey(topic: Topic, id: string | undefined): string {
  return `${topic}:${id ?? ''}`;
}

export class LiveClient {
  private readonly opts: LiveClientOptions;
  private readonly minBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly heartbeatMs: number;

  private ws: WebSocket | null = null;
  private isOpen = false;
  private started = false;
  private paused = false;
  private openedOnce = false;
  private attempts = 0;
  private state: ConnectionState = 'connecting';
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private viewing: string | null = null;
  private doc: LiveClientOptions['doc'];

  private readonly subs = new Map<string, Sub>();
  private readonly messageCbs = new Set<(m: ServerMessage) => void>();
  private readonly stateCbs = new Set<(s: ConnectionState) => void>();
  private readonly reconnectCbs = new Set<() => void>();

  constructor(opts: LiveClientOptions = {}) {
    this.opts = opts;
    this.minBackoffMs = opts.minBackoffMs ?? 500;
    this.maxBackoffMs = opts.maxBackoffMs ?? 10000;
    this.heartbeatMs = opts.heartbeatMs ?? 20000;
    this.doc = opts.doc;
  }

  // --- Lifecycle ------------------------------------------------------------

  start(): void {
    if (this.started) return;
    this.started = true;
    this.paused = false;
    this.attempts = 0;
    const doc = this.getDoc();
    doc?.addEventListener('visibilitychange', this.onVisibility);
    if (doc?.visibilityState === 'hidden') {
      this.paused = true;
      this.setState('paused');
      return;
    }
    this.connect();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.paused = false;
    this.getDoc()?.removeEventListener('visibilitychange', this.onVisibility);
    this.clearReconnectTimer();
    this.clearHeartbeat();
    this.detachSocket(1000, 'stop');
    this.setState('closed');
  }

  // --- Public API -----------------------------------------------------------

  subscribe(topic: Topic, id?: string): () => void {
    const key = subKey(topic, id);
    let sub = this.subs.get(key);
    if (!sub) {
      sub = { topic, id, count: 0 };
      this.subs.set(key, sub);
    }
    sub.count += 1;
    if (sub.count === 1) this.send(this.subMessage('sub', sub));

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.subs.get(key);
      if (!current) return;
      current.count -= 1;
      if (current.count <= 0) {
        this.subs.delete(key);
        this.send(this.subMessage('unsub', current));
      }
    };
  }

  setViewing(id: string | null): void {
    this.viewing = id;
    if (!this.isOpen) return;
    this.send({ t: 'viewing', id });
    this.restartHeartbeat();
  }

  requestResync(id?: string): void {
    this.send(id === undefined ? { t: 'resync' } : { t: 'resync', id });
  }

  onMessage(cb: (m: ServerMessage) => void): () => void {
    this.messageCbs.add(cb);
    return () => {
      this.messageCbs.delete(cb);
    };
  }

  onState(cb: (s: ConnectionState) => void): () => void {
    this.stateCbs.add(cb);
    return () => {
      this.stateCbs.delete(cb);
    };
  }

  onReconnect(cb: () => void): () => void {
    this.reconnectCbs.add(cb);
    return () => {
      this.reconnectCbs.delete(cb);
    };
  }

  // --- Internals ------------------------------------------------------------

  private getDoc(): LiveClientOptions['doc'] {
    if (this.doc) return this.doc;
    return typeof document !== 'undefined' ? document : undefined;
  }

  private subMessage(t: 'sub' | 'unsub', sub: Sub): ClientMessage {
    return sub.id === undefined ? { t, topic: sub.topic } : { t, topic: sub.topic, id: sub.id };
  }

  private setState(next: ConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const cb of [...this.stateCbs]) {
      try {
        cb(next);
      } catch {
        // A listener failure must not break the client.
      }
    }
  }

  private send(msg: ClientMessage): void {
    if (!this.isOpen || !this.ws) return;
    try {
      this.ws.send(encodeMessage(msg));
    } catch {
      // Socket is going away; the close handler will reconnect.
    }
  }

  private connect(): void {
    if (!this.started || this.paused || this.ws) return;
    this.clearReconnectTimer();
    const Impl = this.opts.WebSocketImpl ?? globalThis.WebSocket;
    const url = this.opts.url ?? defaultUrl();
    this.setState('connecting');

    let ws: WebSocket;
    try {
      ws = new Impl(url);
    } catch {
      this.setState('closed');
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.isOpen = true;
      this.attempts = 0;
      this.setState('open');
      for (const sub of this.subs.values()) this.send(this.subMessage('sub', sub));
      if (this.viewing !== null) {
        this.send({ t: 'viewing', id: this.viewing });
        this.restartHeartbeat();
      }
      const wasReconnect = this.openedOnce;
      this.openedOnce = true;
      if (wasReconnect) {
        for (const cb of [...this.reconnectCbs]) {
          try {
            cb();
          } catch {
            // ignore listener failures
          }
        }
      }
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (this.ws !== ws) return;
      const msg = parseServerMessage(ev.data);
      if (!msg) return;
      for (const cb of [...this.messageCbs]) {
        try {
          cb(msg);
        } catch {
          // ignore listener failures
        }
      }
    };

    ws.onerror = () => {
      // The close event follows and drives reconnect.
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.isOpen = false;
      this.clearHeartbeat();
      if (!this.started || this.paused) return;
      this.setState('closed');
      this.scheduleReconnect();
    };
  }

  private detachSocket(code: number, reason: string): void {
    const ws = this.ws;
    this.ws = null;
    this.isOpen = false;
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  private scheduleReconnect(): void {
    if (!this.started || this.paused || this.reconnectTimer !== null) return;
    const base = Math.min(this.maxBackoffMs, this.minBackoffMs * 2 ** this.attempts);
    this.attempts += 1;
    const delay = base + Math.random() * 250;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private restartHeartbeat(): void {
    this.clearHeartbeat();
    if (!this.isOpen || this.viewing === null) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.viewing !== null) this.send({ t: 'viewing', id: this.viewing });
    }, this.heartbeatMs);
  }

  private readonly onVisibility = (): void => {
    if (!this.started) return;
    const visibility = this.getDoc()?.visibilityState;
    if (visibility === 'hidden') {
      if (this.paused) return;
      this.send({ t: 'viewing', id: null });
      this.paused = true;
      this.clearReconnectTimer();
      this.clearHeartbeat();
      this.detachSocket(1000, 'background');
      this.setState('paused');
      return;
    }
    if (visibility === 'visible' && this.paused) {
      this.paused = false;
      this.attempts = 0;
      this.connect();
    }
  };
}
