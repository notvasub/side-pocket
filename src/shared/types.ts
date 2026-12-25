import { z } from 'zod';

/** Shared request/response, transcript and event types for the bridge. */

const TextSchema = z.string().trim().min(1).max(100000);

// --- Sessions -------------------------------------------------------------

export const SessionStatusSchema = z.enum([
  'idle',
  'running',
  'suspended',
  'errored',
  'interrupted',
  'aborted',
  'unknown'
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const PermissionModeSchema = z.enum(['read-only', 'guard', 'full-access']);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const SessionSummarySchema = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  title: z.string(),
  status: SessionStatusSchema,
  modelLabel: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  unread: z.boolean(),
  subagentCount: z.number().int().min(0),
  archived: z.boolean()
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const QueuedMessageSchema = z.object({
  timestamp: z.number(),
  text: z.string()
});
export type QueuedMessage = z.infer<typeof QueuedMessageSchema>;

export const SuspensionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('approval'),
    toolCallId: z.string(),
    suspensionId: z.string().optional(),
    requestId: z.string().optional(),
    title: z.string(),
    detail: z.string().nullable()
  }),
  z.object({
    kind: z.literal('question'),
    toolCallId: z.string(),
    suspensionId: z.string().optional(),
    requestId: z.string().optional(),
    question: z.string(),
    options: z.array(z.object({ id: z.string(), label: z.string() })),
    multiSelect: z.boolean(),
    allowFreeText: z.boolean()
  }),
  z.object({
    kind: z.literal('other'),
    toolCallId: z.string(),
    suspensionId: z.string().optional(),
    requestId: z.string().optional(),
    summary: z.string()
  })
]);
export type Suspension = z.infer<typeof SuspensionSchema>;

export const SubagentSummarySchema = z.object({
  id: z.string(),
  parentId: z.string(),
  description: z.string(),
  modelLabel: z.string().nullable(),
  status: SessionStatusSchema,
  isRunning: z.boolean(),
  isBackground: z.boolean(),
  updatedAt: z.number().nullable()
});
export type SubagentSummary = z.infer<typeof SubagentSummarySchema>;

export const BrowserBindingSchema = z.object({
  profileId: z.string(),
  incognito: z.boolean(),
  activeTargetId: z.string().nullable()
});
export type BrowserBinding = z.infer<typeof BrowserBindingSchema>;

export const SessionDetailSchema = SessionSummarySchema.extend({
  permissionMode: PermissionModeSchema.nullable(),
  modelKey: z.string().optional(),
  queued: z.array(QueuedMessageSchema),
  steering: z.array(QueuedMessageSchema),
  suspension: SuspensionSchema.nullable(),
  subagents: z.array(SubagentSummarySchema),
  browser: BrowserBindingSchema.nullable()
});
export type SessionDetail = z.infer<typeof SessionDetailSchema>;

// --- Session artifacts ----------------------------------------------------

export interface SessionArtifact {
  id: string;
  name: string;
  kind: 'markdown' | 'text' | 'pdf';
  size: number;
}

export interface SessionArtifactPreview extends SessionArtifact {
  kind: 'markdown' | 'text';
  text: string;
}

// --- Browser tabs ---------------------------------------------------------

export const TabSummarySchema = z.object({
  targetId: z.string(),
  sessionId: z.string(),
  url: z.string(),
  title: z.string().nullable(),
  ownership: z.string(),
  isActive: z.boolean()
});
export type TabSummary = z.infer<typeof TabSummarySchema>;

// --- Turns and transcript -------------------------------------------------

export const TurnSummarySchema = z.object({
  id: z.string(),
  revision: z.number().int(),
  startedAt: z.number().nullable(),
  endedAt: z.number().nullable(),
  status: z.string(),
  preview: z.string().nullable()
});
export type TurnSummary = z.infer<typeof TurnSummarySchema>;

export const TurnsPageSchema = z.object({
  turns: z.array(TurnSummarySchema),
  nextCursor: z.number().nullable()
});
export type TurnsPage = z.infer<typeof TurnsPageSchema>;

export const MessagePartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('thinking'), text: z.string() }),
  z.object({
    type: z.literal('toolCall'),
    toolCallId: z.string(),
    name: z.string(),
    argsPreview: z.string()
  }),
  z.object({
    type: z.literal('toolResult'),
    toolCallId: z.string(),
    isError: z.boolean(),
    textPreview: z.string()
  }),
  z.object({
    type: z.literal('image'),
    ref: z.string(),
    mimeType: z.string().nullable()
  }),
  z.object({ type: z.literal('other'), label: z.string() })
]);
export type MessagePart = z.infer<typeof MessagePartSchema>;

