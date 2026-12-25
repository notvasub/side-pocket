import { z } from 'zod';
import { ChatEventSchema, SessionStatusSchema, SessionSummarySchema } from './types.js';

/** Live WebSocket message unions for the phone <-> bridge channel. */

const IdSchema = z.string().min(1).max(256);
const TopicSchema = z.enum(['sessions', 'session']);

// --- Client -> server -----------------------------------------------------

export const ClientMessageSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('sub'),
    topic: TopicSchema,
    id: IdSchema.optional()
  }),
  z.object({
    t: z.literal('unsub'),
    topic: TopicSchema,
    id: IdSchema.optional()
  }),
  z.object({
    t: z.literal('viewing'),
    id: IdSchema.nullable()
  }),
  z.object({
    t: z.literal('resync'),
    id: IdSchema.optional()
  })
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

// --- Server -> client -----------------------------------------------------

export const ServerMessageSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('hello'), serverVersion: z.string() }),
  z.object({ t: z.literal('session.upsert'), session: SessionSummarySchema }),
  z.object({ t: z.literal('session.removed'), id: z.string() }),
  z.object({
    t: z.literal('session.status'),
    id: z.string(),
    from: SessionStatusSchema,
    to: SessionStatusSchema
  }),
  z.object({
    t: z.literal('chat'),
    id: z.string(),
    runId: z.string(),
    seq: z.number().int().min(0),
    ev: ChatEventSchema
  }),
  z.object({
    t: z.literal('resync.needed'),
    id: z.string(),
    reason: z.enum(['backpressure', 'upstream', 'client'])
  }),
  z.object({ t: z.literal('tabs.changed'), id: z.string() }),
  z.object({
    t: z.literal('grab.changed'),
    id: z.string(),
    targetId: z.string(),
    heldByThisDevice: z.boolean()
  }),
  z.object({ t: z.literal('error'), code: z.string(), message: z.string() })
]);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;

// --- Parsing / encoding ---------------------------------------------------

function maybeParseJson(input: unknown): { ok: true; value: unknown } | { ok: false } {
  if (typeof input !== 'string') return { ok: true, value: input };
  try {
    return { ok: true, value: JSON.parse(input) as unknown };
  } catch {
    return { ok: false };
  }
}

export function parseClientMessage(input: unknown): ClientMessage | null {
  const json = maybeParseJson(input);
  if (!json.ok) return null;
  const result = ClientMessageSchema.safeParse(json.value);
  if (!result.success) return null;
  const msg = result.data;
  if ((msg.t === 'sub' || msg.t === 'unsub') && msg.topic === 'session' && msg.id === undefined) {
    return null;
  }
  return msg;
}

export function parseServerMessage(input: unknown): ServerMessage | null {
  const json = maybeParseJson(input);
  if (!json.ok) return null;
  const result = ServerMessageSchema.safeParse(json.value);
  return result.success ? result.data : null;
}

export function encodeMessage(msg: ClientMessage | ServerMessage): string {
  return JSON.stringify(msg);
}
