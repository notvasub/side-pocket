import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ChatEventSchema,
  TranscriptMessageSchema,
  TurnMessagesPageSchema,
  TurnsPageSchema
} from '../../src/shared/types.js';
import {
  mapChatEvent,
  mapMessage,
  mapTurnMessagesPage,
  mapTurnsPage
} from '../../src/server/daemon/transcriptMappers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.resolve(here, '../fixtures/daemon');

function readFixture(name: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(fixtureDir, name), 'utf8'));
}

describe('mapChatEvent against ws.agent-chat.jsonl', () => {
  const frames = fs
    .readFileSync(path.join(fixtureDir, 'ws.agent-chat.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const events = frames.filter((frame) => frame.op === 'event');
  const mapped = events.map((frame) => mapChatEvent(frame.event));
  const nonNull = mapped.filter((event): event is NonNullable<typeof event> => event !== null);

  it('contains event frames', () => {
    expect(events.length).toBeGreaterThan(200);
  });

  it('maps every event without throwing and all non-null results pass ChatEventSchema', () => {
    for (const result of nonNull) {
      const parsed = ChatEventSchema.safeParse(result);
      expect(parsed.success, JSON.stringify(result)).toBe(true);
    }
  });

  it('maps the first agent_start to run.start', () => {
    const firstAgentStart = events.find(
      (frame) => (frame.event as Record<string, unknown>).type === 'agent_start'
    );
    expect(firstAgentStart).toBeDefined();
    expect(mapChatEvent(firstAgentStart!.event)).toEqual({ type: 'run.start' });
    expect(nonNull[0]).toEqual({ type: 'run.start' });
  });

  it('produces text.delta, thinking.delta, message.end and tool events', () => {
    const types = new Set(nonNull.map((event) => event.type));
    expect(types.has('text.delta')).toBe(true);
    expect(types.has('thinking.delta')).toBe(true);
    expect(types.has('message.end')).toBe(true);
    expect(types.has('tool.start')).toBe(true);
    expect(types.has('tool.end')).toBe(true);
    expect(types.has('run.end')).toBe(true);

    const deltas = nonNull.filter((event) => event.type === 'text.delta');
    expect(deltas.length).toBeGreaterThan(0);
    for (const delta of deltas) {
      if (delta.type === 'text.delta') {
        expect(Number.isInteger(delta.contentIndex)).toBe(true);
        expect(delta.contentIndex).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('maps non-event frames (ready/ack) as invalid input to null', () => {
    for (const frame of frames.filter((f) => f.op !== 'event')) {
      expect(mapChatEvent(frame)).toBeNull();
    }
  });
});

describe('mapTurnsPage fixture', () => {
  it('maps sessions.turns.list.json and passes TurnsPageSchema', () => {
    const raw = readFixture('sessions.turns.list.json') as {
      transcriptRevision: number;
      turns: Record<string, unknown>[];
    };
    const page = mapTurnsPage(raw);
    expect(TurnsPageSchema.safeParse(page).success).toBe(true);
    expect(page.transcriptRevision).toBe(0);
    expect(page.nextCursor).toBeNull();
    expect(page.turns).toHaveLength(1);
    expect(page.turns[0]).toEqual({
      id: raw.turns[0].id,
      revision: 0,
      startedAt: 1704067200383,
      endedAt: 1704067208489,
      status: 'completed',
      preview: 'A synthetic route note'
    });
  });

  it('uses nextCursor when present and falls back to input for empty final messages', () => {
    const page = mapTurnsPage({
      transcriptRevision: 4,
      nextCursor: 3,
      turns: [
        {
          id: 't1',
          status: 'interrupted',
          startedAt: 1700000000,
          finishedAt: 1700000002,
          finalMessage: [{ role: 'assistant', content: [] }],
          input: [{ role: 'user', content: 'hello there' }]
        },
        {
          id: 't2',
          startedAt: 1704067200383,
          finalMessage: [{ role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(300) }] }]
        },
        { id: 't3' }
      ]
    });
    expect(TurnsPageSchema.safeParse(page).success).toBe(true);
    expect(page.transcriptRevision).toBe(4);
    expect(page.nextCursor).toBe(3);
    expect(page.turns[0]).toMatchObject({
      revision: 4,
      startedAt: 1700000000000,
      endedAt: 1700000002000,
      status: 'interrupted',
      preview: 'hello there'
    });
    expect(page.turns[1].preview).toBe('x'.repeat(200));
    expect(page.turns[1].endedAt).toBeNull();
    expect(page.turns[1].status).toBe('unknown');
    expect(page.turns[2]).toMatchObject({
      id: 't3',
      preview: null,
      startedAt: null,
      endedAt: null,
      status: 'unknown'
    });
  });

  it('returns an empty page for invalid input', () => {
    for (const input of [null, undefined, 42, 'x', {}, { turns: 'nope' }]) {
      const page = mapTurnsPage(input);
      expect(TurnsPageSchema.safeParse(page).success).toBe(true);
      expect(page).toEqual({ transcriptRevision: 0, turns: [], nextCursor: null });
    }
  });
});

describe('mapTurnMessagesPage fixture', () => {
  it('maps sessions.turns.messages.json and passes TurnMessagesPageSchema', () => {
    const raw = readFixture('sessions.turns.messages.json') as {
      messages: Record<string, unknown>[];
      revision: number;
      bodyVersion: number;
    };
    const page = mapTurnMessagesPage(raw);
    expect(TurnMessagesPageSchema.safeParse(page).success).toBe(true);
    expect(page.revision).toBe(0);
    expect(page.bodyVersion).toBe(12);
    expect(page.nextCursor).toBeNull();

    // turn-lifecycle entries are skipped.
    expect(page.messages).toHaveLength(
      raw.messages.filter((message) => message.role !== 'turn-lifecycle').length
    );
    expect(page.messages.some((message) => message.role === 'other')).toBe(false);
    expect(page.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
      'assistant',
      'tool',
      'tool',
      'system',
      'assistant'
    ]);
    for (const message of page.messages) {
      expect(TranscriptMessageSchema.safeParse(message).success).toBe(true);
    }

    const firstAssistant = page.messages[1];
    expect(firstAssistant.at).toBe(1704067200391);
    expect(firstAssistant.parts).toHaveLength(2);
    expect(firstAssistant.parts[0]).toMatchObject({
      type: 'toolCall',
      toolCallId: 'demo-transcript-tool',
      name: 'repl'
    });
    if (firstAssistant.parts[0].type === 'toolCall') {
      expect(firstAssistant.parts[0].argsPreview).toContain('openTab');
    }

    const toolMessage = page.messages[2];
    expect(toolMessage.parts).toEqual([
      {
        type: 'toolResult',
        toolCallId: 'demo-transcript-tool',
        isError: true,
        textPreview: 'A synthetic route note'
      }
    ]);

    const secondAssistant = page.messages[5];
    expect(secondAssistant.parts[0]).toEqual({ type: 'thinking', text: 'Compare the example conditions' });
    expect(secondAssistant.parts[1]).toEqual({ type: 'text', text: 'A synthetic route note' });
  });

  it('returns an empty page for invalid input', () => {
    for (const input of [null, undefined, 42, 'x', {}, { messages: 'nope' }]) {
      const page = mapTurnMessagesPage(input);
      expect(TurnMessagesPageSchema.safeParse(page).success).toBe(true);
      expect(page).toEqual({ messages: [], revision: 0, bodyVersion: 0, nextCursor: null });
    }
  });

  it('honours revision/bodyVersion/nextCursor and skips bad messages', () => {
    const page = mapTurnMessagesPage({
      messages: [
        { role: 'turn-lifecycle', event: 'started', turnId: 't', timestamp: 1 },
        { role: 'system-message', content: 'sys', timestamp: 2 },
        { role: 'weird-role', content: 'hey', timestamp: 3 },
        { role: 'assistant', content: [{ type: 'mystery' }], timestamp: 4 },
        null,
        42
      ],
      revision: 7,
      bodyVersion: 3,
      nextCursor: 0
    });
    expect(TurnMessagesPageSchema.safeParse(page).success).toBe(true);
    expect(page.revision).toBe(7);
    expect(page.bodyVersion).toBe(3);
    expect(page.nextCursor).toBe(0);
    expect(page.messages.map((m) => m.role)).toEqual(['system', 'other', 'assistant']);
    expect(page.messages[1].parts).toEqual([{ type: 'text', text: 'hey' }]);
    expect(page.messages[2].parts).toEqual([{ type: 'other', label: 'mystery' }]);
  });
});

describe('mapChatEvent hand-written table rows', () => {
  const cases: Array<[string, unknown, unknown]> = [
    ['agent_start', { type: 'agent_start' }, { type: 'run.start' }],
    ['agent_end', { type: 'agent_end' }, { type: 'run.end' }],
    [
      'agent_error',
      { type: 'agent_error', errorMessage: 'boom' },
      { type: 'run.error', message: 'boom' }
    ],
    ['agent_error default', { type: 'agent_error' }, { type: 'run.error', message: 'Agent error' }],
    [
      'text_delta',
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 2, delta: 'hi' } },
      { type: 'text.delta', contentIndex: 2, delta: 'hi' }
    ],
    [
      'thinking_delta',
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'hmm' } },
      { type: 'thinking.delta', contentIndex: 0, delta: 'hmm' }
    ],
    [
      'message_update text_start',
      { type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } },
      null
    ],
    [
      'message_update toolcall_delta',
      { type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: 'x' } },
      null
    ],
    ['message_start', { type: 'message_start', message: { role: 'assistant', content: [] } }, null],
    [
      'message_end',
      { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], timestamp: 1704067200015 } },
      {
        type: 'message.end',
        message: {
          id: 'assistant-1704067200015',
          role: 'assistant',
          at: 1704067200015,
          parts: [{ type: 'text', text: 'done' }]
        }
      }
    ],
    ['message_end invalid', { type: 'message_end', message: 42 }, null],
    [
      'tool_execution_start',
      { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'repl', args: { code: 'x' } },
      { type: 'tool.start', toolCallId: 'c1', name: 'repl', argsPreview: '{"code":"x"}' }
    ],
    [
      'tool_execution_update',
      { type: 'tool_execution_update', toolCallId: 'c1', partialResult: { content: [{ type: 'text', text: 'partial' }] } },
      { type: 'tool.update', toolCallId: 'c1', textPreview: 'partial' }
    ],
    [
      'tool_execution_end',
      { type: 'tool_execution_end', toolCallId: 'c1', result: { content: [{ type: 'text', text: 'result text' }] }, isError: true },
      { type: 'tool.end', toolCallId: 'c1', isError: true, textPreview: 'result text' }
    ],
    ['auto_compaction_start', { type: 'auto_compaction_start' }, { type: 'compaction', phase: 'start' }],
    ['auto_compaction_end', { type: 'auto_compaction_end' }, { type: 'compaction', phase: 'end' }],
    ['auto_retry_start', { type: 'auto_retry_start' }, { type: 'retry', phase: 'start' }],
    ['auto_retry_end', { type: 'auto_retry_end' }, { type: 'retry', phase: 'end' }],
    ['unknown type', { type: 'something_new', foo: 1 }, { type: 'other', rawType: 'something_new' }]
  ];

  it.each(cases)('%s', (_name, input, expected) => {
    const result = mapChatEvent(input);
    expect(result).toEqual(expected);
    if (result !== null) {
      expect(ChatEventSchema.safeParse(result).success).toBe(true);
    }
  });

  it('returns null for non-object and malformed inputs', () => {
    for (const input of [null, undefined, 42, 'agent_start', [], {}, { type: 42 }, true]) {
      expect(mapChatEvent(input)).toBeNull();
    }
  });

  it('truncates oversized previews', () => {
    const start = mapChatEvent({
      type: 'tool_execution_start',
      toolCallId: 'c1',
      toolName: 'repl',
      args: { code: 'y'.repeat(1000) }
    });
    expect(start?.type).toBe('tool.start');
    if (start?.type === 'tool.start') {
      expect(start.argsPreview.length).toBe(500);
      expect(ChatEventSchema.safeParse(start).success).toBe(true);
    }
    const end = mapChatEvent({
      type: 'tool_execution_end',
      toolCallId: 'c1',
      result: { content: [{ type: 'text', text: 'z'.repeat(3000) }] },
      isError: false
    });
    if (end?.type === 'tool.end') {
      expect(end.textPreview.length).toBe(2000);
    } else {
      throw new Error('expected tool.end');
    }
  });
});

