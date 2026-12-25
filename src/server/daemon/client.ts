import { procedureKind, type ProcedureKind } from './procedures.js';
import type { TokenSource } from './token.js';

const DEFAULT_TIMEOUT_MS = 30_000;

export class DaemonError extends Error {
  readonly code: string;
  readonly procedure: string;
  readonly status: number | null;

  constructor(code: string, message: string, procedure: string, status: number | null) {
    super(message);
    this.name = 'DaemonError';
    this.code = code;
    this.procedure = procedure;
    this.status = status;
  }
}

export interface DaemonClientOptions {
  baseUrl: string;
  tokens: Pick<TokenSource, 'authHeader' | 'invalidate' | 'redact'>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class DaemonClient {
  private readonly baseUrl: string;
  private readonly tokens: Pick<TokenSource, 'authHeader' | 'invalidate' | 'redact'>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: DaemonClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.tokens = opts.tokens;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  }

  query<T = unknown>(name: string, input?: unknown, opts?: { timeoutMs?: number }): Promise<T> {
    return this.call<T>('query', name, input, opts?.timeoutMs);
  }

  mutation<T = unknown>(name: string, input?: unknown, opts?: { timeoutMs?: number }): Promise<T> {
    return this.call<T>('mutation', name, input, opts?.timeoutMs);
  }

  private error(code: string, message: string, procedure: string, status: number | null): DaemonError {
    return new DaemonError(code, this.tokens.redact(message), procedure, status);
  }

  private async call<T>(
    kind: ProcedureKind,
    name: string,
    input: unknown,
    timeoutMsOverride?: number
  ): Promise<T> {
    const expected = procedureKind(name);
    if (expected === undefined || expected !== kind) {
      throw this.error('NOT_ALLOWED', `Procedure "${name}" is not allowed as a ${kind}`, name, null);
    }

    let url = `${this.baseUrl}/trpc/${name}`;
    let body: string | undefined;
    if (kind === 'query') {
      if (input !== undefined) url += `?input=${encodeURIComponent(JSON.stringify(input))}`;
    } else {
      body = JSON.stringify(input ?? {});
    }
    const timeoutMs = timeoutMsOverride ?? this.timeoutMs;

    for (let attempt = 0; attempt < 2; attempt++) {
      const authorization = await this.tokens.authHeader();
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      let res: Response;
      let text: string;
      try {
        const headers: Record<string, string> = { authorization };
        if (kind === 'mutation') headers['content-type'] = 'application/json';
        res = await this.fetchImpl(url, {
          method: kind === 'query' ? 'GET' : 'POST',
          headers,
          signal: controller.signal,
          ...(body !== undefined ? { body } : {})
        });
        text = await res.text();
      } catch {
        if (timedOut || controller.signal.aborted) {
          throw this.error('TIMEOUT', `Daemon request "${name}" timed out after ${timeoutMs}ms`, name, null);
        }
        throw this.error('NETWORK', `Daemon request "${name}" failed`, name, null);
      } finally {
        clearTimeout(timer);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw this.error('BAD_RESPONSE', 'Daemon returned a non-JSON response', name, res.status);
      }
      if (!isRecord(parsed)) {
        throw this.error('BAD_RESPONSE', 'Daemon returned an unexpected response', name, res.status);
      }

      const errorField = parsed.error;
      const unauthorized =
        res.status === 401 ||
        (isRecord(errorField) &&
          isRecord(errorField.data) &&
          errorField.data.code === 'UNAUTHORIZED');

      if (unauthorized) {
        const message =
          isRecord(errorField) && typeof errorField.message === 'string'
            ? errorField.message
            : 'Daemon rejected the authorization';
        if (attempt === 0) {
          this.tokens.invalidate();
          continue;
        }
        throw this.error('UNAUTHORIZED', message, name, res.status);
      }

      if (errorField !== undefined && errorField !== null) {
        if (!isRecord(errorField)) {
          throw this.error('BAD_RESPONSE', 'Daemon returned an unexpected error response', name, res.status);
        }
        const data = isRecord(errorField.data) ? errorField.data : undefined;
        const code = data !== undefined && typeof data.code === 'string' ? data.code : 'UNKNOWN';
        const message = typeof errorField.message === 'string' ? errorField.message : 'Daemon error';
        throw this.error(code, message, name, res.status);
      }

      const result = parsed.result;
      if (!isRecord(result)) {
        throw this.error('BAD_RESPONSE', 'Daemon returned an unexpected response', name, res.status);
      }
      return (result.data ?? null) as T;
    }

    throw this.error('UNAUTHORIZED', 'Daemon rejected the authorization', name, null);
  }
}
