import { describe, expect, it, vi } from 'vitest';
import {
  Store,
  emptyTranscript,
  sortedSessions,
  type StoreState
} from '../../web/src/lib/store.js';
import type {
  ChatEvent,
  SessionDetail,
  SessionSummary,
  TranscriptMessage,
  TurnsPage,
  TurnSummary
} from '../../src/shared/index.js';

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    parentId: null,
    title: `Session ${id}`,
    status: 'idle',
    modelLabel: null,
    createdAt: 1,
    updatedAt: 1,
    unread: false,
    subagentCount: 0,
    archived: false,
    ...overrides
  };
}

function detail(id: string, overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    ...summary(id),
    permissionMode: null,
    queued: [],
    steering: [],
    suspension: null,
    subagents: [],
    browser: null,
    ...overrides
  };
}

function turn(id: string, overrides: Partial<TurnSummary> = {}): TurnSummary {
  return {
    id,
    revision: 1,
    startedAt: null,
    endedAt: null,
    status: 'completed',
    preview: null,
    ...overrides
  };
}

function message(id: string, text: string): TranscriptMessage {
  return {
    id,
    role: 'assistant',
    at: 100,
    parts: [{ type: 'text', text }]
  };
}

function page(turns: TurnSummary[], nextCursor: number | null = null): TurnsPage {
  return { turns, nextCursor };
}

function apply(
  store: Store,
  id: string,
  runId: string,
  seq: number,
  ev: ChatEvent
): boolean {
  return store.applyChat(id, runId, seq, ev);
}

describe('emptyTranscript', () => {
  it('returns a fresh empty transcript', () => {
    const a = emptyTranscript();
    const b = emptyTranscript();
    expect(a).toEqual({
      turns: [],
      nextCursor: null,
      messagesByTurn: {},
      live: null,
      lastSeq: null,
      stale: false
    });
    expect(a).not.toBe(b);
  });
});

describe('sortedSessions', () => {
  it('keeps only top-level sessions, running/suspended first, newest first within groups', () => {
    const store = new Store();
    store.upsertSession(summary('idle-old', { status: 'idle', updatedAt: 10 }));
    store.upsertSession(summary('idle-new', { status: 'idle', updatedAt: 30 }));
    store.upsertSession(summary('error', { status: 'errored', updatedAt: 40 }));
    store.upsertSession(summary('run-old', { status: 'running', updatedAt: 5 }));
    store.upsertSession(summary('run-new', { status: 'running', updatedAt: 20 }));
    store.upsertSession(summary('sus', { status: 'suspended', updatedAt: 15 }));
    store.upsertSession(summary('child', { parentId: 'run-new', updatedAt: 99 }));
    store.upsertSession(summary('aborted', { status: 'aborted', updatedAt: 50 }));

    const ids = sortedSessions(store.getState()).map((s) => s.id);
    expect(ids).toEqual(['run-new', 'sus', 'run-old', 'aborted', 'error', 'idle-new', 'idle-old']);
  });

  it('returns an empty list for a fresh store', () => {
    expect(sortedSessions(new Store().getState())).toEqual([]);
  });
});