describe('mapMessage hand-written cases', () => {
  it('maps user string content and converts seconds timestamps', () => {
    const message = mapMessage({ role: 'user', content: 'hello', timestamp: 1700000000 });
    expect(message).toEqual({
      id: 'user-1700000000',
      role: 'user',
      at: 1700000000000,
      parts: [{ type: 'text', text: 'hello' }]
    });
    expect(TranscriptMessageSchema.safeParse(message).success).toBe(true);
  });

  it('keeps explicit id and maps assistant parts', () => {
    const message = mapMessage({
      id: 'm-1',
      role: 'assistant',
      timestamp: 1704067200391,
      content: [
        { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' },
        { type: 'text', text: 'answer' },
        { type: 'toolCall', id: 'tc1', name: 'webfetch', arguments: { url: 'https://example.com' } },
        { type: 'image', ref: 'screenshot-1', mimeType: 'image/png', data: 'BASE64SECRET' },
        { type: 'image', url: 'https://example.com/a.png' },
        { type: 'image' },
        { type: 'unknownPart', value: 1 }
      ]
    });
    expect(message).not.toBeNull();
    expect(TranscriptMessageSchema.safeParse(message).success).toBe(true);
    expect(message!.id).toBe('m-1');
    expect(message!.at).toBe(1704067200391);
    expect(message!.parts).toEqual([
      { type: 'thinking', text: 'plan' },
      { type: 'text', text: 'answer' },
      {
        type: 'toolCall',
        toolCallId: 'tc1',
        name: 'webfetch',
        argsPreview: '{"url":"https://example.com"}'
      },
      { type: 'image', ref: 'screenshot-1', mimeType: 'image/png' },
      { type: 'image', ref: 'https://example.com/a.png', mimeType: null },
      { type: 'image', ref: 'inline', mimeType: null },
      { type: 'other', label: 'unknownPart' }
    ]);
    expect(JSON.stringify(message)).not.toContain('BASE64SECRET');
  });

  it('maps toolResult messages to a single tool part', () => {
    const message = mapMessage({
      role: 'toolResult',
      toolCallId: 'tc9',
      toolName: 'repl',
      content: [{ type: 'text', text: 'a'.repeat(3000) }],
      isError: true,
      timestamp: 42
    });
    expect(message).not.toBeNull();
    expect(message!.role).toBe('tool');
    expect(message!.id).toBe('tool-42');
    expect(message!.at).toBe(42000);
    expect(message!.parts).toHaveLength(1);
    expect(message!.parts[0].type).toBe('toolResult');
    if (message!.parts[0].type === 'toolResult') {
      expect(message!.parts[0].toolCallId).toBe('tc9');
      expect(message!.parts[0].isError).toBe(true);
      expect(message!.parts[0].textPreview.length).toBe(2000);
    }
    expect(TranscriptMessageSchema.safeParse(message).success).toBe(true);
  });

  it('maps system-message and unknown roles; missing timestamp gives null at', () => {
    const sys = mapMessage({ role: 'system-message', content: 'note' });
    expect(sys).toMatchObject({ role: 'system', at: null, parts: [{ type: 'text', text: 'note' }] });
    const other = mapMessage({ role: 'custom', content: 'x' });
    expect(other?.role).toBe('other');
    expect(TranscriptMessageSchema.safeParse(other).success).toBe(true);
  });

  it('returns null for invalid input and never throws on circular args', () => {
    for (const input of [null, undefined, 42, 'str', [], {}]) {
      expect(mapMessage(input)).toBeNull();
    }
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const message = mapMessage({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'c', name: 'n', arguments: circular }]
    });
    expect(message).not.toBeNull();
    expect(message!.parts[0]).toMatchObject({ type: 'toolCall', argsPreview: '{}' });
  });
});

describe('never throws on hostile inputs', () => {
  const hostile = {
    get type(): string {
      throw new Error('boom');
    },
    get role(): string {
      throw new Error('boom');
    },
    get content(): string {
      throw new Error('boom');
    },
    get turns(): string {
      throw new Error('boom');
    },
    get messages(): string {
      throw new Error('boom');
    }
  };

  it('catches internal errors', () => {
    expect(() => mapChatEvent(hostile)).not.toThrow();
    expect(mapChatEvent(hostile)).toBeNull();
    expect(() => mapMessage(hostile)).not.toThrow();
    expect(mapMessage(hostile)).toBeNull();
    expect(() => mapTurnsPage(hostile)).not.toThrow();
    expect(mapTurnsPage(hostile)).toEqual({ transcriptRevision: 0, turns: [], nextCursor: null });
    expect(() => mapTurnMessagesPage(hostile)).not.toThrow();
    expect(mapTurnMessagesPage(hostile)).toEqual({
      messages: [],
      revision: 0,
      bodyVersion: 0,
      nextCursor: null
    });
  });
});
