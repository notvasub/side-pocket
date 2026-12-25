import type {
  ChatEvent,
  MessagePart,
  TranscriptMessage,
  TurnMessagesPage,
  TurnSummary,
  TurnsPage
} from '../../shared/types.js';

/**
 * Pure, never-throwing mappers from Aside daemon transcript/message shapes and
 * v1 agent-chat events to the shared bridge types.
 */

export type TurnsPageWithRevision = TurnsPage & { transcriptRevision: number };
export type TurnMessagesPageWithMeta = TurnMessagesPage & {
  revision: number;
  bodyVersion: number;
};

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Normalise a daemon timestamp (seconds or milliseconds) to milliseconds. */
function toMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.abs(value) < 1e12 ? Math.round(value * 1000) : value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return Math.abs(parsed) < 1e12 ? Math.round(parsed * 1000) : parsed;
    }
  }
  return null;
}

function safeStringify(value: unknown): string {
  try {
    const out = JSON.stringify(value ?? {});
    return typeof out === 'string' ? out : '{}';
  } catch {
    return '{}';
  }
}

/** Extract plain text from a string / parts array / tool result wrapper. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const pieces: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part.length > 0) pieces.push(part);
      continue;
    }
    if (!isRecord(part)) continue;
    if ((part.type === undefined || part.type === 'text') && typeof part.text === 'string') {
      if (part.text.length > 0) pieces.push(part.text);
    }
  }
  return pieces.join('\n');
}

/** Extract text from a tool execution partialResult/result ({content} or parts/string). */
function resultText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return contentText(value);
  if (!isRecord(value)) return '';
  if ('content' in value) {
    const inner = value.content;
    if (typeof inner === 'string') return inner;
    if (Array.isArray(inner)) return contentText(inner);
  }
  if (typeof value.text === 'string') return value.text;
  return '';
}

function mapRole(role: string): TranscriptMessage['role'] {
  switch (role) {
    case 'user':
      return 'user';
    case 'assistant':
      return 'assistant';
    case 'toolResult':
      return 'tool';
    case 'system':
    case 'system-message':
      return 'system';
    default:
      return 'other';
  }
}

function mapPart(part: unknown): MessagePart {
  if (!isRecord(part)) return { type: 'other', label: String(part) };
  const type = part.type;
  if (type === 'text') {
    return {
      type: 'text',
      text: typeof part.text === 'string' ? part.text : String(part.text ?? '')
    };
  }
  if (type === 'thinking') {
    const text =
      typeof part.thinking === 'string'
        ? part.thinking
        : typeof part.text === 'string'
          ? part.text
          : '';
    return { type: 'thinking', text };
  }
  if (type === 'toolCall') {
    return {
      type: 'toolCall',
      toolCallId: typeof part.id === 'string' ? part.id : String(part.id ?? ''),
      name: typeof part.name === 'string' ? part.name : String(part.name ?? ''),
      argsPreview: safeStringify(part.arguments ?? {}).slice(0, 500)
    };
  }
  if (type === 'image') {
    // Never copy base64 `data`; only keep a reference/mime type.
    return {
      type: 'image',
      ref: String(part.ref ?? part.url ?? 'inline'),
      mimeType: typeof part.mimeType === 'string' ? part.mimeType : null
    };
  }
  return { type: 'other', label: String(type) };
}

/**
 * Map one agent message {role, content, ...} to a TranscriptMessage, or null
 * when the input is not a usable message object.
 */
export function mapMessage(raw: unknown): TranscriptMessage | null {
  try {
    if (!isRecord(raw)) return null;
    const rawRole = raw.role;
    if (typeof rawRole !== 'string' || rawRole.length === 0) return null;
    const role = mapRole(rawRole);

    let parts: MessagePart[];
    if (rawRole === 'toolResult') {
      parts = [
        {
          type: 'toolResult',
          toolCallId:
            typeof raw.toolCallId === 'string' ? raw.toolCallId : String(raw.toolCallId ?? ''),
          isError: Boolean(raw.isError),
          textPreview: contentText(raw.content).slice(0, 2000)
        }
      ];
    } else if (typeof raw.content === 'string') {
      parts = [{ type: 'text', text: raw.content }];
    } else if (Array.isArray(raw.content)) {
      parts = raw.content.map(mapPart);
    } else {
      parts = [];
    }

    const timestamp = raw.timestamp;
    const id =
      typeof raw.id === 'string' && raw.id.length > 0
        ? raw.id
        : `${role}-${timestamp === undefined || timestamp === null ? 'unknown' : String(timestamp)}`;

    return { id, role, at: toMs(timestamp), parts };
  } catch {
    return null;
  }
}

function firstMessageText(list: unknown): string | null {
  const items = Array.isArray(list) ? list : isRecord(list) ? [list] : [];
  const first = items[0];
  if (!isRecord(first)) return null;
  const text = contentText(first.content);
  return text.length > 0 ? text : null;
}