describe('applyChat delta application', () => {
  it('builds text across deltas at the same index and across indices', () => {
    const store = new Store();
    expect(apply(store, 's1', 'r1', 0, { type: 'run.start' })).toBe(true);
    expect(
      apply(store, 's1', 'r1', 1, { type: 'text.delta', contentIndex: 0, delta: 'Hel' })
    ).toBe(true);
    expect(
      apply(store, 's1', 'r1', 2, { type: 'text.delta', contentIndex: 0, delta: 'lo' })
    ).toBe(true);
    expect(
      apply(store, 's1', 'r1', 3, { type: 'text.delta', contentIndex: 1, delta: 'World' })
    ).toBe(true);

    const t = store.getState().transcripts.s1!;
    expect(t.live?.runId).toBe('r1');
    expect(t.live?.running).toBe(true);
    expect(t.live?.parts).toEqual([
      { type: 'text', text: 'Hello' },
      { type: 'text', text: 'World' }
    ]);
    expect(t.lastSeq).toEqual({ runId: 'r1', seq: 3 });
  });

  it('handles thinking deltas separately and replaces a part of a different type', () => {
    const store = new Store();
    apply(store, 's1', 'r1', 0, { type: 'thinking.delta', contentIndex: 0, delta: 'hmm' });
    apply(store, 's1', 'r1', 1, { type: 'thinking.delta', contentIndex: 0, delta: '...' });
    expect(store.getState().transcripts.s1!.live!.parts).toEqual([
      { type: 'thinking', text: 'hmm...' }
    ]);

    // A text delta at an index holding a thinking part replaces it with a text part.
    apply(store, 's1', 'r1', 2, { type: 'text.delta', contentIndex: 0, delta: 'answer' });
    expect(store.getState().transcripts.s1!.live!.parts).toEqual([
      { type: 'text', text: 'answer' }
    ]);
  });

  it('pushes when contentIndex is beyond the current parts length', () => {
    const store = new Store();
    apply(store, 's1', 'r1', 0, { type: 'text.delta', contentIndex: 0, delta: 'a' });
    apply(store, 's1', 'r1', 1, { type: 'text.delta', contentIndex: 5, delta: 'late' });
    expect(store.getState().transcripts.s1!.live!.parts).toEqual([
      { type: 'text', text: 'a' },
      { type: 'text', text: 'late' }
    ]);
  });

  it('starts a live run with running true even without run.start', () => {
    const store = new Store();
    expect(apply(store, 's1', 'r1', 1, { type: 'run.end' })).toBe(true);
    const live = store.getState().transcripts.s1!.live!;
    expect(live.runId).toBe('r1');
    expect(live.running).toBe(false);
    expect(live.completed).toEqual([]);
    expect(live.error).toBeNull();
  });
});

describe('applyChat ordering and run reset', () => {
  it('ignores duplicate and out-of-order sequence numbers', () => {
    const store = new Store();
    apply(store, 's1', 'r1', 0, { type: 'run.start' });
    apply(store, 's1', 'r1', 1, { type: 'text.delta', contentIndex: 0, delta: 'a' });
    apply(store, 's1', 'r1', 2, { type: 'text.delta', contentIndex: 0, delta: 'b' });

    const before = store.getState();
    const onSub = vi.fn();
    const unsub = store.subscribe(onSub);

    expect(apply(store, 's1', 'r1', 2, { type: 'text.delta', contentIndex: 0, delta: 'dup' })).toBe(
      false
    );
    expect(apply(store, 's1', 'r1', 1, { type: 'text.delta', contentIndex: 0, delta: 'old' })).toBe(
      false
    );
    expect(apply(store, 's1', 'r1', 0, { type: 'run.end' })).toBe(false);

    expect(store.getState()).toBe(before);
    expect(store.getState().transcripts.s1!.live!.parts).toEqual([{ type: 'text', text: 'ab' }]);
    expect(onSub).not.toHaveBeenCalled();
    unsub();
  });

  it('accepts the same sequence number under a different runId and resets the live run', () => {
    const store = new Store();
    apply(store, 's1', 'r1', 0, { type: 'run.start' });
    apply(store, 's1', 'r1', 1, { type: 'text.delta', contentIndex: 0, delta: 'old' });
    apply(store, 's1', 'r1', 2, { type: 'tool.start', toolCallId: 't1', name: 'grep', argsPreview: '{}' });
    apply(store, 's1', 'r1', 3, { type: 'message.end', message: message('m1', 'old') });
    apply(store, 's1', 'r1', 4, { type: 'run.error', message: 'boom' });

    expect(apply(store, 's1', 'r2', 0, { type: 'text.delta', contentIndex: 0, delta: 'new' })).toBe(
      true
    );

    const t = store.getState().transcripts.s1!;
    expect(t.live).toEqual({
      runId: 'r2',
      running: true,
      parts: [{ type: 'text', text: 'new' }],
      tools: {},
      completed: [],
      error: null
    });
    expect(t.lastSeq).toEqual({ runId: 'r2', seq: 0 });
  });
});

