import { randomUUID } from 'node:crypto';
import { DaemonSocket, type DaemonSocketOptions } from './socket.js';
import type { TokenSource } from './token.js';

export type ChatCommand =
  | { type: 'prompt'; text: string }
  | { type: 'steer'; text: string }
  | { type: 'queue'; text: string }
  | { type: 'interrupt' }
  | { type: 'continue' };

export interface RawChatEvent {
  runId: string;
  seq: number;
  event: { type: string; [k: string]: unknown };
}

export class ChatCommandError extends Error {
  readonly code: 'daemon_error' | 'timeout' | 'closed';

  constructor(code: 'daemon_error' | 'timeout' | 'closed', message: string) {
    super(message);
    this.name = 'ChatCommandError';
    this.code = code;
  }
}

export function buildAgentMessage(text: string): unknown {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() };
}

export interface AgentChatOptions {
  baseUrl: string;
  sessionId: string;
  accountId: number;
  tokens: Pick<TokenSource, 'wsProtocol' | 'invalidate'>;
  commandTimeoutMs?: number;
  createSocket?: (o: DaemonSocketOptions) => DaemonSocket;
}

interface PendingCommand {
  envelope: unknown;
  resolve: (r: { commandId: string; duplicate: boolean }) => void;
  reject: (e: ChatCommandError) => void;
  timer: NodeJS.Timeout;
}

const RESYNC_MARKER = 'Reload session to resync';

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toWireCommand(cmd: ChatCommand): Record<string, unknown> {
  switch (cmd.type) {
    case 'prompt':
    case 'steer':
    case 'queue':
      return { type: cmd.type, message: buildAgentMessage(cmd.text) };
    case 'interrupt':
    case 'continue':
      return { type: cmd.type };
  }
}

export class AgentChat {
  private socket: DaemonSocket;
  private readonly socketOpts: DaemonSocketOptions;
  private readonly createSocket: (o: DaemonSocketOptions) => DaemonSocket;
  private readonly commandTimeoutMs: number;
  private readonly pending = new Map<string, PendingCommand>();
  private readonly readyListeners = new Set<(info: { running: boolean }) => void>();
  private readonly eventListeners = new Set<(ev: RawChatEvent) => void>();
  private readonly gapListeners = new Set<() => void>();

  private last: { runId: string; seq: number } | null = null;
  private ready = false;
  private closed = false;
  private started = false;

  constructor(opts: AgentChatOptions) {
    this.commandTimeoutMs = opts.commandTimeoutMs ?? 15_000;
    this.socketOpts = {
      baseUrl: opts.baseUrl,
      path: `/agents/chat/${encodeURIComponent(opts.sessionId)}`,
      tokens: opts.tokens,
      query: () => ({
        accountId: String(opts.accountId),
        client: 'cli',
        runId: this.last?.runId,
        afterSeq: this.last ? String(this.last.seq) : undefined
      })
    };
    this.createSocket = opts.createSocket ?? ((o) => new DaemonSocket(o));
    this.socket = this.attachSocket();
  }

  private attachSocket(): DaemonSocket {
    const socket = this.createSocket(this.socketOpts);
    socket.onOpen(() => {
      if (this.socket !== socket) return;
      this.ready = false;
      socket.send({ op: 'open' });
    });
    socket.onClose(() => {
      if (this.socket !== socket) return;
      this.ready = false;
    });
    socket.onMessage((msg) => {
      if (this.socket !== socket) return; // stale socket after a forced resync
      this.handleMessage(msg);
    });
    return socket;
  }

  /** Drop the rejected replay cursor and reconnect from scratch (no runId/afterSeq). */
  private resetUpstream(): void {
    this.last = null;
    this.ready = false;
    const old = this.socket;
    this.socket = this.attachSocket();
    try {
      old.close();
    } catch {
      // already gone
    }
    if (this.started) this.socket.start();
  }

  get lastPosition(): { runId: string; seq: number } | null {
    return this.last ? { ...this.last } : null;
  }

  start(): void {
    if (this.closed) return;
    this.started = true;
    this.socket.start();
  }