function mapTurn(turn: JsonRecord, revision: number): TurnSummary | null {
  if (typeof turn.id !== 'string') return null;
  const rawPreview = firstMessageText(turn.finalMessage) ?? firstMessageText(turn.input);
  const preview = rawPreview === null ? null : rawPreview.slice(0, 200);
  return {
    id: turn.id,
    revision: Math.trunc(revision),
    startedAt: toMs(turn.startedAt),
    endedAt: toMs(turn.finishedAt ?? turn.endedAt),
    status: turn.status === undefined || turn.status === null ? 'unknown' : String(turn.status),
    preview
  };
}

/** Map a `sessions.turns.list` result to a TurnsPage. */
export function mapTurnsPage(raw: unknown): TurnsPageWithRevision {
  try {
    if (!isRecord(raw)) return { transcriptRevision: 0, turns: [], nextCursor: null };
    const transcriptRevision = Math.trunc(numberOr(raw.transcriptRevision, 0));
    const turns: TurnSummary[] = [];
    if (Array.isArray(raw.turns)) {
      for (const item of raw.turns) {
        if (!isRecord(item)) continue;
        const mapped = mapTurn(item, transcriptRevision);
        if (mapped) turns.push(mapped);
      }
    }
    return {
      transcriptRevision,
      turns,
      nextCursor: numberOrNull(raw.nextCursor)
    };
  } catch {
    return { transcriptRevision: 0, turns: [], nextCursor: null };
  }
}

/** Map a `sessions.turns.messages` result to a TurnMessagesPage. */
export function mapTurnMessagesPage(raw: unknown): TurnMessagesPageWithMeta {
  try {
    if (!isRecord(raw)) {
      return { messages: [], revision: 0, bodyVersion: 0, nextCursor: null };
    }
    const messages: TranscriptMessage[] = [];
    if (Array.isArray(raw.messages)) {
      for (const item of raw.messages) {
        if (isRecord(item) && item.role === 'turn-lifecycle') continue;
        const mapped = mapMessage(item);
        if (mapped) messages.push(mapped);
      }
    }
    return {
      messages,
      revision: numberOr(raw.revision, 0),
      bodyVersion: numberOr(raw.bodyVersion, 0),
      nextCursor: numberOrNull(raw.nextCursor)
    };
  } catch {
    return { messages: [], revision: 0, bodyVersion: 0, nextCursor: null };
  }
}

/** Map an inner v1 agent-chat event to a ChatEvent, or null when not represented. */
export function mapChatEvent(event: unknown): ChatEvent | null {
  try {
    if (!isRecord(event)) return null;
    const type = event.type;
    if (typeof type !== 'string') return null;

    switch (type) {
      case 'agent_start':
        return { type: 'run.start' };
      case 'agent_end':
        return { type: 'run.end' };
      case 'agent_error':
        return {
          type: 'run.error',
          message: typeof event.errorMessage === 'string' ? event.errorMessage : 'Agent error'
        };
      case 'message_update': {
        const inner = event.assistantMessageEvent;
        if (!isRecord(inner)) return null;
        const contentIndex =
          typeof inner.contentIndex === 'number' &&
          Number.isFinite(inner.contentIndex) &&
          inner.contentIndex >= 0
            ? Math.trunc(inner.contentIndex)
            : 0;
        const delta =
          typeof inner.delta === 'string'
            ? inner.delta
            : inner.delta === undefined || inner.delta === null
              ? ''
              : String(inner.delta);
        if (inner.type === 'text_delta') return { type: 'text.delta', contentIndex, delta };
        if (inner.type === 'thinking_delta') return { type: 'thinking.delta', contentIndex, delta };
        return null;
      }
      case 'message_start':
        return null;
      case 'message_end': {
        const message = mapMessage(event.message);
        return message ? { type: 'message.end', message } : null;
      }
      case 'tool_execution_start':
        return {
          type: 'tool.start',
          toolCallId: String(event.toolCallId ?? ''),
          name: String(event.toolName ?? ''),
          argsPreview: safeStringify(event.args ?? event.arguments ?? {}).slice(0, 500)
        };
      case 'tool_execution_update':
        return {
          type: 'tool.update',
          toolCallId: String(event.toolCallId ?? ''),
          textPreview: resultText(event.partialResult).slice(0, 2000)
        };
      case 'tool_execution_end':
        return {
          type: 'tool.end',
          toolCallId: String(event.toolCallId ?? ''),
          isError: Boolean(event.isError),
          textPreview: resultText(event.result).slice(0, 2000)
        };
      case 'auto_compaction_start':
        return { type: 'compaction', phase: 'start' };
      case 'auto_compaction_end':
        return { type: 'compaction', phase: 'end' };
      case 'auto_retry_start':
        return { type: 'retry', phase: 'start' };
      case 'auto_retry_end':
        return { type: 'retry', phase: 'end' };
      default:
        return { type: 'other', rawType: type };
    }
  } catch {
    return null;
  }
}
