import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  ChangeSessionModelRequestSchema,
  NewSessionRequestSchema,
  PromptRequestSchema,
  QueueUpdateRequestSchema,
  SuspensionRequestSchema,
  type ChangeSessionModelRequest,
  type NewSessionRequest,
  type OptionsResponse,
  type SessionArtifact,
  type SessionArtifactPreview,
  type SessionDetail,
  type SessionModelOptions,
  type SessionSummary,
  type SubagentSummary,
  type SuspensionRequest,
  type TabSummary,
  type TurnMessagesPage,
  type TurnsPage
} from '../../shared/types.js';
import type { ChatCommand } from '../daemon/agentChat.js';
import { DaemonError, type DaemonClient } from '../daemon/client.js';
import {
  findRawQueuedMessage,
  mapChildSession,
  mapOptions,
  mapPreviewItems,
  mapSessionDetail,
  mapSessionSummary,
  mapTabs,
  tabRowIsOpen,
  toDaemonModelSelection,
  toDaemonSuspensionInput
} from '../daemon/mappers.js';
import { mapTurnMessagesPage, mapTurnsPage } from '../daemon/transcriptMappers.js';
import { modelSwitchBlock, readSessionModel, readSwitchableModels, sameSessionModel } from '../daemon/sessionModel.js';
import { SessionArtifacts } from './artifacts.js';
import { AppError, BadRequestError, ConflictError, NotFoundError, TabAccessError } from '../errors.js';

export interface AgentChatLike {
  start(): void;
  send(cmd: ChatCommand): Promise<{ commandId: string; duplicate: boolean }>;
  close(): void;
}

export interface SessionsServiceOptions {
  client: DaemonClient;
  accountId: number;
  openChat: (sessionId: string) => AgentChatLike;
  artifacts?: SessionArtifacts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidAccessId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

export class SessionsService {
  private readonly client: DaemonClient;
  private readonly accountId: number;
  private readonly openChat: (sessionId: string) => AgentChatLike;
  private readonly artifacts: SessionArtifacts;
  private readonly modelChanges = new Set<string>();
  private readonly inputInFlight = new Map<string, number>();

  constructor(opts: SessionsServiceOptions) {
    this.client = opts.client;
    this.accountId = opts.accountId;
    this.openChat = opts.openChat;
    this.artifacts = opts.artifacts ?? new SessionArtifacts(join(homedir(), '.aside', 'u', String(opts.accountId), 'sessions'));
  }

  async list(scope: 'recent' | 'all' = 'recent', q?: string): Promise<SessionSummary[]> {
    const raw = await this.client.query<unknown>('sessions.listPreviewItems', {
      accountId: this.accountId,
      parent: 'root',
      archived: 'exclude',
      limit: scope === 'all' ? 200 : 50,
      ...(q ? { q } : {})
    });
    return mapPreviewItems(raw);
  }

  async get(id: string): Promise<SessionDetail> {
    const raw = await this.fetchSession(id);
    const detail = mapSessionDetail(raw);
    if (!detail) throw new NotFoundError('Session not found');
    return detail;
  }

  async listArtifacts(id: string): Promise<SessionArtifact[]> {
    const session = await this.get(id);
    if (session.id !== id) throw new NotFoundError('Session not found');
    return this.artifacts.list(session);
  }

  async previewArtifact(id: string, artifactId: string): Promise<SessionArtifactPreview> {
    const session = await this.get(id);
    if (session.id !== id) throw new NotFoundError('Session not found');
    return this.artifacts.preview(session, artifactId);
  }

  async artifactPdf(id: string, artifactId: string): Promise<Uint8Array<ArrayBuffer>> {
    const session = await this.get(id);
    if (session.id !== id) throw new NotFoundError('Session not found');
    return this.artifacts.pdf(session, artifactId);
  }

  async summary(id: string): Promise<SessionSummary> {
    const raw = await this.fetchSession(id);
    const summary = mapSessionSummary(raw);
    if (!summary) throw new NotFoundError('Session not found');
    return summary;
  }