  onReady(cb: (info: { running: boolean }) => void): () => void {
    this.readyListeners.add(cb);
    return () => {
      this.readyListeners.delete(cb);
    };
  }

  onEvent(cb: (ev: RawChatEvent) => void): () => void {
    this.eventListeners.add(cb);
    return () => {
      this.eventListeners.delete(cb);
    };
  }

  onGap(cb: () => void): () => void {
    this.gapListeners.add(cb);
    return () => {
      this.gapListeners.delete(cb);
    };
  }

  send(cmd: ChatCommand): Promise<{ commandId: string; duplicate: boolean }> {
    if (this.closed) return Promise.reject(new ChatCommandError('closed', 'chat closed'));
    const commandId = 'ap-' + randomUUID();
    const envelope = { op: 'command', protocolVersion: 1, commandId, command: toWireCommand(cmd) };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(commandId)) {
          reject(new ChatCommandError('timeout', 'command timed out'));
        }
      }, this.commandTimeoutMs);
      this.pending.set(commandId, { envelope, resolve, reject, timer });
      if (this.ready) this.socket.send(envelope);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.socket.close();
    for (const [id, p] of [...this.pending]) {
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.reject(new ChatCommandError('closed', 'chat closed'));
    }
    this.readyListeners.clear();
    this.eventListeners.clear();
    this.gapListeners.clear();
  }

  private handleMessage(msg: unknown): void {
    if (this.closed || !isRecord(msg)) return;
    switch (msg.op) {
      case 'ready':
        this.handleReady(msg);
        return;
      case 'ack':
        this.handleAck(msg);
        return;
      case 'error':
        this.handleError(msg);
        return;
      case 'event':
        this.handleEvent(msg);
        return;
      default:
        return; // ping + unknown ops
    }
  }

  private handleReady(msg: Record<string, unknown>): void {
    this.ready = true;
    const info = { running: msg.running === true };
    for (const cb of [...this.readyListeners]) {
      try {
        cb(info);
      } catch {
        // listener errors must not break the client
      }
    }
    // Queued or unacked commands: (re)send with the same commandId; the daemon dedupes.
    for (const p of [...this.pending.values()]) this.socket.send(p.envelope);
  }

  private handleAck(msg: Record<string, unknown>): void {
    if (typeof msg.commandId !== 'string') return;
    const p = this.pending.get(msg.commandId);
    if (!p) return;
    this.pending.delete(msg.commandId);
    clearTimeout(p.timer);
    p.resolve({ commandId: msg.commandId, duplicate: msg.duplicate === true });
  }

  private handleError(msg: Record<string, unknown>): void {
    const message = typeof msg.message === 'string' ? msg.message : 'daemon error';
    if (typeof msg.commandId === 'string') {
      const p = this.pending.get(msg.commandId);
      if (p) {
        this.pending.delete(msg.commandId);
        clearTimeout(p.timer);
        p.reject(new ChatCommandError('daemon_error', message));
      }
    }
    // The resync marker means our replay position is unusable, whether or not the error is tied
    // to a command: refresh clients and reconnect without the cursor.
    if (message.includes(RESYNC_MARKER)) {
      this.emitGap();
      if (!this.closed) this.resetUpstream();
    }
  }

  private handleEvent(msg: Record<string, unknown>): void {
    const { runId, seq, event } = msg;
    if (typeof runId !== 'string' || typeof seq !== 'number' || !isRecord(event) || typeof event.type !== 'string') {
      return;
    }
    const last = this.last;
    if (last && last.runId === runId) {
      if (seq <= last.seq) return; // replay
      if (seq > last.seq + 1) this.emitGap();
    }
    this.last = { runId, seq };
    const ev: RawChatEvent = { runId, seq, event: event as RawChatEvent['event'] };
    for (const cb of [...this.eventListeners]) {
      try {
        cb(ev);
      } catch {
        // listener errors must not break the client
      }
    }
  }

  private emitGap(): void {
    for (const cb of [...this.gapListeners]) {
      try {
        cb();
      } catch {
        // listener errors must not break the client
      }
    }
  }
}