export const TranscriptMessageSchema = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant', 'tool', 'system', 'other']),
  at: z.number().nullable(),
  parts: z.array(MessagePartSchema)
});
export type TranscriptMessage = z.infer<typeof TranscriptMessageSchema>;

export const TurnMessagesPageSchema = z.object({
  messages: z.array(TranscriptMessageSchema),
  nextCursor: z.number().nullable()
});
export type TurnMessagesPage = z.infer<typeof TurnMessagesPageSchema>;

// --- Chat events ----------------------------------------------------------

export const ChatEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('run.start') }),
  z.object({ type: z.literal('run.end') }),
  z.object({ type: z.literal('run.error'), message: z.string() }),
  z.object({
    type: z.literal('text.delta'),
    contentIndex: z.number().int().min(0),
    delta: z.string()
  }),
  z.object({
    type: z.literal('thinking.delta'),
    contentIndex: z.number().int().min(0),
    delta: z.string()
  }),
  z.object({
    type: z.literal('tool.start'),
    toolCallId: z.string(),
    name: z.string(),
    argsPreview: z.string()
  }),
  z.object({
    type: z.literal('tool.update'),
    toolCallId: z.string(),
    textPreview: z.string()
  }),
  z.object({
    type: z.literal('tool.end'),
    toolCallId: z.string(),
    isError: z.boolean(),
    textPreview: z.string()
  }),
  z.object({ type: z.literal('message.end'), message: TranscriptMessageSchema }),
  z.object({
    type: z.literal('compaction'),
    phase: z.enum(['start', 'end'])
  }),
  z.object({
    type: z.literal('retry'),
    phase: z.enum(['start', 'end'])
  }),
  z.object({ type: z.literal('other'), rawType: z.string() })
]);
export type ChatEvent = z.infer<typeof ChatEventSchema>;

// --- Options / device -----------------------------------------------------

export const ModelOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  efforts: z.array(z.string()),
  isDefault: z.boolean()
});
export type ModelOption = z.infer<typeof ModelOptionSchema>;

export const SessionModelSelectionSchema = z.strictObject({
  id: z.string().min(1).max(200),
  effort: z.string().min(1).max(50),
  speed: z.enum(['standard', 'fast'])
});
export type SessionModelSelection = z.infer<typeof SessionModelSelectionSchema>;

export const SessionModelOptionsSchema = z.object({
  current: SessionModelSelectionSchema.nullable(),
  models: z.array(ModelOptionSchema),
  blockedReason: z.string().nullable()
});
export type SessionModelOptions = z.infer<typeof SessionModelOptionsSchema>;

export const ChangeSessionModelRequestSchema = z.strictObject({
  modelId: z.string().min(1).max(200),
  effort: z.string().min(1).max(50),
  expected: SessionModelSelectionSchema
});
export type ChangeSessionModelRequest = z.infer<typeof ChangeSessionModelRequestSchema>;

export const ProfileOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  connected: z.boolean()
});
export type ProfileOption = z.infer<typeof ProfileOptionSchema>;

export const ProjectOptionSchema = z.object({
  id: z.string(),
  name: z.string()
});
export type ProjectOption = z.infer<typeof ProjectOptionSchema>;

export const OptionsResponseSchema = z.object({
  models: z.array(ModelOptionSchema),
  profiles: z.array(ProfileOptionSchema),
  projects: z.array(ProjectOptionSchema),
  defaults: z.object({
    modelId: z.string().nullable(),
    effort: z.string().nullable(),
    permissionMode: PermissionModeSchema,
    profileId: z.string().nullable()
  })
});
export type OptionsResponse = z.infer<typeof OptionsResponseSchema>;

export const MeResponseSchema = z.object({
  device: z.object({ id: z.string(), name: z.string() }),
  serverVersion: z.string()
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

export const ApiErrorBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string() })
});
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

// --- Requests -------------------------------------------------------------

export const NewSessionRequestSchema = z.object({
  prompt: TextSchema,
  modelId: z.string().min(1).max(200).optional(),
  effort: z.string().min(1).max(50).optional(),
  permissionMode: PermissionModeSchema,
  profileId: z.string().min(1).max(200).optional(),
  incognito: z.boolean().optional(),
  projectId: z.string().min(1).max(200).optional()
});
export type NewSessionRequest = z.infer<typeof NewSessionRequestSchema>;