  async children(id: string): Promise<SubagentSummary[]> {
    const raw = await this.client.query<unknown>('sessions.childSessions', {
      accountId: this.accountId,
      parentId: id,
      archived: 'exclude'
    });
    const rows = Array.isArray(raw) ? raw : [];
    const out: SubagentSummary[] = [];
    for (const row of rows) {
      const mapped = mapChildSession(row);
      if (mapped) out.push(mapped);
    }
    return out;
  }

  async turns(id: string, cursor?: number | null): Promise<TurnsPage> {
    const raw = await this.client.query<unknown>('sessions.turns.list', {
      accountId: this.accountId,
      sessionId: id,
      limit: 20,
      ...(typeof cursor === 'number' ? { cursor } : {})
    });
    return mapTurnsPage(raw);
  }

  async turnMessages(
    id: string,
    turnId: string,
    revision: number,
    cursor?: number | null
  ): Promise<TurnMessagesPage> {
    const raw = await this.client.query<unknown>('sessions.turns.messages', {
      accountId: this.accountId,
      sessionId: id,
      turnId,
      revision,
      limit: 100,
      ...(cursor != null ? { cursor } : {})
    });
    return mapTurnMessagesPage(raw);
  }

  async tabs(id: string): Promise<TabSummary[]> {
    const [rows, detail] = await Promise.all([
      this.client.query<unknown>('sessions.tabs.list', {
        accountId: this.accountId,
        sessionId: id
      }),
      this.get(id)
    ]);
    return mapTabs(rows, detail.browser?.activeTargetId ?? null);
  }

  /**
   * The one gate deciding whether a tab may be streamed or controlled.
   * Always re-reads sessions.tabs.list (no cache); the list covers child sessions' tabs and
   * closed tabs are absent from it.
   */
  async requireTabAccess(sessionId: string, targetId: string): Promise<TabSummary> {
    if (!isValidAccessId(sessionId) || !isValidAccessId(targetId)) throw new TabAccessError();
    let rows: unknown;
    try {
      rows = await this.client.query<unknown>('sessions.tabs.list', {
        accountId: this.accountId,
        sessionId
      });
    } catch (err) {
      if (err instanceof DaemonError && err.code === 'NOT_FOUND') throw new TabAccessError();
      throw err;
    }
    const list: unknown[] = Array.isArray(rows)
      ? rows
      : isRecord(rows) && Array.isArray(rows.tabs)
        ? rows.tabs
        : [];
    const row = list.find(
      (r) => isRecord(r) && r.targetId === targetId && tabRowIsOpen(r)
    );
    if (row === undefined) throw new TabAccessError();
    const tab = mapTabs([row], null)[0];
    if (!tab) throw new TabAccessError();
    return tab;
  }

  async options(): Promise<OptionsResponse> {
    const accountId = this.accountId;
    const [models, profiles, projects, defaultModel, defaultPermissionMode] = await Promise.all([
      this.client.query<unknown>('models.listAvailable', { accountId }),
      this.client.query<unknown>('cli.browserProfiles', { accountId }),
      this.client.query<unknown>('projects.list', { accountId }),
      this.client.query<unknown>('settings.get', { accountId, key: 'defaultModel' }),
      this.client.query<unknown>('settings.get', { accountId, key: 'defaultPermissionMode' })
    ]);
    return mapOptions({
      models,
      profiles,
      projects,
      settings: { defaultModel, defaultPermissionMode }
    });
  }

  async modelOptions(id: string): Promise<SessionModelOptions> {
    const [raw, catalogue] = await Promise.all([
      this.fetchSession(id),
      this.client.query<unknown>('models.listAvailable', { accountId: this.accountId })
    ]);
    if (!isRecord(raw) || raw.id !== id) throw new NotFoundError('Session not found');
    return {
      current: readSessionModel(raw),
      models: readSwitchableModels(catalogue).map(({ id, label, efforts, isDefault }) => ({ id, label, efforts, isDefault })),
      blockedReason: modelSwitchBlock(raw)
    };
  }

