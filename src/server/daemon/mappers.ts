import {
  PermissionModeSchema,
  type ModelOption,
  type OptionsResponse,
  type PermissionMode,
  type ProfileOption,
  type ProjectOption,
  type QueuedMessage,
  type SessionDetail,
  type SessionStatus,
  type SessionSummary,
  type SubagentSummary,
  type Suspension,
  type SuspensionRequest,
  type TabSummary
} from '../../shared/types.js';
import { BadRequestError } from '../errors.js';
import { readSessionModel } from './sessionModel.js';

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePermissionMode(value: unknown): PermissionMode | null {
  const result = PermissionModeSchema.safeParse(value);
  return result.success ? result.data : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const DAEMON_STATUSES: ReadonlySet<string> = new Set([
  'idle',
  'running',
  'suspended',
  'errored',
  'interrupted',
  'aborted'
]);

export function mapStatus(raw: unknown): SessionStatus {
  if (typeof raw === 'string' && DAEMON_STATUSES.has(raw)) {
    return raw as SessionStatus;
  }
  return 'unknown';
}

export function toEpochMs(raw: unknown): number | null {
  try {
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) return null;
      return raw < 1e12 ? raw * 1000 : raw;
    }
    if (typeof raw === 'string') {
      const ms = Date.parse(raw);
      return Number.isFinite(ms) ? ms : null;
    }
    return null;
  } catch {
    return null;
  }
}

export function extractText(content: unknown): string {
  try {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      let out = '';
      for (const item of content) {
        if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') {
          out += item.text;
        }
      }
      return out;
    }
    return '';
  } catch {
    return '';
  }
}

function modelLabelOf(raw: Rec): string | null {
  const model = raw.model;
  if (isRecord(model) && typeof model.modelId === 'string') return model.modelId;
  return null;
}

export function mapSessionSummary(raw: unknown): SessionSummary | null {
  try {
    if (!isRecord(raw)) return null;
    if (typeof raw.id !== 'string' || raw.id.length === 0) return null;
    const title = typeof raw.title === 'string' && raw.title.length > 0 ? raw.title : 'Untitled';
    const toolState = isRecord(raw.toolState) ? raw.toolState : null;
    const subagent = toolState && isRecord(toolState.subagent) ? toolState.subagent : null;
    const subagentCount = subagent && Array.isArray(subagent.subagents) ? subagent.subagents.length : 0;
    return {
      id: raw.id,
      parentId: typeof raw.parentId === 'string' ? raw.parentId : null,
      title,
      status: mapStatus(raw.status),
      modelLabel: modelLabelOf(raw),
      createdAt: toEpochMs(raw.createdAt) ?? 0,
      updatedAt: toEpochMs(raw.updatedAt) ?? 0,
      unread: deriveUnread(raw),
      subagentCount,
      archived: Boolean(raw.archivedAt)
    };
  } catch {
    return null;
  }
}

export function mapPreviewItem(raw: unknown): SessionSummary | null {
  try {
    if (!isRecord(raw)) return null;
    return mapSessionSummary(raw);
  } catch {
    return null;
  }
}

export function mapPreviewItems(raw: unknown): SessionSummary[] {
  try {
    let rows: unknown[] = [];
    if (Array.isArray(raw)) {
      rows = raw;
    } else if (isRecord(raw)) {
      if (Array.isArray(raw.items)) rows = raw.items;
      else if (Array.isArray(raw.sessions)) rows = raw.sessions;
      else if (Array.isArray(raw.previewItems)) rows = raw.previewItems;
    }
    const out: SessionSummary[] = [];
    for (const row of rows) {
      const summary = mapSessionSummary(row);
      if (summary) out.push(summary);
    }
    return out;
  } catch {
    return [];
  }
}

export function mapQueuedMessages(raw: unknown): QueuedMessage[] {
  try {
    let rows: unknown[] = [];
    if (Array.isArray(raw)) rows = raw;
    else if (isRecord(raw) && Array.isArray(raw.queuedMessages)) rows = raw.queuedMessages;
    const out: QueuedMessage[] = [];
    for (const item of rows) {
      if (!isRecord(item)) continue;
      if (typeof item.timestamp !== 'number' || !Number.isFinite(item.timestamp)) continue;
      out.push({ timestamp: item.timestamp, text: extractText(item.content) });
    }
    return out;
  } catch {
    return [];
  }
}