describe('applyChat tools lifecycle', () => {
  it('starts, updates and ends tools', () => {
    const store = new Store();
    apply(store, 's1', 'r1', 0, {
      type: 'tool.start',
      toolCallId: 't1',
      name: 'read_file',
      argsPreview: '{"path":"a"}'
    });
    expect(store.getState().transcripts.s1!.live!.tools).toEqual({
      t1: { name: 'read_file', status: 'running', argsPreview: '{"path":"a"}', textPreview: '' }
    });

    apply(store, 's1', 'r1', 1, { type: 'tool.update', toolCallId: 't1', textPreview: 'partial' });
    expect(store.getState().transcripts.s1!.live!.tools.t1).toEqual({
      name: 'read_file',
      status: 'running',
      argsPreview: '{"path":"a"}',
      textPreview: 'partial'
    });

    apply(store, 's1', 'r1', 2, {
      type: 'tool.end',
      toolCallId: 't1',
      isError: false,
      textPreview: 'done output'
    });
    expect(store.getState().transcripts.s1!.live!.tools.t1).toEqual({
      name: 'read_file',
      status: 'done',
      argsPreview: '{"path":"a"}',
      textPreview: 'done output'
    });

    apply(store, 's1', 'r1', 3, {
      type: 'tool.start',
      toolCallId: 't2',
      name: 'shell',
      argsPreview: '$ ls'
    });
    apply(store, 's1', 'r1', 4, {
      type: 'tool.end',
      toolCallId: 't2',
      isError: true,
      textPreview: 'failed'
    });
    const tools = store.getState().transcripts.s1!.live!.tools;
    expect(tools.t1!.status).toBe('done');
    expect(tools.t2).toEqual({
      name: 'shell',
      status: 'error',
      argsPreview: '$ ls',
      textPreview: 'failed'
    });
  });
});

describe('applyChat message.end and other events', () => {
  it('moves parts to completed and clears parts', () => {
    const store = new Store();
    apply(store, 's1', 'r1', 0, { type: 'run.start' });
    apply(store, 's1', 'r1', 1, { type: 'text.delta', contentIndex: 0, delta: 'hello' });
    const m1 = message('m1', 'hello');
    apply(store, 's1', 'r1', 2, { type: 'message.end', message: m1 });

    let live = store.getState().transcripts.s1!.live!;
    expect(live.parts).toEqual([]);
    expect(live.completed).toEqual([m1]);

    apply(store, 's1', 'r1', 3, { type: 'text.delta', contentIndex: 0, delta: 'again' });
    const m2 = message('m2', 'again');
    apply(store, 's1', 'r1', 4, { type: 'message.end', message: m2 });

    live = store.getState().transcripts.s1!.live!;
    expect(live.parts).toEqual([]);
    expect(live.completed).toEqual([m1, m2]);
  });

  it('handles run.end and run.error', () => {
    const store = new Store();
    apply(store, 's1', 'r1', 0, { type: 'run.start' });
    apply(store, 's1', 'r1', 1, { type: 'run.end' });
    expect(store.getState().transcripts.s1!.live!.running).toBe(false);

    apply(store, 's1', 'r1', 2, { type: 'run.start' });
    expect(store.getState().transcripts.s1!.live!.running).toBe(true);
    apply(store, 's1', 'r1', 3, { type: 'run.error', message: 'kaboom' });
    const live = store.getState().transcripts.s1!.live!;
    expect(live.running).toBe(false);
    expect(live.error).toBe('kaboom');
  });

  it('ignores compaction, retry and other events while advancing lastSeq', () => {
    const store = new Store();
    apply(store, 's1', 'r1', 0, { type: 'run.start' });
    apply(store, 's1', 'r1', 1, { type: 'text.delta', contentIndex: 0, delta: 'keep' });
    const liveBefore = store.getState().transcripts.s1!.live!;

    for (const ev of [
      { type: 'compaction', phase: 'start' },
      { type: 'compaction', phase: 'end' },
      { type: 'retry', phase: 'start' },
      { type: 'retry', phase: 'end' },
      { type: 'other', rawType: 'ping' }
    ] as ChatEvent[]) {
      expect(apply(store, 's1', 'r1', (store.getState().transcripts.s1!.lastSeq?.seq ?? -1) + 1, ev)).toBe(
        true
      );
      expect(store.getState().transcripts.s1!.live).toEqual(liveBefore);
    }
    expect(store.getState().transcripts.s1!.lastSeq).toEqual({ runId: 'r1', seq: 6 });
  });
});