  async changeModel(id: string, request: ChangeSessionModelRequest): Promise<SessionDetail> {
    const { modelId, effort, expected } = ChangeSessionModelRequestSchema.parse(request);
    if (this.modelChanges.has(id) || this.inputInFlight.has(id)) {
      throw new ConflictError('session_busy', 'Try again after the current action finishes.');
    }
    this.modelChanges.add(id);
    try {
      const accountId = this.accountId;
      const catalogue = await this.client.query<unknown>('models.listAvailable', { accountId });
      const selected = readSwitchableModels(catalogue).find((m) => m.id === modelId);
      if (!selected) throw new BadRequestError('This model isn’t available on your Mac.', 'model_unavailable');
      if (!selected.efforts.includes(effort)) {
        throw new BadRequestError('That reasoning level isn’t available for this model.', 'effort_unavailable');
      }
      // Last operation before the mutation: check the actual session, its current model, and its queue.
      const raw = await this.fetchSession(id);
      if (!isRecord(raw) || raw.id !== id) throw new NotFoundError('Session not found');
      const blocked = modelSwitchBlock(raw);
      if (blocked) throw new ConflictError('model_switch_blocked', blocked);
      const current = readSessionModel(raw);
      if (!sameSessionModel(current, expected)) {
        throw new ConflictError('model_changed', 'The model changed on another device. Review your selection and try again.');
      }
      const speed = expected.speed === 'fast' && selected.supportsFastMode ? 'fast' : 'standard';
      const updated = await this.client.mutation<unknown>('sessions.update', {
        accountId,
        sessionId: id,
        model: { provider: selected.provider, modelId: selected.wireId, thinkingLevel: effort, speed }
      });
      const detail = mapSessionDetail(updated);
      if (!detail || detail.id !== id || !sameSessionModel(readSessionModel(updated), { id: modelId, effort, speed })) {
        throw new AppError(502, 'model_unconfirmed', 'Aside didn’t confirm the model change. Review the current model and try again.');
      }
      return detail;
    } finally {
      this.modelChanges.delete(id);
    }
  }

  // A phone cannot start or submit input while the model profile is being changed. No
  // interrupt, queue edit, permission change, or follow-up prompt is part of the switch.
  private async submitInput(id: string, submit: () => Promise<void>): Promise<void> {
    if (this.modelChanges.has(id)) {
      throw new ConflictError('model_changing', 'Wait for the model change to finish, then send again.');
    }
    this.inputInFlight.set(id, (this.inputInFlight.get(id) ?? 0) + 1);
    try {
      await submit();
    } finally {
      const remaining = (this.inputInFlight.get(id) ?? 1) - 1;
      if (remaining) this.inputInFlight.set(id, remaining);
      else this.inputInFlight.delete(id);
    }
  }

  async captureViewport(targetId: string): Promise<string> {
    const raw = await this.client.mutation<unknown>('capture.viewport', { targetId });
    if (isRecord(raw) && typeof raw.dataUrl === 'string' && raw.dataUrl.startsWith('data:image/')) {
      return raw.dataUrl;
    }
    throw new AppError(502, 'bad_capture', 'Capture failed');
  }

  async create(req: NewSessionRequest): Promise<{ id: string; promptFailed?: true }> {
    const parsed = NewSessionRequestSchema.parse(req);
    const { prompt, modelId, effort, permissionMode, profileId, incognito, projectId } = parsed;
    const binding = await this.client.query<unknown>('cli.resolveBrowserBinding', {
      accountId: this.accountId,
      ...(profileId ? { profileId } : {}),
      browserMode: incognito ? 'incognito' : 'default'
    });
    const result = await this.client.mutation<unknown>('sessions.create', {
      accountId: this.accountId,
      trigger: { type: 'user', source: 'aside-pocket' },
      ephemeral: false,
      incognito: incognito === true,
      permissionMode,
      browserBinding: binding,
      ...(modelId ? { model: toDaemonModelSelection(modelId, effort) } : {}),
      ...(projectId ? { projectId } : {})
    });
    const id =
      isRecord(result) && typeof result.id === 'string' && result.id.length > 0 ? result.id : null;
    if (!id) throw new AppError(502, 'bad_create', 'Session was not created');
    try {
      await this.prompt(id, prompt);
    } catch {
      // The session already exists in Aside. Return its id (flagged) so the phone opens it with the
      // draft kept for resending, instead of retrying the whole create and leaving a duplicate.
      console.error('initial prompt for a new session failed');
      return { id, promptFailed: true };
    }
    return { id };
  }

