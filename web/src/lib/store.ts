import type {
  ChatEvent,
  MessagePart,
  SessionDetail,
  SessionStatus,
  SessionSummary,
  TranscriptMessage,
  TurnsPage,
  TurnSummary
} from '../../../src/shared/index.js';

/** In-memory phone-app store: session cache, transcripts, connection, tabs and grab state. */

export interface LiveRunState {
  runId: string;
  running: boolean;
  parts: MessagePart[];
  tools: Record<
    string,
    { name: string; status: 'running' | 'done' | 'error'; argsPreview: string; textPreview: string }
  >;
  completed: TranscriptMessage[];
  error: string | null;
}

export interface TranscriptState {
  turns: TurnSummary[];
  nextCursor: number | null;
  messagesByTurn: Record<string, TranscriptMessage[]>;
  live: LiveRunState | null;
  lastSeq: { runId: string; seq: number } | null;
  stale: boolean;
}

export type ConnectionState = 'connecting' | 'open' | 'closed' | 'paused';

export interface StoreState {
  sessions: Record<string, SessionSummary>;
  details: Record<string, SessionDetail>;
  transcripts: Record<string, TranscriptState>;
  connection: ConnectionState;
  syncing: Record<string, boolean>;
  tabsVersion: Record<string, number>;
  grabs: Record<string, { sessionId: string; heldByThisDevice: boolean }>;
}

export function emptyTranscript(): TranscriptState {
  return {
    turns: [],
    nextCursor: null,
    messagesByTurn: {},
    live: null,
    lastSeq: null,
    stale: false
  };
}

function statusRank(status: SessionStatus): number {
  return status === 'running' || status === 'suspended' ? 0 : 1;
}

/** Top-level sessions only, running/suspended first, each group newest first. */
export function sortedSessions(s: StoreState): SessionSummary[] {
  return Object.values(s.sessions)
    .filter((session) => session.parentId === null)
    .sort((a, b) => {
      const rank = statusRank(a.status) - statusRank(b.status);
      if (rank !== 0) return rank;
      return b.updatedAt - a.updatedAt;
    });
}

function sameSummary(a: SessionSummary | undefined, b: SessionSummary): boolean {
  return (
    a !== undefined &&
    a.id === b.id &&
    a.parentId === b.parentId &&
    a.title === b.title &&
    a.status === b.status &&
    a.modelLabel === b.modelLabel &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt &&
    a.unread === b.unread &&
    a.subagentCount === b.subagentCount &&
    a.archived === b.archived
  );
}

function sameRecordShallow<T>(a: Record<string, T>, b: Record<string, T>): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  for (const key of aKeys) {
    if (!(key in b) || a[key] !== b[key]) return false;
  }
  return true;
}

function omitKey<T>(rec: Record<string, T>, key: string): Record<string, T> {
  if (!(key in rec)) return rec;
  const next = { ...rec };
  delete next[key];
  return next;
}

function freshLive(runId: string): LiveRunState {
  return { runId, running: true, parts: [], tools: {}, completed: [], error: null };
}

function createInitialState(): StoreState {
  return {
    sessions: {},
    details: {},
    transcripts: {},
    connection: 'connecting',
    syncing: {},
    tabsVersion: {},
    grabs: {}
  };
}

export class Store {
  private state: StoreState = createInitialState();
  private readonly listeners = new Set<() => void>();
  private readonly modelEpochs = new Map<string, number>();

