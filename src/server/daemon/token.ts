import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface TokenSource {
  authHeader(): Promise<string>;
  wsProtocol(): Promise<string>;
  invalidate(): void;
  redact(text: string): string;
}

export type SpawnCli = (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;

export interface TokenProviderOptions {
  daemonUrl: string;
  asideBin: string;
  accountId: number;
  timeoutMs?: number;
  spawnCli?: SpawnCli;
  now?: () => number;
  logger?: { warn(msg: string): void };
}

export type TokenErrorCode = 'cli_exit' | 'timeout' | 'spawn_failed' | 'daemon_rejected' | 'disposed';

export class TokenError extends Error {
  readonly code: TokenErrorCode;

  constructor(code: TokenErrorCode, message: string) {
    super(message);
    this.name = 'TokenError';
    this.code = code;
  }
}

const CHALLENGE_PATH = '/auth/daemon/challenge';
const SESSION_PATH = '/auth/daemon/session';
const TOKEN_TYPE = 'AsideDaemonSessionToken';
const DEFAULT_TIMEOUT_MS = 20_000;
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;
const FALLBACK_EXPIRES_IN_SECONDS = 3600;
const MAX_BODY_BYTES = 1024 * 1024;
const REDACTED = '[redacted]';

interface CachedToken {
  jwt: string;
  expiresAt: number;
}

interface MintHandle {
  promise: Promise<CachedToken>;
  cancel(err: TokenError): void;
}

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooBig = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(tooBig ? null : Buffer.concat(chunks)));
    req.on('error', () => resolve(null));
  });
}

export class TokenProvider implements TokenSource {
  private readonly daemonUrl: string;
  private readonly asideBin: string;
  private readonly accountId: number;
  private readonly timeoutMs: number;
  private readonly spawnCli: SpawnCli;
  private readonly now: () => number;
  private readonly logger: { warn(msg: string): void } | undefined;

  private cached: CachedToken | null = null;
  private inflight: MintHandle | null = null;
  private disposed = false;
  // Every token ever minted by this provider; used only to scrub text.
  private readonly seen = new Set<string>();

  constructor(opts: TokenProviderOptions) {
    this.daemonUrl = opts.daemonUrl.replace(/\/+$/, '');
    this.asideBin = opts.asideBin;
    this.accountId = opts.accountId;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.spawnCli = opts.spawnCli ?? ((args, env) => spawn(this.asideBin, args, { env, stdio: 'ignore' }));
    this.now = opts.now ?? Date.now;
    this.logger = opts.logger;
  }

  async authHeader(): Promise<string> {
    return `${TOKEN_TYPE} ${await this.token()}`;
  }

  async wsProtocol(): Promise<string> {
    return `aside.daemon.auth.${await this.token()}`;
  }

  invalidate(): void {
    this.cached = null;
  }

  dispose(): void {
    this.disposed = true;
    this.cached = null;
    const handle = this.inflight;
    this.inflight = null;
    handle?.cancel(this.makeError('disposed', 'token provider disposed'));
    // Drop every minted token string (plan §0: cleared on shutdown). Errors raised by the
    // cancellation above were already redacted.
    this.seen.clear();
  }

  redact(text: string): string {
    let out = text;
    for (const t of this.seen) {
      if (t.length > 0) out = out.split(t).join(REDACTED);
    }
    return out;
  }

  private makeError(code: TokenErrorCode, message: string): TokenError {
    return new TokenError(code, this.redact(message));
  }

  private warn(message: string): void {
    try {
      this.logger?.warn(this.redact(message));
    } catch {
      // logging must never break auth
    }
  }

  private async token(): Promise<string> {
    if (this.disposed) throw this.makeError('disposed', 'token provider disposed');
    const cached = this.cached;
    if (cached && this.now() < cached.expiresAt) return cached.jwt;

    let handle = this.inflight;
    if (!handle) {
      const started = this.startMint();
      handle = started;
      this.inflight = started;
      const clear = (): void => {
        if (this.inflight === started) this.inflight = null;
      };
      handle.promise.then(
        (minted) => {
          clear();
          if (!this.disposed) this.cached = minted;
        },
        (err: unknown) => {
          clear();
          const code = err instanceof TokenError ? err.code : 'unknown';
          this.warn(`aside token mint failed (${code})`);
        }
      );
    }
    return (await handle.promise).jwt;
  }