export const PromptRequestSchema = z.object({
  prompt: TextSchema
});
export type PromptRequest = z.infer<typeof PromptRequestSchema>;

export const QueuedMessageRefSchema = z.object({
  timestamp: z.number().finite()
});
export type QueuedMessageRef = z.infer<typeof QueuedMessageRefSchema>;

export const QueueRemoveRequestSchema = z.object({
  message: QueuedMessageRefSchema
});
export type QueueRemoveRequest = z.infer<typeof QueueRemoveRequestSchema>;

export const QueueUpdateRequestSchema = z.object({
  message: QueuedMessageRefSchema,
  text: TextSchema
});
export type QueueUpdateRequest = z.infer<typeof QueueUpdateRequestSchema>;

export const SuspensionAnswerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('approval'),
    approved: z.boolean(),
    note: z.string().max(2000).optional()
  }),
  z.object({
    kind: z.literal('question'),
    optionIds: z.array(z.string()).max(20).optional(),
    text: z.string().max(10000).optional()
  })
]);
export type SuspensionAnswer = z.infer<typeof SuspensionAnswerSchema>;

export const SuspensionRequestSchema = z
  .object({
    action: z.enum(['resolve', 'reject']),
    toolCallId: z.string().min(1),
    suspensionId: z.string().optional(),
    requestId: z.string().optional(),
    response: SuspensionAnswerSchema.optional(),
    error: z.string().min(1).max(2000).optional()
  })
  .refine(
    (v) => (v.action === 'resolve' ? v.response !== undefined : typeof v.error === 'string'),
    { message: 'resolve needs response; reject needs error' }
  );
export type SuspensionRequest = z.infer<typeof SuspensionRequestSchema>;

export const GrabRequestSchema = z.object({
  action: z.enum(['grab', 'release']),
  targetId: z.string().min(1).max(256)
});
export type GrabRequest = z.infer<typeof GrabRequestSchema>;

// --- Browser control ------------------------------------------------------

export const CONTROL_KEYS = [
  'Enter',
  'Tab',
  'Backspace',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown'
] as const;

export const ControlKeySchema = z.enum(CONTROL_KEYS);
export type ControlKey = z.infer<typeof ControlKeySchema>;

export const ControlActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('click'),
    x: z.number().min(0),
    y: z.number().min(0)
  }),
  z.object({
    action: z.literal('scroll'),
    x: z.number().min(0),
    y: z.number().min(0),
    dx: z.number().finite(),
    dy: z.number().finite()
  }),
  z.object({ action: z.literal('type'), text: z.string().min(1).max(2000) }),
  z.object({ action: z.literal('key'), key: ControlKeySchema }),
  z.object({ action: z.literal('navigate'), url: z.string().min(1).max(2048) }),
  z.object({ action: z.literal('back') }),
  z.object({ action: z.literal('forward') }),
  z.object({ action: z.literal('reload') })
]);
export type ControlAction = z.infer<typeof ControlActionSchema>;

export const ControlBaseSchema = z.object({
  sessionId: z.string().min(1).max(256),
  targetId: z.string().min(1).max(256),
  frameW: z.number().int().positive(),
  frameH: z.number().int().positive()
});
export type ControlBase = z.infer<typeof ControlBaseSchema>;

export const ControlRequestSchema = z.intersection(ControlBaseSchema, ControlActionSchema);
export type ControlRequest = z.infer<typeof ControlRequestSchema>;

// --- Pairing and push -----------------------------------------------------

export const PairRequestSchema = z.object({
  code: z.string().trim().min(1).max(16),
  deviceName: z.string().trim().min(1).max(60)
});
export type PairRequest = z.infer<typeof PairRequestSchema>;

export const PushSubscriptionInputSchema = z.object({
  endpoint: z.string().min(1).max(2048),
  keys: z.object({
    p256dh: z.string().min(1).max(512),
    auth: z.string().min(1).max(512)
  })
});
export type PushSubscriptionInput = z.infer<typeof PushSubscriptionInputSchema>;

export const PushSubscribeRequestSchema = z.object({
  subscription: PushSubscriptionInputSchema
});
export type PushSubscribeRequest = z.infer<typeof PushSubscribeRequestSchema>;

export const PushUnsubscribeRequestSchema = z.object({
  endpoint: z.string().min(1).max(2048)
});
export type PushUnsubscribeRequest = z.infer<typeof PushUnsubscribeRequestSchema>;