export function findRawQueuedMessage(rawSession: unknown, timestamp: number): unknown | null {
  try {
    if (!isRecord(rawSession)) return null;
    const rows = rawSession.queuedMessages;
    if (!Array.isArray(rows)) return null;
    for (const item of rows) {
      if (isRecord(item) && item.timestamp === timestamp) return item;
    }
    return null;
  } catch {
    return null;
  }
}

function otherSummary(raw: Rec): string {
  const request = isRecord(raw.request) ? raw.request : null;
  if (request && typeof request.title === 'string') return request.title;
  if (request && typeof request.message === 'string') return request.message;
  if (typeof raw.kind === 'string') return raw.kind;
  return 'other';
}

function approvalDetail(scope: unknown): string | null {
  if (!isRecord(scope)) return null;
  switch (scope.type) {
    case 'file': {
      const mode = typeof scope.mode === 'string' ? scope.mode : 'write';
      const path = typeof scope.path === 'string' ? scope.path : '';
      return `${scope.removes ? 'remove' : mode}: ${path}`;
    }
    case 'tool':
      return `Tool: ${typeof scope.tool === 'string' ? scope.tool : ''}`;
    case 'browser': {
      const action = typeof scope.action === 'string' ? scope.action : '';
      const url = typeof scope.url === 'string' && scope.url.length > 0 ? ` ${scope.url}` : '';
      return `Browser: ${action}${url}`;
    }
    case 'network':
      return `Network: ${typeof scope.url === 'string' ? scope.url : ''}`;
    case 'computer': {
      let app = 'app';
      if (isRecord(scope.app) && scope.app.name !== undefined && scope.app.name !== null) {
        app = String(scope.app.name);
      } else if (typeof scope.app === 'string' && scope.app.length > 0) {
        app = scope.app;
      }
      return `Computer: ${app}`;
    }
    default:
      return null;
  }
}

/**
 * Preview items carry `unread`; wire sessions (sessions.get, event-bus) do not, so derive it from
 * readAt vs updatedAt there (a session updated after it was last read is unread).
 */
function deriveUnread(raw: Record<string, unknown>): boolean {
  if (typeof raw.unread === 'boolean') return raw.unread;
  const updated = toEpochMs(raw.updatedAt);
  if (updated === null) return false;
  const read = toEpochMs(raw.readAt);
  return read === null || read < updated;
}

export function mapSuspension(raw: unknown): Suspension | null {
  try {
    if (!isRecord(raw)) return null;
    if (raw.response !== undefined && raw.response !== null) return null;
    if (raw.error !== undefined && raw.error !== null) return null;
    if (typeof raw.toolCallId !== 'string' || raw.toolCallId.length === 0) return null;
    const toolCallId = raw.toolCallId;
    const suspensionId = typeof raw.id === 'string' ? raw.id : undefined;
    const requestId = typeof raw.requestId === 'string' ? raw.requestId : undefined;
    const opt = {
      ...(suspensionId !== undefined ? { suspensionId } : {}),
      ...(requestId !== undefined ? { requestId } : {})
    };

    if (raw.kind === 'approval') {
      const request = isRecord(raw.request) ? raw.request : null;
      const scope = request && isRecord(request.scope) ? request.scope : null;
      // Native computer access cannot be granted with the bridge's CLI credential (the daemon
      // only accepts deny); show it as 'other' so the phone offers dismiss and points to the Mac.
      if (scope && scope.type === 'computer') {
        return {
          kind: 'other',
          toolCallId,
          ...opt,
          summary: `${approvalDetail(scope) ?? 'Computer access'} needs approval on your Mac`
        };
      }
      return {
        kind: 'approval',
        toolCallId,
        ...opt,
        title: 'Allow this action?',
        detail: approvalDetail(request ? request.scope : null)
      };
    }

    if (raw.kind === 'ask-user-question') {
      const request = isRecord(raw.request) ? raw.request : null;
      const questions = request && Array.isArray(request.questions) ? request.questions : [];
      const q = isRecord(questions[0]) ? questions[0] : null;
      // The phone answers one question; a multi-question request would be resolved with a partial
      // answer, so route it to Aside on the Mac instead (shown as 'other' with dismiss only).
      if (questions.length > 1) {
        return {
          kind: 'other',
          toolCallId,
          ...opt,
          summary: `${questions.length} questions are waiting; answer them in Aside on your Mac`
        };
      }
      if (q) {
        const rawOptions = Array.isArray(q.options) ? q.options : [];
        const options = rawOptions.map((option, index) => ({
          id: String(index),
          label: isRecord(option) && typeof option.label === 'string' ? option.label : ''
        }));
        return {
          kind: 'question',
          toolCallId,
          ...opt,
          question: typeof q.question === 'string' ? q.question : '',
          options,
          multiSelect: q.multiple === true,
          allowFreeText: true
        };
      }
    }

    return {
      kind: 'other',
      toolCallId,
      ...opt,
      summary: otherSummary(raw)
    };
  } catch {
    return null;
  }
}

