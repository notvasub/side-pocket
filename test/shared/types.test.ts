import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  ApiErrorBodySchema,
  BrowserBindingSchema,
  ChatEventSchema,
  ControlActionSchema,
  ControlBaseSchema,
  ControlKeySchema,
  ControlRequestSchema,
  GrabRequestSchema,
  MeResponseSchema,
  MessagePartSchema,
  ModelOptionSchema,
  NewSessionRequestSchema,
  OptionsResponseSchema,
  PairRequestSchema,
  PermissionModeSchema,
  ProfileOptionSchema,
  ProjectOptionSchema,
  PromptRequestSchema,
  PushSubscribeRequestSchema,
  PushSubscriptionInputSchema,
  PushUnsubscribeRequestSchema,
  QueueRemoveRequestSchema,
  QueuedMessageRefSchema,
  QueuedMessageSchema,
  QueueUpdateRequestSchema,
  SessionDetailSchema,
  SessionStatusSchema,
  SessionSummarySchema,
  SubagentSummarySchema,
  SuspensionAnswerSchema,
  SuspensionRequestSchema,
  SuspensionSchema,
  TabSummarySchema,
  TranscriptMessageSchema,
  TurnMessagesPageSchema,
  TurnsPageSchema,
  TurnSummarySchema
} from '../../src/shared/types.js';