  async prompt(id: string, text: string): Promise<void> {
    const parsed = PromptRequestSchema.parse({ prompt: text });
    await this.submitInput(id, async () => {
      const chat = this.openChat(id);
      chat.start();
      try {
        await chat.send({ type: 'prompt', text: parsed.prompt });
      } finally {
        chat.close();
      }
    });
  }

  async steer(id: string, text: string): Promise<void> {
    const parsed = PromptRequestSchema.parse({ prompt: text });
    await this.submitInput(id, async () => {
      await this.client.mutation<unknown>('sessions.steer', {
        accountId: this.accountId,
        sessionId: id,
        prompt: parsed.prompt
      });
    });
  }

  async queue(id: string, text: string): Promise<void> {
    const parsed = PromptRequestSchema.parse({ prompt: text });
    await this.submitInput(id, async () => {
      await this.client.mutation<unknown>('sessions.queue', {
        accountId: this.accountId,
        sessionId: id,
        prompt: parsed.prompt
      });
    });
  }

  async queueRemove(id: string, timestamp: number): Promise<void> {
    const raw = await this.client.query<unknown>('sessions.get', {
      accountId: this.accountId,
      sessionId: id
    });
    const message = findRawQueuedMessage(raw, timestamp);
    if (message === null) throw new NotFoundError('Queued message not found');
    await this.client.mutation<unknown>('sessions.removeQueuedMessage', {
      accountId: this.accountId,
      sessionId: id,
      message
    });
  }

  async queueUpdate(id: string, timestamp: number, text: string): Promise<void> {
    const parsed = QueueUpdateRequestSchema.parse({ message: { timestamp }, text });
    const raw = await this.client.query<unknown>('sessions.get', {
      accountId: this.accountId,
      sessionId: id
    });
    const message = findRawQueuedMessage(raw, timestamp);
    if (message === null) throw new NotFoundError('Queued message not found');
    await this.client.mutation<unknown>('sessions.updateQueuedMessage', {
      accountId: this.accountId,
      sessionId: id,
      message,
      text: parsed.text
    });
  }

  async interrupt(id: string): Promise<void> {
    await this.client.mutation<unknown>('sessions.interrupt', {
      accountId: this.accountId,
      sessionId: id
    });
  }

  async abort(id: string): Promise<void> {
    await this.client.mutation<unknown>('sessions.abort', {
      accountId: this.accountId,
      sessionId: id
    });
  }

  async archive(id: string): Promise<void> {
    await this.client.mutation<unknown>('sessions.archive', {
      accountId: this.accountId,
      sessionId: id
    });
  }

  async markRead(id: string): Promise<void> {
    await this.client.mutation<unknown>('sessions.markRead', {
      accountId: this.accountId,
      sessionId: id
    });
  }

  async resolveSuspension(id: string, req: SuspensionRequest): Promise<void> {
    const parsed = SuspensionRequestSchema.parse(req);
    if (parsed.action !== 'resolve') throw new BadRequestError('Suspension action does not match');
    const raw = await this.client.query<unknown>('sessions.get', {
      accountId: this.accountId,
      sessionId: id
    });
    const input = toDaemonSuspensionInput(parsed, raw);
    await this.client.mutation<unknown>('sessions.resolveSuspension', {
      accountId: this.accountId,
      sessionId: id,
      ...input
    });
  }

  async rejectSuspension(id: string, req: SuspensionRequest): Promise<void> {
    const parsed = SuspensionRequestSchema.parse(req);
    if (parsed.action !== 'reject') throw new BadRequestError('Suspension action does not match');
    const raw = await this.client.query<unknown>('sessions.get', {
      accountId: this.accountId,
      sessionId: id
    });
    const input = toDaemonSuspensionInput(parsed, raw);
    await this.client.mutation<unknown>('sessions.rejectSuspension', {
      accountId: this.accountId,
      sessionId: id,
      ...input
    });
  }

  private async fetchSession(id: string): Promise<unknown> {
    let raw: unknown;
    try {
      raw = await this.client.query<unknown>('sessions.get', {
        accountId: this.accountId,
        sessionId: id
      });
    } catch (err) {
      if (err instanceof DaemonError && err.code === 'NOT_FOUND') {
        throw new NotFoundError('Session not found');
      }
      throw err;
    }
    if (raw === null || raw === undefined) throw new NotFoundError('Session not found');
    return raw;
  }
}
