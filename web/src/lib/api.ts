import { MAX_PDF_ARTIFACT_BYTES } from '../../../src/shared/artifactLimits.js';
import type {
  ChangeSessionModelRequest,
  ControlRequest,
  MeResponse,
  NewSessionRequest,
  OptionsResponse,
  PushSubscriptionInput,
  SessionArtifact,
  SessionArtifactPreview,
  SessionDetail,
  SessionModelOptions,
  SessionSummary,
  SubagentSummary,
  SuspensionRequest,
  TabSummary,
  TurnMessagesPage,
  TurnsPage
} from '../../../src/shared/index.js';

/** Error thrown for any failed bridge API request. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export interface ApiOptions {
  /** Base URL prefix (default ''). A trailing slash is ignored. */
  baseUrl?: string;
  /** Override for fetch (default: lazily resolved globalThis.fetch). */
  fetchImpl?: typeof fetch;
}

type QueryParam = string | number | null | undefined;

function buildQuery(params: Array<[string, QueryParam]>): string {
  const search = new URLSearchParams();
  for (const [key, value] of params) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : '';
}

/**
 * Create typed fetch wrappers for every bridge REST route used by the phone app.
 * The fetch implementation is resolved lazily on each call.
 */
export function createApi(opts: ApiOptions = {}) {
  const baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '');

  type RequestOptions = {
    body?: unknown;
    query?: Array<[string, QueryParam]>;
    signal?: AbortSignal;
    accept?: string;
  };

  async function send(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    const url = `${baseUrl}${path}${buildQuery(options.query ?? [])}`;
    const headers: Record<string, string> = { Accept: options.accept ?? 'application/json' };
    const init: RequestInit = { method, credentials: 'same-origin', headers };
    if (options.signal) init.signal = options.signal;
    if (options.accept === 'application/pdf') init.cache = 'no-store';
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }

    const fetchFn = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    let res: Response;
    try {
      res = await fetchFn(url, init);
    } catch {
      throw new ApiError(0, 'network', 'Network error');
    }

    if (!res.ok) {
      let code = `http_${res.status}`;
      let message = `Request failed with status ${res.status}`;
      try {
        const parsed: unknown = await res.json();
        if (parsed !== null && typeof parsed === 'object' && 'error' in parsed) {
          const error = (parsed as { error?: unknown }).error;
          if (
            error !== null &&
            typeof error === 'object' &&
            typeof (error as { code?: unknown }).code === 'string' &&
            typeof (error as { message?: unknown }).message === 'string'
          ) {
            code = (error as { code: string }).code;
            message = (error as { message: string }).message;
          }
        }
      } catch {
        // Non-JSON error body: keep the http_<status> fallback.
      }
      throw new ApiError(res.status, code, message);
    }

    return res;
  }

  async function request<T>(method: string, path: string, options?: RequestOptions): Promise<T> {
    const res = await send(method, path, options);
    return res.status === 204 ? undefined as T : (await res.json()) as T;
  }

  const sessionPath = (id: string) => `/api/sessions/${encodeURIComponent(id)}`;

  return {
    // --- Pairing and device ---
    async pair(code: string, deviceName: string): Promise<{ device: { id: string; name: string } }> {
      return request('POST', '/api/pair', { body: { code, deviceName } });
    },

    async me(): Promise<MeResponse> {
      return request('GET', '/api/me');
    },

    async logout(): Promise<void> {
      return request<void>('POST', '/api/logout');
    },

    // --- Sessions and transcript ---
    async listSessions(scope?: 'recent' | 'all', q?: string): Promise<SessionSummary[]> {
      return request('GET', '/api/sessions', {
        query: [
          ['scope', scope],
          ['q', q]
        ]
      });
    },

    async getSession(id: string): Promise<SessionDetail> {
      return request('GET', sessionPath(id));
    },

    async listArtifacts(id: string): Promise<SessionArtifact[]> {
      return request('GET', `${sessionPath(id)}/artifacts`);
    },

    async getArtifact(id: string, artifactId: string): Promise<SessionArtifactPreview> {
      return request('GET', `${sessionPath(id)}/artifacts/${encodeURIComponent(artifactId)}`);
    },

    async getArtifactPdf(id: string, artifactId: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
      const res = await send('GET', `${sessionPath(id)}/artifacts/${encodeURIComponent(artifactId)}/pdf`, {
        accept: 'application/pdf', signal
      });
      const length = res.headers.get('content-length');
      const size = Number(length);
      if (res.headers.get('content-type') !== 'application/pdf' || !length ||
        !Number.isSafeInteger(size) || size <= 0 || size > MAX_PDF_ARTIFACT_BYTES) {
        void res.body?.cancel().catch(() => {});
        throw new ApiError(415, 'artifact_not_pdf', 'Couldn’t verify this PDF.');
      }
      const data = new Uint8Array(await res.arrayBuffer());
      if (data.byteLength !== size) throw new ApiError(409, 'artifact_changed', 'The PDF changed while opening. Try again.');
      return data;
    },

    async getTurns(id: string, cursor?: number | null): Promise<TurnsPage> {
      return request('GET', `${sessionPath(id)}/turns`, {
        query: [['cursor', cursor]]
      });
    },

    async getTurnMessages(
      id: string,
      turnId: string,
      revision: number,
      cursor?: number | null
    ): Promise<TurnMessagesPage> {
      return request('GET', `${sessionPath(id)}/turns/${encodeURIComponent(turnId)}`, {
        query: [
          ['revision', revision],
          ['cursor', cursor]
        ]
      });
    },

    async getChildren(id: string): Promise<SubagentSummary[]> {
      return request('GET', `${sessionPath(id)}/children`);
    },

    async getTabs(id: string): Promise<TabSummary[]> {
      return request('GET', `${sessionPath(id)}/tabs`);
    },

    async getOptions(): Promise<OptionsResponse> {
      return request('GET', '/api/options');
    },

    async createSession(req: NewSessionRequest): Promise<{ id: string; promptFailed?: boolean }> {
      return request('POST', '/api/sessions', { body: req });
    },

    async getSessionModels(id: string): Promise<SessionModelOptions> {
      return request('GET', `${sessionPath(id)}/model`);
    },

    async changeSessionModel(id: string, req: ChangeSessionModelRequest): Promise<SessionDetail> {
      return request('POST', `${sessionPath(id)}/model`, { body: req });
    },

    async prompt(id: string, text: string): Promise<void> {
      return request<void>('POST', `${sessionPath(id)}/prompt`, { body: { prompt: text } });
    },

    async steer(id: string, text: string): Promise<void> {
      return request<void>('POST', `${sessionPath(id)}/steer`, { body: { prompt: text } });
    },

    async queue(id: string, text: string): Promise<void> {
      return request<void>('POST', `${sessionPath(id)}/queue`, { body: { prompt: text } });
    },

    async queueRemove(id: string, timestamp: number): Promise<void> {
      return request<void>('POST', `${sessionPath(id)}/queue/remove`, {
        body: { message: { timestamp } }
      });
    },

    async queueUpdate(id: string, timestamp: number, text: string): Promise<void> {
      return request<void>('POST', `${sessionPath(id)}/queue/update`, {
        body: { message: { timestamp }, text }
      });
    },

    async interrupt(id: string): Promise<void> {
      return request<void>('POST', `${sessionPath(id)}/interrupt`);
    },

    async abort(id: string): Promise<void> {
      return request<void>('POST', `${sessionPath(id)}/abort`);
    },

    async archive(id: string): Promise<void> {
      return request<void>('POST', `${sessionPath(id)}/archive`);
    },

    async markRead(id: string): Promise<void> {
      return request<void>('POST', `${sessionPath(id)}/read`);
    },

    async suspension(id: string, req: SuspensionRequest): Promise<void> {
      return request<void>('POST', `${sessionPath(id)}/suspension`, { body: req });
    },

    // --- Session control ---
    async grab(id: string, targetId: string): Promise<void> {
      return request<void>('POST', `${sessionPath(id)}/control`, {
        body: { action: 'grab', targetId }
      });
    },

    async release(id: string, targetId: string): Promise<void> {
      return request<void>('POST', `${sessionPath(id)}/control`, {
        body: { action: 'release', targetId }
      });
    },

    async control(req: ControlRequest): Promise<{ ok: true }> {
      return request('POST', '/api/control', { body: req });
    },

    // --- Push notifications ---
    async pushKey(): Promise<{ publicKey: string }> {
      return request('GET', '/api/push/key');
    },

    async pushSubscribe(subscription: PushSubscriptionInput): Promise<void> {
      return request<void>('POST', '/api/push/subscribe', { body: { subscription } });
    },

    async pushUnsubscribe(endpoint: string): Promise<void> {
      return request<void>('POST', '/api/push/unsubscribe', { body: { endpoint } });
    },

    async pushTest(): Promise<{ sent: number }> {
      return request('POST', '/api/push/test');
    }
  };
}

export type Api = ReturnType<typeof createApi>;

export const api = createApi();