const sessionSummary = {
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

const transcriptMessage = {
  id: 'msg-1',
  role: 'assistant',
  at: 1700000000500,
  parts: [{ type: 'text', text: 'Hello' }]
};

const validSamples: Array<[string, z.ZodType, unknown]> = [
  ['SessionStatus', SessionStatusSchema, 'idle'],
  ['PermissionMode', PermissionModeSchema, 'guard'],
  ['SessionSummary', SessionSummarySchema, sessionSummary],
  [
    'QueuedMessage',
    QueuedMessageSchema,
    { timestamp: 1700000000000, text: 'next please' }
  ],
  [
    'Suspension (approval)',
    SuspensionSchema,
    {
      kind: 'approval',
      toolCallId: 'tc-1',
      suspensionId: 'sus-1',
      requestId: 'req-1',
      title: 'Run command',
      detail: 'rm -rf tmp'
    }
  ],
  [
    'Suspension (question)',
    SuspensionSchema,
    {
      kind: 'question',
      toolCallId: 'tc-2',
      question: 'Which one?',
      options: [{ id: 'a', label: 'Option A' }],
      multiSelect: false,
      allowFreeText: true
    }
  ],
  [
    'Suspension (other)',
    SuspensionSchema,
    { kind: 'other', toolCallId: 'tc-3', summary: 'Something else' }
  ],
  [
    'SubagentSummary',
    SubagentSummarySchema,
    {
      id: 'sub-1',
      parentId: 'sess-1',
      description: 'Explore repo',
      modelLabel: null,
      status: 'idle',
      isRunning: false,
      isBackground: true,
      updatedAt: null
    }
  ],
  [
    'BrowserBinding',
    BrowserBindingSchema,
    { profileId: 'prof-1', incognito: false, activeTargetId: null }
  ],
  [
    'SessionDetail',
    SessionDetailSchema,
    {
      ...sessionSummary,
      permissionMode: 'guard',
      queued: [{ timestamp: 1700000000000, text: 'queued' }],
      steering: [],
      suspension: null,
      subagents: [],
      browser: null
    }
  ],
  [
    'TabSummary',
    TabSummarySchema,
    {
      targetId: 'target-1',
      sessionId: 'sess-1',
      url: 'https://example.com',
      title: null,
      ownership: 'session',
      isActive: true
    }
  ],
  [
    'TurnSummary',
    TurnSummarySchema,
    {
      id: 'turn-1',
      revision: 1,
      startedAt: 1700000000000,
      endedAt: null,
      status: 'running',
      preview: null
    }
  ],
  [
    'TurnsPage',
    TurnsPageSchema,
    {
      turns: [
        {
          id: 'turn-1',
          revision: 1,
          startedAt: null,
          endedAt: null,
          status: 'done',
          preview: 'Hi'
        }
      ],
      nextCursor: null
    }
  ],
  ['MessagePart (text)', MessagePartSchema, { type: 'text', text: 'hi' }],
  ['MessagePart (thinking)', MessagePartSchema, { type: 'thinking', text: 'hmm' }],
  [
    'MessagePart (toolCall)',
    MessagePartSchema,
    { type: 'toolCall', toolCallId: 'tc-1', name: 'bash', argsPreview: 'ls' }
  ],
  [
    'MessagePart (toolResult)',
    MessagePartSchema,
    { type: 'toolResult', toolCallId: 'tc-1', isError: false, textPreview: 'ok' }
  ],
  [
    'MessagePart (image)',
    MessagePartSchema,
    { type: 'image', ref: 'img-1', mimeType: 'image/png' }
  ],
  ['MessagePart (other)', MessagePartSchema, { type: 'other', label: 'unknown' }],
  ['TranscriptMessage', TranscriptMessageSchema, transcriptMessage],
  [
    'TurnMessagesPage',
    TurnMessagesPageSchema,
    { messages: [transcriptMessage], nextCursor: 10 }
  ],
  ['ChatEvent (run.start)', ChatEventSchema, { type: 'run.start' }],
  ['ChatEvent (run.end)', ChatEventSchema, { type: 'run.end' }],
  ['ChatEvent (run.error)', ChatEventSchema, { type: 'run.error', message: 'boom' }],
  [
    'ChatEvent (text.delta)',
    ChatEventSchema,
    { type: 'text.delta', contentIndex: 0, delta: 'Hel' }
  ],
  [
    'ChatEvent (thinking.delta)',
    ChatEventSchema,
    { type: 'thinking.delta', contentIndex: 1, delta: 'hmm' }
  ],
  [
    'ChatEvent (tool.start)',
    ChatEventSchema,
    { type: 'tool.start', toolCallId: 'tc-1', name: 'bash', argsPreview: 'ls' }
  ],
  [
    'ChatEvent (tool.update)',
    ChatEventSchema,
    { type: 'tool.update', toolCallId: 'tc-1', textPreview: 'running' }
  ],
  [
    'ChatEvent (tool.end)',
    ChatEventSchema,
    { type: 'tool.end', toolCallId: 'tc-1', isError: true, textPreview: 'failed' }
  ],
  [
    'ChatEvent (message.end)',
    ChatEventSchema,
    { type: 'message.end', message: transcriptMessage }
  ],
  ['ChatEvent (compaction)', ChatEventSchema, { type: 'compaction', phase: 'start' }],
  ['ChatEvent (retry)', ChatEventSchema, { type: 'retry', phase: 'end' }],
  ['ChatEvent (other)', ChatEventSchema, { type: 'other', rawType: 'heartbeat' }],
  [
    'ModelOption',
    ModelOptionSchema,
    { id: 'claude-opus', label: 'Claude Opus', efforts: ['low', 'high'], isDefault: true }
  ],
  [
    'ProfileOption',
    ProfileOptionSchema,
    { id: 'prof-1', label: 'Personal', connected: true }
  ],
  ['ProjectOption', ProjectOptionSchema, { id: 'proj-1', name: 'aside-pocket' }],
  [
    'OptionsResponse',
    OptionsResponseSchema,
    {
      models: [
        { id: 'claude-opus', label: 'Claude Opus', efforts: ['low', 'high'], isDefault: true }
      ],
      profiles: [{ id: 'prof-1', label: 'Personal', connected: true }],
      projects: [{ id: 'proj-1', name: 'aside-pocket' }],
      defaults: {
        modelId: null,
        effort: null,
        permissionMode: 'guard',
        profileId: 'prof-1'
      }
    }
  ],
  [
    'MeResponse',
    MeResponseSchema,
    { device: { id: 'dev-1', name: 'My phone' }, serverVersion: '0.1.0' }
  ],
  [
    'ApiErrorBody',
    ApiErrorBodySchema,
    { error: { code: 'bad_request', message: 'Invalid input' } }
  ],
  ['NewSessionRequest', NewSessionRequestSchema, { prompt: 'Hello', permissionMode: 'guard' }],
  [
    'NewSessionRequest (all options)',
    NewSessionRequestSchema,
    {
      prompt: 'Hello',
      modelId: 'claude-opus',
      effort: 'high',
      permissionMode: 'full-access',
      profileId: 'prof-1',
      incognito: true,
      projectId: 'proj-1'
    }
  ],
  ['PromptRequest', PromptRequestSchema, { prompt: 'Follow up' }],
  ['QueuedMessageRef', QueuedMessageRefSchema, { timestamp: 1700000000000 }],
  [
    'QueueRemoveRequest',
    QueueRemoveRequestSchema,
    { message: { timestamp: 1700000000000 } }
  ],
  [
    'QueueUpdateRequest',
    QueueUpdateRequestSchema,
    { message: { timestamp: 1700000000000 }, text: 'edited' }
  ],
  [
    'SuspensionAnswer (approval)',
    SuspensionAnswerSchema,
    { kind: 'approval', approved: true, note: 'looks fine' }
  ],
  [
    'SuspensionAnswer (question)',
    SuspensionAnswerSchema,
    { kind: 'question', optionIds: ['a'], text: 'A please' }
  ],
  [
    'SuspensionRequest (resolve)',
    SuspensionRequestSchema,
    {
      action: 'resolve',
      toolCallId: 'tc-1',
      response: { kind: 'approval', approved: true }
    }
  ],
  [
    'SuspensionRequest (reject)',
    SuspensionRequestSchema,
    { action: 'reject', toolCallId: 'tc-1', error: 'denied' }
  ],
  [
    'GrabRequest',
    GrabRequestSchema,
    { action: 'grab', targetId: 'target-1' }
  ],
  ['ControlKey', ControlKeySchema, 'Enter'],
  ['ControlAction (click)', ControlActionSchema, { action: 'click', x: 10, y: 20 }],
  [
    'ControlAction (scroll)',
    ControlActionSchema,
    { action: 'scroll', x: 10, y: 20, dx: 0, dy: -40 }
  ],
  ['ControlAction (type)', ControlActionSchema, { action: 'type', text: 'hello' }],
  ['ControlAction (key)', ControlActionSchema, { action: 'key', key: 'Tab' }],
  [
    'ControlAction (navigate)',
    ControlActionSchema,
    { action: 'navigate', url: 'https://example.com' }
  ],
  ['ControlAction (back)', ControlActionSchema, { action: 'back' }],
  ['ControlAction (forward)', ControlActionSchema, { action: 'forward' }],
  ['ControlAction (reload)', ControlActionSchema, { action: 'reload' }],
  [
    'ControlBase',
    ControlBaseSchema,
    { sessionId: 'sess-1', targetId: 'target-1', frameW: 390, frameH: 844 }
  ],
  [
    'ControlRequest',
    ControlRequestSchema,
    {
      sessionId: 'sess-1',
      targetId: 'target-1',
      frameW: 390,
      frameH: 844,
      action: 'key',
      key: 'Enter'
    }
  ],
  [
    'PairRequest',
    PairRequestSchema,
    { code: 'ABC123', deviceName: 'My phone' }
  ],
  [
    'PushSubscriptionInput',
    PushSubscriptionInputSchema,
    {
      endpoint: 'https://push.example.com/sub',
      keys: { p256dh: 'p256dh-key', auth: 'auth-key' }
    }
  ],
  [
    'PushSubscribeRequest',
    PushSubscribeRequestSchema,
    {
      subscription: {
        endpoint: 'https://push.example.com/sub',
        keys: { p256dh: 'p256dh-key', auth: 'auth-key' }
      }
    }
  ],
  [
    'PushUnsubscribeRequest',
    PushUnsubscribeRequestSchema,
    { endpoint: 'https://push.example.com/sub' }
  ]
];

describe('shared schemas', () => {
  it.each(validSamples)('accepts a valid %s', (_name, schema, sample) => {
    const result = schema.safeParse(sample);
    expect(result.success).toBe(true);
  });
});

describe('shared schema rejections', () => {
  it('rejects an unknown SessionStatus', () => {
    expect(SessionStatusSchema.safeParse('bogus').success).toBe(false);
  });

  it('rejects SuspensionRequest resolve without response', () => {
    expect(
      SuspensionRequestSchema.safeParse({ action: 'resolve', toolCallId: 'tc-1' }).success
    ).toBe(false);
  });

  it('rejects SuspensionRequest reject without error', () => {
    expect(
      SuspensionRequestSchema.safeParse({
        action: 'reject',
        toolCallId: 'tc-1',
        response: { kind: 'approval', approved: true }
      }).success
    ).toBe(false);
  });

  it("rejects ControlRequest with key 'F5'", () => {
    const result = ControlRequestSchema.safeParse({
      sessionId: 'sess-1',
      targetId: 'target-1',
      frameW: 390,
      frameH: 844,
      action: 'key',
      key: 'F5'
    });
    expect(result.success).toBe(false);
  });

  it('rejects type action text of 2001 chars', () => {
    const result = ControlActionSchema.safeParse({ action: 'type', text: 'a'.repeat(2001) });
    expect(result.success).toBe(false);
  });

  it('rejects frameW 0', () => {
    const result = ControlBaseSchema.safeParse({
      sessionId: 'sess-1',
      targetId: 'target-1',
      frameW: 0,
      frameH: 844
    });
    expect(result.success).toBe(false);
    const request = ControlRequestSchema.safeParse({
      sessionId: 'sess-1',
      targetId: 'target-1',
      frameW: 0,
      frameH: 844,
      action: 'reload'
    });
    expect(request.success).toBe(false);
  });

  it('rejects NewSessionRequest with whitespace-only prompt', () => {
    const result = NewSessionRequestSchema.safeParse({ prompt: '   ', permissionMode: 'guard' });
    expect(result.success).toBe(false);
  });

  it("rejects ChatEvent {type:'nope'}", () => {
    expect(ChatEventSchema.safeParse({ type: 'nope' }).success).toBe(false);
  });

  it('rejects MessagePart missing text', () => {
    expect(MessagePartSchema.safeParse({ type: 'text' }).success).toBe(false);
  });
});