  getState(): StoreState {
    return this.state;
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private commit(next: StoreState): void {
    if (next === this.state) return;
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }

  private setTranscript(id: string, transcript: TranscriptState): void {
    this.commit({
      ...this.state,
      transcripts: { ...this.state.transcripts, [id]: transcript }
    });
  }

  setSessions(list: SessionSummary[]): void {
    const next: Record<string, SessionSummary> = {};
    for (const [key, session] of Object.entries(this.state.sessions)) {
      if (session.parentId !== null) next[key] = session;
    }
    for (const session of list) next[session.id] = session;
    if (sameRecordShallow(this.state.sessions, next)) return;
    this.commit({ ...this.state, sessions: next });
  }

  upsertSession(session: SessionSummary): void {
    const cached = this.state.sessions[session.id];
    if (this.modelEpoch(session.id) > 0 && cached && cached.updatedAt > session.updatedAt) return;
    if (sameSummary(this.state.sessions[session.id], session)) return;
    this.commit({
      ...this.state,
      sessions: { ...this.state.sessions, [session.id]: session }
    });
  }

  removeSession(id: string): void {
    const hasSession = id in this.state.sessions;
    const hasDetail = id in this.state.details;
    const hasTranscript = id in this.state.transcripts;
    if (!hasSession && !hasDetail && !hasTranscript) return;
    this.commit({
      ...this.state,
      sessions: omitKey(this.state.sessions, id),
      details: omitKey(this.state.details, id),
      transcripts: omitKey(this.state.transcripts, id)
    });
  }

  setStatus(id: string, to: SessionStatus): void {
    const session = this.state.sessions[id];
    const detail = this.state.details[id];
    if (!session && !detail) return;
    const sessionSame = !session || session.status === to;
    const detailSame = !detail || detail.status === to;
    if (sessionSame && detailSame) return;
    const sessions = sessionSame
      ? this.state.sessions
      : { ...this.state.sessions, [id]: { ...session, status: to } };
    const details = detailSame
      ? this.state.details
      : { ...this.state.details, [id]: { ...detail, status: to } };
    this.commit({ ...this.state, sessions, details });
  }

  modelEpoch(id: string): number {
    return this.modelEpochs.get(id) ?? 0;
  }

  confirmSessionModel(detail: SessionDetail): void {
    const epoch = this.modelEpoch(detail.id) + 1;
    this.modelEpochs.set(detail.id, epoch);
    this.setDetail(detail, epoch);
    const summary = this.state.sessions[detail.id];
    if (summary && summary.updatedAt <= detail.updatedAt) {
      this.upsertSession({ ...summary, modelLabel: detail.modelLabel, updatedAt: detail.updatedAt });
    }
  }

  setDetail(detail: SessionDetail, modelEpoch = this.modelEpoch(detail.id)): void {
    if (modelEpoch !== this.modelEpoch(detail.id)) return;
    const existing = this.state.details[detail.id];
    if (modelEpoch > 0 && existing && existing.updatedAt > detail.updatedAt) return;
    if (this.state.details[detail.id] === detail) return;
    this.commit({
      ...this.state,
      details: { ...this.state.details, [detail.id]: detail }
    });
  }

  setTurns(id: string, page: TurnsPage, mode: 'replace' | 'prependOlder'): void {
    const prev = this.state.transcripts[id];
    if (mode === 'replace') {
      const transcript: TranscriptState = {
        turns: page.turns,
        nextCursor: page.nextCursor,
        messagesByTurn: {},
        live: null,
        lastSeq: null,
        stale: false
      };
      this.setTranscript(id, transcript);
      return;
    }
    const base = prev ?? emptyTranscript();
    if (page.turns.length === 0 && page.nextCursor === base.nextCursor) {
      return;
    }
    const seen = new Set<string>();
    const turns: TranscriptState['turns'] = [];
    for (const turn of [...page.turns, ...base.turns]) {
      if (seen.has(turn.id)) continue;
      seen.add(turn.id);
      turns.push(turn);
    }
    this.setTranscript(id, { ...base, turns, nextCursor: page.nextCursor });
  }

  setTurnMessages(id: string, turnId: string, messages: TranscriptMessage[]): void {
    const base = this.state.transcripts[id] ?? emptyTranscript();
    if (base.messagesByTurn[turnId] === messages) return;
    this.setTranscript(id, {
      ...base,
      messagesByTurn: { ...base.messagesByTurn, [turnId]: messages }
    });
  }

  applyChat(id: string, runId: string, seq: number, ev: ChatEvent): boolean {
    const t = this.state.transcripts[id] ?? emptyTranscript();
    if (t.stale) return false;
    if (t.lastSeq?.runId === runId && seq <= t.lastSeq.seq) return false;

    let live: LiveRunState =
      t.lastSeq?.runId !== runId
        ? freshLive(runId)
        : (t.live ?? freshLive(runId));

    switch (ev.type) {
      case 'run.start': {
        live = { ...live, running: true };
        break;
      }
      case 'run.end': {
        live = { ...live, running: false };
        break;
      }
      case 'run.error': {
        live = { ...live, running: false, error: ev.message };
        break;
      }
      case 'text.delta':
      case 'thinking.delta': {
        const type = ev.type === 'text.delta' ? 'text' : 'thinking';
        const parts = live.parts.slice();
        const existing = parts[ev.contentIndex];
        if (
          existing !== undefined &&
          ((type === 'text' && existing.type === 'text') ||
            (type === 'thinking' && existing.type === 'thinking'))
        ) {
          parts[ev.contentIndex] = { type, text: existing.text + ev.delta };
        } else if (ev.contentIndex > parts.length) {
          parts.push({ type, text: ev.delta });
        } else {
          parts[ev.contentIndex] = { type, text: ev.delta };
        }
        live = { ...live, parts };
        break;
      }
      case 'tool.start': {
        live = {
          ...live,
          tools: {
            ...live.tools,
            [ev.toolCallId]: {
              name: ev.name,
              status: 'running',
              argsPreview: ev.argsPreview,
              textPreview: ''
            }
          }
        };
        break;
      }
      case 'tool.update': {
        const prev = live.tools[ev.toolCallId] ?? {
          name: '',
          status: 'running' as const,
          argsPreview: '',
          textPreview: ''
        };
        live = {
          ...live,
          tools: {
            ...live.tools,
            [ev.toolCallId]: { ...prev, textPreview: ev.textPreview }
          }
        };
        break;
      }
      case 'tool.end': {
        const prev = live.tools[ev.toolCallId] ?? {
          name: '',
          status: 'running' as const,
          argsPreview: '',
          textPreview: ''
        };
        const status: 'done' | 'error' = ev.isError ? 'error' : 'done';
        live = {
          ...live,
          tools: {
            ...live.tools,
            [ev.toolCallId]: { ...prev, status, textPreview: ev.textPreview }
          }
        };
        break;
      }
      case 'message.end': {
        live = {
          ...live,
          completed: [...live.completed, ev.message],
          parts: []
        };
        break;
      }
      case 'compaction':
      case 'retry':
      case 'other': {
        break;
      }
    }

    this.setTranscript(id, {
      ...t,
      live,
      lastSeq: { runId, seq }
    });
    return true;
  }

  markStale(id: string): void {
    const existing = this.state.transcripts[id];
    const prev = existing ?? emptyTranscript();
    if (existing && prev.stale && prev.live === null && prev.lastSeq === null) return;
    this.setTranscript(id, {
      ...prev,
      stale: true,
      live: null,
      lastSeq: null
    });
  }

  setConnection(c: ConnectionState): void {
    if (this.state.connection === c) return;
    this.commit({ ...this.state, connection: c });
  }

  setSyncing(id: string, on: boolean): void {
    const current = this.state.syncing[id] ?? false;
    if (current === on) return;
    this.commit({
      ...this.state,
      syncing: { ...this.state.syncing, [id]: on }
    });
  }

  bumpTabs(id: string): void {
    this.commit({
      ...this.state,
      tabsVersion: { ...this.state.tabsVersion, [id]: (this.state.tabsVersion[id] ?? 0) + 1 }
    });
  }

  setGrab(sessionId: string, targetId: string, heldByThisDevice: boolean): void {
    // grabs is keyed by targetId: one session can have several tabs.
    const prev = this.state.grabs[targetId];
    if (!heldByThisDevice) {
      if (!prev) return;
      this.commit({ ...this.state, grabs: omitKey(this.state.grabs, targetId) });
      return;
    }
    if (prev && prev.sessionId === sessionId && prev.heldByThisDevice) return;
    this.commit({
      ...this.state,
      grabs: {
        ...this.state.grabs,
        [targetId]: { sessionId, heldByThisDevice: true }
      }
    });
  }
}
