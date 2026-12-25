import type { DaemonSocket } from '../daemon/socket.js';
import type { AgentChat } from '../daemon/agentChat.js';
import { DaemonError } from '../daemon/client.js';
import { NotFoundError } from '../errors.js';
import { mapSessionSummary, mapStatus } from '../daemon/mappers.js';
import { mapChatEvent } from '../daemon/transcriptMappers.js';
import type { ServerMessage } from '../../shared/live.js';
import type { SessionStatus, SessionSummary } from '../../shared/types.js';
import type { SessionsService } from './sessions.js';

export interface StatusTransition {
  sessionId: string;
  parentId: string | null;
  from: SessionStatus;
  to: SessionStatus;
  updatedAt: number;
}

export type HubListener = (msg: ServerMessage) => void;

export interface LiveHubOptions {
  sessions: Pick<SessionsService, 'summary' | 'list'>;
  /** Already configured for /ws/event-bus with pattern session:*. */
  createEventBus: () => DaemonSocket;
  createChat: (sessionId: string) => Pick<AgentChat, 'start' | 'close' | 'onEvent' | 'onGap'>;
  /** Default 150. */
  debounceMs?: number;
  /** Default 30000. */
  chatLingerMs?: number;
}

interface PendingUpsert {
  timer: NodeJS.Timeout;
  /** Latest raw wire session seen in a created/updated frame, if any. */
  raw: unknown;
}

interface ChatEntry {
  chat: Pick<AgentChat, 'start' | 'close' | 'onEvent' | 'onGap'>;
  listeners: Set<HubListener>;
  unsubs: Array<() => void>;
  lingerTimer: NodeJS.Timeout | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class LiveHub {
  private readonly sessions: Pick<SessionsService, 'summary' | 'list'>;
  private readonly createEventBus: () => DaemonSocket;
  private readonly createChat: LiveHubOptions['createChat'];
  private readonly debounceMs: number;
  private readonly chatLingerMs: number;

  private bus: DaemonSocket | undefined;
  private busUnsubs: Array<() => void> = [];
  private opens = 0;
  private started = false;
  private stopped = false;

  private readonly sessionsListeners = new Set<HubListener>();
  private readonly transitionListeners = new Set<(t: StatusTransition) => void>();
  private readonly chats = new Map<string, ChatEntry>();
  private readonly cache = new Map<string, SessionSummary>();
  private readonly pending = new Map<string, PendingUpsert>();
  /** Bumped on delete so in-flight async work for a deleted id is dropped. */
  private readonly epochs = new Map<string, number>();

  constructor(opts: LiveHubOptions) {
    this.sessions = opts.sessions;
    this.createEventBus = opts.createEventBus;
    this.createChat = opts.createChat;
    this.debounceMs = opts.debounceMs ?? 150;
    this.chatLingerMs = opts.chatLingerMs ?? 30_000;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    const bus = this.createEventBus();
    this.bus = bus;
    this.busUnsubs.push(bus.onOpen(() => this.handleBusOpen()));
    this.busUnsubs.push(bus.onMessage((msg) => this.handleBusMessage(msg)));
    bus.start();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const off of this.busUnsubs) safely(off);
    this.busUnsubs = [];
    if (this.bus) safely(() => this.bus?.close());
    this.bus = undefined;
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    for (const id of [...this.chats.keys()]) this.closeChat(id);
    this.sessionsListeners.clear();
    this.transitionListeners.clear();
  }

  subscribeSessions(listener: HubListener): () => void {
    this.sessionsListeners.add(listener);
    return () => {
      this.sessionsListeners.delete(listener);
    };
  }