describe('markStale and resync', () => {
  it('marks stale, clears live and lastSeq, and blocks applyChat until setTurns replace', () => {
    const store = new Store();
    apply(store, 's1', 'r1', 0, { type: 'run.start' });
    apply(store, 's1', 'r1', 1, { type: 'text.delta', contentIndex: 0, delta: 'hi' });

    store.markStale('s1');
    let t = store.getState().transcripts.s1!;
    expect(t.stale).toBe(true);
    expect(t.live).toBeNull();
    expect(t.lastSeq).toBeNull();

    const before = store.getState();
    expect(apply(store, 's1', 'r1', 2, { type: 'text.delta', contentIndex: 0, delta: 'no' })).toBe(
      false
    );
    expect(store.getState()).toBe(before);

    store.setTurns('s1', page([turn('t1')], 7), 'replace');
    t = store.getState().transcripts.s1!;
    expect(t.stale).toBe(false);
    expect(t.live).toBeNull();
    expect(t.lastSeq).toBeNull();
    expect(t.turns.map((x) => x.id)).toEqual(['t1']);
    expect(t.nextCursor).toBe(7);

    expect(apply(store, 's1', 'r1', 2, { type: 'text.delta', contentIndex: 0, delta: 'yes' })).toBe(
      true
    );
    expect(store.getState().transcripts.s1!.live!.parts).toEqual([{ type: 'text', text: 'yes' }]);
  });

  it('markStale on an already-stale transcript is a no-op', () => {
    const store = new Store();
    store.markStale('s1');
    const first = store.getState();
    expect(first.transcripts.s1!.stale).toBe(true);
    const onSub = vi.fn();
    store.subscribe(onSub);
    store.markStale('s1');
    expect(store.getState()).toBe(first);
    expect(onSub).not.toHaveBeenCalled();
  });
});

