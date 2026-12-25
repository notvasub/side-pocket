import { describe, expect, it } from 'vitest';
import {
  ClientMessageSchema,
  ServerMessageSchema,
  encodeMessage,
  parseClientMessage,
  parseServerMessage,
  type ClientMessage,
  type ServerMessage
} from '../../src/shared/live.js';
import type { SessionSummary } from '../../src/shared/types.js';

const sessionSummary: SessionSummary = {
  id: 'sess-1',
  parentId: null,
  title: 'Fix the bug',
  status: 'running',
  modelLabel: 'Claude Opus',
  createdAt: 1700000000000,
  updatedAt: 1700000001000,
  unread: false,
  subagentCount: 0,
  archived: false
};

const clientMessages: ClientMessage[] = [
  { t: 'sub', topic: 'sessions' },
  { t: 'sub', topic: 'session', id: 'sess-1' },
  { t: 'unsub', topic: 'sessions' },
  { t: 'unsub', topic: 'session', id: 'sess-1' },
  { t: 'viewing', id: 'sess-1' },
  { t: 'viewing', id: null },
  { t: 'resync' },
  { t: 'resync', id: 'sess-1' }
];

const serverMessages: ServerMessage[] = [
  { t: 'hello', serverVersion: '1.2.3' },
  { t: 'session.upsert', session: sessionSummary },
  { t: 'session.removed', id: 'sess-1' },
  { t: 'session.status', id: 'sess-1', from: 'idle', to: 'running' },
  {
    t: 'chat',
    id: 'sess-1',
    runId: 'run-1',
    seq: 0,
    ev: { type: 'run.start' }
  },
  {
    t: 'chat',
    id: 'sess-1',
    runId: 'run-1',
    seq: 1,
    ev: { type: 'text.delta', contentIndex: 0, delta: 'Hello' }
  },
  {
    t: 'chat',
    id: 'sess-1',
    runId: 'run-1',
    seq: 2,
    ev: {
      type: 'message.end',
      message: {
        id: 'msg-1',
        role: 'assistant',
        at: 1700000000500,
        parts: [{ type: 'text', text: 'Hello' }]
      }
    }
  },
  { t: 'resync.needed', id: 'sess-1', reason: 'backpressure' },
  { t: 'resync.needed', id: 'sess-1', reason: 'upstream' },
  { t: 'resync.needed', id: 'sess-1', reason: 'client' },
  { t: 'tabs.changed', id: 'sess-1' },
  {
    t: 'grab.changed',
    id: 'sess-1',
    targetId: 'tab-1',
    heldByThisDevice: true
  },
  { t: 'error', code: 'bad_request', message: 'Something went wrong' }
];

describe('live message schemas', () => {
  it('exports zod schemas for both unions', () => {
    expect(ClientMessageSchema).toBeDefined();
    expect(ServerMessageSchema).toBeDefined();
  });

  it.each(clientMessages)('round-trips client message %j', (msg) => {
    expect(ClientMessageSchema.parse(msg)).toEqual(msg);
    const encoded = encodeMessage(msg);
    expect(typeof encoded).toBe('string');
    const parsed = parseClientMessage(encoded);
    expect(parsed).toEqual(msg);
    // already-decoded objects are accepted too
    expect(parseClientMessage(msg)).toEqual(msg);
  });

  it.each(serverMessages)('round-trips server message %j', (msg) => {
    expect(ServerMessageSchema.parse(msg)).toEqual(msg);
    const encoded = encodeMessage(msg);
    expect(typeof encoded).toBe('string');
    const parsed = parseServerMessage(encoded);
    expect(parsed).toEqual(msg);
    expect(parseServerMessage(msg)).toEqual(msg);
  });

  it('rejects invalid client messages', () => {
    const invalid: unknown[] = [
      'not json',
      { t: 'unknown' },
      { t: 'sub' },
      { t: 'sub', topic: 'bogus' },
      { t: 'sub', topic: 'session' },
      { t: 'sub', topic: 'session', id: '' },
      { t: 'sub', topic: 'session', id: 'x'.repeat(257) },
      { t: 'unsub', topic: 'session' },
      { t: 'unsub', topic: 'session', id: '' },
      { t: 'viewing' },
      { t: 'viewing', id: '' },
      { t: 'viewing', id: 42 },
      { t: 'resync', id: '' },
      { t: 'resync', id: 42 },
      { t: 'hello', serverVersion: '1.0.0' },
      null,
      undefined,
      42,
      []
    ];
    for (const input of invalid) {
      expect(() => parseClientMessage(input)).not.toThrow();
      expect(parseClientMessage(input)).toBeNull();
    }
  });

  it('rejects invalid server messages', () => {
    const invalid: unknown[] = [
      'not json',
      { t: 'unknown' },
      { t: 'hello' },
      { t: 'hello', serverVersion: 1 },
      { t: 'session.upsert' },
      { t: 'session.upsert', session: { ...sessionSummary, status: 'bogus' } },
      { t: 'session.removed' },
      { t: 'session.status', id: 'sess-1', from: 'idle' },
      { t: 'session.status', id: 'sess-1', from: 'idle', to: 'bogus' },
      {
        t: 'chat',
        id: 'sess-1',
        runId: 'run-1',
        seq: '1',
        ev: { type: 'run.start' }
      },
      {
        t: 'chat',
        id: 'sess-1',
        runId: 'run-1',
        seq: -1,
        ev: { type: 'run.start' }
      },
      {
        t: 'chat',
        id: 'sess-1',
        runId: 'run-1',
        seq: 0,
        ev: { type: 'bogus' }
      },
      { t: 'resync.needed', id: 'sess-1', reason: 'x' },
      { t: 'resync.needed', id: 'sess-1' },
      { t: 'tabs.changed' },
      { t: 'grab.changed', id: 'sess-1', targetId: 'tab-1' },
      { t: 'error', code: 'x' },
      { t: 'sub', topic: 'sessions' },
      null,
      undefined,
      42,
      []
    ];
    for (const input of invalid) {
      expect(() => parseServerMessage(input)).not.toThrow();
      expect(parseServerMessage(input)).toBeNull();
    }
  });

  it('rejects non-JSON strings and never throws on odd inputs', () => {
    expect(parseClientMessage('not json')).toBeNull();
    expect(parseServerMessage('not json')).toBeNull();
    expect(parseClientMessage('')).toBeNull();
    expect(parseServerMessage('{')).toBeNull();
    const cyclic: Record<string, unknown> = { t: 'resync' };
    cyclic.self = cyclic;
    expect(() => parseClientMessage(cyclic)).not.toThrow();
    expect(() => parseServerMessage(cyclic)).not.toThrow();
    expect(parseClientMessage(Symbol('x'))).toBeNull();
    expect(parseServerMessage(10n)).toBeNull();
  });
});