  private startMint(): MintHandle {
    let cancel: (err: TokenError) => void = () => {};
    const promise = new Promise<CachedToken>((resolve, reject) => {
      let settled = false;
      let child: ChildProcess | null = null;
      let childGone = false;
      let server: Server | null = null;
      let timer: NodeJS.Timeout | null = null;
      const abort = new AbortController();

      const finish = (result: { token: CachedToken } | { error: TokenError }, signal: NodeJS.Signals): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        abort.abort();
        if (child && !childGone) {
          try {
            child.kill(signal);
          } catch {
            // already gone
          }
        }
        const done = (): void => {
          if ('token' in result) resolve(result.token);
          else reject(result.error);
        };
        if (!server) {
          done();
          return;
        }
        server.close(() => done());
        server.closeAllConnections();
      };

      const fail = (code: TokenErrorCode, message: string, signal: NodeJS.Signals = 'SIGTERM'): void => {
        finish({ error: this.makeError(code, message) }, signal);
      };

      cancel = (err) => finish({ error: err }, 'SIGTERM');

      const capture = (body: unknown): boolean => {
        if (body === null || typeof body !== 'object') return false;
        const b = body as Record<string, unknown>;
        if (b.token_type !== TOKEN_TYPE || typeof b.access_token !== 'string' || b.access_token === '') return false;
        const jwt = b.access_token;
        const ttl =
          typeof b.expiresInSeconds === 'number' && Number.isFinite(b.expiresInSeconds) && b.expiresInSeconds > 0
            ? b.expiresInSeconds
            : FALLBACK_EXPIRES_IN_SECONDS;
        this.seen.add(jwt);
        finish({ token: { jwt, expiresAt: this.now() + ttl * 1000 - EXPIRY_MARGIN_MS } }, 'SIGTERM');
        return true;
      };

      const sendPlain = (res: ServerResponse, status: number): void => {
        if (res.headersSent) {
          res.end();
          return;
        }
        res.writeHead(status, { 'content-length': 0 });
        res.end();
      };

      const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const method = req.method ?? 'GET';
        let url: URL;
        try {
          url = new URL(req.url ?? '/', 'http://127.0.0.1');
        } catch {
          sendPlain(res, 404);
          return;
        }
        const isChallenge = method === 'GET' && url.pathname === CHALLENGE_PATH;
        const isSession = method === 'POST' && url.pathname === SESSION_PATH;
        if (!isChallenge && !isSession) {
          sendPlain(res, 404);
          return;
        }

        let body: Buffer | undefined;
        if (isSession) {
          const raw = await readBody(req);
          if (raw === null) {
            sendPlain(res, 413);
            return;
          }
          body = raw;
        }

        let upstream: Response;
        let payload: Buffer;
        try {
          const headers: Record<string, string> = {};
          const ct = req.headers['content-type'];
          if (isSession && typeof ct === 'string') headers['content-type'] = ct;
          upstream = await fetch(this.daemonUrl + url.pathname + url.search, {
            method,
            headers,
            ...(body !== undefined ? { body: new Uint8Array(body) } : {}),
            signal: abort.signal
          });
          payload = Buffer.from(await upstream.arrayBuffer());
        } catch {
          sendPlain(res, 502);
          return;
        }

        if (upstream.status === 401) {
          fail('daemon_rejected', 'daemon rejected the aside CLI challenge handshake (401)');
          return;
        }

        let captureBody: unknown = null;
        if (isSession && upstream.status === 200) {
          try {
            captureBody = JSON.parse(payload.toString('utf8'));
          } catch {
            captureBody = null;
          }
        }

        if (settled) {
          sendPlain(res, 502);
          return;
        }
        // The token-bearing session response never goes back to the CLI (plan §0: the daemon token
        // stays inside this process). Capture it here and answer the CLI with a token-free 502;
        // the CLI is killed right after anyway.
        if (
          captureBody !== null &&
          typeof captureBody === 'object' &&
          (captureBody as Record<string, unknown>).token_type === TOKEN_TYPE &&
          typeof (captureBody as Record<string, unknown>).access_token === 'string' &&
          (captureBody as Record<string, unknown>).access_token !== ''
        ) {
          sendPlain(res, 502);
          capture(captureBody);
          return;
        }
        // Never pass on a session response that carries a token in any other shape or status either.
        if (isSession && payload.includes('access_token')) {
          sendPlain(res, 502);
          return;
        }
        const outHeaders: Record<string, string | number> = { 'content-length': payload.length };
        const upstreamCt = upstream.headers.get('content-type');
        if (upstreamCt) outHeaders['content-type'] = upstreamCt;
        res.writeHead(upstream.status, outHeaders);
        res.end(payload);
      };

      timer = setTimeout(() => {
        fail('timeout', `no daemon token within ${this.timeoutMs}ms`, 'SIGKILL');
      }, this.timeoutMs);

      const srv = createServer((req, res) => {
        handle(req, res).catch(() => sendPlain(res, 502));
      });
      srv.on('clientError', (_err, socket) => {
        socket.destroy();
      });
      server = srv;

      srv.once('error', () => {
        fail('spawn_failed', 'could not start the loopback auth proxy');
      });
      srv.listen(0, '127.0.0.1', () => {
        if (settled) return;
        const address = srv.address() as AddressInfo | string | null;
        if (address === null || typeof address === 'string') {
          fail('spawn_failed', 'could not start the loopback auth proxy');
          return;
        }
        const proxyUrl = `http://127.0.0.1:${address.port}`;
        const args = ['--host', 'local', 'session', 'list'];
        if (this.accountId !== 0) args.push('--account', `u${this.accountId}`);
        const env: NodeJS.ProcessEnv = { ...process.env, DAEMON_BASE_URL: proxyUrl };
        delete env.DAEMON_AUTH_JWT;

        let proc: ChildProcess;
        try {
          proc = this.spawnCli(args, env);
        } catch {
          fail('spawn_failed', 'could not spawn the aside CLI');
          return;
        }
        child = proc;
        proc.once('error', () => {
          childGone = true;
          fail('spawn_failed', 'could not spawn the aside CLI');
        });
        proc.once('exit', (code) => {
          childGone = true;
          fail('cli_exit', `aside CLI exited before issuing a token (exit code ${code === null ? 'none' : code})`);
        });
        if (settled) {
          // settled between listen and spawn (timeout/dispose): do not leave the child running
          try {
            proc.kill('SIGKILL');
          } catch {
            // already gone
          }
        }
      });
    });
    return { promise, cancel: (err) => cancel(err) };
  }
}