describe('immutability and no-op notifications', () => {
  it('never mutates old state objects along the changed path', () => {
    const store = new Store();
    const s0 = store.getState();
    store.upsertSession(summary('s1'));
    const s1 = store.getState();
    expect(s1).not.toBe(s0);
    expect(s0.sessions).toEqual({});

    store.setDetail(detail('s1'));
    const s2 = store.getState();
    expect(s2).not.toBe(s1);
    expect(s1.details).toEqual({});

    store.setTurns('s1', page([turn('t1')], 2), 'replace');
    const s3 = store.getState();
    expect(s3).not.toBe(s2);
    expect(s2.transcripts).toEqual({});

    apply(store, 's1', 'r1', 0, { type: 'run.start' });
    const s4 = store.getState();
    expect(s4).not.toBe(s3);
    expect(s3.transcripts.s1!.live).toBeNull();

    apply(store, 's1', 'r1', 1, { type: 'text.delta', contentIndex: 0, delta: 'a' });
    const s5 = store.getState();
    expect(s4.transcripts.s1!.live!.parts).toEqual([]);
    expect(s5.transcripts.s1).not.toBe(s4.transcripts.s1);
    expect(s1.sessions.s1!.status).toBe('idle');
  });

  it('getState returns the same reference until something changes', () => {
    const store = new Store();
    expect(store.getState()).toBe(store.getState());
    const before = store.getState();
    store.setConnection('connecting');
    expect(store.getState()).toBe(before);
    store.setConnection('open');
    const after = store.getState();
    expect(after).not.toBe(before);
    expect(after.connection).toBe('open');
    expect(store.getState()).toBe(after);
  });

  it('does not notify on no-op calls', () => {
    const store = new Store();
    store.upsertSession(summary('s1'));
    store.setDetail(detail('s1'));
    store.setSyncing('s1', true);
    const onSub = vi.fn();
    store.subscribe(onSub);
    const before = store.getState();

    // Same value objects / statuses.
    store.upsertSession(before.sessions.s1!);
    store.setDetail(before.details.s1!);
    store.setStatus('s1', 'idle');
    store.setStatus('missing', 'running');
    store.removeSession('missing');
    store.setConnection('connecting');
    store.setSyncing('s1', true);
    store.setGrab('s1', 'target1', false);
    store.setTurns('s1', page([]), 'prependOlder');

    expect(store.getState()).toBe(before);
    expect(onSub).not.toHaveBeenCalled();
  });

  it('notifies subscribers synchronously on each change and stops after unsubscribe', () => {
    const store = new Store();
    const order: string[] = [];
    const a = vi.fn(() => order.push('a'));
    const b = vi.fn(() => order.push('b'));
    const unsubA = store.subscribe(a);
    const unsubB = store.subscribe(b);

    store.setConnection('open');
    expect(order).toEqual(['a', 'b']);

    unsubA();
    store.setConnection('closed');
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
    expect(order).toEqual(['a', 'b', 'b']);

    unsubB();
    store.setConnection('paused');
    expect(b).toHaveBeenCalledTimes(2);
    expect(store.getState().connection).toBe('paused');
  });
});