export function mapSessionDetail(raw: unknown): SessionDetail | null {
  try {
    if (!isRecord(raw)) return null;
    const summary = mapSessionSummary(raw);
    if (!summary) return null;

    const subagents: SubagentSummary[] = [];
    const toolState = isRecord(raw.toolState) ? raw.toolState : null;
    const subagentState = toolState && isRecord(toolState.subagent) ? toolState.subagent : null;
    const rawSubagents = subagentState && Array.isArray(subagentState.subagents) ? subagentState.subagents : [];
    for (const item of rawSubagents) {
      if (!isRecord(item)) continue;
      if (typeof item.sessionId !== 'string' || item.sessionId.length === 0) continue;
      const isRunning = item.isRunning === true;
      const model = isRecord(item.model) ? item.model : null;
      subagents.push({
        id: item.sessionId,
        parentId: summary.id,
        description: typeof item.description === 'string' ? item.description : '',
        modelLabel: model && typeof model.modelId === 'string' ? model.modelId : null,
        status: isRunning ? 'running' : 'idle',
        isRunning,
        isBackground: item.isBackground === true,
        updatedAt: null
      });
    }

    const binding = isRecord(raw.browserBinding) ? raw.browserBinding : null;
    const browser =
      binding && typeof binding.profileId === 'string'
        ? {
            profileId: binding.profileId,
            incognito:
              binding.browserMode === 'incognito' ||
              binding.incognito === true ||
              raw.incognito === true,
            activeTargetId:
              typeof raw.activeTabTargetId === 'string' ? raw.activeTabTargetId : null
          }
        : null;

    const modelKey = readSessionModel(raw)?.id;
    return {
      ...summary,
      ...(modelKey ? { modelKey } : {}),
      permissionMode: parsePermissionMode(raw.permissionMode),
      queued: mapQueuedMessages(raw.queuedMessages),
      steering: mapQueuedMessages(raw.steeringMessages),
      suspension: mapSuspension(raw.suspension),
      subagents,
      browser
    };
  } catch {
    return null;
  }
}

export function mapChildSession(raw: unknown): SubagentSummary | null {
  try {
    if (!isRecord(raw)) return null;
    if (typeof raw.id !== 'string' || raw.id.length === 0) return null;
    if (typeof raw.parentId !== 'string' || raw.parentId.length === 0) return null;
    const title = typeof raw.title === 'string' ? raw.title : '';
    const trigger = isRecord(raw.trigger) ? raw.trigger : null;
    let description = title;
    if (trigger && typeof trigger.label === 'string' && trigger.label.length > 0) {
      const label = trigger.label.startsWith('Subagent: ')
        ? trigger.label.slice('Subagent: '.length)
        : trigger.label;
      description = label.length > 0 ? label : title;
    }
    const status = mapStatus(raw.status);
    return {
      id: raw.id,
      parentId: raw.parentId,
      description,
      modelLabel: modelLabelOf(raw),
      status,
      isRunning: status === 'running',
      isBackground: false,
      updatedAt: toEpochMs(raw.updatedAt)
    };
  } catch {
    return null;
  }
}