  subscribeSession(sessionId: string, listener: HubListener): () => void {
    if (this.stopped) return () => undefined;
    let entry = this.chats.get(sessionId);
    if (!entry) {
      entry = this.openChat(sessionId);
      if (!entry) return () => undefined;
    }
    if (entry.lingerTimer) {
      clearTimeout(entry.lingerTimer);
      entry.lingerTimer = undefined;
    }
    entry.listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.chats.get(sessionId);
      if (!current || current !== entry) return;
      current.listeners.delete(listener);
      if (current.listeners.size === 0 && !current.lingerTimer && !this.stopped) {
        current.lingerTimer = setTimeout(() => {
          const e = this.chats.get(sessionId);
          if (e === current && e.listeners.size === 0) this.closeChat(sessionId);
        }, this.chatLingerMs);
      }
    };
  }

  onStatusTransition(cb: (t: StatusTransition) => void): () => void {
    this.transitionListeners.add(cb);
    return () => {
      this.transitionListeners.delete(cb);
    };
  }

  getCachedSummary(id: string): SessionSummary | undefined {
    return this.cache.get(id);
  }

  // --- chats ---------------------------------------------------------------

  private openChat(sessionId: string): ChatEntry | undefined {
    let chat: ChatEntry['chat'];
    try {
      chat = this.createChat(sessionId);
    } catch {
      return undefined;
    }
    const entry: ChatEntry = { chat, listeners: new Set(), unsubs: [], lingerTimer: undefined };
    entry.unsubs.push(
      chat.onEvent((raw) => {
        const ev = mapChatEvent(raw.event);
        if (!ev) return;
        this.publishSession(sessionId, { t: 'chat', id: sessionId, runId: raw.runId, seq: raw.seq, ev });
      })
    );
    entry.unsubs.push(
      chat.onGap(() => {
        this.publishSession(sessionId, { t: 'resync.needed', id: sessionId, reason: 'upstream' });
      })
    );
    this.chats.set(sessionId, entry);
    safely(() => chat.start());
    return entry;
  }

  private closeChat(sessionId: string): void {
    const entry = this.chats.get(sessionId);
    if (!entry) return;
    this.chats.delete(sessionId);
    if (entry.lingerTimer) clearTimeout(entry.lingerTimer);
    for (const off of entry.unsubs) safely(off);
    safely(() => entry.chat.close());
  }

  // --- publishing ----------------------------------------------------------

  private publishSessions(msg: ServerMessage): void {
    deliver(this.sessionsListeners, msg);
  }

  private publishSession(id: string, msg: ServerMessage): void {
    const entry = this.chats.get(id);
    if (entry) deliver(entry.listeners, msg);
  }

  /** Publish to the sessions-level listeners and to that session's listeners. */
  private publishBoth(id: string, msg: ServerMessage): void {
    this.publishSessions(msg);
    this.publishSession(id, msg);
  }

  private publishUpsert(summary: SessionSummary): void {
    this.cache.set(summary.id, summary);
    this.publishBoth(summary.id, { t: 'session.upsert', session: summary });
  }

  // --- event bus -----------------------------------------------------------

  private handleBusOpen(): void {
    this.opens++;
    if (this.opens === 1) return;
    void this.refetchAfterReopen();
    for (const [id, entry] of this.chats) {
      if (entry.listeners.size > 0) {
        this.publishSession(id, { t: 'resync.needed', id, reason: 'upstream' });
      }
    }
  }

  private async refetchAfterReopen(): Promise<void> {
    try {
      // Epoch snapshot: a session deleted while the list query is in flight must not be re-published
      // from the (older) list result.
      const before = new Map(this.epochs);
      const list = await this.sessions.list('recent');
      if (this.stopped) return;
      for (const summary of list) {
        if ((this.epochs.get(summary.id) ?? 0) !== (before.get(summary.id) ?? 0)) continue;
        this.publishUpsert(summary);
      }
      await this.pruneMissing(new Set(list.map((s) => s.id)));
    } catch {
      // swallowed: next event or client resync recovers
    }
  }

  /** Cached top-level sessions missing from the refetched list: remove those confirmed gone. */
  private async pruneMissing(listed: Set<string>): Promise<void> {
    const candidates = [...this.cache.values()].filter((s) => s.parentId === null && !listed.has(s.id));
    await Promise.all(
      candidates.map(async (s) => {
        const epoch = this.epochs.get(s.id) ?? 0;
        try {
          await this.sessions.summary(s.id);
        } catch (err) {
          if (this.stopped || (this.epochs.get(s.id) ?? 0) !== epoch) return;
          if (err instanceof NotFoundError || (err instanceof DaemonError && err.code === 'NOT_FOUND')) {
            this.handleDeleted(s.id);
          }
        }
      })
    );
  }

  private handleBusMessage(msg: unknown): void {
    try {
      if (this.stopped || !isRecord(msg) || msg.op !== 'event') return;
      const name = msg.name;
      const data = msg.data;
      if (typeof name !== 'string' || !isRecord(data)) return;
      const rawSession = data.session;
      const id =
        typeof data.sessionId === 'string' && data.sessionId.length > 0
          ? data.sessionId
          : isRecord(rawSession) && typeof rawSession.id === 'string'
            ? rawSession.id
            : undefined;
      if (!id) return;
      switch (name) {
        case 'session:created':
        case 'session:updated':
          this.scheduleUpsert(id, rawSession);
          break;
        case 'session:deleted':
          this.handleDeleted(id);
          break;
        case 'session:status-changed':
          this.handleStatusChanged(id, data);
          break;
        case 'session:tabs-updated':
          this.publishBoth(id, { t: 'tabs.changed', id });
          break;
        default:
          break;
      }
    } catch {
      // a malformed frame must never take the hub down
    }
  }

  private scheduleUpsert(id: string, rawSession: unknown): void {
    const existing = this.pending.get(id);
    if (existing) {
      // Collapse into the already-scheduled flush; keep the newest payload.
      if (rawSession !== undefined) existing.raw = rawSession;
      return;
    }
    const timer = setTimeout(() => {
      const p = this.pending.get(id);
      this.pending.delete(id);
      void this.flushUpsert(id, p?.raw);
    }, this.debounceMs);
    this.pending.set(id, { timer, raw: rawSession });
  }

  private async flushUpsert(id: string, raw: unknown): Promise<void> {
    const epoch = this.epochs.get(id) ?? 0;
    let summary = raw === undefined ? null : mapSessionSummary(raw);
    if (!summary) {
      try {
        summary = await this.sessions.summary(id);
      } catch {
        return;
      }
    }
    if (this.stopped || (this.epochs.get(id) ?? 0) !== epoch) return;
    this.publishUpsert(summary);
  }

  private handleDeleted(id: string): void {
    this.epochs.set(id, (this.epochs.get(id) ?? 0) + 1);
    const p = this.pending.get(id);
    if (p) {
      clearTimeout(p.timer);
      this.pending.delete(id);
    }
    this.cache.delete(id);
    this.publishBoth(id, { t: 'session.removed', id });
  }

  private handleStatusChanged(id: string, data: Record<string, unknown>): void {
    const from = mapStatus(data.from);
    const to = mapStatus(data.to);
    this.publishBoth(id, { t: 'session.status', id, from, to });
    if (this.transitionListeners.size === 0) return;
    void this.emitTransition(id, from, to, data.session);
  }

  private async emitTransition(
    id: string,
    from: SessionStatus,
    to: SessionStatus,
    rawSession: unknown
  ): Promise<void> {
    const epoch = this.epochs.get(id) ?? 0;
    let summary: SessionSummary | null | undefined =
      rawSession === undefined ? null : mapSessionSummary(rawSession);
    if (!summary) summary = this.cache.get(id);
    if (!summary) {
      try {
        summary = await this.sessions.summary(id);
      } catch {
        summary = undefined;
      }
    }
    if (this.stopped || (this.epochs.get(id) ?? 0) !== epoch) return;
    const transition: StatusTransition = {
      sessionId: id,
      parentId: summary?.parentId ?? null,
      from,
      to,
      updatedAt: summary && summary.updatedAt > 0 ? summary.updatedAt : Date.now()
    };
    for (const cb of [...this.transitionListeners]) safely(() => cb(transition));
  }
}

function deliver(listeners: Set<HubListener>, msg: ServerMessage): void {
  for (const listener of [...listeners]) safely(() => listener(msg));
}

function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // listener / teardown errors never propagate into the hub
  }
}