describe('session cache mutations', () => {
  it('setSessions replaces top-level entries and keeps child sessions', () => {
    const store = new Store();
    store.upsertSession(summary('old'));
    store.upsertSession(summary('child', { parentId: 'old' }));
    const nextA = summary('a', { updatedAt: 2 });
    const nextB = summary('b', { updatedAt: 3 });

    store.setSessions([nextA, nextB]);
    const sessions = store.getState().sessions;
    expect(Object.keys(sessions).sort()).toEqual(['a', 'b', 'child']);
    expect(sessions.child!.parentId).toBe('old');
    expect(sessions.old).toBeUndefined();
    expect(sessions.a).toEqual(nextA);
    expect(sessions.b).toEqual(nextB);
  });

  it('setSessions with the same entries is a no-op', () => {
    const store = new Store();
    const a = summary('a');
    store.upsertSession(a);
    const before = store.getState();
    const onSub = vi.fn();
    store.subscribe(onSub);
    store.setSessions([a]);
    expect(store.getState()).toBe(before);
    expect(onSub).not.toHaveBeenCalled();
  });

  it('upsertSession inserts and replaces', () => {
    const store = new Store();
    store.upsertSession(summary('s1', { title: 'first' }));
    store.upsertSession(summary('s1', { title: 'second' }));
    expect(store.getState().sessions.s1!.title).toBe('second');
    expect(Object.keys(store.getState().sessions)).toEqual(['s1']);
  });

  it('removeSession deletes from sessions, details and transcripts', () => {
    const store = new Store();
    store.upsertSession(summary('s1'));
    store.setDetail(detail('s1'));
    store.setTurns('s1', page([turn('t1')]), 'replace');
    store.upsertSession(summary('s2'));

    store.removeSession('s1');
    const state = store.getState();
    expect(state.sessions.s1).toBeUndefined();
    expect(state.details.s1).toBeUndefined();
    expect(state.transcripts.s1).toBeUndefined();
    expect(state.sessions.s2).toBeDefined();

    const before = store.getState();
    store.removeSession('s1');
    expect(store.getState()).toBe(before);
  });

  it('setStatus updates both session and detail when present', () => {
    const store = new Store();
    store.upsertSession(summary('s1', { status: 'idle' }));
    store.setDetail(detail('s1', { status: 'idle' }));
    store.setStatus('s1', 'running');
    expect(store.getState().sessions.s1!.status).toBe('running');
    expect(store.getState().details.s1!.status).toBe('running');

    store.setStatus('s1', 'running');
    const same = store.getState();
    store.setStatus('s1', 'suspended');
    expect(same.sessions.s1!.status).toBe('running');
    expect(same.details.s1!.status).toBe('running');
    expect(store.getState().sessions.s1!.status).toBe('suspended');
    expect(store.getState().details.s1!.status).toBe('suspended');
  });

  it('setStatus updates only session when there is no detail, and only detail when there is no session', () => {
    const store = new Store();
    store.upsertSession(summary('s1'));
    store.setStatus('s1', 'suspended');
    expect(store.getState().sessions.s1!.status).toBe('suspended');
    expect(store.getState().details.s1).toBeUndefined();

    store.setDetail(detail('s2'));
    store.setStatus('s2', 'errored');
    expect(store.getState().details.s2!.status).toBe('errored');
    expect(store.getState().sessions.s2).toBeUndefined();
  });

  it('setDetail stores and ignores identical reference', () => {
    const store = new Store();
    const d = detail('s1');
    store.setDetail(d);
    expect(store.getState().details.s1).toBe(d);
    const before = store.getState();
    const onSub = vi.fn();
    store.subscribe(onSub);
    store.setDetail(d);
    expect(store.getState()).toBe(before);
    expect(onSub).not.toHaveBeenCalled();
  });
});

describe('setTurns and setTurnMessages', () => {
  it('replace sets turns, cursor, clears live/lastSeq and messagesByTurn, and resets stale', () => {
    const store = new Store();
    store.markStale('s1');
    apply(store, 's1', 'r1', 0, { type: 'run.start' });
    store.setTurnMessages('s1', 'old-turn', [message('m1', 'x')]);

    store.setTurns('s1', page([turn('t2'), turn('t1')], 5), 'replace');
    const t = store.getState().transcripts.s1!;
    expect(t.turns.map((x) => x.id)).toEqual(['t2', 't1']);
    expect(t.nextCursor).toBe(5);
    expect(t.messagesByTurn).toEqual({});
    expect(t.live).toBeNull();
    expect(t.lastSeq).toBeNull();
    expect(t.stale).toBe(false);
  });

  it('prependOlder puts the page before existing turns and dedupes by id', () => {
    const store = new Store();
    const t3 = turn('t3');
    const t2 = turn('t2', { revision: 2 });
    const t1 = turn('t1');
    store.setTurns('s1', page([t3, t2], 2), 'replace');
    store.setTurnMessages('s1', 't3', [message('m3', 'three')]);

    store.setTurns('s1', page([t1, t2], 1), 'prependOlder');
    const t = store.getState().transcripts.s1!;
    expect(t.turns.map((x) => x.id)).toEqual(['t1', 't2', 't3']);
    // Existing turn wins for duplicate ids.
    expect(t.turns[1]).toBe(t2);
    expect(t.nextCursor).toBe(1);
    expect(t.messagesByTurn.t3).toEqual([message('m3', 'three')]);
  });

  it('prependOlder on an unknown session creates the transcript', () => {
    const store = new Store();
    store.setTurns('missing', page([turn('t1')], 3), 'prependOlder');
    const t = store.getState().transcripts.missing!;
    expect(t.turns.map((x) => x.id)).toEqual(['t1']);
    expect(t.nextCursor).toBe(3);
    expect(t.stale).toBe(false);
  });

  it('setTurnMessages stores messages per turn and supports several turns', () => {
    const store = new Store();
    const m1 = [message('m1', 'one')];
    const m2 = [message('m2', 'two')];
    store.setTurnMessages('s1', 't1', m1);
    store.setTurnMessages('s1', 't2', m2);
    expect(store.getState().transcripts.s1!.messagesByTurn).toEqual({ t1: m1, t2: m2 });
    const before = store.getState();
    store.setTurnMessages('s1', 't1', m1);
    expect(store.getState()).toBe(before);
  });
});