export function mapTabs(raw: unknown, activeTargetId: string | null): TabSummary[] {
  try {
    let rows: unknown[] = [];
    if (Array.isArray(raw)) rows = raw;
    else if (isRecord(raw) && Array.isArray(raw.tabs)) rows = raw.tabs;
    const out: TabSummary[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      if (typeof row.targetId !== 'string' || row.targetId.length === 0) continue;
      const targetId = row.targetId;
      const data = isRecord(row.data) ? row.data : null;
      const title = data && typeof data.title === 'string' ? data.title : null;
      out.push({
        targetId,
        sessionId: typeof row.sessionId === 'string' ? row.sessionId : '',
        url: typeof row.url === 'string' ? row.url : '',
        title,
        ownership: String(row.ownership ?? 'unknown'),
        isActive: targetId === activeTargetId
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function tabRowIsOpen(raw: unknown): boolean {
  try {
    if (!isRecord(raw)) return false;
    return typeof raw.targetId === 'string' && raw.targetId.length > 0;
  } catch {
    return false;
  }
}

export function mapOptions(input: {
  models: unknown;
  profiles: unknown;
  projects: unknown;
  settings: unknown;
}): OptionsResponse {
  try {
    const settings = isRecord(input?.settings) ? input.settings : {};
    const defaultModel = isRecord(settings.defaultModel) ? settings.defaultModel : null;
    const defaultProvider =
      defaultModel && typeof defaultModel.provider === 'string' ? defaultModel.provider : null;
    const defaultModelId =
      defaultModel && typeof defaultModel.modelId === 'string' ? defaultModel.modelId : null;
    const defaultKey =
      defaultProvider !== null && defaultModelId !== null
        ? `${defaultProvider}/${defaultModelId}`
        : null;
    const effort =
      defaultModel && typeof defaultModel.thinkingLevel === 'string'
        ? defaultModel.thinkingLevel
        : null;

    const models: ModelOption[] = [];
    for (const row of asArray(input?.models)) {
      if (!isRecord(row) || typeof row.id !== 'string' || row.id.length === 0) continue;
      const provider = typeof row.provider === 'string' ? row.provider : '';
      const name = typeof row.name === 'string' && row.name.length > 0 ? row.name : row.id;
      const efforts = asArray(row.availableThinkingLevels).filter(
        (level): level is string => typeof level === 'string'
      );
      const isDefault =
        defaultProvider !== null &&
        defaultModelId !== null &&
        row.provider === defaultProvider &&
        row.id === defaultModelId;
      models.push({
        id: `${provider}/${row.id}`,
        label: `${name} · ${provider}`,
        efforts,
        isDefault
      });
    }

    const profiles: ProfileOption[] = [];
    for (const row of asArray(input?.profiles)) {
      if (!isRecord(row) || typeof row.profileId !== 'string' || row.profileId.length === 0) {
        continue;
      }
      profiles.push({
        id: row.profileId,
        label: typeof row.label === 'string' ? row.label : '',
        connected: row.connected === true
      });
    }
    const connectedProfile = profiles.find((p) => p.connected);
    const profileId = connectedProfile
      ? connectedProfile.id
      : profiles.length > 0
        ? profiles[0].id
        : null;

    const projects: ProjectOption[] = [];
    for (const row of asArray(input?.projects)) {
      if (!isRecord(row) || row.id === undefined || row.id === null) continue;
      const id = String(row.id);
      const nameSource = row.name ?? row.title ?? row.id;
      projects.push({ id, name: String(nameSource) });
    }

    return {
      models,
      profiles,
      projects,
      defaults: {
        modelId: defaultKey,
        effort,
        permissionMode: parsePermissionMode(settings.defaultPermissionMode) ?? 'guard',
        profileId
      }
    };
  } catch {
    return {
      models: [],
      profiles: [],
      projects: [],
      defaults: { modelId: null, effort: null, permissionMode: 'guard', profileId: null }
    };
  }
}

export function toDaemonModelSelection(modelId: string, effort?: string): unknown {
  const slash = typeof modelId === 'string' ? modelId.indexOf('/') : -1;
  if (slash <= 0 || slash === modelId.length - 1) {
    throw new BadRequestError('Unknown model id');
  }
  return {
    provider: modelId.slice(0, slash),
    modelId: modelId.slice(slash + 1),
    thinkingLevel: effort ?? 'medium',
    speed: 'standard'
  };
}

export function toDaemonSuspensionInput(
  req: SuspensionRequest,
  rawSession: unknown
): { toolCallId: string; suspensionId?: string; requestId?: string; response?: unknown; error?: string } {
  if (!isRecord(rawSession) || !isRecord(rawSession.suspension)) {
    throw new BadRequestError('No active suspension');
  }
  const suspension = rawSession.suspension;
  if (typeof suspension.toolCallId !== 'string' || suspension.toolCallId.length === 0) {
    throw new BadRequestError('Invalid suspension');
  }
  if (req.toolCallId !== suspension.toolCallId) {
    throw new BadRequestError('Suspension tool call does not match');
  }
  const suspensionId = typeof suspension.id === 'string' ? suspension.id : undefined;
  if (req.suspensionId !== undefined && req.suspensionId !== suspensionId) {
    throw new BadRequestError('Suspension id does not match');
  }
  const requestId = typeof suspension.requestId === 'string' ? suspension.requestId : undefined;

  const base: { toolCallId: string; suspensionId?: string; requestId?: string } = {
    toolCallId: suspension.toolCallId
  };
  if (suspensionId !== undefined) base.suspensionId = suspensionId;
  if (requestId !== undefined) base.requestId = requestId;

  if (req.action === 'reject') {
    return { ...base, error: req.error ?? 'Dismissed from aside-pocket' };
  }

  const answer = req.response;
  if (!answer) throw new BadRequestError('Missing suspension response');

  const kind = typeof suspension.kind === 'string' ? suspension.kind : '';
  if (answer.kind === 'approval') {
    if (kind !== 'approval') throw new BadRequestError('Suspension answer does not match');
    const scope =
      isRecord(suspension.request) && isRecord(suspension.request.scope) ? suspension.request.scope : null;
    // Computer access can only be approved on the Mac; from the phone it may only be denied (or dismissed).
    if (answer.approved && scope && scope.type === 'computer') {
      throw new BadRequestError('Approve computer access on your Mac');
    }
    return {
      ...base,
      response: { verdict: answer.approved ? 'allow' : 'deny', always: false }
    };
  }

  if (answer.kind === 'question') {
    if (kind !== 'ask-user-question') throw new BadRequestError('Suspension answer does not match');
    const request = isRecord(suspension.request) ? suspension.request : null;
    const questions = request && Array.isArray(request.questions) ? request.questions : [];
    // Never send a partial answer to a multi-question request; it is answered in Aside on the Mac.
    if (questions.length > 1) throw new BadRequestError('Answer these questions in Aside on your Mac');
    const question = isRecord(questions[0]) ? questions[0] : null;
    if (!question) throw new BadRequestError('Invalid suspension request');
    const header = typeof question.header === 'string' ? question.header : '';
    const text = typeof answer.text === 'string' ? answer.text.trim() : '';
    if (text.length > 0) {
      return {
        ...base,
        response: { answers: [{ header, answer: text, writtenText: text }] }
      };
    }
    const options = Array.isArray(question.options) ? question.options : [];
    const labels: string[] = [];
    const ids = Array.isArray(answer.optionIds) ? answer.optionIds : [];
    for (const rawId of ids) {
      if (typeof rawId !== 'string' || !/^\d+$/.test(rawId)) continue;
      const index = Number(rawId);
      if (!Number.isInteger(index) || index < 0 || index >= options.length) continue;
      const option = options[index];
      if (!isRecord(option)) continue;
      labels.push(typeof option.label === 'string' ? option.label : String(option.label ?? ''));
    }
    if (labels.length === 0) throw new BadRequestError('No valid option');
    return { ...base, response: { answers: [{ header, answer: labels.join(', ') }] } };
  }

  throw new BadRequestError('Unknown suspension answer');
}