describe('connection, syncing, tabs and grabs', () => {
  it('setConnection transitions between states', () => {
    const store = new Store();
    expect(store.getState().connection).toBe('connecting');
    store.setConnection('open');
    store.setConnection('paused');
    store.setConnection('closed');
    store.setConnection('connecting');
    expect(store.getState().connection).toBe('connecting');
  });

  it('setSyncing toggles per-session flags without affecting others', () => {
    const store = new Store();
    store.setSyncing('s1', true);
    store.setSyncing('s2', true);
    expect(store.getState().syncing).toEqual({ s1: true, s2: true });
    store.setSyncing('s1', false);
    expect(store.getState().syncing).toEqual({ s1: false, s2: true });
    const before = store.getState();
    store.setSyncing('s1', false);
    expect(store.getState()).toBe(before);
  });

  it('bumpTabs increments the per-session version', () => {
    const store = new Store();
    store.bumpTabs('s1');
    store.bumpTabs('s1');
    store.bumpTabs('s2');
    expect(store.getState().tabsVersion).toEqual({ s1: 2, s2: 1 });
  });

  it('setGrab sets held entries, ignores duplicates, and removes on release', () => {
    const store = new Store();
    store.setGrab('s1', 'target1', true);
    expect(store.getState().grabs).toEqual({ target1: { sessionId: 's1', heldByThisDevice: true } });

    const before = store.getState();
    store.setGrab('s1', 'target1', true);
    expect(store.getState()).toBe(before);

    store.setGrab('s1', 'target1', false);
    expect(store.getState().grabs).toEqual({});

    const afterRelease = store.getState();
    store.setGrab('s1', 'target1', false);
    expect(store.getState()).toBe(afterRelease);
  });
});

describe('StoreState shape', () => {
  it('starts empty', () => {
    const state: StoreState = new Store().getState();
    expect(state).toEqual({
      sessions: {},
      details: {},
      transcripts: {},
      connection: 'connecting',
      syncing: {},
      tabsVersion: {},
      grabs: {}
    });
  });
});

it('does not regress a confirmed model when a pre-switch detail or older live row arrives', () => {
  const store = new Store();
  store.upsertSession(summary('s1', { modelLabel: 'before', updatedAt: 100 }));
  store.setDetail(detail('s1', { modelLabel: 'before', updatedAt: 100 }));
  const staleEpoch = store.modelEpoch('s1');
  const previousTranscript = store.getState().transcripts;
  store.confirmSessionModel(detail('s1', { modelLabel: 'after', updatedAt: 101 }));
  store.setDetail(detail('s1', { modelLabel: 'before', updatedAt: 101 }), staleEpoch);
  store.upsertSession(summary('s1', { modelLabel: 'before', updatedAt: 100 }));
  expect(store.getState().details.s1?.modelLabel).toBe('after');
  expect(store.getState().sessions.s1?.modelLabel).toBe('after');
  expect(store.getState().transcripts).toBe(previousTranscript);
  store.setDetail(detail('s1', { modelLabel: 'changed on Mac', updatedAt: 102 }), store.modelEpoch('s1'));
  expect(store.getState().details.s1?.modelLabel).toBe('changed on Mac');
});
